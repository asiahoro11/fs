import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { one } from '@fs/core';
import { createAssistant } from '../src/agent/assistant';
import { createAgentTools } from '../src/agent/tools';
import { listAudit } from '../src/agent/grants';
import { explain, userLlm } from '../src/agent/userai';
import { person, say, ScriptedLlm, setup, world, type World } from './helpers';

let w: World;
beforeEach(async () => (w = await world()));
afterEach(() => w.close());

const PW = 'password123';
const send = (method: string, path: string, token: string, body?: unknown) =>
  w.app.request(path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

describe("a person's own AI account", () => {
  it('is saved per person, the key is stored encrypted and never sent back, and a blank key keeps it', async () => {
    const alice = await person(w, 'alice@example.com');
    const bob = await person(w, 'bob@example.com');
    expect(await (await send('GET', '/api/agent/my-ai', alice.token)).json()).toMatchObject({ ai: null });

    const saved = await send('PUT', '/api/agent/my-ai', alice.token, { provider: 'openai', apiKey: 'sk-alice-secret', model: 'gpt-x', password: PW });
    expect(saved.status).toBe(200);
    const text = JSON.stringify(await saved.json());
    expect(text).not.toContain('sk-alice-secret');
    expect(JSON.parse(text).ai).toMatchObject({ provider: 'openai', model: 'gpt-x', hasKey: true });
    expect(JSON.stringify(await (await send('GET', '/api/agent/my-ai', alice.token)).json())).not.toContain('sk-alice-secret');
    expect((await one<{ key_enc: string }>(w.ctx.db, 'SELECT key_enc FROM agent_user_ai WHERE user_id = ?', alice.user.id))!.key_enc).not.toContain('sk-alice-secret');
    expect(await (await send('GET', '/api/agent/my-ai', bob.token)).json()).toMatchObject({ ai: null }); // nobody else sees it

    // blank key: keeps the saved key; only the model changes
    expect((await (await send('PUT', '/api/agent/my-ai', alice.token, { provider: 'openai', model: 'gpt-y', password: PW })).json()).ai.model).toBe('gpt-y');
    // another service needs its own key
    expect((await send('PUT', '/api/agent/my-ai', alice.token, { provider: 'gemini', model: 'g', password: PW })).status).toBe(400);
    // openai-style services need a model; Claude has a default
    expect((await send('PUT', '/api/agent/my-ai', bob.token, { provider: 'openai', apiKey: 'k', password: PW })).status).toBe(400);
    expect((await (await send('PUT', '/api/agent/my-ai', bob.token, { provider: 'anthropic', apiKey: 'k', password: PW })).json()).ai.model).toBe('claude-opus-5-5');

    expect((await send('DELETE', '/api/agent/my-ai', alice.token, { password: PW })).status).toBe(204);
    expect(await (await send('GET', '/api/agent/my-ai', alice.token)).json()).toMatchObject({ ai: null });
    expect((await w.app.request('/api/agent/my-ai')).status).toBe(401);
  });

  it('offers only services with a fixed address: a person cannot make the server call an address they type', async () => {
    const alice = await person(w, 'alice@example.com');
    for (const provider of ['custom', 'nope', '']) {
      const r = await send('PUT', '/api/agent/my-ai', alice.token, { provider, apiKey: 'k', model: 'm', baseUrl: 'http://10.0.0.5/v1', password: PW });
      expect(r.status, provider).toBe(400);
    }
    expect(await userLlm(w.ctx, alice.user.id)).toBeUndefined();
  });

  it("answers a person's chats with their own AI, and everyone else's with the server's", async () => {
    const { alice, grant } = await setup(w);
    const server = new ScriptedLlm([say('from the server'), say('from the server again')]);
    const mine = new ScriptedLlm([say('from my own AI')]);
    const a = createAssistant({ ctx: w.ctx, tools: createAgentTools(w.ctx, { maxReadBytes: 100 }), llm: server, llmFor: async (id) => (id === alice.user.id ? mine : undefined), dailyUnits: 1e6 });
    expect((await a.handle(grant.id, 'tg:1', 'hi')).text).toBe('from my own AI');
    expect(server.calls).toHaveLength(0);

    const none = createAssistant({ ctx: w.ctx, tools: createAgentTools(w.ctx, { maxReadBytes: 100 }), llm: server, llmFor: async () => undefined, dailyUnits: 1e6 });
    expect((await none.handle(grant.id, 'tg:2', 'hi')).text).toBe('from the server');
  });

  it('starts the conversation over when the person switches to another AI service', async () => {
    const { alice, grant } = await setup(w);
    const server = new ScriptedLlm([say('one'), say('two')]);
    const mine = new ScriptedLlm([say('mine')]);
    let own = false;
    const a = createAssistant({ ctx: w.ctx, tools: createAgentTools(w.ctx, { maxReadBytes: 100 }), llm: server, llmFor: async (id) => (own && id === alice.user.id ? mine : undefined), dailyUnits: 1e6 });
    await a.handle(grant.id, 'tg:1', 'first');
    await a.handle(grant.id, 'tg:1', 'second');
    expect(server.calls[1]!.messages).toHaveLength(3); // continued: first, one, second
    own = true;
    await a.handle(grant.id, 'tg:1', 'third');
    expect(mine.calls[0]!.messages).toHaveLength(1); // fresh: nothing from the other service's conversation
  });

  it('needs the password to save, replace or remove the key: a stolen session alone cannot', async () => {
    const alice = await person(w, 'alice@example.com');
    const base = { provider: 'openai', apiKey: 'sk-first', model: 'gpt-x' };
    for (const bad of [undefined, '', 'wrong-password']) {
      const r = await send('PUT', '/api/agent/my-ai', alice.token, { ...base, ...(bad === undefined ? {} : { password: bad }) });
      expect(r.status, String(bad)).toBe(401);
    }
    expect(await getKey(alice.user.id)).toBeUndefined(); // nothing was saved
    expect((await send('PUT', '/api/agent/my-ai', alice.token, { ...base, password: PW })).status).toBe(200);
    const stolen = await send('PUT', '/api/agent/my-ai', alice.token, { provider: 'openai', apiKey: 'sk-attacker', model: 'gpt-x', password: 'guess' });
    expect(stolen.status).toBe(401);
    expect((await send('DELETE', '/api/agent/my-ai', alice.token)).status).toBe(401);
    expect((await send('DELETE', '/api/agent/my-ai', alice.token, { password: 'guess' })).status).toBe(401);
    expect(await getKey(alice.user.id)).toBeDefined(); // still there, and still the first key
    expect(JSON.stringify(await (await send('GET', '/api/agent/my-ai', alice.token)).json())).toContain('"reauth":{"password":true,"code":false}');
  });

  it('is written to the person\'s own log without the key, and responses are not cached', async () => {
    const alice = await person(w, 'alice@example.com');
    await send('PUT', '/api/agent/my-ai', alice.token, { provider: 'openai', apiKey: 'sk-log-me-not', model: 'gpt-x', password: PW });
    await send('DELETE', '/api/agent/my-ai', alice.token, { password: PW });
    const log = await listAudit(w.ctx, alice.user.id);
    expect(log.map((e) => e.action).sort()).toEqual(['myai.remove', 'myai.save']);
    expect(JSON.stringify(log)).not.toContain('sk-log-me-not');
    expect((await send('GET', '/api/agent/my-ai', alice.token)).headers.get('cache-control')).toBe('no-store');
  });

  it('refuses a saved key that was copied into another person\'s row, and never repeats what a service says back', async () => {
    const alice = await person(w, 'alice@example.com');
    const bob = await person(w, 'bob@example.com');
    await send('PUT', '/api/agent/my-ai', alice.token, { provider: 'openai', apiKey: 'sk-alice', model: 'm', password: PW });
    const mine = (await getKey(alice.user.id))!;
    await send('PUT', '/api/agent/my-ai', bob.token, { provider: 'openai', apiKey: 'sk-bob', model: 'm', password: PW });
    await w.ctx.db.exec(`UPDATE agent_user_ai SET key_enc = '${mine}' WHERE user_id = '${bob.user.id}'`);
    await expect(userLlm(w.ctx, bob.user.id)).rejects.toThrow(/does not belong/);
    expect(await userLlm(w.ctx, alice.user.id)).toBeDefined();

    // a service that echoes part of the key in its error: the person only sees a category
    const echoed = explain(new Error('AI provider HTTP 401: Incorrect API key provided: sk-alice***bc12'));
    expect(echoed).not.toMatch(/sk-|bc12/);
    expect(echoed).toMatch(/refused the key/);
    expect(explain(new Error('AI provider: could not reach the service'))).toMatch(/Could not reach/);
  });
});

describe('accounts that sign in through LDAP / OIDC', () => {
  it('have no password to ask for, so only a two-step code (if they use one) is needed', async () => {
    const sso = await person(w, 'sso@example.com');
    await w.ctx.db.exec(`INSERT INTO identities(provider,subject,user_id,created_at,last_login_at) VALUES ('oidc','sub-1','${sso.user.id}',1,1)`);
    expect((await (await send('GET', '/api/agent/my-ai', sso.token)).json()).reauth).toEqual({ password: false, code: false });
    expect((await send('PUT', '/api/agent/my-ai', sso.token, { provider: 'openai', apiKey: 'sk-sso', model: 'm' })).status).toBe(200);
    expect((await send('DELETE', '/api/agent/my-ai', sso.token)).status).toBe(204);
  });
});

describe('which address each service is called at', () => {
  it('uses the service\'s own fixed address and sends the key only as a header', async () => {
    const alice = await person(w, 'alice@example.com');
    const seen: Array<{ url: string; auth: string | null; body: string }> = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      seen.push({ url: String(url), auth: new Headers(init.headers).get('authorization'), body: String(init.body) });
      return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] }));
    });
    try {
      for (const [provider, host] of [['openai', 'api.openai.com'], ['gemini', 'generativelanguage.googleapis.com'], ['openrouter', 'openrouter.ai']] as const) {
        await send('PUT', '/api/agent/my-ai', alice.token, { provider, apiKey: `sk-${provider}`, model: 'm', password: PW });
        expect(await (await send('POST', '/api/agent/my-ai/test', alice.token)).json()).toEqual({ ok: true });
        const call = seen.at(-1)!;
        expect(new URL(call.url).host, provider).toBe(host);
        expect(call.auth).toBe(`Bearer sk-${provider}`);
        expect(call.body).not.toContain(`sk-${provider}`);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

const getKey = async (userId: string) => (await one<{ key_enc: string }>(w.ctx.db, 'SELECT key_enc FROM agent_user_ai WHERE user_id = ?', userId))?.key_enc;
