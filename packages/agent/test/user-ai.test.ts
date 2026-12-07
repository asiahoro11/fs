import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { one } from '@fs/core';
import { createAssistant } from '../src/agent/assistant';
import { createAgentTools } from '../src/agent/tools';
import { userLlm } from '../src/agent/userai';
import { person, say, ScriptedLlm, setup, world, type World } from './helpers';

let w: World;
beforeEach(async () => (w = await world()));
afterEach(() => w.close());

const send = (method: string, path: string, token: string, body?: unknown) =>
  w.app.request(path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

describe("a person's own AI account", () => {
  it('is saved per person, the key is stored encrypted and never sent back, and a blank key keeps it', async () => {
    const alice = await person(w, 'alice@example.com');
    const bob = await person(w, 'bob@example.com');
    expect(await (await send('GET', '/api/agent/my-ai', alice.token)).json()).toEqual({ ai: null });

    const saved = await send('PUT', '/api/agent/my-ai', alice.token, { provider: 'openai', apiKey: 'sk-alice-secret', model: 'gpt-x' });
    expect(saved.status).toBe(200);
    const text = JSON.stringify(await saved.json());
    expect(text).not.toContain('sk-alice-secret');
    expect(JSON.parse(text).ai).toMatchObject({ provider: 'openai', model: 'gpt-x', hasKey: true });
    expect(JSON.stringify(await (await send('GET', '/api/agent/my-ai', alice.token)).json())).not.toContain('sk-alice-secret');
    expect((await one<{ key_enc: string }>(w.ctx.db, 'SELECT key_enc FROM agent_user_ai WHERE user_id = ?', alice.user.id))!.key_enc).not.toContain('sk-alice-secret');
    expect(await (await send('GET', '/api/agent/my-ai', bob.token)).json()).toEqual({ ai: null }); // nobody else sees it

    // blank key: keeps the saved key; only the model changes
    expect((await (await send('PUT', '/api/agent/my-ai', alice.token, { provider: 'openai', model: 'gpt-y' })).json()).ai.model).toBe('gpt-y');
    // another service needs its own key
    expect((await send('PUT', '/api/agent/my-ai', alice.token, { provider: 'gemini', model: 'g' })).status).toBe(400);
    // openai-style services need a model; Claude has a default
    expect((await send('PUT', '/api/agent/my-ai', bob.token, { provider: 'openai', apiKey: 'k' })).status).toBe(400);
    expect((await (await send('PUT', '/api/agent/my-ai', bob.token, { provider: 'anthropic', apiKey: 'k' })).json()).ai.model).toBe('claude-opus-5-5');

    expect((await send('DELETE', '/api/agent/my-ai', alice.token)).status).toBe(204);
    expect(await (await send('GET', '/api/agent/my-ai', alice.token)).json()).toEqual({ ai: null });
    expect((await w.app.request('/api/agent/my-ai')).status).toBe(401);
  });

  it('offers only services with a fixed address: a person cannot make the server call an address they type', async () => {
    const alice = await person(w, 'alice@example.com');
    for (const provider of ['custom', 'nope', '']) {
      const r = await send('PUT', '/api/agent/my-ai', alice.token, { provider, apiKey: 'k', model: 'm', baseUrl: 'http://10.0.0.5/v1' });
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
});
