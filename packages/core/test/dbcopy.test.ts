import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { COPY_ORDER, all, copyDatabase, createApp, createContext, defaultConfig, loginExternal, one, openPglite, type Ctx, type Db } from '../src';

/** The migration path SQLite -> PostgreSQL, end to end: build a real installation, copy it, and use the copy. */
let dir: string;
let src: Ctx;
let dst: Db;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'fs-copy-'));
  src = await createContext(defaultConfig({ dataDir: dir })); // always SQLite
  dst = await openPglite(); // always PostgreSQL
});
afterEach(async () => {
  await src.db.close();
  await dst.close();
  rmSync(dir, { recursive: true, force: true });
});

const J = { 'content-type': 'application/json' };
async function client(app: ReturnType<typeof createApp>, email: string) {
  await app.request('/api/auth/register', { method: 'POST', headers: J, body: JSON.stringify({ email, name: email.split('@')[0], password: 'password123' }) });
  const { token, user } = await (await app.request('/api/auth/login', { method: 'POST', headers: J, body: JSON.stringify({ email, password: 'password123' }) })).json();
  const req = async (method: string, path: string, body?: unknown) =>
    app.request(path, { method, headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? J : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  return {
    user,
    req,
    json: async (m: string, p: string, b?: unknown) => (await req(m, p, b)).json() as Promise<any>,
    put: async (folder: string, name: string, body: string) =>
      (await (await app.request(`/api/nodes/${folder}/files?name=${name}`, { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'text/plain' }, body })).json()).node.id as string,
  };
}

async function populate() {
  const app = createApp(src);
  const root = await client(app, 'root@example.com'); // administrator
  const alice = await client(app, 'alice@example.com');
  const folder = (await root.json('POST', `/api/nodes/${root.user.rootId}/folders`, { name: 'Team' })).node;
  const sub = (await root.json('POST', `/api/nodes/${folder.id}/folders`, { name: 'Sub' })).node;
  const fileId = await root.put(sub.id, 'a.txt', 'version one');
  await root.put(sub.id, 'a.txt', 'version two!');
  const group = (await alice.json('POST', '/api/groups', { name: 'Staff' })).group;
  const inner = (await alice.json('POST', '/api/groups', { name: 'Interns' })).group;
  await alice.json('PUT', `/api/groups/${group.id}/members`, { email: 'root@example.com' });
  await alice.json('POST', `/api/groups/${group.id}/subgroups`, { groupId: inner.id });
  await root.json('PUT', `/api/nodes/${folder.id}/group-permissions`, { groupId: group.id, role: 'viewer' });
  const share = await root.json('POST', `/api/nodes/${folder.id}/shares`, { password: 'letmein' });
  await root.json('PATCH', `/api/admin/users/${alice.user.id}`, { quotaBytes: 12345 });
  await root.json('PATCH', `/api/admin/groups/${group.id}`, { quotaBytes: 999 });
  const ext = await loginExternal(src, { provider: 'ldap', subject: 'guid-1', email: 'dir@corp.example', name: 'Dir', emailVerified: true, policy: { autoProvision: true, linkByEmail: false } });
  return { root, alice, folder, sub, fileId, share, ext };
}

describe('SQLite -> PostgreSQL copy', () => {
  it('copies every table, and the copy behaves exactly like the original', async () => {
    const o = await populate();
    const result = await copyDatabase(src.db, dst);
    expect(result.tables.map((t) => t.table)).toEqual([...COPY_ORDER]);
    for (const { table, rows } of result.tables) {
      expect(Number((await one<{ n: number }>(dst, `SELECT COUNT(*) AS n FROM ${table}`))!.n), table).toBe(rows);
      expect(Number((await one<{ n: number }>(src.db, `SELECT COUNT(*) AS n FROM ${table}`))!.n), table).toBe(rows);
    }
    expect(result.total).toBeGreaterThan(20);

    // the same blob files + the copied database = a working installation on PostgreSQL
    const copy = await createContext(defaultConfig({ dataDir: dir }), { db: dst });
    const app = createApp(copy);
    const root = await client(app, 'root@example.com'); // same password still works
    expect(root.user.id).toBe(o.root.user.id);
    expect((await root.json('GET', '/api/me')).user.isAdmin).toBe(true);
    expect(await (await root.req('GET', `/api/nodes/${o.fileId}/content`)).text()).toBe('version two!');
    expect(await (await root.req('GET', `/api/nodes/${o.fileId}/content?version=1`)).text()).toBe('version one');
    expect((await root.json('GET', `/api/nodes/${o.fileId}/versions`)).versions).toHaveLength(2);
    expect((await root.json('GET', `/api/nodes/${o.sub.id}/children`)).children.map((c: { name: string }) => c.name)).toEqual(['a.txt']);

    // groups, nesting, grants, tiers, quotas, share links, identities, audit trail all arrived
    expect((await root.json('GET', '/api/shared-with-me')).items.map((n: { name: string }) => n.name)).toEqual([]); // root owns Team
    const users = (await root.json('GET', '/api/admin/users')).users as Array<{ email: string; quota: number; sources: string[] }>;
    expect(users.find((u) => u.email === 'alice@example.com')!.quota).toBe(12345);
    expect(users.find((u) => u.email === 'dir@corp.example')!.sources).toEqual(['ldap']);
    const groups = (await root.json('GET', '/api/admin/groups')).groups as Array<{ name: string; quotaBytes: number | null; subgroups: number; members: number }>;
    expect(groups.find((g) => g.name === 'Staff')).toMatchObject({ quotaBytes: 999, subgroups: 1 });
    expect((await root.json('GET', `/api/nodes/${o.folder.id}/permissions`)).groupGrants[0]).toMatchObject({ name: 'Staff', role: 'viewer' });
    const link = await app.request(`/api/s/${o.share.token}`, { headers: { 'x-share-password': 'letmein' } });
    expect(link.status).toBe(200);
    expect((await app.request(`/api/s/${o.share.token}`, { headers: { 'x-share-password': 'wrong' } })).status).toBe(401);
    expect((await root.json('GET', '/api/admin/audit')).entries.length).toBeGreaterThanOrEqual(2);
    // a returning directory user is recognised by identity, not duplicated
    const again = await loginExternal(copy, { provider: 'ldap', subject: 'guid-1', email: 'dir@corp.example', name: 'Dir', emailVerified: true, policy: { autoProvision: true, linkByEmail: false } });
    expect(again.user.id).toBe(o.ext.user.id);
    // and the copy is fully writable
    expect((await root.put(o.sub.id, 'b.txt', 'written after the move'))).toBeTruthy();
  });

  it('refuses a destination that already has data, and leaves a failed copy empty', async () => {
    await populate();
    await copyDatabase(src.db, dst);
    await expect(copyDatabase(src.db, dst)).rejects.toThrow(/not empty/);

    const fresh = await openPglite();
    // a row that cannot be copied (dangling foreign key) must abort the whole thing
    await src.db.exec('PRAGMA foreign_keys = OFF');
    await src.db.query("INSERT INTO sessions(token_hash,user_id,created_at,expires_at) VALUES ('h','no-such-user',1,2)");
    await expect(copyDatabase(src.db, fresh)).rejects.toThrow();
    expect((await one<{ n: number }>(fresh, 'SELECT COUNT(*) AS n FROM users'))!.n).toBe(0);
    expect((await all(fresh, 'SELECT * FROM sessions')).length).toBe(0);
    await fresh.close();
  });
});
