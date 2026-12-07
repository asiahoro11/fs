import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, files } from '@fs/core';
import { agentPlugin } from '../src/agent/plugin';
import { claimPairing } from '../src/agent/chats';
import { createGrant, listAudit, revokeGrant } from '../src/agent/grants';
import { folder, person, setup, world, type World } from './helpers';

let w: World;
beforeEach(async () => (w = await world()));
afterEach(() => w.close());

const get = (path: string, token?: string) => w.app.request(path, token ? { headers: { authorization: `Bearer ${token}` } } : {});

describe('the stylesheet shared with the settings page', () => {
  it('is served without signing in, locked down', async () => {
    const r = await get('/agent/app.css');
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toContain('text/css');
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('the people\'s page is no longer a page of its own: /agent belongs to the web app', async () => {
    expect((await get('/agent/app.js')).status).toBe(404);
  });

  it('the data behind the page still needs a sign-in', async () => {
    for (const p of ['/api/agent/status', '/api/agent/grants', '/api/agent/chats', '/api/agent/audit']) expect((await get(p)).status, p).toBe(401);
  });
});

describe('what the page reads', () => {
  it('status tells whether the bot, voice and which model are on', async () => {
    const alice = await person(w, 'alice@example.com');
    expect(await (await get('/api/agent/status', alice.token)).json()).toEqual({ telegram: false, discord: false, line: false, voice: false, model: null, effort: null });
    const on = createApp(w.ctx, [agentPlugin({ status: { telegram: true, discord: true, line: true, voice: true, model: 'claude-opus-5-5', effort: 'medium' } })]);
    expect(await (await on.request('/api/agent/status', { headers: { authorization: `Bearer ${alice.token}` } })).json()).toEqual({ telegram: true, discord: true, line: true, voice: true, model: 'claude-opus-5-5', effort: 'medium' });
  });

  it('grants come with the folder path, and a gone folder is reported as such', async () => {
    const { alice, work, sub } = await setup(w);
    await createGrant(w.ctx, alice.user, { label: 'deep', level: 'read', nodeId: sub });
    const { grants } = await (await get('/api/agent/grants', alice.token)).json();
    expect(Object.fromEntries(grants.map((g: { label: string; folderPath: string }) => [g.label, g.folderPath]))).toEqual({ phone: '/Work', deep: '/Work/sub' });
    await files.trashNode(w.ctx, alice.user, work);
    const after = (await (await get('/api/agent/grants', alice.token)).json()).grants;
    expect(after.map((g: { folderPath: string | null }) => g.folderPath)).toEqual([null, null]);
  });

  it('shows only the signed-in person\'s own grants, chats and log', async () => {
    const { alice, grant } = await setup(w);
    const bob = await person(w, 'bob@example.com');
    const bobFolder = await folder(w, bob.user, bob.user.rootId, 'Mine');
    await createGrant(w.ctx, bob.user, { label: 'bobs', level: 'read', nodeId: bobFolder });
    const mine = (await (await get('/api/agent/grants', bob.token)).json()).grants;
    expect(mine.map((g: { label: string }) => g.label)).toEqual(['bobs']);
    expect((await (await get('/api/agent/audit', bob.token)).json()).entries.every((e: { grantId: string }) => e.grantId !== grant.id)).toBe(true);
    expect(alice.user.id).not.toBe(bob.user.id);
  });
});

describe('pairing and chats from the page', () => {
  const post = (path: string, token: string) => w.app.request(path, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
  const del = (path: string, token: string) => w.app.request(path, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } });

  it('makes a code for one\'s own live grant only, and the code links a chat that then shows up', async () => {
    const { alice, grant } = await setup(w);
    const bob = await person(w, 'bob@example.com');
    expect((await post(`/api/agent/grants/${grant.id}/pairing`, bob.token)).status).toBe(404); // someone else's
    expect((await post('/api/agent/grants/nope/pairing', alice.token)).status).toBe(404);
    const r = await post(`/api/agent/grants/${grant.id}/pairing`, alice.token);
    expect(r.status).toBe(201);
    const { code, expiresAt } = await r.json();
    expect(code).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    expect(expiresAt - Date.now()).toBeLessThanOrEqual(10 * 60_000);
    expect(await claimPairing(w.ctx, 'telegram', '555', code)).toMatchObject({ grantId: grant.id });
    const chats = (await (await get('/api/agent/chats', alice.token)).json()).chats;
    expect(chats).toEqual([expect.objectContaining({ channel: 'telegram', chatId: '555', grantId: grant.id, label: 'phone' })]);
    expect((await (await get('/api/agent/chats', bob.token)).json()).chats).toEqual([]);
  });

  it('a revoked grant gets no code', async () => {
    const { alice, grant } = await setup(w);
    await revokeGrant(w.ctx, alice.user, grant.id);
    const r = await post(`/api/agent/grants/${grant.id}/pairing`, alice.token);
    expect(r.status).toBe(403);
    expect((await r.json()).error.code).toBe('grant_invalid');
  });

  it('unlinking works for one\'s own chats, is refused for others\', and is written to the log', async () => {
    const { alice, grant } = await setup(w);
    const bob = await person(w, 'bob@example.com');
    const { code } = await (await post(`/api/agent/grants/${grant.id}/pairing`, alice.token)).json();
    await claimPairing(w.ctx, 'telegram', '555', code);
    expect((await del('/api/agent/chats/telegram/555', bob.token)).status).toBe(404);
    expect((await (await get('/api/agent/chats', alice.token)).json()).chats).toHaveLength(1);
    expect((await del('/api/agent/chats/telegram/555', alice.token)).status).toBe(204);
    expect((await del('/api/agent/chats/telegram/555', alice.token)).status).toBe(404);
    expect((await (await get('/api/agent/chats', alice.token)).json()).chats).toEqual([]);
    expect((await listAudit(w.ctx, alice.user.id)).map((e) => e.action)).toContain('chat.unpair');
  });
});
