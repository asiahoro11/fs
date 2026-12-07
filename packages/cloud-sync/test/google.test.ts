import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { auth, createApp, files } from '@fs/core';
import { testContext } from '../../core/test/testdb';
import { fakeDrive } from './fakedrive';
import { GoogleApiError, GoogleDriveProvider, createPair, exchangeGoogleCode, googleAuthUrl, syncPair } from '../src';

const md5 = (b: Buffer | string) => createHash('md5').update(b).digest('hex');
const client = { clientId: 'cid', clientSecret: 'sec' };

const drv = (d: ReturnType<typeof fakeDrive>) => new GoogleDriveProvider(client, { refreshToken: 'r0' }, d.fetchFn, 1);
const body = (s: string | Buffer) => Readable.from([Buffer.from(s)]);

describe('big files', () => {
  it('goes up piece by piece straight from the stream, and a stream shorter than announced fails', async () => {
    const d = fakeDrive();
    const p = drv(d);
    const folder = await p.mkdir('root', 'F');
    const big = Buffer.alloc(40 * 1024 * 1024 + 123, 'v'); // 16 MiB pieces: 3 of them
    const item = await p.upload(folder.id, 'movie.mp4', Readable.from([big.subarray(0, 1000), big.subarray(1000, 20_000_000), big.subarray(20_000_000)]), 'video/mp4', undefined, big.length);
    expect(d.chunkCalls()).toBe(3);
    expect(d.files.get(item.id)!.data!.equals(big)).toBe(true);
    const again = Buffer.alloc(17 * 1024 * 1024, 'w');
    await p.upload(folder.id, 'movie.mp4', Readable.from([again]), 'video/mp4', item.id, again.length); // a new version of the same file
    expect(d.files.get(item.id)!.data!.length).toBe(again.length);
    await expect(p.upload(folder.id, 'cut.mp4', Readable.from([Buffer.alloc(6 * 1024 * 1024)]), 'video/mp4', undefined, 9 * 1024 * 1024)).rejects.toThrow(/changed while/);
  });
});

describe('Google OAuth', () => {
  it('builds an offline-access consent URL', () => {
    const u = new URL(googleAuthUrl(client, 'https://fs.example/cb', 'st'));
    expect(u.searchParams.get('access_type')).toBe('offline');
    expect(u.searchParams.get('prompt')).toBe('consent');
    expect(u.searchParams.get('state')).toBe('st');
    expect(u.searchParams.get('redirect_uri')).toBe('https://fs.example/cb');
  });
  it('exchanges a code for a refresh token and reports a bad one', async () => {
    const d = fakeDrive();
    expect(await exchangeGoogleCode(client, 'x', 'good', d.fetchFn)).toEqual({ refreshToken: 'r0' });
    await expect(exchangeGoogleCode(client, 'x', 'nope', d.fetchFn)).rejects.toThrow(/bad code/);
  });
});

describe('GoogleDriveProvider', () => {
  it('lists across pages, skipping Google-native documents', async () => {
    const d = fakeDrive();
    for (const n of ['a', 'b', 'c']) d.files.set(n, { id: n, name: `${n}.txt`, mimeType: 'text/plain', parents: ['root'], data: Buffer.from(n) });
    d.files.set('doc', { id: 'doc', name: 'Doc', mimeType: 'application/vnd.google-apps.document', parents: ['root'] });
    d.files.set('dir', { id: 'dir', name: 'dir', mimeType: 'application/vnd.google-apps.folder', parents: ['root'] });
    const items = await drv(d).list('root');
    expect(items.map((i) => i.name).sort()).toEqual(['a.txt', 'b.txt', 'c.txt', 'dir']);
    expect(items.find((i) => i.name === 'a.txt')!.rev).toBe(md5('a'));
    expect(items.find((i) => i.name === 'dir')).toMatchObject({ type: 'folder', rev: null });
  });

  it('creates, updates, downloads, makes folders and trashes (multipart and resumable)', async () => {
    const d = fakeDrive();
    const p = drv(d);
    const made = await p.upload('root', 'n.txt', body('hello'), 'text/plain');
    expect(made.rev).toBe(md5('hello'));
    const again = await p.upload('root', 'n.txt', body('hello 2'), 'text/plain', made.id);
    expect(again.id).toBe(made.id);
    expect(again.rev).toBe(md5('hello 2'));
    let text = '';
    for await (const c of await p.download(made.id)) text += c;
    expect(text).toBe('hello 2');
    const big = Buffer.alloc(6 * 1024 * 1024, 'x');
    const bigItem = await p.upload('root', 'big.bin', body(big), 'application/octet-stream');
    expect(bigItem.rev).toBe(md5(big));
    expect(d.log.some((l) => l.startsWith('PUT'))).toBe(true); // took the resumable path
    const dir = await p.mkdir('root', 'sub');
    expect(dir.type).toBe('folder');
    await p.trash(made.id);
    expect((await p.list('root')).map((i) => i.name).sort()).toEqual(['big.bin', 'sub']);
  });

  it('refreshes the access token once and caches it', async () => {
    const d = fakeDrive();
    const p = drv(d);
    await p.list('root');
    await p.list('root');
    expect(d.log.filter((l) => l.includes('/token'))).toHaveLength(1);
  });

  it('retries a transient 503 but gives up on a real error', async () => {
    const d = fakeDrive({ failFirstWith: 503 });
    await expect(drv(d).list('root')).resolves.toEqual([]);
    const bad = new GoogleDriveProvider(client, { refreshToken: 'wrong' }, fakeDrive().fetchFn, 1);
    await expect(bad.list('root')).rejects.toBeInstanceOf(GoogleApiError);
  });
});

describe('engine + Google Drive provider', () => {
  it('syncs a file each way through the real connector', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fs-gsync-'));
    const ctx = await testContext({ dataDir: dir });
    try {
      const app = createApp(ctx);
      const h = { 'content-type': 'application/json' };
      await app.request('/api/auth/register', { method: 'POST', headers: h, body: JSON.stringify({ email: 'g@example.com', name: 'g', password: 'password123' }) });
      const { token } = await (await app.request('/api/auth/login', { method: 'POST', headers: h, body: JSON.stringify({ email: 'g@example.com', password: 'password123' }) })).json();
      const user = (await auth.authenticate(ctx, token))!;
      const folder = await files.createFolder(ctx, user, user.rootId, 'Drive');
      await files.uploadFile(ctx, user, folder.id, 'up.txt', Readable.from([Buffer.from('from fs')]));
      const d = fakeDrive();
      d.files.set('r1', { id: 'r1', name: 'down.txt', mimeType: 'text/plain', parents: ['root'], data: Buffer.from('from drive') });
      const pair = await createPair(ctx, user, { provider: 'google', localNodeId: folder.id, remoteRoot: 'root' });
      const report = await syncPair(ctx, user, pair, drv(d));
      expect(report.errors).toEqual([]);
      expect([...d.files.values()].find((f) => f.name === 'up.txt')?.data?.toString()).toBe('from fs');
      expect((await files.listChildren(ctx, user, folder.id)).children.map((c) => c.name).sort()).toEqual(['down.txt', 'up.txt']);
      const again = await syncPair(ctx, user, pair, drv(d));
      expect(again.uploaded + again.downloaded + again.conflicts).toBe(0);
    } finally {
      await ctx.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
