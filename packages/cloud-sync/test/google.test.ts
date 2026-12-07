import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { auth, createApp, files } from '@fs/core';
import { testContext } from '../../core/test/testdb';
import { GoogleApiError, GoogleDriveProvider, createPair, exchangeGoogleCode, googleAuthUrl, syncPair } from '../src';

const client = { clientId: 'cid', clientSecret: 'sec' };
const md5 = (b: Buffer | string) => createHash('md5').update(b).digest('hex');

interface F { id: string; name: string; mimeType: string; parents: string[]; data?: Buffer; trashed?: boolean }

/** Just enough of the Drive v3 API to exercise the provider. */
function fakeDrive(opts: { failFirstWith?: number } = {}) {
  const files = new Map<string, F>();
  const log: string[] = [];
  let tokens = 0;
  let injected = false;
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
  const view = (f: F) => ({ id: f.id, name: f.name, mimeType: f.mimeType, ...(f.data ? { md5Checksum: md5(f.data) } : {}) });
  const fetchFn = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    log.push(`${method} ${url.pathname}`);
    if (url.hostname === 'oauth2.googleapis.com') {
      const p = new URLSearchParams(String(init.body));
      if (p.get('grant_type') === 'authorization_code') return json(p.get('code') === 'good' ? { access_token: 'a0', refresh_token: 'r0', expires_in: 3600 } : { error: 'invalid_grant', error_description: 'bad code' }, p.get('code') === 'good' ? 200 : 400);
      if (p.get('refresh_token') !== 'r0') return json({ error: 'invalid_grant' }, 400);
      return json({ access_token: `a${++tokens}`, expires_in: 3600 });
    }
    const auth = (init.headers as Record<string, string>).authorization;
    if (!auth || auth === 'Bearer a0') return json({ error: 'unauthorized' }, 401);
    if (opts.failFirstWith && !injected) {
      injected = true;
      return json({ error: 'busy' }, opts.failFirstWith);
    }
    if (url.pathname === '/drive/v3/files' && method === 'GET') {
      const m = /'([^']+)' in parents/.exec(url.searchParams.get('q') ?? '')!;
      const all = [...files.values()].filter((f) => f.parents.includes(m[1]!) && !f.trashed);
      const page = Number(url.searchParams.get('pageToken') ?? 0);
      const size = 2;
      return json({ files: all.slice(page, page + size).map(view), nextPageToken: page + size < all.length ? String(page + size) : undefined });
    }
    if (url.pathname === '/drive/v3/files' && method === 'POST') {
      const b = JSON.parse(String(init.body));
      const f: F = { id: randomUUID(), name: b.name, mimeType: b.mimeType, parents: b.parents };
      files.set(f.id, f);
      return json(view(f));
    }
    const media = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
    if (media && method === 'GET') return new Response(new Uint8Array(files.get(media[1]!)!.data!), { status: 200 });
    if (media && method === 'PATCH') {
      Object.assign(files.get(media[1]!)!, JSON.parse(String(init.body)));
      return json({});
    }
    if (url.pathname.startsWith('/upload/drive/v3/files')) {
      const existing = /files\/([^/]+)$/.exec(url.pathname)?.[1];
      let meta: { name: string; parents?: string[] };
      let data: Buffer;
      if (url.searchParams.get('uploadType') === 'multipart') {
        const boundary = /boundary=(.+)$/.exec((init.headers as Record<string, string>)['content-type'] ?? '')![1]!;
        const parts = Buffer.from(init.body as Uint8Array).toString('latin1').split(`--${boundary}`);
        meta = JSON.parse(parts[1]!.split('\r\n\r\n')[1]!.trim());
        data = Buffer.from(parts[2]!.split('\r\n\r\n')[1]!.replace(/\r\n$/, ''), 'latin1');
      } else if (url.pathname.includes('upload') && !url.searchParams.has('upload_id')) {
        return new Response(null, { status: 200, headers: { location: `https://www.googleapis.com/upload/drive/v3/files/session?upload_id=1&meta=${encodeURIComponent(String(init.body))}&e=${existing ?? ''}` } });
      } else {
        meta = JSON.parse(url.searchParams.get('meta')!);
        data = Buffer.from(init.body as Uint8Array);
        const e = url.searchParams.get('e');
        if (e) {
          Object.assign(files.get(e)!, { name: meta.name, data });
          return json(view(files.get(e)!));
        }
      }
      if (existing && existing !== 'session') {
        Object.assign(files.get(existing)!, { name: meta.name, data });
        return json(view(files.get(existing)!));
      }
      const f: F = { id: randomUUID(), name: meta.name, mimeType: 'text/plain', parents: meta.parents!, data };
      files.set(f.id, f);
      return json(view(f));
    }
    return json({ error: 'not found' }, 404);
  }) as typeof fetch;
  return { files, log, fetchFn };
}

const drv = (d: ReturnType<typeof fakeDrive>) => new GoogleDriveProvider(client, { refreshToken: 'r0' }, d.fetchFn, 1);
const body = (s: string | Buffer) => Readable.from([Buffer.from(s)]);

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
