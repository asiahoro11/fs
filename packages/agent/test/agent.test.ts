import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { auth, createApp, createContext, defaultConfig, disabledRateLimits, files, openPglite, run, type Ctx, type User } from '@fs/core';
import { agentPlugin } from '../src/agent/plugin';
import { initAgentSchema } from '../src/agent/schema';
import { createGrant, listAudit, revokeGrant, type Level } from '../src/agent/grants';
import { createAgentTools } from '../src/agent/tools';

let dir: string;
let ctx: Ctx;
let app: ReturnType<typeof createApp>;
const tools = () => createAgentTools(ctx, { maxReadBytes: 100 });

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'fs-pro-'));
  // FS_TEST_DB=pglite runs the same tests on PostgreSQL (in-process), because the agent's tables are Pro's own.
  ctx = await createContext(defaultConfig({ dataDir: dir, rateLimits: disabledRateLimits() }), process.env.FS_TEST_DB === 'pglite' ? { db: await openPglite() } : {});
  await initAgentSchema(ctx);
  app = createApp(ctx, [agentPlugin()]);
});
afterEach(async () => {
  await ctx.db.close();
  rmSync(dir, { recursive: true, force: true });
});

interface P { token: string; user: User }
async function person(email: string): Promise<P> {
  const json = { 'content-type': 'application/json' };
  await app.request('/api/auth/register', { method: 'POST', headers: json, body: JSON.stringify({ email, name: email.split('@')[0], password: 'password123' }) });
  const login = await (await app.request('/api/auth/login', { method: 'POST', headers: json, body: JSON.stringify({ email, password: 'password123' }) })).json();
  return { token: login.token, user: (await auth.userById(ctx, login.user.id))! };
}
const call = (p: P, method: string, path: string, body?: unknown) =>
  app.request(path, { method, headers: { authorization: `Bearer ${p.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
const folder = async (p: P, parentId: string, name: string) => (await files.createFolder(ctx, p.user, parentId, name)).id;
const put = async (p: P, parentId: string, name: string, text: string, mime = 'text/plain') => {
  const { Readable } = await import('node:stream');
  return (await files.uploadFile(ctx, p.user, parentId, name, Readable.from([Buffer.from(text)]), { mime })).node;
};
const refuses = async (p: Promise<unknown>, code: string) => {
  const err = await p.then(() => null, (e) => e);
  expect(err, `expected ${code}`).toBeTruthy();
  expect(err.code).toBe(code);
};

/** alice with  /Work (grant folder) { notes.txt, sub/ { deep.txt } }  and  /Private { secret.txt } */
async function setup(level: Level = 'delete') {
  const alice = await person('alice@example.com');
  const work = await folder(alice, alice.user.rootId, 'Work');
  const priv = await folder(alice, alice.user.rootId, 'Private');
  const sub = await folder(alice, work, 'sub');
  const notes = await put(alice, work, 'notes.txt', 'meeting notes');
  const deep = await put(alice, sub, 'deep.txt', 'deep');
  const secret = await put(alice, priv, 'secret.txt', 'do not read');
  const grant = await createGrant(ctx, alice.user, { label: 'phone', level, nodeId: work });
  return { alice, work, priv, sub, notes, deep, secret, grant };
}

describe('creating grants (a signed-in person, never the agent)', () => {
  it('works through the API, lists, and can be revoked', async () => {
    const { alice, work } = await setup();
    const r = await call(alice, 'POST', '/api/agent/grants', { label: 'telegram', level: 'read', nodeId: work, ttlDays: 7 });
    expect(r.status).toBe(201);
    const g = (await r.json()).grant;
    expect(g.level).toBe('read');
    expect(g.expiresAt - g.createdAt).toBe(7 * 24 * 3600 * 1000);
    expect((await (await call(alice, 'GET', '/api/agent/grants')).json()).grants).toHaveLength(2);
    expect((await call(alice, 'DELETE', `/api/agent/grants/${g.id}`)).status).toBe(204);
    await refuses(tools().list(g.id), 'grant_invalid');
  });

  it('needs a login, and one person cannot see or revoke another person\'s grants', async () => {
    const { alice, grant } = await setup();
    expect((await app.request('/api/agent/grants')).status).toBe(401);
    const bob = await person('bob@example.com');
    expect((await (await call(bob, 'GET', '/api/agent/grants')).json()).grants).toEqual([]);
    expect((await call(bob, 'DELETE', `/api/agent/grants/${grant.id}`)).status).toBe(404);
    expect((await call(alice, 'GET', '/api/agent/grants')).status).toBe(200);
  });

  it('never gives more than the person has: a viewer cannot mint a write grant, and a stranger gets nothing', async () => {
    const { alice, work } = await setup();
    const bob = await person('bob@example.com');
    await call(alice, 'PUT', `/api/nodes/${work}/permissions`, { email: 'bob@example.com', role: 'viewer' });
    await createGrant(ctx, bob.user, { label: 'ro', level: 'read', nodeId: work });
    await refuses(createGrant(ctx, bob.user, { label: 'rw', level: 'write', nodeId: work }), 'forbidden');
    const priv = (await files.listChildren(ctx, alice.user, alice.user.rootId)).children.find((n) => n.name === 'Private')!.id;
    await refuses(createGrant(ctx, bob.user, { label: 'x', level: 'read', nodeId: priv }), 'not_found');
  });

  it('refuses a file as the grant folder, bad labels and lifetimes', async () => {
    const { alice, notes, work } = await setup();
    await refuses(createGrant(ctx, alice.user, { label: 'f', level: 'read', nodeId: notes.id }), 'not_a_folder');
    await refuses(createGrant(ctx, alice.user, { label: ' ', level: 'read', nodeId: work }), 'invalid_label');
    await refuses(createGrant(ctx, alice.user, { label: 'x', level: 'read', nodeId: work, ttlMs: 365 * 24 * 3600 * 1000 }), 'invalid_ttl');
  });
});

describe('levels', () => {
  it('read: can look and read, cannot change anything', async () => {
    const { work, notes, sub, grant: g } = await setup('read');
    const t = tools();
    expect((await t.list(g.id)).items.map((n) => n.name).sort()).toEqual(['notes.txt', 'sub']);
    expect((await t.readText(g.id, notes.id)).text).toBe('meeting notes');
    await refuses(t.mkdir(g.id, work, 'x'), 'level_too_low');
    await refuses(t.writeText(g.id, work, 'x.txt', 'x'), 'level_too_low');
    await refuses(t.move(g.id, notes.id, { name: 'y.txt' }), 'level_too_low');
    await refuses(t.requestTrash(g.id, sub), 'level_too_low');
  });

  it('write: can create, save and move, but not delete', async () => {
    const { work, notes, sub, grant: g } = await setup('write');
    const t = tools();
    const made = await t.mkdir(g.id, work, 'Reports');
    expect(made.type).toBe('folder');
    const saved = await t.writeText(g.id, made.id, 'a.txt', 'hello');
    expect(saved.node.name).toBe('a.txt');
    await t.move(g.id, notes.id, { parentId: made.id, name: 'renamed.txt' });
    expect((await t.list(g.id, made.id)).items.map((n) => n.name).sort()).toEqual(['a.txt', 'renamed.txt']);
    await refuses(t.requestTrash(g.id, sub), 'level_too_low');
  });

  it('saving over an existing name adds a version instead of replacing it', async () => {
    const { work, notes, alice, grant: g } = await setup('write');
    await tools().writeText(g.id, work, 'notes.txt', 'new text');
    const versions = await files.listVersions(ctx, alice.user, notes.id);
    expect(versions.length).toBe(2);
    expect(versions.some((v) => v.comment?.includes('Saved by agent'))).toBe(true);
  });
});

describe('scope: only the grant folder and below', () => {
  it('refuses anything outside it, however it is reached', async () => {
    const { work, priv, secret, notes, alice } = await setup('delete');
    const g = await createGrant(ctx, alice.user, { label: 'x', level: 'delete', nodeId: work });
    const t = tools();
    await refuses(t.list(g.id, priv), 'out_of_scope');
    await refuses(t.list(g.id, alice.user.rootId), 'out_of_scope'); // the parent of the grant folder
    await refuses(t.readText(g.id, secret.id), 'out_of_scope');
    await refuses(t.mkdir(g.id, priv, 'x'), 'out_of_scope');
    await refuses(t.writeText(g.id, priv, 'x.txt', 'x'), 'out_of_scope');
    await refuses(t.move(g.id, notes.id, { parentId: priv }), 'out_of_scope'); // moving OUT
    await refuses(t.move(g.id, secret.id, { parentId: work }), 'out_of_scope'); // pulling IN
    await refuses(t.requestTrash(g.id, secret.id), 'out_of_scope');
    expect((await files.listChildren(ctx, alice.user, priv)).children.map((n) => n.name)).toEqual(['secret.txt']);
  });

  it('search stays inside the folder and treats % and _ literally', async () => {
    const { work, priv, alice } = await setup();
    await put(alice, work, '100%_done.txt', 'x');
    await put(alice, priv, 'notes-private.txt', 'x');
    const g = await createGrant(ctx, alice.user, { label: 'x', level: 'read', nodeId: work });
    const t = tools();
    expect((await t.search(g.id, 'NOTES')).map((n) => n.name)).toEqual(['notes.txt']); // not notes-private.txt; case-insensitive
    expect((await t.search(g.id, 'deep')).map((n) => n.name)).toEqual(['deep.txt']); // found below a subfolder
    expect((await t.search(g.id, '%')).map((n) => n.name)).toEqual(['100%_done.txt']);
    expect(await t.search(g.id, '_')).toHaveLength(1);
    await refuses(t.search(g.id, '  '), 'empty_query');
  });

  it('a trashed file is out of scope', async () => {
    const { alice, work, notes } = await setup();
    const g = await createGrant(ctx, alice.user, { label: 'x', level: 'read', nodeId: work });
    await files.trashNode(ctx, alice.user, notes.id);
    await refuses(tools().readText(g.id, notes.id), 'out_of_scope');
  });

  it('core permissions still apply underneath: a folder the person lost access to stops working', async () => {
    const alice = await person('alice@example.com');
    const bob = await person('bob@example.com');
    const shared = await folder(alice, alice.user.rootId, 'Shared');
    await files.createFolder(ctx, alice.user, shared, 'inner');
    await call(alice, 'PUT', `/api/nodes/${shared}/permissions`, { email: 'bob@example.com', role: 'viewer' });
    const g = await createGrant(ctx, bob.user, { label: 'x', level: 'read', nodeId: shared });
    expect((await tools().list(g.id)).items).toHaveLength(1);
    await call(alice, 'DELETE', `/api/nodes/${shared}/permissions/${bob.user.id}`);
    await refuses(tools().list(g.id), 'not_found');
  });
});

describe('grant lifecycle', () => {
  it('stops at once when revoked, expired, or the account is disabled', async () => {
    const { alice, work } = await setup();
    const t = tools();
    const g1 = await createGrant(ctx, alice.user, { label: 'a', level: 'read', nodeId: work });
    await revokeGrant(ctx, alice.user, g1.id);
    await refuses(t.list(g1.id), 'grant_invalid');
    const g2 = await createGrant(ctx, alice.user, { label: 'b', level: 'read', nodeId: work });
    await run(ctx.db, 'UPDATE agent_grants SET expires_at = ? WHERE id = ?', Date.now() - 1, g2.id);
    await refuses(t.list(g2.id), 'grant_invalid');
    const g3 = await createGrant(ctx, alice.user, { label: 'c', level: 'read', nodeId: work });
    await run(ctx.db, 'UPDATE users SET disabled_at = ? WHERE id = ?', Date.now(), alice.user.id);
    await refuses(t.list(g3.id), 'account_unavailable');
    await refuses(t.list('no-such-grant'), 'grant_invalid');
  });

  it('at most 20 active grants per person', async () => {
    const { alice, work } = await setup(); // one already
    for (let i = 1; i < 20; i++) await createGrant(ctx, alice.user, { label: `g${i}`, level: 'read', nodeId: work });
    await refuses(createGrant(ctx, alice.user, { label: 'one too many', level: 'read', nodeId: work }), 'too_many_grants');
  });
});

describe('deleting takes two steps', () => {
  it('requesting changes nothing; confirming moves it to the trash (recoverable), once', async () => {
    const { alice, work, notes } = await setup();
    const g = await createGrant(ctx, alice.user, { label: 'x', level: 'delete', nodeId: work });
    const t = tools();
    const p = await t.requestTrash(g.id, notes.id);
    expect(p.summary).toContain('notes.txt');
    expect((await files.listChildren(ctx, alice.user, work)).children.map((n) => n.name)).toContain('notes.txt');
    expect((await t.confirm(g.id, p.id)).summary).toBe(p.summary);
    expect((await files.listChildren(ctx, alice.user, work)).children.map((n) => n.name)).not.toContain('notes.txt');
    await refuses(t.confirm(g.id, p.id), 'no_pending'); // not twice
    await files.restoreNode(ctx, alice.user, notes.id); // and it is only in the trash
    expect((await files.listChildren(ctx, alice.user, work)).children.map((n) => n.name)).toContain('notes.txt');
  });

  it('cancel, expiry, another grant, a revoked grant, and a grant root all refuse', async () => {
    const { alice, work, notes, sub } = await setup();
    const t = tools();
    const g = await createGrant(ctx, alice.user, { label: 'x', level: 'delete', nodeId: work });
    const other = await createGrant(ctx, alice.user, { label: 'y', level: 'delete', nodeId: work });

    const cancelled = await t.requestTrash(g.id, notes.id);
    await t.cancel(g.id, cancelled.id);
    await refuses(t.confirm(g.id, cancelled.id), 'no_pending');

    const expired = await t.requestTrash(g.id, notes.id);
    await run(ctx.db, 'UPDATE agent_pending SET expires_at = ? WHERE id = ?', Date.now() - 1, expired.id);
    await refuses(t.confirm(g.id, expired.id), 'no_pending');

    const mine = await t.requestTrash(g.id, notes.id);
    await refuses(t.confirm(other.id, mine.id), 'no_pending'); // someone else's request
    await revokeGrant(ctx, alice.user, g.id);
    await refuses(t.confirm(g.id, mine.id), 'grant_invalid');

    await refuses(t.requestTrash(other.id, work), 'cannot_trash_grant_root');
    // scope is re-checked at confirm time: the file moved out of the folder after the request
    const p = await t.requestTrash(other.id, sub);
    await files.moveNode(ctx, alice.user, sub, { parentId: alice.user.rootId });
    await refuses(t.confirm(other.id, p.id), 'out_of_scope');
    expect((await files.getNode(ctx, alice.user, sub)).name).toBe('sub');
  });
});

describe('reading text', () => {
  it('truncates long files, and refuses binary ones', async () => {
    const { alice, work } = await setup();
    const g = await createGrant(ctx, alice.user, { label: 'x', level: 'read', nodeId: work });
    const long = await put(alice, work, 'long.md', 'a'.repeat(250), 'text/markdown');
    const r = await tools().readText(g.id, long.id);
    expect(r.text).toHaveLength(100);
    expect(r.truncated).toBe(true);
    expect(r.size).toBe(250);
    const bin = await put(alice, work, 'photo.png', 'PNG\u0000data', 'image/png');
    await refuses(tools().readText(g.id, bin.id), 'not_text');
    const disguised = await put(alice, work, 'x.txt', 'text\u0000with nul', 'text/plain');
    await refuses(tools().readText(g.id, disguised.id), 'not_text');
    const empty = await put(alice, work, 'empty.txt', '');
    expect((await tools().readText(g.id, empty.id)).text).toBe('');
  });
});

describe('audit log', () => {
  it('records successes and refusals, with names but never file contents', async () => {
    const { alice, work, notes, secret } = await setup('read');
    const g = await createGrant(ctx, alice.user, { label: 'x', level: 'read', nodeId: work });
    const t = tools();
    await t.readText(g.id, notes.id);
    await refuses(t.readText(g.id, secret.id), 'out_of_scope');
    await refuses(t.mkdir(g.id, work, 'x'), 'level_too_low');
    await revokeGrant(ctx, alice.user, g.id);
    await refuses(t.list(g.id), 'grant_invalid'); // a revoked grant still being used shows up
    const log = await listAudit(ctx, alice.user.id, 100);
    const mine = log.filter((e) => e.grantId === g.id).map((e) => `${e.action}:${e.outcome}`);
    expect(mine).toEqual(expect.arrayContaining(['grant.create:ok', 'read:ok', 'read:refused: out_of_scope', 'mkdir:refused: level_too_low', 'grant.revoke:ok', 'list:refused: grant_invalid']));
    expect(JSON.stringify(log)).not.toContain('meeting notes');
    expect(JSON.stringify(log)).not.toContain('do not read');
    expect((await (await call(alice, 'GET', '/api/agent/audit?limit=5')).json()).entries).toHaveLength(5);
  });
});
