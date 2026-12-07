import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, files, run } from '@fs/core';
import { agentPlugin } from '../src/agent/plugin';
import { mcpPlugin } from '../src/agent/mcpplugin';
import { createGrant, listAudit, revokeGrant } from '../src/agent/grants';
import { names, person, setup, world, type World } from './helpers';

let w: World;
let app: ReturnType<typeof createApp>;
beforeEach(async () => {
  w = await world();
  app = createApp(w.ctx, [agentPlugin(), mcpPlugin({ limits: { failPerIp: 5 } })]);
});
afterEach(() => w.close());

const J = { 'content-type': 'application/json' };
const web = (method: string, path: string, token: string, body?: unknown) =>
  app.request(path, { method, headers: { authorization: `Bearer ${token}`, ...(body ? J : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
const rpc = (key: string | undefined, message: unknown, headers: Record<string, string> = {}) =>
  app.request('/agent/mcp', { method: 'POST', headers: { ...J, ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers }, body: JSON.stringify(message) });
let id = 0;
const call = async (key: string, name: string, args: Record<string, unknown> = {}) => {
  const r = await rpc(key, { jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } });
  expect(r.status).toBe(200);
  const j = await r.json();
  const out = j.result;
  return { isError: !!out.isError, text: out.content[0].text as string, data: out.isError ? null : JSON.parse(out.content[0].text) };
};
async function key(token: string, grantId: string, label = 'claude desktop') {
  const r = await web('POST', `/api/agent/grants/${grantId}/mcp-tokens`, token, { label });
  expect(r.status).toBe(201);
  return (await r.json()) as { token: string; info: { id: string } };
}

describe('keys', () => {
  it('are shown once, kept only as a hash, listed without the secret, and revocable', async () => {
    const s = await setup(w);
    const k = await key(s.alice.token, s.grant.id);
    expect(k.token).toMatch(/^fsmcp_[\w-]{40,}$/);
    const list = await (await web('GET', `/api/agent/grants/${s.grant.id}/mcp-tokens`, s.alice.token)).json();
    expect(JSON.stringify(list)).not.toContain(k.token);
    expect(list.tokens).toHaveLength(1);
    const stored = await w.ctx.db.query('SELECT token_hash FROM mcp_tokens', []);
    expect(JSON.stringify(stored)).not.toContain(k.token.slice(10));
    expect((await rpc(k.token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(200);
    expect((await web('DELETE', `/api/agent/mcp-tokens/${k.info.id}`, s.alice.token)).status).toBe(204);
    expect((await rpc(k.token, { jsonrpc: '2.0', id: 2, method: 'ping' })).status).toBe(401);
  });

  it('belong to the grant owner only, and are capped', async () => {
    const s = await setup(w);
    const bob = await person(w, 'bob@example.com');
    expect((await web('POST', `/api/agent/grants/${s.grant.id}/mcp-tokens`, bob.token, { label: 'x' })).status).toBe(404);
    const k = await key(s.alice.token, s.grant.id);
    expect((await web('DELETE', `/api/agent/mcp-tokens/${k.info.id}`, bob.token)).status).toBe(404);
    expect((await web('GET', `/api/agent/grants/${s.grant.id}/mcp-tokens`, bob.token)).status).toBe(404);
    for (let i = 0; i < 4; i++) await key(s.alice.token, s.grant.id, `k${i}`);
    expect((await web('POST', `/api/agent/grants/${s.grant.id}/mcp-tokens`, s.alice.token, { label: 'sixth' })).status).toBe(400);
    expect((await web('POST', `/api/agent/grants/${s.grant.id}/mcp-tokens`, s.alice.token, {})).status).toBe(400);
  });

  it('cannot be made for a revoked grant', async () => {
    const s = await setup(w);
    await revokeGrant(w.ctx, s.alice.user, s.grant.id);
    expect((await web('POST', `/api/agent/grants/${s.grant.id}/mcp-tokens`, s.alice.token, { label: 'x' })).status).toBe(403);
  });
});

describe('the endpoint', () => {
  it('needs a key, refuses browsers from other sites, has no stream, and slows down guessing', async () => {
    const s = await setup(w);
    const k = await key(s.alice.token, s.grant.id);
    const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
    const none = await rpc(undefined, ping);
    expect(none.status).toBe(401);
    expect(none.headers.get('www-authenticate')).toContain('Bearer');
    expect((await rpc(s.alice.token, ping)).status).toBe(401); // a web sign-in token is not a key
    expect((await rpc(k.token, ping, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await app.request('/agent/mcp', { method: 'GET' })).status).toBe(405);
    expect((await rpc(k.token, ping)).status).toBe(200);
    for (let i = 0; i < 4; i++) await rpc('fsmcp_wrong' + i, ping); // 5 failures with the one above
    expect((await rpc(k.token, ping)).status).toBe(429); // even the right key waits: the address is cooling off
  });

  it('speaks MCP: version negotiation, notifications, errors, and tools by level', async () => {
    const s = await setup(w, 'read');
    const k = await key(s.alice.token, s.grant.id);
    const init = await (await rpc(k.token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } })).json();
    expect(init.result.protocolVersion).toBe('2025-03-26');
    expect(init.result.instructions).toContain('only read');
    expect((await (await rpc(k.token, { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } })).json()).result.protocolVersion).toBe('2025-06-18');
    expect((await rpc(k.token, { jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
    expect((await (await rpc(k.token, { jsonrpc: '2.0', id: 3, method: 'nope' })).json()).error.code).toBe(-32601);
    expect((await (await rpc(k.token, [{ jsonrpc: '2.0', id: 4, method: 'ping' }])).json()).error.code).toBe(-32600);
    expect((await (await rpc(k.token, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'rm_rf' } })).json()).error.code).toBe(-32602);
    const bad = await app.request('/agent/mcp', { method: 'POST', headers: { ...J, authorization: `Bearer ${k.token}` }, body: '{not json' });
    expect(bad.status).toBe(400);

    const toolNames = async (token: string) => (await (await rpc(token, { jsonrpc: '2.0', id: 9, method: 'tools/list' })).json()).result.tools.map((t: { name: string }) => t.name);
    expect(await toolNames(k.token)).toEqual(['fs_list', 'fs_search', 'fs_read_text']);
    const w2 = await createGrant(w.ctx, s.alice.user, { label: 'rw', level: 'write', nodeId: s.work });
    const d2 = await createGrant(w.ctx, s.alice.user, { label: 'del', level: 'delete', nodeId: s.work });
    expect(await toolNames((await key(s.alice.token, w2.id)).token)).toHaveLength(6);
    expect(await toolNames((await key(s.alice.token, d2.id)).token)).toContain('fs_request_trash');
  });
});

describe('what an outside AI can do', () => {
  it('reads and searches inside the folder, and is refused outside it', async () => {
    const s = await setup(w, 'write');
    const k = (await key(s.alice.token, s.grant.id)).token;
    const top = await call(k, 'fs_list');
    expect(top.data.folder.id).toBe(s.work);
    expect(top.data.items.map((i: { name: string }) => i.name).sort()).toEqual(['notes.txt', 'sub']);
    expect((await call(k, 'fs_search', { query: 'NOTES' })).data[0].name).toBe('notes.txt');
    expect((await call(k, 'fs_read_text', { nodeId: s.notes.id })).data.text).toBe('meeting notes');
    const out = await call(k, 'fs_read_text', { nodeId: s.secret.id });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('out_of_scope');
    expect(out.text).not.toContain('do not read');
    expect((await call(k, 'fs_list', { folderId: s.priv })).isError).toBe(true);
    expect((await call(k, 'fs_list', { folderId: 123 as never })).isError).toBe(true);
  });

  it('writes within its level: a new version, never a silent replace, and no more than the grant says', async () => {
    const s = await setup(w, 'write');
    const rw = (await key(s.alice.token, s.grant.id)).token;
    await call(rw, 'fs_write_text', { parentId: s.work, name: 'notes.txt', text: 'v2' });
    expect(((await files.listVersions(w.ctx, s.alice.user, s.notes.id)) as unknown[]).length).toBe(2);
    expect((await call(rw, 'fs_mkdir', { parentId: s.work, name: 'new' })).isError).toBe(false);
    expect((await call(rw, 'fs_move', { nodeId: s.notes.id, parentId: s.priv })).text).toContain('out_of_scope');
    expect((await call(rw, 'fs_move', { nodeId: s.notes.id })).text).toContain('invalid_arguments');
    expect((await call(rw, 'fs_request_trash', { nodeId: s.notes.id })).text).toContain('level_too_low');
    const ro = await createGrant(w.ctx, s.alice.user, { label: 'ro', level: 'read', nodeId: s.work });
    const roKey = (await key(s.alice.token, ro.id)).token;
    expect((await call(roKey, 'fs_write_text', { parentId: s.work, name: 'x.txt', text: 'no' })).text).toContain('level_too_low');
    expect(await names(w, s.alice.user, s.work)).toEqual(['new', 'notes.txt', 'sub']);
  });

  it('can only ASK to delete: the owner confirms on the web, nobody else can, and a request can be cancelled', async () => {
    const s = await setup(w, 'delete');
    const bob = await person(w, 'bob@example.com');
    const k = (await key(s.alice.token, s.grant.id)).token;
    const asked = await call(k, 'fs_request_trash', { nodeId: s.notes.id });
    expect(asked.data.status).toBe('waiting_for_owner');
    expect(await names(w, s.alice.user, s.work)).toContain('notes.txt'); // nothing happened yet
    const pend = (await (await web('GET', '/api/agent/pending', s.alice.token)).json()).pending;
    expect(pend).toHaveLength(1);
    expect(pend[0].grantLabel).toBe('phone');
    expect((await (await web('GET', '/api/agent/pending', bob.token)).json()).pending).toEqual([]);
    expect((await web('POST', `/api/agent/pending/${asked.data.id}/confirm`, bob.token)).status).toBe(404);
    expect((await call(k, 'fs_request_trash', { nodeId: s.grant.rootNodeId })).text).toContain('cannot_trash_grant_root');

    const second = await call(k, 'fs_request_trash', { nodeId: s.sub });
    expect((await web('POST', `/api/agent/pending/${second.data.id}/cancel`, s.alice.token)).status).toBe(204);
    expect((await web('POST', `/api/agent/pending/${second.data.id}/confirm`, s.alice.token)).status).toBe(404);

    expect((await web('POST', `/api/agent/pending/${asked.data.id}/confirm`, s.alice.token)).status).toBe(200);
    expect(await names(w, s.alice.user, s.work)).not.toContain('notes.txt');
    expect((await web('POST', `/api/agent/pending/${asked.data.id}/confirm`, s.alice.token)).status).toBe(404); // once only
  });

  it('stops at once when the grant is revoked, expires, or the account is disabled, and everything is in the log', async () => {
    const s = await setup(w, 'write');
    const k = (await key(s.alice.token, s.grant.id)).token;
    await call(k, 'fs_list');
    await call(k, 'fs_read_text', { nodeId: s.secret.id });
    const log = await listAudit(w.ctx, s.alice.user.id, 50);
    expect(log.map((e) => `${e.action}:${e.outcome}`)).toEqual(expect.arrayContaining(['list:ok', 'read:refused: out_of_scope', 'mcp.token.create:ok']));
    expect(JSON.stringify(log)).not.toContain('do not read');

    await run(w.ctx.db, 'UPDATE users SET disabled_at = ? WHERE id = ?', Date.now(), s.alice.user.id);
    expect((await call(k, 'fs_list')).text).toContain('account_unavailable');
    await run(w.ctx.db, 'UPDATE users SET disabled_at = NULL WHERE id = ?', s.alice.user.id);
    await run(w.ctx.db, 'UPDATE agent_grants SET expires_at = ? WHERE id = ?', Date.now() - 1, s.grant.id);
    expect((await call(k, 'fs_list')).text).toContain('grant_invalid');
    const info = await (await rpc(k, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })).json();
    expect(info.result.instructions).toContain('revoked or has expired');
    expect((await (await rpc(k, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).json()).result.tools).toEqual([]);
  });
});
