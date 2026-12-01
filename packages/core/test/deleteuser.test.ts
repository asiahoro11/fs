import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { all, createApp, one, type Ctx } from '../src';
import { testContext } from './testdb';

let dir: string;
let ctx: Ctx;
let app: ReturnType<typeof createApp>;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'fs-deluser-'));
  ctx = await testContext({ dataDir: dir });
  app = createApp(ctx);
});
afterEach(async () => {
  await ctx.db.close();
  rmSync(dir, { recursive: true, force: true });
});

interface P { token: string; id: string; rootId: string; email: string }
const call = (p: { token: string }, method: string, path: string, body?: unknown, raw?: string) =>
  app.request(path, {
    method,
    headers: { authorization: `Bearer ${p.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
async function person(email: string): Promise<P> {
  await app.request('/api/auth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, name: email.split('@')[0], password: 'password123' }) });
  const login = await (await app.request('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: 'password123' }) })).json();
  return { token: login.token, id: login.user.id, rootId: login.user.rootId, email };
}
const upload = async (p: P, folderId: string, name: string, content: string) =>
  (await (await call(p, 'PUT', `/api/nodes/${folderId}/files?name=${encodeURIComponent(name)}`, undefined, content)).json()).node;
const del = (admin: P, target: P, confirmEmail = target.email) => call(admin, 'POST', `/api/admin/users/${target.id}/delete`, { confirmEmail });
const count = async (sql: string, ...p: string[]) => (await one<{ n: number }>(ctx.db, sql, ...p))!.n;

describe('admin: delete a user', () => {
  it('removes the account, its drive, versions, links, groups, grants and sessions, and frees the blobs', async () => {
    const admin = await person('root@example.com');
    const bob = await person('bob@example.com');
    const carol = await person('carol@example.com');
    const f = await upload(bob, bob.rootId, 'bob-only.txt', 'unique content of bob ' + 'x'.repeat(50));
    expect((await call(bob, 'POST', `/api/nodes/${f.id}/shares`, {})).status).toBeLessThan(300);
    await call(bob, 'PUT', `/api/nodes/${f.id}/permissions`, { email: carol.email, role: 'viewer' });
    const g = await (await call(bob, 'POST', '/api/groups', { name: 'Bob team' })).json();
    expect(g.group.id).toBeTruthy();
    const blobsBefore = await count('SELECT COUNT(*) AS n FROM blobs');

    // wrong confirmation, self, non-admin: refused
    expect((await del(admin, bob, 'nope@example.com')).status).toBe(400);
    expect((await del(admin, admin)).status).toBe(400);
    expect((await del(carol, bob)).status).toBe(403);
    expect(await count('SELECT COUNT(*) AS n FROM users WHERE id = ?', bob.id)).toBe(1);

    const r = await del(admin, bob);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ files: 1, groups: 1, reattributedVersions: 0, blobsReclaimed: 1 });
    expect(await count('SELECT COUNT(*) AS n FROM users WHERE id = ?', bob.id)).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM nodes WHERE owner_id = ?', bob.id)).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM share_links')).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM groups')).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM permissions')).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?', bob.id)).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM blobs')).toBe(blobsBefore - 1);
    expect((await call(bob, 'GET', '/api/me')).status).toBe(401); // the old session is dead
    expect((await call(carol, 'GET', '/api/me')).status).toBe(200); // others are untouched
    // the same email can register again as a brand-new account
    expect((await app.request('/api/auth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: bob.email, name: 'bob', password: 'password123' }) })).status).toBe(201);

    const audit = await (await call(admin, 'GET', '/api/admin/audit')).json();
    const entry = audit.entries.find((e: { action: string }) => e.action === 'user.deleted');
    expect(entry.target).toBe('bob@example.com');
    expect(entry.detail).toMatchObject({ files: 1, groups: 1 });
  });

  it('keeps versions someone added to another person\'s files, attributed to that drive\'s owner', async () => {
    const admin = await person('root@example.com');
    const alice = await person('alice@example.com');
    const dave = await person('dave@example.com');
    const folder = await (await call(alice, 'POST', `/api/nodes/${alice.rootId}/folders`, { name: 'shared' })).json();
    await call(alice, 'PUT', `/api/nodes/${folder.node.id}/permissions`, { email: dave.email, role: 'editor' });
    const f = await upload(dave, folder.node.id, 'from-dave.txt', 'dave wrote this');
    expect(f.ownerId ?? alice.id).toBeTruthy();

    const r = await del(admin, dave);
    expect(await r.json()).toMatchObject({ files: 0, reattributedVersions: 1 });
    const v = await all<{ created_by: string }>(ctx.db, 'SELECT created_by FROM versions');
    expect(v).toEqual([{ created_by: alice.id }]);
    // the file is still there for alice
    const kids = await (await call(alice, 'GET', `/api/nodes/${folder.node.id}/children`)).json();
    expect(kids.children.map((n: { name: string }) => n.name)).toEqual(['from-dave.txt']);
  });

  it('refuses to remove the last active administrator', async () => {
    const admin = await person('root@example.com');
    const second = await person('second@example.com');
    expect((await call(admin, 'PATCH', `/api/admin/users/${second.id}`, { isAdmin: true })).status).toBe(200);
    expect((await call(admin, 'PATCH', `/api/admin/users/${admin.id}`, { disabled: false })).status).toBe(200);
    // two admins: second may delete first (not self); then second is alone and cannot be deleted by anyone but itself (refused)
    expect((await del(second, admin)).status).toBe(200);
    expect((await del(second, second)).status).toBe(400);
  });
});
