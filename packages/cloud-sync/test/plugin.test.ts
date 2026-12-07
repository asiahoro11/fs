import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type Ctx } from '@fs/core';
import { testContext } from '../../core/test/testdb';
import { syncPlugin, parseDriveFolder } from '../src';
import { fakeDrive } from './fakedrive';

let dir: string;
let ctx: Ctx;
let app: ReturnType<typeof createApp>;
let drive: ReturnType<typeof fakeDrive>;
const PUBLIC = 'https://fs.example.com';

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'fs-syncp-'));
  ctx = await testContext({ dataDir: dir, publicUrl: PUBLIC });
  drive = fakeDrive();
  app = createApp(ctx, [syncPlugin({ intervalMs: 0, fetch: drive.fetchFn })]);
});
afterEach(async () => {
  await ctx.db.close();
  rmSync(dir, { recursive: true, force: true });
});

const H = { 'content-type': 'application/json' };
async function signup(email: string) {
  await app.request('/api/auth/register', { method: 'POST', headers: H, body: JSON.stringify({ email, name: email, password: 'password123' }) });
  const { token, user } = await (await app.request('/api/auth/login', { method: 'POST', headers: H, body: JSON.stringify({ email, password: 'password123' }) })).json();
  const req = (method: string, path: string, body?: unknown) =>
    app.request(path, { method, headers: { ...H, authorization: `Bearer ${token}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { req, user, json: async (method: string, path: string, body?: unknown) => (await req(method, path, body)).json() };
}
const settle = async (u: Awaited<ReturnType<typeof signup>>) => {
  for (let i = 0; i < 50; i++) {
    const s = await u.json('GET', '/api/sync');
    if (s.pairs.length && !s.pairs[0].running && s.pairs[0].lastRunAt) return s;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('sync did not finish');
};

describe('Google sync settings (admin)', () => {
  it('lets only an admin set the client, and never returns the secret', async () => {
    const admin = await signup('admin@example.com');
    const other = await signup('other@example.com');
    expect((await other.req('PUT', '/api/admin/sync/google', { clientId: 'cid', clientSecret: 'sec' })).status).toBe(403);
    const st = await admin.json('PUT', '/api/admin/sync/google', { clientId: 'cid', clientSecret: 'sec-123' });
    expect(st).toEqual({ configured: true, source: 'ui', redirectUri: `${PUBLIC}/api/sync/google/callback` });
    expect(JSON.stringify(await admin.json('GET', '/api/admin/sync/google'))).not.toContain('sec-123');
    expect((await other.json('GET', '/api/sync')).google.available).toBe(true);
    expect((await admin.json('DELETE', '/api/admin/sync/google')).configured).toBe(false);
    expect((await admin.req('PUT', '/api/admin/sync/google', { clientId: 'has space', clientSecret: 'x' })).status).toBe(400);
  });
});

describe('connecting a folder', () => {
  it('goes through consent, makes the pair, and syncs both ways', async () => {
    const admin = await signup('admin@example.com');
    await admin.json('PUT', '/api/admin/sync/google', { clientId: 'cid', clientSecret: 'sec' });
    const folder = (await admin.json('POST', `/api/nodes/${admin.user.rootId}/folders`, { name: 'Docs' })).node;
    const connect = await admin.json('POST', '/api/sync/google/connect', { localNodeId: folder.id });
    const url = new URL(connect.url);
    expect(url.hostname).toBe('accounts.google.com');
    const state = url.searchParams.get('state')!;

    const cb = await app.request(`/api/sync/google/callback?code=good&state=${state}`);
    expect(cb.status).toBe(302);
    expect(cb.headers.get('location')).toBe(`${PUBLIC}/?sync=connected`);
    const s = await settle(admin);
    expect(s.pairs[0]).toMatchObject({ provider: 'google', localName: 'Docs', lastError: null });
    expect([...drive.files.values()].some((f) => f.name === 'fs - Docs')).toBe(true); // a fresh Drive folder, nothing existing touched

    // the one-time state cannot be replayed
    expect((await app.request(`/api/sync/google/callback?code=good&state=${state}`)).headers.get('location')).toBe(`${PUBLIC}/?sync=expired`);

    // a file put in Drive's folder arrives on "sync now"
    const remoteRoot = [...drive.files.values()].find((f) => f.name === 'fs - Docs')!.id;
    drive.files.set('x1', { id: 'x1', name: 'from-drive.txt', mimeType: 'text/plain', parents: [remoteRoot], data: Buffer.from('hi') });
    const run = await admin.json('POST', `/api/sync/pairs/${s.pairs[0].id}/run`);
    expect(run.report.downloaded).toBe(1);
    const kids = await admin.json('GET', `/api/nodes/${folder.id}/children`);
    expect(kids.children.map((c: { name: string }) => c.name)).toEqual(['from-drive.txt']);
  });

  it('refuses another person\'s pair, a replaced state, and an unconfigured server', async () => {
    const a = await signup('a@example.com');
    const b = await signup('b@example.com');
    const folder = (await a.json('POST', `/api/nodes/${a.user.rootId}/folders`, { name: 'F' })).node;
    expect((await a.req('POST', '/api/sync/google/connect', { localNodeId: folder.id })).status).toBe(409); // not configured
    await a.json('PUT', '/api/admin/sync/google', { clientId: 'cid', clientSecret: 'sec' });
    const state = new URL((await a.json('POST', '/api/sync/google/connect', { localNodeId: folder.id })).url).searchParams.get('state')!;
    await app.request(`/api/sync/google/callback?code=good&state=${state}`);
    const s = await settle(a);
    expect((await b.req('DELETE', `/api/sync/pairs/${s.pairs[0].id}`)).status).toBe(404);
    expect((await b.req('POST', '/api/sync/google/connect', { localNodeId: folder.id })).status).toBe(404); // not their folder (existence is not revealed)
    expect((await a.req('PATCH', `/api/sync/pairs/${s.pairs[0].id}`, { enabled: false })).status).toBe(204);
    expect((await a.req('DELETE', `/api/sync/pairs/${s.pairs[0].id}`)).status).toBe(204);
    expect((await a.json('GET', '/api/sync')).pairs).toEqual([]);
  });

  it('denied consent or a failed exchange sends the person back with a status, not an error page', async () => {
    const a = await signup('a@example.com');
    await a.json('PUT', '/api/admin/sync/google', { clientId: 'cid', clientSecret: 'sec' });
    const folder = (await a.json('POST', `/api/nodes/${a.user.rootId}/folders`, { name: 'F' })).node;
    const st = async () => new URL((await a.json('POST', '/api/sync/google/connect', { localNodeId: folder.id })).url).searchParams.get('state')!;
    expect((await app.request(`/api/sync/google/callback?error=access_denied&state=${await st()}`)).headers.get('location')).toBe(`${PUBLIC}/?sync=denied`);
    expect((await app.request(`/api/sync/google/callback?code=bad&state=${await st()}`)).headers.get('location')).toBe(`${PUBLIC}/?sync=error`);
    expect((await a.json('GET', '/api/sync')).pairs).toEqual([]);
  });
});

describe('who may use cloud sync', () => {
  async function setup() {
    const admin = await signup('admin@example.com');
    const member = await signup('member@example.com');
    const outsider = await signup('outsider@example.com');
    await admin.json('PUT', '/api/admin/sync/google', { clientId: 'cid', clientSecret: 'sec' });
    const grp = (await member.json('POST', '/api/groups', { name: 'Sync team' })).group;
    return { admin, member, outsider, grp };
  }

  it('is open to everybody until an administrator names groups; only an administrator can do that', async () => {
    const { admin, member, outsider, grp } = await setup();
    expect((await outsider.json('GET', '/api/sync')).allowed).toBe(true);
    expect((await outsider.req('PUT', '/api/admin/sync-access', { groupIds: [grp.id] })).status).toBe(403);
    expect((await outsider.req('GET', '/api/admin/sync-access')).status).toBe(403);
    expect((await admin.req('PUT', '/api/admin/sync-access', { groupIds: ['nope'] })).status).toBe(400);
    const v = await admin.json('PUT', '/api/admin/sync-access', { groupIds: [grp.id] });
    expect(v.groupIds).toEqual([grp.id]);
    expect(v.groups.map((g: { name: string }) => g.name)).toContain('Sync team');
    expect((await admin.json('GET', '/api/sync')).allowed).toBe(true); // administrators always may
    expect((await member.json('GET', '/api/sync')).allowed).toBe(true);
    const out = await outsider.json('GET', '/api/sync');
    expect(out).toMatchObject({ allowed: false, restricted: true, shareGroups: [] });
    const folder = (await outsider.json('POST', `/api/nodes/${outsider.user.rootId}/folders`, { name: 'F' })).node;
    const r = await outsider.req('POST', '/api/sync/google/connect', { localNodeId: folder.id });
    expect(r.status).toBe(403);
    expect((await r.json()).error.code).toBe('sync_not_allowed');
    await admin.json('PUT', '/api/admin/sync-access', { groupIds: [] });
    expect((await outsider.json('GET', '/api/sync')).allowed).toBe(true);
  });

  it('a member must share the folder with a permitted group, and the group gets it when the connection is made', async () => {
    const { admin, member, grp } = await setup();
    await admin.json('PUT', '/api/admin/sync-access', { groupIds: [grp.id] });
    const folder = (await member.json('POST', `/api/nodes/${member.user.rootId}/folders`, { name: 'Team docs' })).node;
    const s = await member.json('GET', '/api/sync');
    expect(s.shareGroups.map((g: { id: string }) => g.id)).toEqual([grp.id]);
    const none = await member.req('POST', '/api/sync/google/connect', { localNodeId: folder.id });
    expect(none.status).toBe(400);
    expect((await none.json()).error.code).toBe('share_group_required');
    const other = (await member.json('POST', '/api/groups', { name: 'Not permitted' })).group;
    expect((await member.req('POST', '/api/sync/google/connect', { localNodeId: folder.id, shareGroupId: other.id })).status).toBe(400);
    const url = new URL((await member.json('POST', '/api/sync/google/connect', { localNodeId: folder.id, shareGroupId: grp.id, shareRole: 'editor' })).url);
    await app.request(`/api/sync/google/callback?code=good&state=${url.searchParams.get('state')}`);
    await settle(member);
    const perms = await member.json('GET', `/api/nodes/${folder.id}/permissions`);
    expect(perms.groupGrants).toEqual([expect.objectContaining({ groupId: grp.id, role: 'editor' })]);
  });

  it('stops a connection when its owner leaves the permitted groups, and the administrator sees every connection', async () => {
    const { admin, member, outsider, grp } = await setup();
    const folder = (await outsider.json('POST', `/api/nodes/${outsider.user.rootId}/folders`, { name: 'Mine' })).node;
    const state = new URL((await outsider.json('POST', '/api/sync/google/connect', { localNodeId: folder.id })).url).searchParams.get('state')!;
    await app.request(`/api/sync/google/callback?code=good&state=${state}`);
    const first = await settle(outsider);
    await admin.json('PUT', '/api/admin/sync-access', { groupIds: [grp.id] });
    expect((await outsider.req('POST', `/api/sync/pairs/${first.pairs[0].id}/run`)).status).toBe(403);
    expect((await outsider.req('PATCH', `/api/sync/pairs/${first.pairs[0].id}`, { enabled: false })).status).toBe(403);
    const all = await admin.json('GET', '/api/admin/sync-pairs');
    expect(all.pairs).toEqual([expect.objectContaining({ user: 'outsider@example.com', folder: 'Mine', provider: 'google' })]);
    expect(JSON.stringify(all)).not.toContain('credentials');
    expect((await member.req('GET', '/api/admin/sync-pairs')).status).toBe(403);
  });
});

describe('parseDriveFolder', () => {
  it('reads IDs and links', () => {
    expect(parseDriveFolder('https://drive.google.com/drive/folders/1AbC-dEf_9?usp=sharing')).toBe('1AbC-dEf_9');
    expect(parseDriveFolder('https://drive.google.com/open?id=1AbC-dEf_9')).toBe('1AbC-dEf_9');
    expect(parseDriveFolder('root')).toBe('root');
    expect(parseDriveFolder('  ')).toBe('');
    expect(() => parseDriveFolder("a'b")).toThrow();
  });
});
