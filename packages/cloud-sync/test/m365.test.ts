import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { auth, createApp, files, type Ctx } from '@fs/core';
import { testContext } from '../../core/test/testdb';
import { M365ApiError, M365Provider, createPair, exchangeM365Code, m365AuthUrl, syncPair, syncPlugin } from '../src';
import { fakeGraph, qx } from './fakegraph';

const client = { clientId: 'cid', clientSecret: 'sec', tenant: 'contoso.onmicrosoft.com' };
const body = (s: string | Buffer) => Readable.from([Buffer.from(s)]);
const prov = (g: ReturnType<typeof fakeGraph>, onCreds?: (c: { refreshToken: string }) => Promise<void>) =>
  new M365Provider(client, { refreshToken: 'r1' }, g.fetchFn, onCreds, 1);

describe('Microsoft OAuth', () => {
  it('builds a consent URL for the tenant with offline access', () => {
    const u = new URL(m365AuthUrl(client, 'https://fs.example/cb', 'st'));
    expect(u.pathname).toBe('/contoso.onmicrosoft.com/oauth2/v2.0/authorize');
    expect(u.searchParams.get('scope')).toContain('offline_access');
    expect(u.searchParams.get('state')).toBe('st');
    expect(new URL(m365AuthUrl({ clientId: 'a', clientSecret: 'b' }, 'x', 's')).pathname).toMatch(/^\/common\//);
  });
  it('exchanges a code and reports a bad one with a readable reason', async () => {
    const g = fakeGraph();
    expect(await exchangeM365Code(client, 'x', 'good', g.fetchFn)).toEqual({ refreshToken: 'r1' });
    await expect(exchangeM365Code(client, 'x', 'bad', g.fetchFn)).rejects.toThrow(/AADSTS70000: bad code$/);
  });
});

describe('M365Provider', () => {
  it('lists across pages, skipping OneNote, shortcuts and hashless items', async () => {
    const g = fakeGraph();
    for (const n of ['a', 'b', 'c']) g.put('root', `${n}.txt`, Buffer.from(n));
    g.items.set('pkg', { id: 'pkg', name: 'Notebook', parent: 'root', folder: true, extra: { package: { type: 'oneNote' } } });
    g.items.set('rem', { id: 'rem', name: 'Shortcut', parent: 'root', data: Buffer.from('x'), extra: { remoteItem: {} } });
    g.items.set('dir', { id: 'dir', name: 'dir', parent: 'root', folder: true });
    const items = await prov(g).list('root');
    expect(items.map((i) => i.name).sort()).toEqual(['a.txt', 'b.txt', 'c.txt', 'dir']);
    expect(items.find((i) => i.name === 'a.txt')!.rev).toBe(qx('a'));
  });

  it('uploads small and large files, replaces content, makes folders, trashes, resolves paths', async () => {
    const g = fakeGraph();
    const p = prov(g);
    const made = await p.upload('root', 'n o#te.txt', body('hello'), 'text/plain');
    expect(made.rev).toBe(qx('hello'));
    const again = await p.upload('root', 'ignored', body('hello 2'), 'text/plain', made.id);
    expect(again).toMatchObject({ id: made.id, rev: qx('hello 2') });
    let text = '';
    for await (const c of await p.download(made.id)) text += c;
    expect(text).toBe('hello 2');

    const big = Buffer.alloc(11 * 1024 * 1024, 'y'); // > 4 MB (session) and > one 10 MiB chunk
    const bigItem = await p.upload('root', 'big.bin', body(big), 'application/octet-stream');
    expect(bigItem.rev).toBe(qx(big));
    expect(g.log.filter((l) => l.startsWith('PUT upload.example.com')).length).toBe(2);
    const streamedBig = Buffer.alloc(25 * 1024 * 1024 + 7, 'q'); // sent as pieces straight from the stream when the size is known
    const before = g.log.filter((l) => l.startsWith('PUT upload.example.com')).length;
    const streamed = await p.upload('root', 'movie.mp4', Readable.from([streamedBig.subarray(0, 5_000_000), streamedBig.subarray(5_000_000)]), 'video/mp4', undefined, streamedBig.length);
    expect(streamed.rev).toBe(qx(streamedBig));
    expect(g.log.filter((l) => l.startsWith('PUT upload.example.com')).length - before).toBe(3);
    const bigAgain = Buffer.alloc(5 * 1024 * 1024, 'z');
    expect((await p.upload('root', 'big.bin', body(bigAgain), 'x', bigItem.id)).rev).toBe(qx(bigAgain)); // session on an existing item

    const dir = await p.mkdir('root', 'Work');
    await p.mkdir(dir.id, 'Sub');
    expect(await p.resolveFolder('Work/Sub')).toBe((await p.list(dir.id))[0]!.id);
    expect(await p.resolveFolder('')).toBe('root');
    await expect(p.resolveFolder('Work/Missing')).rejects.toBeInstanceOf(M365ApiError);
    await p.trash(made.id);
    expect((await p.list('root')).map((i) => i.name).sort()).toEqual(['Work', 'big.bin', 'movie.mp4']);
  });

  it('hands back the rolled refresh token and caches the access token', async () => {
    const g = fakeGraph();
    const seen: string[] = [];
    const p = prov(g, async (c) => void seen.push(c.refreshToken));
    await p.list('root');
    await p.list('root');
    expect(seen).toEqual(['r2']);
    expect(g.refreshCount()).toBe(1);
  });

  it('retries throttling and surfaces real errors', async () => {
    const g = fakeGraph({ throttleFirst: true });
    await expect(prov(g).list('root')).resolves.toEqual([]);
    const bad = new M365Provider(client, { refreshToken: 'nope' }, fakeGraph().fetchFn, undefined, 1);
    await expect(bad.list('root')).rejects.toBeInstanceOf(M365ApiError);
  });
});

describe('through the plugin', () => {
  let dir: string;
  let ctx: Ctx;
  let app: ReturnType<typeof createApp>;
  let g: ReturnType<typeof fakeGraph>;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'fs-m365-'));
    ctx = await testContext({ dataDir: dir, publicUrl: 'https://fs.example.com' });
    g = fakeGraph();
    app = createApp(ctx, [syncPlugin({ intervalMs: 0, fetch: g.fetchFn })]);
  });
  afterEach(async () => {
    await ctx.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const H = { 'content-type': 'application/json' };
  const login = async () => {
    await app.request('/api/auth/register', { method: 'POST', headers: H, body: JSON.stringify({ email: 'm@example.com', name: 'm', password: 'password123' }) });
    const { token, user } = await (await app.request('/api/auth/login', { method: 'POST', headers: H, body: JSON.stringify({ email: 'm@example.com', password: 'password123' }) })).json();
    const json = async (method: string, path: string, b?: unknown) =>
      (await app.request(path, { method, headers: { ...H, authorization: `Bearer ${token}` }, ...(b === undefined ? {} : { body: JSON.stringify(b) }) })).json();
    return { json, user };
  };

  it('connects, resolves a OneDrive path, syncs, and keeps the rolled token', async () => {
    const u = await login();
    expect((await u.json('PUT', '/api/admin/sync/m365', { clientId: 'cid', clientSecret: 'sec', tenant: 'contoso.onmicrosoft.com' })).configured).toBe(true);
    expect((await u.json('GET', '/api/sync')).m365.available).toBe(true);
    const work = g.put('root', 'x', Buffer.from('x')); // make "Work" a folder holding a file
    g.items.delete(work.id);
    g.items.set('w', { id: 'w', name: 'Work', parent: 'root', folder: true });
    g.put('w', 'plan.txt', Buffer.from('the plan'));
    const folder = (await u.json('POST', `/api/nodes/${u.user.rootId}/folders`, { name: 'Mine' })).node;
    const url = new URL((await u.json('POST', '/api/sync/m365/connect', { localNodeId: folder.id, remote: '/Work/' })).url);
    expect(url.pathname).toBe('/contoso.onmicrosoft.com/oauth2/v2.0/authorize');
    const cb = await app.request(`/api/sync/m365/callback?code=good&state=${url.searchParams.get('state')}`);
    expect(cb.headers.get('location')).toBe('https://fs.example.com/?sync=connected');
    let s: { pairs: Array<{ running: boolean; lastRunAt: number | null; lastError: string | null; remoteRoot: string; provider: string }> };
    for (let i = 0; ; i++) {
      s = await u.json('GET', '/api/sync');
      if (s.pairs[0] && !s.pairs[0].running && s.pairs[0].lastRunAt) break;
      if (i > 50) throw new Error('did not finish');
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(s.pairs[0]).toMatchObject({ provider: 'm365', lastError: null, remoteRoot: 'w' });
    expect((await files.listChildren(ctx, (await auth.userById(ctx, u.user.id))!, folder.id)).children.map((c) => c.name)).toEqual(['plan.txt']);
    // the rolled refresh token was saved: a later run still signs in
    const pairId = (await u.json('GET', '/api/sync')).pairs[0].id;
    expect((await u.json('POST', `/api/sync/pairs/${pairId}/run`)).report).toMatchObject({ uploaded: 0, downloaded: 0 });
  });

  it('rejects a provider mix-up between consent and callback', async () => {
    const u = await login();
    await u.json('PUT', '/api/admin/sync/m365', { clientId: 'cid', clientSecret: 'sec' });
    await u.json('PUT', '/api/admin/sync/google', { clientId: 'cid', clientSecret: 'sec' });
    const folder = (await u.json('POST', `/api/nodes/${u.user.rootId}/folders`, { name: 'F' })).node;
    const state = new URL((await u.json('POST', '/api/sync/m365/connect', { localNodeId: folder.id })).url).searchParams.get('state');
    expect((await app.request(`/api/sync/google/callback?code=good&state=${state}`)).headers.get('location')).toBe('https://fs.example.com/?sync=expired');
    expect((await app.request('/api/sync/dropbox/callback?state=x')).status).toBe(404);
  });

  it('syncs both ways through the engine', async () => {
    const u = await login();
    const user = (await auth.userById(ctx, u.user.id))!;
    const folder = await files.createFolder(ctx, user, user.rootId, 'E');
    await files.uploadFile(ctx, user, folder.id, 'up.txt', Readable.from([Buffer.from('from fs')]));
    g.put('root', 'down.txt', Buffer.from('from onedrive'));
    const pair = await createPair(ctx, user, { provider: 'm365', localNodeId: folder.id, remoteRoot: 'root' });
    const cloud = prov(g);
    const r = await syncPair(ctx, user, pair, cloud);
    expect(r.errors).toEqual([]);
    expect([...g.items.values()].find((i) => i.name === 'up.txt')?.data?.toString()).toBe('from fs');
    expect((await files.listChildren(ctx, user, folder.id)).children.map((c) => c.name).sort()).toEqual(['down.txt', 'up.txt']);
    const again = await syncPair(ctx, user, pair, cloud);
    expect(again.uploaded + again.downloaded + again.conflicts).toBe(0);
  });
});
