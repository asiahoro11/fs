import { existsSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RateLimiter, createApp, createContext, defaultConfig, files, loginExternal, type Ctx, type ExternalLogin } from '../src';

let dir: string;
let ctx: Ctx;
let app: ReturnType<typeof createApp>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fs-test-'));
  ctx = createContext(defaultConfig({ dataDir: dir }));
  app = createApp(ctx);
});
afterEach(() => {
  ctx.db.close();
  rmSync(dir, { recursive: true, force: true });
});

interface Client {
  token: string;
  rootId: string;
  req(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Response>;
  json(method: string, path: string, body?: unknown): Promise<any>;
  upload(folderId: string, name: string, content: string): Promise<Response>;
  text(path: string): Promise<string>;
}

async function signup(email: string): Promise<Client> {
  await app.request('/api/auth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, name: email.split('@')[0], password: 'password123' }),
  });
  const login = await (
    await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: 'password123' }),
    })
  ).json();
  const token: string = login.token;
  const req: Client['req'] = async (method, path, body, headers = {}) =>
    app.request(path, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  return {
    token,
    rootId: login.user.rootId,
    req,
    json: async (m, p, b) => (await req(m, p, b)).json(),
    upload: async (folderId, name, content) =>
      app.request(`/api/nodes/${folderId}/files?name=${encodeURIComponent(name)}`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'text/plain' },
        body: content,
      }),
    text: async (p) => (await req('GET', p)).text(),
  };
}

describe('external identities (SSO / directory)', () => {
  const base = (over: Partial<ExternalLogin> = {}): ExternalLogin => ({
    provider: 'ldap',
    subject: 'guid-1',
    email: 'Dir.User@Corp.Example',
    name: 'Dir User',
    emailVerified: true,
    policy: { autoProvision: true, linkByEmail: false },
    ...over,
  });
  const me = async (token: string) => (await app.request('/api/me', { headers: { authorization: `Bearer ${token}` } })).json();

  it('provisions a user on first login (never admin by being first), then reuses it', async () => {
    const a = await loginExternal(ctx, base());
    expect(a.user.email).toBe('dir.user@corp.example');
    expect(a.user.isAdmin).toBe(false);
    expect((await me(a.token)).user.id).toBe(a.user.id);
    const b = await loginExternal(ctx, base({ name: 'Renamed' }));
    expect(b.user.id).toBe(a.user.id);
    expect(b.user.name).toBe('Renamed');
    expect((ctx.db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n).toBe(1);
    expect(ctx.db.prepare('SELECT COUNT(*) AS n FROM nodes WHERE owner_id = ? AND parent_id IS NULL').get(a.user.id)).toEqual({ n: 1 });
  });

  it('matches by (provider, subject), so an email change at the provider does not create or hijack accounts', async () => {
    const a = await loginExternal(ctx, base());
    const b = await loginExternal(ctx, base({ email: 'new.address@corp.example' }));
    expect(b.user.id).toBe(a.user.id);
    expect(b.user.email).toBe('dir.user@corp.example'); // login key untouched
    const other = await loginExternal(ctx, base({ subject: 'guid-2', email: 'someone.else@corp.example' }));
    expect(other.user.id).not.toBe(a.user.id);
    const sameSubjectOtherProvider = await loginExternal(ctx, base({ provider: 'oidc', email: 'third@corp.example' }));
    expect(sameSubjectOtherProvider.user.id).not.toBe(a.user.id);
  });

  it('refuses to merge into an existing local account unless linking is on AND the email is verified', async () => {
    await signup('local@example.com');
    const attempt = (over: Partial<ExternalLogin>) => loginExternal(ctx, base({ email: 'local@example.com', ...over }));
    await expect(attempt({})).rejects.toMatchObject({ status: 409, code: 'account_exists' });
    await expect(attempt({ policy: { autoProvision: true, linkByEmail: true }, emailVerified: false })).rejects.toMatchObject({ code: 'account_exists' });
    const linked = await attempt({ policy: { autoProvision: true, linkByEmail: true } });
    expect(linked.user.email).toBe('local@example.com');
    // once linked, the identity is what matters
    expect((await attempt({ email: 'whatever@example.com' })).user.id).toBe(linked.user.id);
  });

  it('honours autoProvision=false, rejects missing/invalid email, and syncs admin only when told', async () => {
    await expect(loginExternal(ctx, base({ policy: { autoProvision: false, linkByEmail: false } }))).rejects.toMatchObject({ code: 'not_provisioned' });
    await expect(loginExternal(ctx, base({ email: '' }))).rejects.toMatchObject({ code: 'no_email' });
    await expect(loginExternal(ctx, base({ email: 'not-an-email' }))).rejects.toMatchObject({ code: 'no_email' });

    const u = await loginExternal(ctx, base({ isAdmin: true }));
    expect(u.user.isAdmin).toBe(true);
    expect((await loginExternal(ctx, base())).user.isAdmin).toBe(true); // undefined = leave alone
    expect((await loginExternal(ctx, base({ isAdmin: false }))).user.isAdmin).toBe(false); // mapping says no longer admin
  });

  it('gives sessions the requested lifetime; the password of a provisioned user is unusable', async () => {
    const s = await loginExternal(ctx, base({ sessionTtlMs: 5000 }));
    const row = ctx.db.prepare('SELECT created_at, expires_at FROM sessions').get() as { created_at: number; expires_at: number };
    expect(row.expires_at - row.created_at).toBe(5000);
    const res = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: s.user.email, password: '' }),
    });
    expect(res.status).toBe(401);
  });

  it('localLogin=false refuses password login and sign-up; /api/auth/providers describes the options', async () => {
    ctx.authProviders.push({ id: 'ldap', type: 'ldap', label: 'Corp directory' });
    expect(await (await app.request('/api/auth/providers')).json()).toEqual({
      local: true,
      registration: true,
      providers: [{ id: 'ldap', type: 'ldap', label: 'Corp directory' }],
    });
    ctx.config.localLogin = false;
    const post = (p: string) =>
      app.request(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'a@b.co', name: 'a', password: 'password123' }) });
    expect((await post('/api/auth/login')).status).toBe(403);
    const reg = await post('/api/auth/register');
    expect(reg.status).toBe(403);
    expect((await reg.json()).error.code).toBe('local_login_disabled');
    expect((await (await app.request('/api/auth/providers')).json()).registration).toBe(false);
  });
});

describe('groups', () => {
  async function setup() {
    const owner = await signup('gowner@example.com');
    const alice = await signup('alice@example.com');
    const bob = await signup('bob@example.com');
    const carol = await signup('carol@example.com');
    const folder = (await owner.json('POST', `/api/nodes/${owner.rootId}/folders`, { name: 'Team' })).node;
    const sub = (await owner.json('POST', `/api/nodes/${folder.id}/folders`, { name: 'Sub' })).node;
    await owner.upload(sub.id, 'doc.txt', 'shared text');
    const mgr = alice; // alice manages the group
    const group = (await mgr.json('POST', '/api/groups', { name: 'Designers' })).group;
    return { owner, alice, bob, carol, folder, sub, mgr, group };
  }

  it('members get the group role, inherited down the tree; non-members get nothing', async () => {
    const { owner, bob, carol, folder, sub, mgr, group } = await setup();
    await mgr.json('PUT', `/api/groups/${group.id}/members`, { email: 'bob@example.com' });
    // the drive owner can only share with a group they own or belong to
    expect((await owner.req('PUT', `/api/nodes/${folder.id}/group-permissions`, { groupId: group.id, role: 'viewer' })).status).toBe(404);
    await mgr.json('PUT', `/api/groups/${group.id}/members`, { email: 'gowner@example.com' });
    expect((await owner.req('PUT', `/api/nodes/${folder.id}/group-permissions`, { groupId: group.id, role: 'viewer' })).status).toBe(200);

    expect((await bob.req('GET', `/api/nodes/${sub.id}/children`)).status).toBe(200); // inherited
    expect((await carol.req('GET', `/api/nodes/${sub.id}/children`)).status).toBe(404);
    expect((await bob.upload(sub.id, 'x.txt', 'no')).status).toBe(403); // viewer
    const shared = (await bob.json('GET', '/api/shared-with-me')).items;
    expect(shared.map((n: { name: string }) => n.name)).toEqual(['Team']);
    expect((await owner.json('GET', '/api/shared-with-me')).items).toEqual([]); // own folder never listed
  });

  it('takes the highest of direct and group roles, and upgrades apply immediately', async () => {
    const { owner, bob, folder, sub, mgr, group } = await setup();
    await mgr.json('PUT', `/api/groups/${group.id}/members`, { email: 'bob@example.com' });
    await mgr.json('PUT', `/api/groups/${group.id}/members`, { email: 'gowner@example.com' });
    await owner.json('PUT', `/api/nodes/${folder.id}/group-permissions`, { groupId: group.id, role: 'viewer' });
    await owner.json('PUT', `/api/nodes/${folder.id}/permissions`, { email: 'bob@example.com', role: 'editor' });
    expect((await bob.upload(sub.id, 'y.txt', 'ok')).status).toBe(201); // direct editor beats group viewer
    await owner.req('DELETE', `/api/nodes/${folder.id}/permissions/${(await bob.json('GET', '/api/me')).user.id}`);
    expect((await bob.upload(sub.id, 'z.txt', 'no')).status).toBe(403); // back to group viewer
    await owner.json('PUT', `/api/nodes/${folder.id}/group-permissions`, { groupId: group.id, role: 'editor' });
    expect((await bob.upload(sub.id, 'z.txt', 'now')).status).toBe(201);
  });

  it('removing a member, leaving, or deleting the group ends access at once', async () => {
    const { owner, bob, carol, folder, sub, mgr, group } = await setup();
    const bobId = (await bob.json('GET', '/api/me')).user.id;
    for (const e of ['bob@example.com', 'carol@example.com', 'gowner@example.com']) {
      await mgr.json('PUT', `/api/groups/${group.id}/members`, { email: e });
    }
    await owner.json('PUT', `/api/nodes/${folder.id}/group-permissions`, { groupId: group.id, role: 'viewer' });
    expect((await bob.req('GET', `/api/nodes/${sub.id}/children`)).status).toBe(200);

    expect((await carol.req('DELETE', `/api/groups/${group.id}/members/${bobId}`)).status).toBe(403); // not the manager
    await mgr.req('DELETE', `/api/groups/${group.id}/members/${bobId}`);
    expect((await bob.req('GET', `/api/nodes/${sub.id}/children`)).status).toBe(404);

    const carolId = (await carol.json('GET', '/api/me')).user.id;
    expect((await carol.req('DELETE', `/api/groups/${group.id}/members/${carolId}`)).status).toBe(204); // leave
    expect((await carol.req('GET', `/api/nodes/${sub.id}/children`)).status).toBe(404);

    const alice = (await mgr.json('GET', '/api/me')).user;
    expect((await mgr.req('DELETE', `/api/groups/${group.id}/members/${alice.id}`)).status).toBe(400); // owner cannot leave
    await mgr.req('DELETE', `/api/groups/${group.id}`);
    expect((await owner.json('GET', `/api/nodes/${folder.id}/permissions`)).groupGrants).toEqual([]);
  });

  it('only the manager manages; non-members cannot see the group; names are unique per manager', async () => {
    const { bob, mgr, group } = await setup();
    expect((await bob.req('GET', `/api/groups/${group.id}`)).status).toBe(404);
    expect((await bob.req('PUT', `/api/groups/${group.id}/members`, { email: 'bob@example.com' })).status).toBe(404);
    await mgr.json('PUT', `/api/groups/${group.id}/members`, { email: 'bob@example.com' });
    expect((await bob.req('PUT', `/api/groups/${group.id}/members`, { email: 'bob@example.com' })).status).toBe(403);
    expect((await bob.req('DELETE', `/api/groups/${group.id}`)).status).toBe(403);
    expect((await mgr.req('POST', '/api/groups', { name: 'designers' })).status).toBe(409);
    expect((await bob.json('POST', '/api/groups', { name: 'Designers' })).group.isOwner).toBe(true); // another manager may reuse it
    expect((await bob.json('GET', '/api/groups')).groups.map((g: { name: string }) => g.name)).toEqual(['Designers', 'Designers']);
    expect((await mgr.req('PUT', `/api/groups/${group.id}/members`, { email: 'nobody@example.com' })).status).toBe(404);
    const detail = (await bob.json('GET', `/api/groups/${group.id}`)).group;
    expect(detail.members.map((m: { email: string }) => m.email)).toEqual(['alice@example.com', 'bob@example.com']);
  });

  it('a trashed folder hides group access like any other', async () => {
    const { owner, bob, folder, sub, mgr, group } = await setup();
    await mgr.json('PUT', `/api/groups/${group.id}/members`, { email: 'bob@example.com' });
    await mgr.json('PUT', `/api/groups/${group.id}/members`, { email: 'gowner@example.com' });
    await owner.json('PUT', `/api/nodes/${folder.id}/group-permissions`, { groupId: group.id, role: 'editor' });
    await owner.req('DELETE', `/api/nodes/${folder.id}`);
    expect((await bob.req('GET', `/api/nodes/${sub.id}/children`)).status).toBe(404);
    expect((await bob.json('GET', '/api/shared-with-me')).items).toEqual([]);
  });
});

describe('online editing (save with base version)', () => {
  const save = (c: Client, id: string, base: number | string, text: string) =>
    app.request(`/api/nodes/${id}/content?baseVersion=${base}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${c.token}`, 'content-type': 'application/octet-stream' },
      body: text,
    });

  it('saves a new version, keeps the type, and rejects a stale base with 409 (nothing overwritten)', async () => {
    const a = await signup('ed@example.com');
    const id = (await (await a.upload(a.rootId, 'n.md', 'one')).json()).node.id;

    const ok = await save(a, id, 1, 'two');
    expect(ok.status).toBe(201);
    const body = await ok.json();
    expect(body.node.version).toBe(2);
    expect(body.node.mime).toBe('text/plain'); // not the editor's request content-type
    expect(await a.text(`/api/nodes/${id}/content`)).toBe('two');

    const stale = await save(a, id, 1, 'conflicting');
    expect(stale.status).toBe(409);
    expect((await stale.json()).error.code).toBe('version_conflict');
    expect(await a.text(`/api/nodes/${id}/content`)).toBe('two');

    expect((await save(a, id, 2, 'two')).status).toBe(200); // identical content: no new version
    expect((await a.json('GET', `/api/nodes/${id}/versions`)).versions).toHaveLength(2);
    expect((await save(a, id, 'x', 'z')).status).toBe(400);
  });

  it('conflicts if the file was renamed or trashed meanwhile; viewers cannot save; shared editor can', async () => {
    const a = await signup('own@example.com');
    const b = await signup('guest@example.com');
    const id = (await (await a.upload(a.rootId, 's.txt', 'v1')).json()).node.id;

    await a.json('PUT', `/api/nodes/${id}/permissions`, { email: 'guest@example.com', role: 'viewer' });
    expect((await save(b, id, 1, 'nope')).status).toBe(403);
    // share the FILE ALONE (not its folder) as editor: saving must be authorised by that grant
    await a.json('PUT', `/api/nodes/${id}/permissions`, { email: 'guest@example.com', role: 'editor' });
    expect((await save(b, id, 1, 'by guest')).status).toBe(201);
    expect(await a.text(`/api/nodes/${id}/content`)).toBe('by guest');

    await a.req('PATCH', `/api/nodes/${id}`, { name: 'renamed.txt' });
    expect((await save(a, id, 2, 'after rename')).status).toBe(201); // a rename keeps the node, so saving still works
    await a.req('DELETE', `/api/nodes/${id}`);
    expect((await save(a, id, 3, 'after trash')).status).toBeGreaterThanOrEqual(400);
  });

  it('respects the storage quota', async () => {
    const admin = await signup('adm@example.com');
    const a = await signup('qe@example.com');
    const me = (await a.json('GET', '/api/me')).user;
    const id = (await (await a.upload(a.rootId, 'q.txt', 'x'.repeat(10))).json()).node.id;
    await admin.json('PUT', `/api/admin/users/${me.id}/quota`, { quotaBytes: 15 });
    expect((await save(a, id, 1, 'y'.repeat(10))).status).toBe(507);
    expect((await save(a, id, 1, 'y'.repeat(4))).status).toBe(201);
  });
});

describe('storage quota', () => {
  it('rejects uploads over quota, dedups identical content, counts history and trash', async () => {
    const admin = await signup('admin@example.com'); // first account = admin
    const a = await signup('q@example.com');
    const me = (await a.json('GET', '/api/me')).user;
    await admin.json('PUT', `/api/admin/users/${me.id}/quota`, { quotaBytes: 20 });

    expect((await a.upload(a.rootId, 'a.txt', '0123456789')).status).toBe(201); // 10 / 20
    expect((await a.upload(a.rootId, 'copy.txt', '0123456789')).status).toBe(201); // same blob: free
    expect((await a.json('GET', '/api/me')).storage).toEqual({ used: 10, quota: 20 });

    expect((await a.upload(a.rootId, 'b.txt', 'abcdefghij')).status).toBe(201); // 20 / 20
    const over = await a.upload(a.rootId, 'c.txt', 'x');
    expect(over.status).toBe(507);
    expect((await over.json()).error.code).toBe('quota_exceeded');

    // old versions still count until pruned/purged; trashing frees nothing
    const nodes = (await a.json('GET', `/api/nodes/${a.rootId}/children`)).children;
    const b = nodes.find((n: { name: string }) => n.name === 'b.txt');
    await a.req('DELETE', `/api/nodes/${b.id}`);
    expect((await a.upload(a.rootId, 'c.txt', 'x')).status).toBe(507);
    await a.req('DELETE', `/api/nodes/${b.id}/purge`);
    expect((await a.upload(a.rootId, 'c.txt', 'x')).status).toBe(201);
  });

  it('is unlimited by default, admin-only to change, and tus rejects an oversize file up front', async () => {
    const admin = await signup('admin2@example.com');
    const a = await signup('q2@example.com');
    const id = (await a.json('GET', '/api/me')).user.id;
    expect((await a.req('PUT', `/api/admin/users/${id}/quota`, { quotaBytes: 5 })).status).toBe(403);
    expect((await a.upload(a.rootId, 'big.txt', 'x'.repeat(1000))).status).toBe(201);

    await admin.json('PUT', `/api/admin/users/${id}/quota`, { quotaBytes: 1500 });
    const tus = await a.req('POST', '/api/uploads', undefined, {
      'tus-resumable': '1.0.0',
      'upload-length': '900',
      'upload-metadata': `filename ${Buffer.from('t.bin').toString('base64')},parent ${Buffer.from(a.rootId).toString('base64')}`,
    });
    expect(tus.status).toBe(507);

    await admin.json('PUT', `/api/admin/users/${id}/quota`, { quotaBytes: null }); // back to the default (unlimited)
    expect((await a.upload(a.rootId, 'big2.txt', 'y'.repeat(5000))).status).toBe(201);
  });
});

describe('rate limiting', () => {
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    app.request(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

  it('limiter: counts per key, resets after the window, 0 disables', () => {
    const l = new RateLimiter({ max: 2, windowMs: 1000 });
    l.consume('a', 0);
    l.consume('a', 10);
    expect(() => l.consume('a', 20)).toThrow(/Too many/);
    l.consume('b', 20); // other keys unaffected
    l.consume('a', 1500); // window over
    const off = new RateLimiter({ max: 0, windowMs: 1000 });
    for (let i = 0; i < 50; i++) off.consume('x');
  });

  it('throttles failed logins from one IP across different emails, with Retry-After', async () => {
    await signup('victim@example.com');
    ctx.limits.loginFailIp = new RateLimiter({ max: 3, windowMs: 60_000 });
    for (let i = 0; i < 3; i++) {
      expect((await post('/api/auth/login', { email: `nobody${i}@example.com`, password: 'wrongwrong' })).status).toBe(401);
    }
    const blocked = await post('/api/auth/login', { email: 'victim@example.com', password: 'password123' });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await blocked.json()).error.code).toBe('too_many_attempts');
  });

  it('trustProxy: keys on the last X-Forwarded-For entry, ignores client-supplied ones', async () => {
    ctx.config.trustProxy = true;
    ctx.limits.loginFailIp = new RateLimiter({ max: 2, windowMs: 60_000 });
    const bad = (xff: string) => post('/api/auth/login', { email: 'x@example.com', password: 'wrongwrong' }, { 'x-forwarded-for': xff });
    await bad('1.1.1.1, 9.9.9.9');
    await bad('2.2.2.2, 9.9.9.9'); // spoofed first entry changes nothing
    expect((await bad('3.3.3.3, 9.9.9.9')).status).toBe(429);
    expect((await bad('3.3.3.3, 8.8.8.8')).status).toBe(401); // a different real client
  });

  it('limits registrations per IP', async () => {
    ctx.limits.registerIp = new RateLimiter({ max: 2, windowMs: 60_000 });
    const reg = (n: number) => post('/api/auth/register', { email: `r${n}@example.com`, name: 'r', password: 'password123' });
    expect((await reg(1)).status).toBe(201);
    expect((await reg(2)).status).toBe(201);
    expect((await reg(3)).status).toBe(429);
  });

  it('limits wrong share-link passwords, but a correct one still works below the limit', async () => {
    const a = await signup('sharer@example.com');
    const id = (await (await a.upload(a.rootId, 's.txt', 'secret')).json()).node.id;
    const { token } = await a.json('POST', `/api/nodes/${id}/shares`, { password: 'letmein' });
    ctx.limits.shareFailIp = new RateLimiter({ max: 3, windowMs: 60_000 });
    const open = (pw: string) => app.request(`/api/s/${token}`, { headers: { 'x-share-password': pw } });
    expect((await open('nope1')).status).toBe(401);
    expect((await open('nope2')).status).toBe(401);
    expect((await open('letmein')).status).toBe(200);
    expect((await open('nope3')).status).toBe(401);
    expect((await open('letmein')).status).toBe(429); // budget spent: even the right password waits
  });

  it('limits repeated invalid bearer tokens', async () => {
    ctx.limits.authFailIp = new RateLimiter({ max: 3, windowMs: 60_000 });
    const me = () => app.request('/api/me', { headers: { authorization: 'Bearer nope' } });
    for (let i = 0; i < 3; i++) expect((await me()).status).toBe(401);
    expect((await me()).status).toBe(429);
  });
});

describe('version retention', () => {
  const versionNos = async (a: Client, id: string) =>
    (await a.json('GET', `/api/nodes/${id}/versions`)).versions.map((v: { version: number }) => v.version);

  it('keeps the newest N versions and always the current one', async () => {
    ctx.config.versionKeepLast = 2;
    const a = await signup('keep@example.com');
    let id = '';
    for (let i = 1; i <= 5; i++) id = (await (await a.upload(a.rootId, 'k.txt', `v${i}`)).json()).node.id;
    expect((await versionNos(a, id)).sort()).toEqual([4, 5]);
    expect(await a.text(`/api/nodes/${id}/content`)).toBe('v5');
    expect((await a.req('GET', `/api/nodes/${id}/content?version=1`)).status).toBe(404);
  });

  it('keeps versions younger than the age limit; an old non-current one goes', async () => {
    const a = await signup('age@example.com');
    const id = (await (await a.upload(a.rootId, 'a.txt', 'one')).json()).node.id;
    await a.upload(a.rootId, 'a.txt', 'two');
    ctx.db.prepare('UPDATE versions SET created_at = ? WHERE node_id = ? AND version_no = 1').run(Date.now() - 10 * 86400_000, id);
    ctx.config.versionKeepMs = 7 * 86400_000;
    await a.upload(a.rootId, 'a.txt', 'three');
    expect((await versionNos(a, id)).sort()).toEqual([2, 3]);
  });

  it('is off by default, and pruneAllVersions applies a new policy to old history', async () => {
    const a = await signup('all@example.com');
    let id = '';
    for (let i = 1; i <= 4; i++) id = (await (await a.upload(a.rootId, 'o.txt', `v${i}`)).json()).node.id;
    expect(await versionNos(a, id)).toHaveLength(4);
    expect(files.pruneAllVersions(ctx)).toBe(0);
    ctx.config.versionKeepLast = 1;
    expect(files.pruneAllVersions(ctx)).toBe(3);
    expect(await versionNos(a, id)).toEqual([4]);
    expect(await files.gcBlobs(ctx, { graceMs: 0 })).toBe(3); // blobs of pruned versions are reclaimed
  });
});

describe('range downloads', () => {
  it('serves 206 / 416 and honours If-Range', async () => {
    const a = await signup('r@example.com');
    const id = (await (await a.upload(a.rootId, 'r.txt', '0123456789')).json()).node.id;
    const get = (range?: string, extra: Record<string, string> = {}) =>
      a.req('GET', `/api/nodes/${id}/content`, undefined, { ...(range ? { range } : {}), ...extra });

    const full = await get();
    expect(full.status).toBe(200);
    expect(full.headers.get('accept-ranges')).toBe('bytes');
    const etag = full.headers.get('etag')!;

    const mid = await get('bytes=2-5');
    expect(mid.status).toBe(206);
    expect(mid.headers.get('content-range')).toBe('bytes 2-5/10');
    expect(mid.headers.get('content-length')).toBe('4');
    expect(await mid.text()).toBe('2345');

    expect(await (await get('bytes=7-')).text()).toBe('789');
    expect(await (await get('bytes=-3')).text()).toBe('789');
    expect(await (await get('bytes=5-999')).text()).toBe('56789');

    const bad = await get('bytes=10-');
    expect(bad.status).toBe(416);
    expect(bad.headers.get('content-range')).toBe('bytes */10');

    expect((await get('bytes=0-1,3-4')).status).toBe(200); // multi-range: fall back to the whole file
    expect((await get('bytes=5-2')).status).toBe(200); // invalid: ignored
    expect(await (await get('bytes=2-3', { 'if-range': etag })).text()).toBe('23');
    expect((await get('bytes=2-3', { 'if-range': '"other"' })).status).toBe(200);
  });
});

describe('auth', () => {
  it('requires authentication', async () => {
    expect((await app.request('/api/me')).status).toBe(401);
    expect((await app.request('/api/me', { headers: { authorization: 'Bearer nope' } })).status).toBe(401);
  });

  it('first user is admin; duplicate email rejected', async () => {
    const a = await signup('a@x.com');
    expect((await a.json('GET', '/api/me')).user.isAdmin).toBe(true);
    const dup = await app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'A@x.com', name: 'dup', password: 'password123' }),
    });
    expect(dup.status).toBe(409);
  });

  it('rejects wrong password', async () => {
    await signup('a@x.com');
    const res = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'a@x.com', password: 'wrongwrong' }),
    });
    expect(res.status).toBe(401);
  });
});

describe('versions & rollback', () => {
  it('keeps history, serves old versions, rolls back by appending', async () => {
    const a = await signup('a@x.com');
    const r1 = await (await a.upload(a.rootId, 'note.txt', 'v1 content')).json();
    expect(r1.node.version).toBe(1);
    await a.upload(a.rootId, 'note.txt', 'v2 content');
    const id = r1.node.id;

    expect(await a.text(`/api/nodes/${id}/content`)).toBe('v2 content');
    expect(await a.text(`/api/nodes/${id}/content?version=1`)).toBe('v1 content');

    const rb = await a.json('POST', `/api/nodes/${id}/rollback`, { version: 1 });
    expect(rb.node.version).toBe(3);
    expect(await a.text(`/api/nodes/${id}/content`)).toBe('v1 content');

    const { versions } = await a.json('GET', `/api/nodes/${id}/versions`);
    expect(versions.map((v: any) => v.version)).toEqual([3, 2, 1]);
    expect(versions[0].restoredFrom).toBe(1);
    expect(versions[0].current).toBe(true);
    // v1 and v3 share one blob (dedup)
    expect(versions[0].hash).toBe(versions[2].hash);

    // Rolling back to the current version is rejected; history can itself be rolled back.
    expect((await a.req('POST', `/api/nodes/${id}/rollback`, { version: 3 })).status).toBe(409);
    await a.json('POST', `/api/nodes/${id}/rollback`, { version: 2 });
    expect(await a.text(`/api/nodes/${id}/content`)).toBe('v2 content');
  });

  it('uploading identical content does not create a new version', async () => {
    const a = await signup('a@x.com');
    await a.upload(a.rootId, 'f.txt', 'same');
    const res = await a.upload(a.rootId, 'f.txt', 'same');
    expect(res.status).toBe(200);
    expect((await res.json()).unchanged).toBe(true);
    const list = await a.json('GET', `/api/nodes/${a.rootId}/children`);
    expect(list.children[0].version).toBe(1);
  });

  it('dedups identical content across files', async () => {
    const a = await signup('a@x.com');
    await a.upload(a.rootId, 'one.txt', 'dup');
    await a.upload(a.rootId, 'two.txt', 'dup');
    const n = ctx.db.prepare('SELECT COUNT(*) AS n FROM blobs').get() as { n: number };
    expect(n.n).toBe(1);
  });

  it('enforces max upload size', async () => {
    ctx.config.maxUploadBytes = 5;
    const a = await signup('a@x.com');
    expect((await a.upload(a.rootId, 'big.txt', '123456789')).status).toBe(413);
    expect((await a.json('GET', `/api/nodes/${a.rootId}/children`)).children).toHaveLength(0);
  });
});

describe('names', () => {
  it.each(['..', '.', 'a/b', 'a\\b', '', 'x\0y'])('rejects %j', async (name) => {
    const a = await signup('a@x.com');
    const res = await a.req('POST', `/api/nodes/${a.rootId}/folders`, { name });
    expect(res.status).toBe(400);
  });

  it('rejects duplicates and cyclic moves', async () => {
    const a = await signup('a@x.com');
    const f1 = (await a.json('POST', `/api/nodes/${a.rootId}/folders`, { name: 'A' })).node;
    expect((await a.req('POST', `/api/nodes/${a.rootId}/folders`, { name: 'A' })).status).toBe(409);
    const f2 = (await a.json('POST', `/api/nodes/${f1.id}/folders`, { name: 'B' })).node;
    expect((await a.req('PATCH', `/api/nodes/${f1.id}`, { parentId: f2.id })).status).toBe(400);
    expect((await a.req('PATCH', `/api/nodes/${a.rootId}`, { name: 'x' })).status).toBe(400);
  });
});

describe('permissions', () => {
  it('hides, grants, inherits and revokes', async () => {
    const a = await signup('a@x.com');
    const b = await signup('b@x.com');
    const folder = (await a.json('POST', `/api/nodes/${a.rootId}/folders`, { name: 'Shared' })).node;
    const file = (await (await a.upload(folder.id, 'doc.txt', 'hello')).json()).node;

    // no access: indistinguishable from nonexistent
    expect((await b.req('GET', `/api/nodes/${file.id}`)).status).toBe(404);

    // viewer: can read (inherited), cannot write
    await a.json('PUT', `/api/nodes/${folder.id}/permissions`, { email: 'b@x.com', role: 'viewer' });
    expect(await b.text(`/api/nodes/${file.id}/content`)).toBe('hello');
    expect((await b.upload(folder.id, 'x.txt', 'nope')).status).toBe(403);
    expect((await b.req('POST', `/api/nodes/${file.id}/rollback`, { version: 1 })).status).toBe(403);
    expect((await b.json('GET', '/api/shared-with-me')).items.map((i: any) => i.name)).toEqual(['Shared']);

    // editor: can write, still cannot manage permissions or shares
    await a.json('PUT', `/api/nodes/${folder.id}/permissions`, { email: 'b@x.com', role: 'editor' });
    expect((await b.upload(folder.id, 'x.txt', 'ok')).status).toBe(201);
    expect((await b.req('GET', `/api/nodes/${folder.id}/permissions`)).status).toBe(403);
    expect((await b.req('POST', `/api/nodes/${folder.id}/shares`, {})).status).toBe(403);
    // files created by an editor still belong to the drive owner
    const list = await a.json('GET', `/api/nodes/${folder.id}/children`);
    expect(list.children.map((c: any) => c.name).sort()).toEqual(['doc.txt', 'x.txt']);

    // revoke
    const grants = (await a.json('GET', `/api/nodes/${folder.id}/permissions`)).grants;
    await a.req('DELETE', `/api/nodes/${folder.id}/permissions/${grants[0].userId}`);
    expect((await b.req('GET', `/api/nodes/${file.id}`)).status).toBe(404);
  });

  it('cannot move across drives', async () => {
    const a = await signup('a@x.com');
    const b = await signup('b@x.com');
    const folder = (await a.json('POST', `/api/nodes/${a.rootId}/folders`, { name: 'S' })).node;
    await a.json('PUT', `/api/nodes/${folder.id}/permissions`, { email: 'b@x.com', role: 'editor' });
    const mine = (await b.json('POST', `/api/nodes/${b.rootId}/folders`, { name: 'Mine' })).node;
    expect((await b.req('PATCH', `/api/nodes/${mine.id}`, { parentId: folder.id })).status).toBe(400);
  });
});

describe('share links', () => {
  it('serves files publicly with password, expiry and revocation', async () => {
    const a = await signup('a@x.com');
    const file = (await (await a.upload(a.rootId, 'pub.txt', 'public data')).json()).node;

    const { share, token } = await a.json('POST', `/api/nodes/${file.id}/shares`, { password: 'secret' });
    const url = `/api/s/${token}/nodes/${file.id}/content`;

    expect((await app.request(url)).status).toBe(401);
    expect((await app.request(url, { headers: { 'x-share-password': 'bad' } })).status).toBe(401);
    const ok = await app.request(url, { headers: { 'x-share-password': 'secret' } });
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe('public data');
    expect(ok.headers.get('content-disposition')).toContain('attachment');
    expect(ok.headers.get('x-content-type-options')).toBe('nosniff');

    expect((await app.request(`/api/s/not-a-token/nodes/${file.id}/content`)).status).toBe(404);

    await a.req('DELETE', `/api/shares/${share.id}`);
    expect((await app.request(url, { headers: { 'x-share-password': 'secret' } })).status).toBe(404);
  });

  it('folder shares only reach their own descendants', async () => {
    const a = await signup('a@x.com');
    const shared = (await a.json('POST', `/api/nodes/${a.rootId}/folders`, { name: 'Pub' })).node;
    const inside = (await (await a.upload(shared.id, 'in.txt', 'inside')).json()).node;
    const outside = (await (await a.upload(a.rootId, 'out.txt', 'outside')).json()).node;
    const { token } = await a.json('POST', `/api/nodes/${shared.id}/shares`, {});

    expect((await app.request(`/api/s/${token}/nodes/${inside.id}/content`)).status).toBe(200);
    expect((await app.request(`/api/s/${token}/nodes/${outside.id}/content`)).status).toBe(404);
    expect((await app.request(`/api/s/${token}/nodes/${a.rootId}/children`)).status).toBe(404);
    const info = await (await app.request(`/api/s/${token}`)).json();
    expect(info.children.map((c: any) => c.name)).toEqual(['in.txt']);
  });

  it('expired links stop working', async () => {
    const a = await signup('a@x.com');
    const file = (await (await a.upload(a.rootId, 'e.txt', 'x')).json()).node;
    const { token, share } = await a.json('POST', `/api/nodes/${file.id}/shares`, { expiresAt: Date.now() + 60_000 });
    ctx.db.prepare('UPDATE share_links SET expires_at = ? WHERE id = ?').run(Date.now() - 1, share.id);
    expect((await app.request(`/api/s/${token}`)).status).toBe(404);
  });
});

describe('trash & gc', () => {
  it('trash hides descendants, restore brings them back, purge + gc frees blobs', async () => {
    const a = await signup('a@x.com');
    const folder = (await a.json('POST', `/api/nodes/${a.rootId}/folders`, { name: 'F' })).node;
    const file = (await (await a.upload(folder.id, 'x.txt', 'to be deleted')).json()).node;
    const hash = (await a.json('GET', `/api/nodes/${file.id}/versions`)).versions[0].hash as string;
    const blobPath = join(dir, 'blobs', hash.slice(0, 2), hash.slice(2));
    expect(existsSync(blobPath)).toBe(true);

    await a.req('DELETE', `/api/nodes/${folder.id}`);
    expect((await a.req('GET', `/api/nodes/${file.id}`)).status).toBe(404); // hidden via trashed ancestor
    expect((await a.json('GET', '/api/trash')).items.map((i: any) => i.name)).toEqual(['F']);

    await a.json('POST', `/api/nodes/${folder.id}/restore`);
    expect(await a.text(`/api/nodes/${file.id}/content`)).toBe('to be deleted');

    // purge requires trashing first
    expect((await a.req('DELETE', `/api/nodes/${folder.id}/purge`)).status).toBe(400);
    await a.req('DELETE', `/api/nodes/${folder.id}`);
    expect((await a.req('DELETE', `/api/nodes/${folder.id}/purge`)).status).toBe(204);

    expect(await files.gcBlobs(ctx, { graceMs: 0 })).toBe(1);
    expect(existsSync(blobPath)).toBe(false);
  });

  it('gc keeps blobs still referenced by another file', async () => {
    const a = await signup('a@x.com');
    const f1 = (await (await a.upload(a.rootId, '1.txt', 'shared bytes')).json()).node;
    await a.upload(a.rootId, '2.txt', 'shared bytes');
    await a.req('DELETE', `/api/nodes/${f1.id}`);
    await a.req('DELETE', `/api/nodes/${f1.id}/purge`);
    expect(await files.gcBlobs(ctx, { graceMs: 0 })).toBe(0);
  });
});

describe('browser support endpoints', () => {
  it('breadcrumb does not reveal ancestors the user cannot access', async () => {
    const a = await signup('a@x.com');
    const b = await signup('b@x.com');
    const secret = (await a.json('POST', `/api/nodes/${a.rootId}/folders`, { name: 'Secret HR' })).node;
    const shared = (await a.json('POST', `/api/nodes/${secret.id}/folders`, { name: 'Public bit' })).node;
    await a.json('PUT', `/api/nodes/${shared.id}/permissions`, { email: 'b@x.com', role: 'viewer' });
    const bp = (await b.json('GET', `/api/nodes/${shared.id}/path`)).path;
    expect(bp.map((p: any) => p.name)).toEqual(['Public bit']);
    const ap = (await a.json('GET', `/api/nodes/${shared.id}/path`)).path;
    expect(ap.map((p: any) => p.name)).toEqual(['', 'Secret HR', 'Public bit']);
  });

  it('download links stream natively, expire, and respect version', async () => {
    const a = await signup('a@x.com');
    const f = (await (await a.upload(a.rootId, 'd.txt', 'one')).json()).node;
    await a.upload(a.rootId, 'd.txt', 'two');
    const { url } = await a.json('POST', `/api/nodes/${f.id}/download-link?version=1`);
    const res = await app.request(url); // no Authorization header
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('one');
    expect(res.headers.get('content-disposition')).toContain('attachment');
    expect((await app.request('/api/dl/bogus')).status).toBe(404);
    const b = await signup('b@x.com');
    expect((await b.req('POST', `/api/nodes/${f.id}/download-link`)).status).toBe(404);
    const realNow = Date.now;
    Date.now = () => realNow() + 61_000;
    try {
      expect((await app.request(url)).status).toBe(404);
    } finally {
      Date.now = realNow;
    }
  });

  it('version list includes uploader name', async () => {
    const a = await signup('a@x.com');
    const f = (await (await a.upload(a.rootId, 'n.txt', 'x')).json()).node;
    const v = (await a.json('GET', `/api/nodes/${f.id}/versions`)).versions[0];
    expect(v.createdByName).toBe('a');
  });
});
