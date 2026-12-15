import { testContext } from '../../core/test/testdb';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RateLimiter, createApp, type Ctx, run } from '@fs/core';
import { existsSync } from 'node:fs';
import { officeConfigFromEnv, officePlugin, officePluginFromEnv, signJwt, verifyJwt, type OfficeConfig } from '../src';
import { recoveryFile, sweep } from '../src/recovery';

const SECRET = 's'.repeat(40);
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

/** A stand-in for Document Server: serves "edited files" from /cache/files/… and records every request. */
let ds: Server;
let dsBase: string;
let dsReply: { status: number; body: Buffer | string } = { status: 200, body: 'edited bytes' };
const dsHits: Array<{ url: string; host: string | undefined }> = [];
/** A second server that must NEVER be contacted (SSRF probe). */
let evil: Server;
let evilBase: string;
const evilHits: string[] = [];

const listen = (srv: Server) => new Promise<string>((resolve) => srv.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`)));

beforeAll(async () => {
  ds = createServer((req, res) => {
    dsHits.push({ url: req.url ?? '', host: req.headers.host });
    res.writeHead(dsReply.status, { 'content-type': 'application/octet-stream' });
    res.end(dsReply.body);
  });
  evil = createServer((req, res) => {
    evilHits.push(req.url ?? '');
    res.end('pwned');
  });
  dsBase = await listen(ds);
  evilBase = await listen(evil);
});
afterAll(() => {
  ds.close();
  evil.close();
});

let dir: string;
let ctx: Ctx;
let app: ReturnType<typeof createApp>;
let cfg: OfficeConfig;

beforeEach(async () => {
  dsHits.length = 0;
  evilHits.length = 0;
  dsReply = { status: 200, body: 'edited bytes' };
  dir = mkdtempSync(join(tmpdir(), 'fs-office-'));
  ctx = await testContext({ dataDir: dir });
  cfg = {
    url: 'https://office.example.com',
    internalUrl: dsBase,
    fsUrl: 'https://files.example.com',
    jwtSecret: SECRET,
    jwtHeader: 'Authorization',
    maxBytes: 1024 * 1024,
    weakSecret: false,
    recoveryDays: 30,
    recoveryMaxBytes: 10 * 1024 * 1024,
  };
  app = createApp(ctx, [officePlugin(cfg)]);
});
afterEach(async () => {
  await ctx.db.close();
  rmSync(dir, { recursive: true, force: true });
});

interface Client {
  id: string;
  rootId: string;
  token: string;
  req(method: string, path: string, body?: unknown): Promise<Response>;
  json(method: string, path: string, body?: unknown): Promise<any>;
  upload(name: string, content: string, mime?: string, folder?: string): Promise<string>;
  text(id: string): Promise<string>;
}
async function signup(email: string): Promise<Client> {
  const j = { 'content-type': 'application/json' };
  await app.request('/api/auth/register', { method: 'POST', headers: j, body: JSON.stringify({ email, name: email.split('@')[0], password: 'password123' }) });
  const { token, user } = await (await app.request('/api/auth/login', { method: 'POST', headers: j, body: JSON.stringify({ email, password: 'password123' }) })).json();
  const req = async (method: string, path: string, body?: unknown) =>
    app.request(path, { method, headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? j : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  return {
    id: user.id,
    rootId: user.rootId,
    token,
    req,
    json: async (m, p, b) => (await req(m, p, b)).json(),
    upload: async (name, content, mime = DOCX, folder) => {
      const res = await app.request(`/api/nodes/${folder ?? user.rootId}/files?name=${encodeURIComponent(name)}`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${token}`, 'content-type': mime },
        body: content,
      });
      return (await res.json()).node.id as string;
    },
    text: async (id) => (await req('GET', `/api/nodes/${id}/content`)).text(),
  };
}

const q = (url: string, name: string) => new URL(url).searchParams.get(name)!;
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  app.request(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

/** What Document Server sends when an editing session ends. `mode` = where it puts its JWT. */
function callbackFor(cfgUrl: string, key: string, over: Record<string, unknown> = {}, mode: 'body' | 'header' = 'body') {
  const path = new URL(cfgUrl).pathname + new URL(cfgUrl).search;
  const body: Record<string, unknown> = { key, status: 2, url: 'http://onlyoffice-internal/cache/files/data/k_1/output.docx/output.docx?md5=abc&expires=9', users: [], ...over };
  return mode === 'body'
    ? { path, send: () => post(path, { ...body, token: signJwt(body, SECRET) }) }
    : { path, send: () => post(path, body, { Authorization: `Bearer ${signJwt({ payload: body }, SECRET)}` }) };
}
const openConfig = async (c: Client, id: string, query = '') => (await c.json('GET', `/api/nodes/${id}/office-config${query}`)) as any;

describe('configuration', () => {
  const env = { FS_ONLYOFFICE_URL: 'https://office.example.com', FS_ONLYOFFICE_JWT_SECRET: SECRET, FS_PUBLIC_URL: 'https://files.example.com' };
  it('parses a valid setup and refuses weak or unsafe ones', () => {
    expect(officeConfigFromEnv({})).toBeUndefined();
    expect(officeConfigFromEnv(env)).toMatchObject({ url: 'https://office.example.com', internalUrl: 'https://office.example.com', fsUrl: 'https://files.example.com', jwtHeader: 'Authorization' });
    expect(() => officeConfigFromEnv({ ...env, FS_ONLYOFFICE_JWT_SECRET: '' })).toThrow(/JWT_SECRET/);
    expect(() => officeConfigFromEnv({ ...env, FS_ONLYOFFICE_JWT_SECRET: 'short' })).toThrow(/too short/);
    expect(() => officeConfigFromEnv({ ...env, FS_ONLYOFFICE_JWT_SECRET: 'x'.repeat(31) })).toThrow(/32 characters/);
    expect(officeConfigFromEnv(env)!.weakSecret).toBe(false);
    expect(() => officeConfigFromEnv({ ...env, FS_ONLYOFFICE_URL: 'http://office.example.com' })).toThrow(/plain http/);
    expect(officeConfigFromEnv({ ...env, FS_ONLYOFFICE_URL: 'http://localhost:8080', FS_ONLYOFFICE_ALLOW_INSECURE_HTTP: 'true' })).toBeTruthy();
    expect(() => officeConfigFromEnv({ ...env, FS_PUBLIC_URL: '' })).toThrow(/FS_PUBLIC_URL/);
    expect(() => officeConfigFromEnv({ ...env, FS_ONLYOFFICE_MAX_MB: '0' })).toThrow(/MAX_MB/);
  });
  it('a short secret is refused unless explicitly allowed, never below 8 characters, and the allowance is loudly reported', () => {
    const fourteen = { ...env, FS_ONLYOFFICE_JWT_SECRET: 'abcdefgh123456' };
    expect(() => officeConfigFromEnv(fourteen)).toThrow(/ALLOW_SHORT_SECRET/);
    expect(officeConfigFromEnv({ ...fourteen, FS_ONLYOFFICE_ALLOW_SHORT_SECRET: 'true' })!.weakSecret).toBe(true);
    expect(() => officeConfigFromEnv({ ...fourteen, FS_ONLYOFFICE_ALLOW_SHORT_SECRET: 'yes' })).toThrow(/ALLOW_SHORT_SECRET/); // only the literal "true"
    expect(() => officeConfigFromEnv({ ...env, FS_ONLYOFFICE_JWT_SECRET: 'abc1234', FS_ONLYOFFICE_ALLOW_SHORT_SECRET: 'true' })).toThrow(/far too short/);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      officePluginFromEnv({ ...fourteen, FS_ONLYOFFICE_ALLOW_SHORT_SECRET: 'true' });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]![0])).toMatch(/WARNING.*shorter than 32/);
      expect(String(warn.mock.calls[0]![0])).not.toContain('abcdefgh123456'); // never echoes the secret
      officePluginFromEnv(env); // a long secret: silent
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('JWT helper: HS256 only, constant-time, honours exp, rejects tampering and alg none', () => {
    const t = signJwt({ a: 1 }, SECRET);
    expect(verifyJwt(t, SECRET)).toEqual({ a: 1 });
    expect(verifyJwt(t, 'other-secret')).toBeNull();
    expect(verifyJwt(signJwt({ a: 1, exp: Math.floor(Date.now() / 1000) - 5 }, SECRET), SECRET)).toBeNull();
    const [h, b] = t.split('.');
    expect(verifyJwt(`${h}.${Buffer.from('{"a":2}').toString('base64url')}.${t.split('.')[2]}`, SECRET)).toBeNull();
    const none = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${b}.`;
    expect(verifyJwt(none, SECRET)).toBeNull();
    expect(verifyJwt('garbage', SECRET)).toBeNull();
  });
});

describe('editor configuration', () => {
  it('advertises office support to the web app', async () => {
    const a = await signup('a@example.com');
    const me = await a.json('GET', '/api/me');
    expect(me.features.office.edit).toContain('docx');
    expect(me.features.office.view).toContain('pdf');
  });

  it('gives an editor a signed config with a version-pinned key, file URL and callback URL', async () => {
    const a = await signup('a@example.com');
    const id = await a.upload('Report.docx', 'v1 bytes');
    const r = await openConfig(a, id);
    expect(r.documentServerUrl).toBe('https://office.example.com');
    expect(r.canEdit).toBe(true);
    const { token, ...rest } = r.config;
    expect(verifyJwt(token, SECRET)).toEqual(rest); // Document Server can verify the whole config
    expect(rest).toMatchObject({
      documentType: 'word',
      document: { fileType: 'docx', key: `${id}.1`, title: 'Report.docx', permissions: { edit: true } },
      editorConfig: { mode: 'edit', user: { id: a.id }, customization: { forcesave: false } },
    });
    expect(rest.document.url).toMatch(/^https:\/\/files\.example\.com\/api\/onlyoffice\/file\?t=/);
    expect(rest.editorConfig.callbackUrl).toMatch(/^https:\/\/files\.example\.com\/api\/onlyoffice\/callback\?t=/);
    // our access tokens are NOT valid under the shared JWT secret (and vice versa): they cannot be swapped
    expect(verifyJwt(q(rest.document.url, 't'), SECRET)).toBeNull();
  });

  it('view-only for viewers, for ?mode=view, and for formats that cannot be saved back', async () => {
    const a = await signup('a@example.com');
    const b = await signup('b@example.com');
    const id = await a.upload('Report.docx', 'x');
    await a.json('PUT', `/api/nodes/${id}/permissions`, { email: 'b@example.com', role: 'viewer' });
    const v = await openConfig(b, id);
    expect(v.canEdit).toBe(false);
    expect(v.config.editorConfig.callbackUrl).toBeUndefined();
    expect(v.config.document.permissions.edit).toBe(false);
    expect(v.config.document.key).toBe(`${id}.1-ro`); // never joins a live editing session
    expect((await openConfig(a, id)).config.document.key).toBe(`${id}.1`);
    expect((await openConfig(a, id, '?mode=view')).canEdit).toBe(false);
    const legacy = await a.upload('Old.doc', 'x', 'application/msword');
    expect((await openConfig(a, legacy)).canEdit).toBe(false);
    const pdf = await a.upload('Paper.pdf', 'x', 'application/pdf');
    const p = await openConfig(a, pdf);
    expect(p).toMatchObject({ canEdit: false, config: { documentType: 'pdf' } });
  });

  it('refuses other types, oversized files, files you cannot see, and trashed files', async () => {
    const a = await signup('a@example.com');
    const b = await signup('b@example.com');
    const txt = await a.upload('notes.txt', 'x', 'text/plain');
    expect((await a.req('GET', `/api/nodes/${txt}/office-config`)).status).toBe(400);
    const id = await a.upload('Report.docx', 'x');
    expect((await b.req('GET', `/api/nodes/${id}/office-config`)).status).toBe(404);
    cfg.maxBytes = 3;
    const big = await a.upload('Big.docx', 'way more than three bytes');
    expect((await a.req('GET', `/api/nodes/${big}/office-config`)).status).toBe(413);
    await a.req('DELETE', `/api/nodes/${id}`);
    expect((await a.req('GET', `/api/nodes/${id}/office-config`)).status).toBe(404);
  });
});

describe('public share links', () => {
  let n = 0;
  async function shared(opts: { password?: string; folder?: boolean } = {}) {
    const a = await signup('a@example.com');
    const folder = (await a.json('POST', `/api/nodes/${a.rootId}/folders`, { name: `Pub${++n}` })).node.id as string;
    const id = await a.upload('Report.docx', 'public v1', DOCX, folder);
    const target = opts.folder === false ? id : folder;
    const { token } = await a.json('POST', `/api/nodes/${target}/shares`, opts.password ? { password: opts.password } : {});
    const shareId = (await a.json('GET', `/api/nodes/${target}/shares`)).shares[0].id as string;
    return { a, id, folder, token: token as string, shareId };
  }
  const cfgFor = (token: string, id: string, pw?: string) =>
    app.request(`/api/s/${token}/nodes/${id}/office-config?lang=en`, { headers: pw ? { 'x-share-password': pw } : {} });

  it('advertises office support on the public providers endpoint (the login-free page needs it)', async () => {
    const res = await (await app.request('/api/auth/providers')).json();
    expect(res.features.office.edit).toContain('docx');
  });

  it('gives a link holder a signed, view-only configuration and lets Document Server read exactly that file', async () => {
    const { a, id, token } = await shared();
    const res = await cfgFor(token, id);
    expect(res.status).toBe(200);
    const r = await res.json();
    expect(r.canEdit).toBe(false);
    const { token: jwt, ...rest } = r.config;
    expect(verifyJwt(jwt, SECRET)).toEqual(rest);
    expect(rest).toMatchObject({ documentType: 'word', document: { key: `${id}.1-ro`, permissions: { edit: false } }, editorConfig: { mode: 'view', user: { id: 'public' } } });
    expect(rest.editorConfig.callbackUrl).toBeUndefined(); // nothing can ever be saved from a public link
    const url = new URL(rest.document.url);
    const file = await app.request(url.pathname + url.search);
    expect(file.status).toBe(200);
    expect(await file.text()).toBe('public v1');
    // a newer upload does not change what this session was opened on
    await a.upload('Report.docx', 'public v2!', DOCX, (await a.json('GET', `/api/nodes/${id}`)).node.parentId);
    expect(await (await app.request(url.pathname + url.search)).text()).toBe('public v1');
  });

  it('works for a link to a single file, and refuses files outside the shared folder', async () => {
    const one = await shared({ folder: false });
    expect((await cfgFor(one.token, one.id)).status).toBe(200);
    const { a, token } = await shared();
    const outside = await a.upload('Outside.docx', 'secret', DOCX); // in the root, not in the shared folder
    expect((await cfgFor(token, outside)).status).toBe(404);
    expect((await cfgFor('no-such-token', outside)).status).toBe(404);
  });

  it('enforces the link password, and rate-limits wrong guesses', async () => {
    const { id, token } = await shared({ password: 'letmein' });
    expect((await cfgFor(token, id)).status).toBe(401);
    expect((await cfgFor(token, id, 'wrong')).status).toBe(401);
    expect((await cfgFor(token, id, 'letmein')).status).toBe(200);
    ctx.limits.shareFailIp = new RateLimiter({ max: 2, windowMs: 60_000 });
    await cfgFor(token, id, 'bad1');
    await cfgFor(token, id, 'bad2');
    expect((await cfgFor(token, id, 'letmein')).status).toBe(429);
  });

  it('stops serving the file as soon as the link is revoked or expires, even to a session already open', async () => {
    const { a, id, token, shareId } = await shared();
    const url = new URL((await (await cfgFor(token, id)).json()).config.document.url);
    expect((await app.request(url.pathname + url.search)).status).toBe(200);
    await a.req('DELETE', `/api/shares/${shareId}`);
    expect((await app.request(url.pathname + url.search)).status).toBe(404);
    expect((await cfgFor(token, id)).status).toBe(404);

    const second = await shared();
    const u2 = new URL((await (await cfgFor(second.token, second.id)).json()).config.document.url);
    await run(ctx.db, 'UPDATE share_links SET expires_at = 1 WHERE id = ?', second.shareId);
    expect((await app.request(u2.pathname + u2.search)).status).toBe(404);
  });

  it('a public-link token cannot be used as a normal file token, nor vice versa', async () => {
    const { a, id, token } = await shared();
    const pub = new URL((await (await cfgFor(token, id)).json()).config.document.url).searchParams.get('t')!;
    const user = new URL((await openConfig(a, id)).config.document.url).searchParams.get('t')!;
    expect((await app.request(`/api/onlyoffice/callback?t=${pub}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(403);
    expect((await app.request(`/api/onlyoffice/file?t=${user}`)).status).toBe(200);
    expect((await app.request(`/api/onlyoffice/file?t=${pub}`)).status).toBe(200);
    // forged: claims a share id that does not exist
    const forged = signJwt({ k: 'sfile', s: 'nope', n: id, v: 1, u: 'public' }, SECRET);
    expect((await app.request(`/api/onlyoffice/file?t=${forged}`)).status).toBe(403);
  });
});

describe('file download for Document Server', () => {
  it('serves exactly the version the session was opened on, even after a newer one exists', async () => {
    const a = await signup('a@example.com');
    const id = await a.upload('Report.docx', 'version one');
    const url = (await openConfig(a, id)).config.document.url as string;
    await a.upload('Report.docx', 'version two!!');
    const res = await app.request(new URL(url).pathname + new URL(url).search);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('version one');
    expect(res.headers.get('content-type')).toBe(DOCX);
    expect(res.headers.get('cache-control')).toMatch(/no-store/);
  });

  it('rejects forged, expired, wrong-purpose and revoked links', async () => {
    const a = await signup('a@example.com');
    const id = await a.upload('Report.docx', 'x');
    const cfgd = await openConfig(a, id);
    const fileUrl = new URL(cfgd.config.document.url);
    const cbUrl = new URL(cfgd.config.editorConfig.callbackUrl);
    const get = (t: string) => app.request(`/api/onlyoffice/file?t=${t}`);
    expect((await get('nonsense')).status).toBe(403);
    expect((await get(signJwt({ k: 'file', n: id, v: 1, u: a.id }, SECRET))).status).toBe(403); // right shape, wrong key
    expect((await get(cbUrl.searchParams.get('t')!)).status).toBe(403); // a callback token is not a file token
    expect((await get(fileUrl.searchParams.get('t')!)).status).toBe(200);
    // access revoked: the owner disables... use another user with a grant that is then removed
    const b = await signup('b@example.com');
    await a.json('PUT', `/api/nodes/${id}/permissions`, { email: 'b@example.com', role: 'viewer' });
    const bUrl = new URL((await openConfig(b, id)).config.document.url);
    await a.req('DELETE', `/api/nodes/${id}/permissions/${b.id}`);
    expect((await app.request(bUrl.pathname + bUrl.search)).status).toBe(404);
  });
});

describe('save callback', () => {
  async function opened(email = 'a@example.com', content = 'v1 bytes') {
    const a = await signup(email);
    const id = await a.upload('Report.docx', content);
    const c = await openConfig(a, id);
    return { a, id, key: c.config.document.key as string, cbUrl: c.config.editorConfig.callbackUrl as string };
  }

  it('saves the edited file as one new version (JWT in body or in header), fetching from OUR Document Server address', async () => {
    const { a, id, key, cbUrl } = await opened();
    const res = await callbackFor(cbUrl, key).send();
    expect(await res.json()).toEqual({ error: 0 });
    expect(await a.text(id)).toBe('edited bytes');
    const versions = (await a.json('GET', `/api/nodes/${id}/versions`)).versions;
    expect(versions).toHaveLength(2);
    expect(versions[0]).toMatchObject({ version: 2, comment: 'Edited online (OnlyOffice)', mime: DOCX });
    // it asked 127.0.0.1 (our configured internal URL), with the path from the callback — not the host it was given
    expect(dsHits).toHaveLength(1);
    expect(dsHits[0]!.url).toBe('/cache/files/data/k_1/output.docx/output.docx?md5=abc&expires=9');
    expect(dsHits[0]!.host).toBe(new URL(dsBase).host);

    // header mode: Authorization: Bearer <jwt of {payload: body}>
    dsReply = { status: 200, body: 'second edit' };
    const next = await openConfig(a, id);
    const res2 = await callbackFor(next.config.editorConfig.callbackUrl, next.config.document.key, {}, 'header').send();
    expect(await res2.json()).toEqual({ error: 0 });
    expect(await a.text(id)).toBe('second edit');
  });

  it('acknowledges non-final statuses without saving', async () => {
    const { a, id, key, cbUrl } = await opened();
    for (const status of [1, 4, 6, 3, 7]) expect(await (await callbackFor(cbUrl, key, { status }).send()).json()).toEqual({ error: 0 });
    expect(dsHits).toHaveLength(0);
    expect(await a.text(id)).toBe('v1 bytes');
  });

  it('rejects callbacks without a valid Document Server JWT, or with a tampered body', async () => {
    const { a, id, key, cbUrl } = await opened();
    const path = new URL(cbUrl).pathname + new URL(cbUrl).search;
    const body = { key, status: 2, url: 'http://x/cache/files/a' };
    expect((await post(path, body)).status).toBe(403); // no JWT at all
    expect((await post(path, { ...body, token: signJwt(body, 'wrong-secret-wrong-secret-wrong-secret-') })).status).toBe(403);
    expect((await post(path, { ...body, token: 'nonsense' })).status).toBe(403);
    // signed as "status 1" then flipped to 2: only the SIGNED fields count, so this is refused
    const signed = signJwt({ key, status: 1, url: body.url }, SECRET);
    expect((await post(path, { ...body, token: signed })).status).toBe(200); // acknowledged as status 1 -> nothing happens
    expect(dsHits).toHaveLength(0);
    // valid DS JWT but our URL token is missing / for another file
    expect((await post(`/api/onlyoffice/callback?t=bad`, { ...body, token: signJwt(body, SECRET) })).status).toBe(403);
    const other = await a.upload('Other.docx', 'o');
    const otherCb = (await openConfig(a, other)).config.editorConfig.callbackUrl as string;
    const mismatch = callbackFor(otherCb, key); // key of file 1 with the token of file 2
    expect((await mismatch.send()).status).toBe(400);
    expect(await a.text(id)).toBe('v1 bytes');
  });

  it('never fetches an address chosen by the callback (SSRF): host is ignored, other paths refused', async () => {
    const { a, id, key, cbUrl } = await opened();
    const evilUrl = `${evilBase}/cache/files/data/k/output.docx?md5=1`;
    expect(await (await callbackFor(cbUrl, key, { url: evilUrl }).send()).json()).toEqual({ error: 0 });
    expect(evilHits).toHaveLength(0); // the attacker's server was never contacted
    expect(dsHits).toHaveLength(1);
    expect(await a.text(id)).toBe('edited bytes');

    dsHits.length = 0;
    const next = await openConfig(a, id);
    for (const url of [`${dsBase}/etc/passwd`, 'file:///etc/passwd', 'not a url', `${dsBase}/cache/../admin`]) {
      const r = await callbackFor(next.config.editorConfig.callbackUrl, next.config.document.key, { url }).send();
      expect(await r.json()).toEqual({ error: 1 });
    }
    expect(dsHits).toHaveLength(0);
    expect(evilHits).toHaveLength(0);
  });

  it('keeps a conflicting edit as a copy instead of overwriting a newer version; repeated callbacks add nothing', async () => {
    const { a, id, key, cbUrl } = await opened();
    await a.upload('Report.docx', 'someone else saved this'); // version 2 while the session (version 1) is open
    expect(await (await callbackFor(cbUrl, key).send()).json()).toEqual({ error: 0 });
    expect(await a.text(id)).toBe('someone else saved this'); // untouched
    const kids = (await a.json('GET', `/api/nodes/${a.rootId}/children`)).children as Array<{ id: string; name: string }>;
    const copy = kids.find((n) => /^Report \(conflict \d{4}-\d\d-\d\d \d\d\.\d\d\)\.docx$/.test(n.name));
    expect(copy).toBeTruthy();
    expect(await a.text(copy!.id)).toBe('edited bytes');
    // Document Server retries delivery: the same callback again must not create more files or versions
    expect(await (await callbackFor(cbUrl, key).send()).json()).toEqual({ error: 0 });
    const after = (await a.json('GET', `/api/nodes/${a.rootId}/children`)).children as unknown[];
    expect(after).toHaveLength(kids.length);

    // and a retry of a normal save is idempotent too
    const second = await opened('b@example.com');
    await callbackFor(second.cbUrl, second.key).send();
    await callbackFor(second.cbUrl, second.key).send();
    expect((await second.a.json('GET', `/api/nodes/${second.id}/versions`)).versions).toHaveLength(2);
    expect((await second.a.json('GET', `/api/nodes/${second.a.rootId}/children`)).children).toHaveLength(1);
  });

  it('answers error 1 (so Document Server keeps and retries) when the failure is on its side: size, errors, unreachable', async () => {
    const { a, id, key, cbUrl } = await opened();
    dsReply = { status: 200, body: Buffer.alloc(cfg.maxBytes + 1) };
    expect(await (await callbackFor(cbUrl, key).send()).json()).toEqual({ error: 1 });
    dsReply = { status: 500, body: 'boom' };
    expect(await (await callbackFor(cbUrl, key).send()).json()).toEqual({ error: 1 });
    cfg.internalUrl = 'http://127.0.0.1:1';
    expect(await (await callbackFor(cbUrl, key).send()).json()).toEqual({ error: 1 });
    expect(await a.text(id)).toBe('v1 bytes');
    expect((await a.json('GET', '/api/office/recovery')).entries).toEqual([]); // nothing was received, so nothing is held
  });

  it('takes custody of edits it cannot store (quota, rights removed, trashed) instead of dropping them', async () => {
    await signup('root@example.com'); // the first account is the administrator; the people below are ordinary users
    const { a, id, key, cbUrl } = await opened();
    // quota full
    dsReply = { status: 200, body: 'x'.repeat(100) };
    await run(ctx.db, 'UPDATE users SET quota_bytes = 50 WHERE id = ?', a.id);
    expect(await (await callbackFor(cbUrl, key).send()).json()).toEqual({ error: 0 }); // acknowledged: we hold it now
    expect(await a.text(id)).toBe('v1 bytes');
    await run(ctx.db, 'UPDATE users SET quota_bytes = NULL WHERE id = ?', a.id);
    // editor rights removed mid-session
    const b = await signup('b@example.com');
    await a.json('PUT', `/api/nodes/${id}/permissions`, { email: 'b@example.com', role: 'editor' });
    const bc = await openConfig(b, id);
    await a.req('DELETE', `/api/nodes/${id}/permissions/${b.id}`);
    expect(await (await callbackFor(bc.config.editorConfig.callbackUrl, bc.config.document.key).send()).json()).toEqual({ error: 0 });
    // trashed while editing
    const c = await signup('c@example.com');
    const cid = await c.upload('Gone.docx', 'g');
    const cc = await openConfig(c, cid);
    await c.req('DELETE', `/api/nodes/${cid}`);
    expect(await (await callbackFor(cc.config.editorConfig.callbackUrl, cc.config.document.key).send()).json()).toEqual({ error: 0 });

    const mine = (await a.json('GET', '/api/office/recovery')).entries as Array<{ name: string; reason: string }>;
    expect(mine.map((e) => e.reason).sort()).toEqual(['forbidden', 'quota_exceeded']); // a's own session + b's, a is the drive owner
    expect(mine.every((e) => e.name === 'Report.docx')).toBe(true);
    expect(((await c.json('GET', '/api/office/recovery')).entries as Array<{ reason: string }>).map((e) => e.reason)).toEqual(['not_found']);
  });
});

describe('recovery area', () => {
  async function held(email = 'a@example.com') {
    const a = await signup(email);
    const id = await a.upload('Report.docx', 'v1 bytes');
    const c = await openConfig(a, id);
    dsReply = { status: 200, body: 'held edit bytes' };
    await run(ctx.db, 'UPDATE users SET quota_bytes = 5 WHERE id = ?', a.id);
    await callbackFor(c.config.editorConfig.callbackUrl, c.config.document.key).send();
    await run(ctx.db, 'UPDATE users SET quota_bytes = NULL WHERE id = ?', a.id);
    const entry = ((await a.json('GET', '/api/office/recovery')).entries as Array<{ id: string }>)[0]!;
    return { a, id, entry };
  }

  it('is private: the editor, the drive owner and admins see an entry; nobody else does', async () => {
    const root = await signup('root@example.com'); // first account = admin
    const { a, id, entry } = await held();
    const guest = await signup('guest@example.com');
    const stranger = await signup('stranger@example.com');
    await a.json('PUT', `/api/nodes/${id}/permissions`, { email: 'guest@example.com', role: 'editor' });
    // guest holds a session of their own, then loses their rights -> owner (a) and admin (root) can see it
    const gc = await openConfig(guest, id);
    await a.req('DELETE', `/api/nodes/${id}/permissions/${guest.id}`);
    await run(ctx.db, 'UPDATE users SET quota_bytes = NULL');
    await callbackFor(gc.config.editorConfig.callbackUrl, gc.config.document.key).send();

    expect(((await guest.json('GET', '/api/office/recovery')).entries as unknown[]).length).toBe(1);
    expect(((await stranger.json('GET', '/api/office/recovery')).entries as unknown[]).length).toBe(0);
    expect(((await root.json('GET', '/api/office/recovery')).entries as unknown[]).length).toBe(2);
    for (const [m, p] of [['GET', `/api/office/recovery/${entry.id}/file`], ['POST', `/api/office/recovery/${entry.id}/retry`], ['DELETE', `/api/office/recovery/${entry.id}`]] as const) {
      expect((await stranger.req(m, p)).status, `${m} ${p}`).toBe(404);
    }
    expect((await app.request(`/api/office/recovery/${entry.id}/file`)).status).toBe(401);
  });

  it('lets you download the held bytes exactly', async () => {
    const { a, entry } = await held();
    const res = await a.req('GET', `/api/office/recovery/${entry.id}/file`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('held edit bytes');
    expect(res.headers.get('content-disposition')).toMatch(/Report\.docx/);
  });

  it('retries: still refused while the cause remains, saved (and removed from the list) once it is fixed', async () => {
    const { a, id, entry } = await held();
    await run(ctx.db, 'UPDATE users SET quota_bytes = 5 WHERE id = ?', a.id);
    const still = await a.req('POST', `/api/office/recovery/${entry.id}/retry`);
    expect(still.status).toBe(507);
    expect(((await a.json('GET', '/api/office/recovery')).entries as unknown[]).length).toBe(1);
    await run(ctx.db, 'UPDATE users SET quota_bytes = NULL WHERE id = ?', a.id);
    expect((await a.req('POST', `/api/office/recovery/${entry.id}/retry`)).status).toBe(204);
    expect(await a.text(id)).toBe('held edit bytes');
    expect((await a.json('GET', `/api/nodes/${id}/versions`)).versions[0].comment).toBe('Recovered edit (OnlyOffice)');
    expect((await a.json('GET', '/api/office/recovery')).entries).toEqual([]);
    expect(existsSync(recoveryFile(ctx, entry.id))).toBe(false);
  });

  it('retry keeps a newer version safe (conflict copy) and refuses while the file is in the trash', async () => {
    const { a, id, entry } = await held();
    await a.upload('Report.docx', 'newer upload meanwhile');
    await a.req('DELETE', `/api/nodes/${id}`);
    expect((await a.req('POST', `/api/office/recovery/${entry.id}/retry`)).status).toBe(404); // restore it first
    await a.req('POST', `/api/nodes/${id}/restore`);
    expect((await a.req('POST', `/api/office/recovery/${entry.id}/retry`)).status).toBe(204);
    expect(await a.text(id)).toBe('newer upload meanwhile'); // untouched
    const kids = (await a.json('GET', `/api/nodes/${a.rootId}/children`)).children as Array<{ id: string; name: string }>;
    const copy = kids.find((n) => /\(conflict /.test(n.name));
    expect(await a.text(copy!.id)).toBe('held edit bytes');
  });

  it('discards on request, expires by age, and refuses to grow past its size limit', async () => {
    const { a, entry } = await held();
    expect((await a.req('DELETE', `/api/office/recovery/${entry.id}`)).status).toBe(204);
    expect(existsSync(recoveryFile(ctx, entry.id))).toBe(false);
    expect((await a.json('GET', '/api/office/recovery')).entries).toEqual([]);

    const second = await held('b@example.com');
    await run(ctx.db, 'UPDATE office_recovery SET created_at = ?', Date.now() - 40 * 86_400_000);
    expect(await sweep(ctx, 30)).toBe(1);
    expect(existsSync(recoveryFile(ctx, second.entry.id))).toBe(false);

    cfg.recoveryMaxBytes = 10; // smaller than the next held edit
    const third = await signup('c@example.com');
    const tid = await third.upload('Big.docx', 'x');
    const tc = await openConfig(third, tid);
    dsReply = { status: 200, body: 'this edit is longer than ten bytes' };
    await run(ctx.db, 'UPDATE users SET quota_bytes = 1 WHERE id = ?', third.id);
    expect(await (await callbackFor(tc.config.editorConfig.callbackUrl, tc.config.document.key).send()).json()).toEqual({ error: 1 });
  });
});

describe('save callback (continued)', () => {
  async function opened(email = 'a@example.com', content = 'v1 bytes') {
    const a = await signup(email);
    const id = await a.upload('Report.docx', content);
    const c = await openConfig(a, id);
    return { a, id, key: c.config.document.key as string, cbUrl: c.config.editorConfig.callbackUrl as string };
  }

  it('credits the last editor from the session, and checks that they may still edit', async () => {
    const { a, id, key, cbUrl } = await opened();
    const b = await signup('b@example.com');
    await a.json('PUT', `/api/nodes/${id}/permissions`, { email: 'b@example.com', role: 'editor' });
    await callbackFor(cbUrl, key, { users: [a.id, b.id] }).send();
    expect((await a.json('GET', `/api/nodes/${id}/versions`)).versions[0].createdByName).toBe('b');
    // a "last editor" without rights falls back to the person who opened the session
    const c = await signup('c@example.com');
    const next = await openConfig(a, id);
    dsReply = { status: 200, body: 'again' };
    await callbackFor(next.config.editorConfig.callbackUrl, next.config.document.key, { users: [c.id] }).send();
    expect((await a.json('GET', `/api/nodes/${id}/versions`)).versions[0].createdByName).toBe('a');
  });

  it('throttles repeated bad tokens per client IP', async () => {
    await opened();
    ctx.limits.authFailIp = new RateLimiter({ max: 3, windowMs: 60_000 });
    for (let i = 0; i < 3; i++) expect((await post('/api/onlyoffice/callback?t=bad', { key: 'k.1', status: 2 })).status).toBe(403);
    expect((await post('/api/onlyoffice/callback?t=bad', { key: 'k.1', status: 2 })).status).toBe(429);
    expect((await app.request('/api/onlyoffice/file?t=bad')).status).toBe(429);
  });
});
