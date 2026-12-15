import { testContext } from './testdb';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, uploads, type Ctx, run } from '../src';

let dir: string;
let ctx: Ctx;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'fs-tus-'));
  ctx = await testContext({ dataDir: dir });
  app = createApp(ctx);
});
afterEach(async () => {
  await ctx.db.close();
  rmSync(dir, { recursive: true, force: true });
});

const b64 = (s: string) => Buffer.from(s).toString('base64');
const JSON_H = { 'content-type': 'application/json' };

async function signup(email: string) {
  await app.request('/api/auth/register', { method: 'POST', headers: JSON_H, body: JSON.stringify({ email, name: email.split('@')[0], password: 'password123' }) });
  const login = await (await app.request('/api/auth/login', { method: 'POST', headers: JSON_H, body: JSON.stringify({ email, password: 'password123' }) })).json();
  const auth = { authorization: `Bearer ${login.token}` };
  return {
    rootId: login.user.rootId as string,
    auth,
    json: async (m: string, p: string, b?: unknown) =>
      (await app.request(p, { method: m, headers: { ...auth, ...(b ? JSON_H : {}) }, body: b ? JSON.stringify(b) : undefined })).json() as Promise<any>,
    req: async (m: string, p: string, b?: unknown) =>
      app.request(p, { method: m, headers: { ...auth, ...(b ? JSON_H : {}) }, body: b ? JSON.stringify(b) : undefined }),
  };
}
type Client = Awaited<ReturnType<typeof signup>>;

const tus = (c: Client, extra: Record<string, string> = {}) => ({ ...c.auth, 'tus-resumable': '1.0.0', ...extra });

async function create(c: Client, parent: string, name: string, length: number, extraMeta = '') {
  return app.request('/api/uploads', {
    method: 'POST',
    headers: tus(c, {
      'upload-length': String(length),
      'upload-metadata': `filename ${b64(name)},parent ${b64(parent)},filetype ${b64('text/plain')}${extraMeta}`,
    }),
  });
}
const patch = (c: Client, url: string, offset: number, data: string | Uint8Array | ReadableStream) =>
  app.request(url, {
    method: 'PATCH',
    headers: tus(c, { 'upload-offset': String(offset), 'content-type': 'application/offset+octet-stream' }),
    body: data as BodyInit,
    // @ts-expect-error node fetch needs duplex for stream bodies
    duplex: 'half',
  });
const head = (c: Client, url: string) => app.request(url, { method: 'HEAD', headers: tus(c) });

async function untilSettled(c: Client, url: string) {
  for (let i = 0; i < 100; i++) {
    const r = await head(c, url);
    const status = r.headers.get('upload-status');
    if (status === 'done' || status === 'error') return r;
    await new Promise((res) => setTimeout(res, 20));
  }
  throw new Error('upload did not settle');
}

describe('tus resumable uploads', () => {
  it('advertises capabilities without authentication', async () => {
    const r = await app.request('/api/uploads', { method: 'OPTIONS' });
    expect(r.status).toBe(204);
    expect(r.headers.get('tus-version')).toBe('1.0.0');
    expect(r.headers.get('tus-extension')).toContain('creation');
  });

  it('creates, uploads in chunks, and produces a file', async () => {
    const a = await signup('a@x.com');
    const res = await create(a, a.rootId, 'big.txt', 11);
    expect(res.status).toBe(201);
    const url = res.headers.get('location')!;
    expect(url).toMatch(/^\/api\/uploads\/[0-9a-f-]{36}$/);

    expect((await head(a, url)).headers.get('upload-offset')).toBe('0');
    const p1 = await patch(a, url, 0, 'hello ');
    expect(p1.status).toBe(204);
    expect(p1.headers.get('upload-offset')).toBe('6');
    expect((await head(a, url)).headers.get('upload-offset')).toBe('6');
    const p2 = await patch(a, url, 6, 'world');
    expect(p2.headers.get('upload-offset')).toBe('11');

    const done = await untilSettled(a, url);
    expect(done.headers.get('upload-status')).toBe('done');
    const nodeId = done.headers.get('upload-node-id')!;
    const content = await (await a.req('GET', `/api/nodes/${nodeId}/content`)).text();
    expect(content).toBe('hello world');
    // staging file is gone
    expect(readdirSync(join(dir, 'uploads'))).toHaveLength(0);
    // JSON status endpoint agrees
    const j = await (await app.request(url, { headers: tus(a) })).json();
    expect(j).toMatchObject({ status: 'done', nodeId, offset: 11, length: 11 });
  });

  it('keeps the bytes received before a dropped connection, and resumes from there', async () => {
    const a = await signup('a@x.com');
    const url = (await create(a, a.rootId, 'drop.txt', 10)).headers.get('location')!;
    // connection dies after 4 bytes
    const broken = new ReadableStream({
      start(ctrl) {
        ctrl.enqueue(new TextEncoder().encode('0123'));
        setTimeout(() => ctrl.error(new Error('connection reset')), 20);
      },
    });
    const r = await patch(a, url, 0, broken);
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect((await head(a, url)).headers.get('upload-offset')).toBe('4'); // partial progress kept

    // stale client offset is rejected, server tells us where we are
    expect((await patch(a, url, 0, 'zzzzzz')).status).toBe(409);
    expect((await patch(a, url, 4, '456789')).status).toBe(204);
    const done = await untilSettled(a, url);
    expect(await (await a.req('GET', `/api/nodes/${done.headers.get('upload-node-id')}/content`)).text()).toBe('0123456789');
  });

  it('a later upload of the same name becomes a new version', async () => {
    const a = await signup('a@x.com');
    for (const text of ['first', 'second!']) {
      const url = (await create(a, a.rootId, 'v.txt', text.length)).headers.get('location')!;
      await patch(a, url, 0, text);
      await untilSettled(a, url);
    }
    const list = await a.json('GET', `/api/nodes/${a.rootId}/children`);
    expect(list.children).toHaveLength(1);
    expect(list.children[0].version).toBe(2);
  });

  it('supports zero-byte files', async () => {
    const a = await signup('a@x.com');
    const url = (await create(a, a.rootId, 'empty.txt', 0)).headers.get('location')!;
    const done = await untilSettled(a, url);
    expect(done.headers.get('upload-status')).toBe('done');
    expect(await (await a.req('GET', `/api/nodes/${done.headers.get('upload-node-id')}/content`)).text()).toBe('');
  });

  it('enforces protocol and limits', async () => {
    const a = await signup('a@x.com');
    // missing Tus-Resumable
    expect((await app.request('/api/uploads', { method: 'POST', headers: a.auth })).status).toBe(412);
    // too large for server
    ctx.config.maxUploadBytes = 100;
    expect((await create(a, a.rootId, 'x', 101)).status).toBe(413);
    // bad name / missing metadata
    expect((await create(a, a.rootId, '../evil', 1)).status).toBe(400);
    expect((await app.request('/api/uploads', { method: 'POST', headers: tus(a, { 'upload-length': '1' }) })).status).toBe(400);
    // wrong content type, and more bytes than declared
    const url = (await create(a, a.rootId, 'ok.txt', 3)).headers.get('location')!;
    const wrongType = await app.request(url, { method: 'PATCH', headers: tus(a, { 'upload-offset': '0', 'content-type': 'text/plain' }), body: 'abc' });
    expect(wrongType.status).toBe(415);
    expect((await patch(a, url, 0, 'abcdef')).status).toBe(413);
    expect(Number((await head(a, url)).headers.get('upload-offset'))).toBeLessThanOrEqual(3);
  });

  it('respects permissions and isolates users', async () => {
    const a = await signup('a@x.com');
    const b = await signup('b@x.com');
    const folder = (await a.json('POST', `/api/nodes/${a.rootId}/folders`, { name: 'Shared' })).node;
    // no access: can't even start an upload there
    expect((await create(b, folder.id, 'x.txt', 1)).status).toBe(404);
    // viewer: forbidden
    await a.json('PUT', `/api/nodes/${folder.id}/permissions`, { email: 'b@x.com', role: 'viewer' });
    expect((await create(b, folder.id, 'x.txt', 1)).status).toBe(403);
    // editor: allowed
    await a.json('PUT', `/api/nodes/${folder.id}/permissions`, { email: 'b@x.com', role: 'editor' });
    const url = (await create(b, folder.id, 'x.txt', 1)).headers.get('location')!;
    // another user cannot see or write someone else's upload
    expect((await head(a, url)).status).toBe(404);
    expect((await patch(a, url, 0, 'x')).status).toBe(404);
    expect((await app.request(url, { method: 'DELETE', headers: tus(a) })).status).toBe(404);
  });

  it('reports processing errors (e.g. access revoked mid-upload) instead of hanging', async () => {
    const a = await signup('a@x.com');
    const b = await signup('b@x.com');
    const folder = (await a.json('POST', `/api/nodes/${a.rootId}/folders`, { name: 'F' })).node;
    await a.json('PUT', `/api/nodes/${folder.id}/permissions`, { email: 'b@x.com', role: 'editor' });
    const url = (await create(b, folder.id, 'late.txt', 4)).headers.get('location')!;
    const grants = (await a.json('GET', `/api/nodes/${folder.id}/permissions`)).grants;
    await a.req('DELETE', `/api/nodes/${folder.id}/permissions/${grants[0].userId}`);
    await patch(b, url, 0, 'data');
    const settled = await untilSettled(b, url);
    expect(settled.headers.get('upload-status')).toBe('error');
    expect(settled.headers.get('upload-error')).toBe('not_found');
    expect(readdirSync(join(dir, 'uploads'))).toHaveLength(0);
  });

  it('DELETE terminates and removes the staging file', async () => {
    const a = await signup('a@x.com');
    const url = (await create(a, a.rootId, 't.txt', 5)).headers.get('location')!;
    await patch(a, url, 0, 'ab');
    expect((await app.request(url, { method: 'DELETE', headers: tus(a) })).status).toBe(204);
    expect((await head(a, url)).status).toBe(404);
    expect(readdirSync(join(dir, 'uploads'))).toHaveLength(0);
  });

  it('limits unfinished uploads per user', async () => {
    const a = await signup('a@x.com');
    ctx.config.maxOpenUploads = 2;
    expect((await create(a, a.rootId, '1', 5)).status).toBe(201);
    expect((await create(a, a.rootId, '2', 5)).status).toBe(201);
    expect((await create(a, a.rootId, '3', 5)).status).toBe(429);
  });

  it('expired uploads are gone, and the sweeper deletes them and stray files', async () => {
    const a = await signup('a@x.com');
    const url = (await create(a, a.rootId, 'old.txt', 5)).headers.get('location')!;
    await patch(a, url, 0, 'ab');
    const id = url.split('/').pop()!;
    await run(ctx.db, 'UPDATE uploads SET expires_at = ? WHERE id = ?', Date.now() - 1, id);
    expect((await head(a, url)).status).toBe(404); // treated as gone even before the sweep
    expect(existsSync(join(dir, 'uploads', id))).toBe(true);
    expect(await uploads.sweepUploads(ctx)).toBe(1);
    expect(existsSync(join(dir, 'uploads', id))).toBe(false);
  });

  it('uploads whose bytes all arrived before a restart are finished on startup', async () => {
    const a = await signup('a@x.com');
    const url = (await create(a, a.rootId, 'crash.txt', 5)).headers.get('location')!;
    const id = url.split('/').pop()!;
    // simulate: all bytes on disk, row says "processing", but the process died before finishing
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(dir, 'uploads', id), 'crash');
    await run(ctx.db, "UPDATE uploads SET received = 5, status = 'processing' WHERE id = ?", id);
    createApp(ctx); // a "new process" starting up on the same data
    const done = await untilSettled(a, url);
    expect(done.headers.get('upload-status')).toBe('done');
    expect(await (await a.req('GET', `/api/nodes/${done.headers.get('upload-node-id')}/content`)).text()).toBe('crash');
  });

  it('Location honours the prefix the app is mounted under', async () => {
    const { Hono } = await import('hono');
    const host = new Hono();
    host.route('/files', app);
    const a = await signup('a@x.com');
    const res = await host.request('/files/api/uploads', {
      method: 'POST',
      headers: tus(a, { 'upload-length': '1', 'upload-metadata': `filename ${b64('m.txt')},parent ${b64(a.rootId)}` }),
    });
    expect(res.status).toBe(201);
    expect(res.headers.get('location')).toMatch(/^\/files\/api\/uploads\//);
  });
});

describe('folder upload: ensure nested folders', () => {
  it('creates nested folders idempotently and reuses existing ones', async () => {
    const a = await signup('a@x.com');
    const r1 = await a.json('POST', `/api/nodes/${a.rootId}/folders/ensure`, { path: ['photos', '2026', 'trip'] });
    const r2 = await a.json('POST', `/api/nodes/${a.rootId}/folders/ensure`, { path: ['photos', '2026', 'trip'] });
    expect(r2.node.id).toBe(r1.node.id);
    const sibling = await a.json('POST', `/api/nodes/${a.rootId}/folders/ensure`, { path: ['photos', '2026', 'other'] });
    expect(sibling.node.parentId).toBe(r1.node.parentId);
    const path = (await a.json('GET', `/api/nodes/${r1.node.id}/path`)).path.map((p: any) => p.name);
    expect(path).toEqual(['', 'photos', '2026', 'trip']);
  });

  it('rejects bad names, file collisions, and missing permission — atomically', async () => {
    const a = await signup('a@x.com');
    const b = await signup('b@x.com');
    for (const bad of [['..'], ['a', 'b/c'], [''], ['ok', '.']]) {
      expect((await a.req('POST', `/api/nodes/${a.rootId}/folders/ensure`, { path: bad })).status).toBe(400);
    }
    await app.request(`/api/nodes/${a.rootId}/files?name=taken`, { method: 'PUT', headers: a.auth, body: 'x' });
    // a *folder* named "new" containing a name that is a file elsewhere is fine...
    expect((await a.req('POST', `/api/nodes/${a.rootId}/folders/ensure`, { path: ['new', 'taken'] })).status).toBe(200);
    // ...but a path through the root-level *file* "taken" is a conflict
    expect((await a.req('POST', `/api/nodes/${a.rootId}/folders/ensure`, { path: ['taken', 'x'] })).status).toBe(409);
    expect((await b.req('POST', `/api/nodes/${a.rootId}/folders/ensure`, { path: ['hack'] })).status).toBe(404);
    const names = (await a.json('GET', `/api/nodes/${a.rootId}/children`)).children.map((c: any) => c.name).sort();
    expect(names).toEqual(['new', 'taken']); // the rejected request created nothing
  });

  it('a path through an existing file is rejected and changes nothing', async () => {
    const a = await signup('a@x.com');
    const top = (await a.json('POST', `/api/nodes/${a.rootId}/folders`, { name: 'top' })).node;
    await app.request(`/api/nodes/${top.id}/files?name=file`, { method: 'PUT', headers: a.auth, body: 'x' });
    const r = await a.req('POST', `/api/nodes/${a.rootId}/folders/ensure`, { path: ['top', 'file', 'deeper'] });
    expect(r.status).toBe(409);
    expect((await a.json('GET', `/api/nodes/${top.id}/children`)).children.map((c: any) => c.name)).toEqual(['file']);
  });
});
