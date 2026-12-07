import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { files } from '@fs/core';
import { createAssistant } from '../src/agent/assistant';
import { createPairing } from '../src/agent/chats';
import { createDiscordGateway, discordBotApi, isDiscordCdn, splitDiscord, type DcInteraction, type DcMessage, type DcSocket, type DiscordApi } from '../src/agent/discord';
import { createAgentTools } from '../src/agent/tools';
import type { Button } from '../src/agent/chat';
import { callTool, names, say, ScriptedLlm, setup, world, type World } from './helpers';

class FakeApi implements DiscordApi {
  sent: Array<{ channelId: string; text: string; buttons?: Button[][] }> = [];
  responses: Array<{ id: string; body: Record<string, unknown> }> = [];
  async gatewayUrl() { return 'wss://gateway.test'; }
  async send(channelId: string, text: string, buttons?: Button[][]) { this.sent.push({ channelId, text, ...(buttons ? { buttons } : {}) }); }
  async typing() {}
  async dm(userId: string) { return `dm-${userId}`; }
  async respond(id: string, _t: string, body: Record<string, unknown>) { this.responses.push({ id, body }); }
  async download() { return Buffer.from('OggS'); }
  to(channelId: string) { return this.sent.filter((m) => m.channelId === channelId); }
}

let w: World;
let api: FakeApi;
let clock: number;
beforeEach(async () => {
  w = await world();
  api = new FakeApi();
  clock = Date.UTC(2026, 11, 1, 12, 0, 0);
});
afterEach(() => w.close());

const dm = (user: string, content: string, over: Partial<DcMessage> = {}): DcMessage => ({
  id: '1', channel_id: `dm-${user}`, content, timestamp: new Date(clock).toISOString(), author: { id: user }, ...over,
});
const press = (user: string, data: string, over: Partial<DcInteraction> = {}): DcInteraction => ({ id: 'i1', token: 'tok', type: 3, channel_id: `dm-${user}`, user: { id: user }, data: { custom_id: data }, ...over });
function build(llm: ScriptedLlm) {
  const tools = createAgentTools(w.ctx);
  const assistant = createAssistant({ ctx: w.ctx, tools, llm, dailyUnits: 1e6 });
  return createDiscordGateway({ ctx: w.ctx, api, assistant, tools, now: () => clock });
}
const code = async (s: Awaited<ReturnType<typeof setup>>) => (await createPairing(w.ctx, s.alice.user, s.grant.id)).code;

describe('who is served', () => {
  it('a stranger gets one hint and never reaches the model; servers, bots and old messages are ignored', async () => {
    const llm = new ScriptedLlm([say('no')]);
    const gw = build(llm);
    await gw.handleMessage(dm('u1', 'list my files'));
    await gw.handleMessage(dm('u1', 'hello?'));
    expect(api.to('dm-u1')).toHaveLength(1);
    expect(api.to('dm-u1')[0]!.text).toMatch(/not linked/);
    await gw.handleMessage(dm('u2', 'hi', { guild_id: 'g1' }));
    await gw.handleMessage(dm('u3', 'hi', { author: { id: 'u3', bot: true } }));
    await gw.handleMessage(dm('u4', 'hi', { timestamp: new Date(clock - 10 * 60_000).toISOString() }));
    expect(api.sent).toHaveLength(1);
    expect(llm.calls).toHaveLength(0);
  });

  it('!pair CODE and /pair CODE both link the person, then text goes to the assistant', async () => {
    const s = await setup(w);
    const gw = build(new ScriptedLlm([callTool('list_folder', {}), say('Two things in there.')]));
    await gw.handleMessage(dm('u1', `!pair ${await code(s)}`));
    expect(api.to('dm-u1')[0]!.text).toMatch(/Linked to "phone"/);
    await gw.handleMessage(dm('u1', 'what is in my folder?'));
    expect(api.to('dm-u1').at(-1)!.text).toBe('Two things in there.');
  });
});

describe('deleting needs the button', () => {
  async function asked() {
    const s = await setup(w);
    const gw = build(new ScriptedLlm([callTool('request_trash', { node_id: s.notes.id }), say('I asked you to confirm.')]));
    await gw.handleMessage(dm('u1', `/pair ${await code(s)}`));
    api.sent.length = 0;
    await gw.handleMessage(dm('u1', 'delete notes.txt'));
    const prompt = api.to('dm-u1').find((m) => m.buttons)!;
    return { ...s, gw, prompt, id: prompt.buttons![0]![0]!.data.slice(2) };
  }

  it('nothing changes until Confirm is pressed by the paired person, once only', async () => {
    const { gw, alice, work, id } = await asked();
    await gw.handleInteraction(press('u9', `c:${id}`)); // someone else
    expect(await names(w, alice.user, work)).toContain('notes.txt');
    expect(api.responses.at(-1)!.body).toEqual({ type: 6 });
    await gw.handleInteraction(press('u1', `c:${id}`, { guild_id: 'g1' })); // a server channel
    expect(await names(w, alice.user, work)).toContain('notes.txt');
    await gw.handleInteraction(press('u1', `c:${id}`));
    expect(await names(w, alice.user, work)).not.toContain('notes.txt');
    expect(api.responses.at(-1)!.body).toEqual({ type: 7, data: { components: [] } });
    expect(api.to('dm-u1').at(-1)!.text).toMatch(/trash/);
    expect((await files.listTrash(w.ctx, alice.user)).map((n) => n.name)).toEqual(['notes.txt']);
    await gw.handleInteraction(press('u1', `c:${id}`));
    expect(api.to('dm-u1').at(-1)!.text).toMatch(/Nothing waiting/);
  });

  it('Cancel leaves the file', async () => {
    const { gw, alice, work, id } = await asked();
    await gw.handleInteraction(press('u1', `x:${id}`));
    expect(await names(w, alice.user, work)).toContain('notes.txt');
  });
});

describe('the REST client', () => {
  it('sends the bot token as a header only, never in the URL, and errors do not contain it', async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const f = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(JSON.stringify({ message: 'Missing Access' }), { status: 403 });
    }) as unknown as typeof fetch;
    const rest = discordBotApi('SECRET-TOKEN', f);
    await expect(rest.send('123', 'hi', [[{ text: 'ok', data: 'c:abc' }]])).rejects.toThrow(/Missing Access/);
    expect(seen[0]!.url).toBe('https://discord.com/api/v10/channels/123/messages');
    expect(seen[0]!.url).not.toContain('SECRET');
    expect((seen[0]!.init.headers as Record<string, string>).authorization).toBe('Bot SECRET-TOKEN');
    const body = JSON.parse(seen[0]!.init.body as string);
    expect(body.allowed_mentions).toEqual({ parse: [] });
    expect(body.components[0].components[0]).toMatchObject({ type: 2, style: 3, custom_id: 'c:abc' });
    await expect(rest.send('123', 'hi')).rejects.not.toThrow(/SECRET/);
  });

  it('downloads only from Discord, and splits long text', async () => {
    expect(isDiscordCdn('https://cdn.discordapp.com/attachments/1/2/voice.ogg')).toBe(true);
    expect(isDiscordCdn('https://media.discordapp.net/x')).toBe(true);
    for (const bad of ['http://cdn.discordapp.com/x', 'https://evil.example/x', 'https://discordapp.com.evil.example/x', 'not a url']) expect(isDiscordCdn(bad), bad).toBe(false);
    await expect(discordBotApi('t').download('https://evil.example/x', 100)).rejects.toThrow(/not a Discord address/);
    const parts = splitDiscord(('x'.repeat(100) + '\n').repeat(40));
    expect(parts.every((p) => p.length <= 1900)).toBe(true);
    expect(parts.join('\n').replace(/\n+/g, '')).toBe('x'.repeat(4000));
  });
});

describe('the connection', () => {
  class FakeSocket implements DcSocket {
    sent: Array<{ op: number; d: any }> = [];
    closed: number | undefined;
    onmessage: DcSocket['onmessage'] = null;
    onclose: DcSocket['onclose'] = null;
    send(d: string) { this.sent.push(JSON.parse(d)); }
    close(code?: number) { this.closed = code; this.onclose?.({ code: code ?? 1000 }); }
    push(p: unknown) { this.onmessage?.({ data: JSON.stringify(p) }); }
  }
  const tick = () => new Promise((r) => setTimeout(r, 5));

  it('identifies for direct messages, hears messages after READY, resumes after a drop, and stops for good on a bad token', async () => {
    const sockets: FakeSocket[] = [];
    const s = await setup(w);
    const tools = createAgentTools(w.ctx);
    const assistant = createAssistant({ ctx: w.ctx, tools, llm: new ScriptedLlm([]), dailyUnits: 1e6 });
    const gw = createDiscordGateway({ ctx: w.ctx, api, assistant, tools, now: () => clock, token: 'TOK', retryMs: 1, socket: () => { const k = new FakeSocket(); sockets.push(k); return k; } });
    const run = gw.start();
    await tick();
    sockets[0]!.push({ op: 10, d: { heartbeat_interval: 60_000 } });
    expect(sockets[0]!.sent[0]).toMatchObject({ op: 2, d: { token: 'TOK', intents: 4096 } });
    sockets[0]!.push({ op: 0, s: 1, t: 'READY', d: { session_id: 'S', resume_gateway_url: 'wss://resume.test', user: { id: 'BOT' } } });
    sockets[0]!.push({ op: 0, s: 2, t: 'MESSAGE_CREATE', d: dm('u1', 'hello') });
    await tick();
    expect(api.to('dm-u1')[0]!.text).toMatch(/not linked/);
    sockets[0]!.push({ op: 0, s: 3, t: 'MESSAGE_CREATE', d: dm('BOT', 'my own message') }); // never answers itself
    await tick();
    expect(api.to('dm-BOT')).toHaveLength(0);

    sockets[0]!.close(1006); // dropped
    await tick(); await tick();
    expect(sockets).toHaveLength(2);
    sockets[1]!.push({ op: 10, d: { heartbeat_interval: 60_000 } });
    expect(sockets[1]!.sent[0]).toEqual({ op: 6, d: { token: 'TOK', session_id: 'S', seq: 3 } });

    sockets[1]!.close(4004); // Discord says the token is wrong
    await run.done;
    expect(sockets).toHaveLength(2);
    expect(s.grant.id).toBeTruthy();
  });
});
