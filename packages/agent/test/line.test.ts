import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, files } from '@fs/core';
import { createAssistant } from '../src/agent/assistant';
import { createPairing } from '../src/agent/chats';
import { createLineGateway, lineBotApi, verifyLineSignature, type LineApi, type LineMessage } from '../src/agent/line';
import { agentPlugin } from '../src/agent/plugin';
import type { Transcriber } from '../src/agent/stt';
import { createAgentTools } from '../src/agent/tools';
import { callTool, names, put, say, ScriptedLlm, setup, world, type World } from './helpers';

const SECRET = 'line-channel-secret';
const sign = (body: string | Buffer, secret = SECRET) => createHmac('sha256', secret).update(body).digest('base64');

class FakeLine implements LineApi {
  replies: Array<{ token: string; messages: LineMessage[] }> = [];
  pushes: Array<{ to: string; messages: LineMessage[] }> = [];
  contents: Array<{ id: string; maxBytes: number }> = [];
  loadings: string[] = [];
  failReply = false;
  async reply(token: string, messages: LineMessage[]) {
    if (this.failReply) throw new Error('line reply: HTTP 400 (Invalid reply token)');
    this.replies.push({ token, messages });
  }
  async push(to: string, messages: LineMessage[]) { this.pushes.push({ to, messages }); }
  async content(id: string, maxBytes: number) { this.contents.push({ id, maxBytes }); return Buffer.from('m4a-bytes'); }
  async loading(chatId: string) { this.loadings.push(chatId); }
  /** Everything sent to one person, in order, as plain text (buttons shown as [label|label]). */
  said(user: string): string[] {
    const flat = (m: LineMessage) => (m.type === 'text' ? m.text : `${m.template.text} [${m.template.actions.map((a) => a.label).join('|')}]`);
    return [...this.replies.flatMap((r) => r.messages), ...this.pushes.filter((p) => p.to === user).flatMap((p) => p.messages)].map(flat);
  }
}
class FakeStt implements Transcriber {
  calls: Array<{ filename: string; mime: string }> = [];
  constructor(public result = 'list my files') {}
  async transcribe(_a: Buffer, o: { filename: string; mime: string }) { this.calls.push(o); return this.result; }
}

let w: World;
let api: FakeLine;
let clock: number;
let n = 0;
beforeEach(async () => {
  w = await world();
  api = new FakeLine();
  clock = Date.UTC(2026, 11, 1, 12, 0, 0);
});
afterEach(() => w.close());

const base = (user: string, over: Record<string, unknown> = {}) => ({ mode: 'active', timestamp: clock, webhookEventId: `ev${++n}`, replyToken: `rt${n}`, source: { type: 'user', userId: user }, ...over });
const text = (user: string, t: string, over = {}) => ({ type: 'message', ...base(user, over), message: { id: `m${n}`, type: 'text', text: t } });
const audio = (user: string, durationMs = 5000, over = {}) => ({ type: 'message', ...base(user, over), message: { id: `a${n}`, type: 'audio', duration: durationMs } });
const postback = (user: string, data: string) => ({ type: 'postback', ...base(user), postback: { data } });

function build(llm: ScriptedLlm, over: { stt?: Transcriber; perMinute?: number } = {}) {
  const tools = createAgentTools(w.ctx);
  const assistant = createAssistant({ ctx: w.ctx, tools, llm, dailyUnits: 1e6 });
  const gw = createLineGateway({ ctx: w.ctx, api, assistant, tools, channelSecret: SECRET, now: () => clock, ...over });
  const send = async (...events: unknown[]) => {
    const body = Buffer.from(JSON.stringify({ destination: 'Ubot', events }));
    const r = await gw.handleWebhook(body, sign(body));
    await r.done;
    return r.status;
  };
  return { gw, send };
}
const pairCode = async (grantId: string, alice: { user: Parameters<typeof createPairing>[1] }) => (await createPairing(w.ctx, alice.user, grantId)).code;

describe('the signature is the only credential', () => {
  it('accepts the right signature over the exact bytes, and nothing else', () => {
    const body = Buffer.from('{"events":[]}');
    expect(verifyLineSignature(SECRET, body, sign(body))).toBe(true);
    expect(verifyLineSignature(SECRET, body, sign(body, 'other-secret'))).toBe(false);
    expect(verifyLineSignature(SECRET, Buffer.from('{"events":[] }'), sign(body))).toBe(false); // one byte different
    expect(verifyLineSignature(SECRET, body, undefined)).toBe(false);
    expect(verifyLineSignature(SECRET, body, '')).toBe(false);
    expect(verifyLineSignature(SECRET, body, 'not base64 !!')).toBe(false);
    expect(verifyLineSignature(SECRET, body, sign(body).slice(0, 10))).toBe(false); // truncated
  });

  it('a bad signature gets 401 and nothing in the body is looked at or acted on', async () => {
    const { gw } = build(new ScriptedLlm([say('never')]));
    const body = Buffer.from(JSON.stringify({ events: [text('U1', 'hello')] }));
    for (const sig of [undefined, 'AAAA', sign(body, 'wrong')]) {
      const r = await gw.handleWebhook(body, sig);
      expect(r.status).toBe(401);
      await r.done;
    }
    expect(api.replies).toHaveLength(0);
    expect(api.pushes).toHaveLength(0);
  });

  it('a signed body that is not LINE\'s JSON gets 400; the console "Verify" request (no events) gets 200', async () => {
    const { gw } = build(new ScriptedLlm([]));
    for (const raw of ['not json', '{"nope":1}', '{"events":"x"}']) {
      const b = Buffer.from(raw);
      expect((await gw.handleWebhook(b, sign(b))).status).toBe(400);
    }
    const ok = Buffer.from('{"destination":"Ubot","events":[]}');
    expect((await gw.handleWebhook(ok, sign(ok))).status).toBe(200);
  });
});

describe('which events are served', () => {
  it('only 1:1 chats, live events, once each, and not stale ones', async () => {
    const { send } = build(new ScriptedLlm([]));
    await send(text('U1', 'hi', { source: { type: 'group', groupId: 'G1', userId: 'U1' } }));
    await send(text('U1', 'hi', { source: { type: 'room', roomId: 'R1', userId: 'U1' } }));
    await send(text('U1', 'hi', { mode: 'standby' }));
    await send(text('U1', 'hi', { timestamp: clock - 10 * 60_000 }));
    expect(api.replies).toHaveLength(0);
    await send({ type: 'message', ...base('U1'), message: { id: 's1', type: 'sticker' } });
    expect(api.replies).toHaveLength(0); // stickers are ignored
    await send({ type: 'message', ...base('U1'), message: { id: 'i1', type: 'image' } });
    expect(api.replies).toHaveLength(1); // a stranger's photo only gets the how-to-link hint (and is not downloaded)
    api.replies.length = 0;
  });

  it('an event LINE delivers twice is acted on once (it would otherwise cost two model calls and could repeat an action)', async () => {
    const { grant, alice } = await setup(w);
    const llm = new ScriptedLlm([say('first'), say('second')]);
    const { send } = build(llm);
    await send(text('U1', `/pair ${await pairCode(grant.id, alice)}`));
    const dup = text('U1', 'hello');
    await send(dup);
    await send(dup, dup); // LINE redelivering, in this request and in the next
    expect(llm.calls).toHaveLength(1);
    expect(api.said('U1').filter((t) => t === 'first')).toHaveLength(1);
    await send(text('U1', 'a different message'));
    expect(llm.calls).toHaveLength(2);
  });
});

describe('pairing and talking', () => {
  it('a stranger gets one hint; /pair with a web code links the user; the model then answers through the reply token', async () => {
    const { grant, alice } = await setup(w);
    const llm = new ScriptedLlm([say('Here you go.')]);
    const { send } = build(llm);
    await send(text('U1', 'list my files'));
    expect(api.said('U1')).toHaveLength(1);
    expect(api.said('U1')[0]).toMatch(/not linked/);
    expect(llm.calls).toHaveLength(0);
    await send(text('U1', `/pair ${await pairCode(grant.id, alice)}`));
    expect(api.said('U1').at(-1)).toMatch(/Linked to "phone"/);
    await send(text('U1', 'list my files'));
    expect(api.said('U1').at(-1)).toBe('Here you go.');
    expect(api.pushes).toHaveLength(0); // everything went out on the free reply tokens
    expect(api.replies.every((r, i) => r.token === `rt${[1, 2, 3][i] ?? ''}` || r.token.startsWith('rt'))).toBe(true);
    expect(api.loadings).toContain('U1'); // the loading animation while the model works
  });

  it('wrong codes are throttled like on Telegram', async () => {
    const { send } = build(new ScriptedLlm([]));
    for (let i = 0; i < 6; i++) await send(text('U9', `/pair AAAA-AAA${i}`));
    expect(api.said('U9').filter((t) => /invalid/.test(t))).toHaveLength(5);
    expect(api.said('U9').at(-1)).toMatch(/Too many attempts/);
  });

  it('adding the bot as a friend shows how to link; blocking it forgets the link', async () => {
    const { grant, alice } = await setup(w);
    const { send } = build(new ScriptedLlm([say('hi')]));
    await send({ type: 'follow', ...base('U1') });
    expect(api.said('U1')[0]).toMatch(/not linked/);
    await send(text('U1', `/pair ${await pairCode(grant.id, alice)}`));
    await send({ type: 'unfollow', mode: 'active', timestamp: clock, webhookEventId: 'u1', source: { type: 'user', userId: 'U1' } });
    api.replies.length = 0;
    await send(text('U1', 'are you there'));
    expect(api.said('U1')[0]).toMatch(/not linked/); // blocked and unblocked: pair again
  });

  it('a reply that LINE refuses (token expired) falls back to push, and nothing is lost', async () => {
    const { grant, alice } = await setup(w);
    const { send } = build(new ScriptedLlm([say('late answer')]));
    await send(text('U1', `/pair ${await pairCode(grant.id, alice)}`));
    api.replies.length = 0;
    api.failReply = true;
    await send(text('U1', 'slow question'));
    expect(api.replies).toHaveLength(0);
    expect(api.pushes).toEqual([{ to: 'U1', messages: [{ type: 'text', text: 'late answer' }] }]);
  });

  it('more than five messages: five in the reply, the rest pushed; long text is split under the limit', async () => {
    const { grant, alice } = await setup(w);
    const long = Array.from({ length: 270 }, () => 'a'.repeat(99)).join('\n');
    const { send } = build(new ScriptedLlm([say(long)]));
    await send(text('U1', `/pair ${await pairCode(grant.id, alice)}`));
    api.replies.length = 0;
    await send(text('U1', 'tell me everything'));
    const all = [...api.replies.flatMap((r) => r.messages), ...api.pushes.flatMap((p) => p.messages)];
    expect(api.replies[0]!.messages).toHaveLength(5);
    expect(api.pushes).toHaveLength(1);
    expect(all.every((m) => m.type === 'text' && m.text.length <= 4500)).toBe(true);
    expect(all.map((m) => (m.type === 'text' ? m.text : '')).join('\n')).toBe(long);
  });
});

describe('deleting needs the button', () => {
  async function asked(fileName?: string) {
    const s = await setup(w);
    const target = fileName ? await put(w, s.alice.user, s.work, fileName, 'x') : s.notes;
    const llm = new ScriptedLlm([callTool('request_trash', { node_id: target.id }), say('I asked you to confirm.')]);
    const b = build(llm);
    await b.send(text('U1', `/pair ${await pairCode(s.grant.id, s.alice)}`));
    api.replies.length = 0;
    await b.send(text('U1', 'delete it'));
    const tpl = api.replies.flatMap((r) => r.messages).find((m) => m.type === 'template');
    return { ...s, ...b, tpl: tpl as Extract<LineMessage, { type: 'template' }> };
  }

  it('sends a buttons message with two postback actions; nothing changes until Confirm is pressed, then once only', async () => {
    const { send, tpl, alice, work } = await asked();
    expect(tpl.template.text).toContain('notes.txt');
    expect(tpl.template.actions.map((a) => a.label)).toEqual(['確認 Confirm', '取消 Cancel']);
    expect(tpl.template.actions.every((a) => a.type === 'postback' && /^[cx]:[0-9a-f-]{36}$/.test(a.data))).toBe(true);
    expect(await names(w, alice.user, work)).toContain('notes.txt');
    api.replies.length = 0;
    await send(postback('U1', tpl.template.actions[0]!.data));
    expect(await names(w, alice.user, work)).not.toContain('notes.txt');
    expect(api.said('U1').at(-1)).toMatch(/trash/);
    api.replies.length = 0;
    await send(postback('U1', tpl.template.actions[0]!.data)); // a second press
    expect(api.said('U1').at(-1)).toMatch(/Nothing waiting/);
    expect((await files.listTrash(w.ctx, alice.user)).map((x) => x.name)).toEqual(['notes.txt']);
  });

  it('Cancel leaves the file; a press from someone not linked does nothing', async () => {
    const { send, tpl, alice, work } = await asked();
    await send(postback('U2', tpl.template.actions[0]!.data)); // another LINE user with the id
    expect(await names(w, alice.user, work)).toContain('notes.txt');
    api.replies.length = 0;
    await send(postback('U1', tpl.template.actions[1]!.data));
    expect(api.said('U1').at(-1)).toMatch(/Cancelled|已取消/);
    await send(postback('U1', tpl.template.actions[0]!.data));
    expect(await names(w, alice.user, work)).toContain('notes.txt');
    await send(postback('U1', 'garbage'), postback('U1', 'c:00000000-0000-0000-0000-000000000000'));
    expect(await names(w, alice.user, work)).toContain('notes.txt');
  });

  it('a question longer than the button limit goes out in full, with a short question on the buttons', async () => {
    const long = 'x'.repeat(200) + '.txt';
    const { tpl, api: _a } = await asked(long).then((r) => ({ tpl: r.tpl, api }));
    expect(tpl.template.text).toBe('請確認\nPlease confirm');
    const full = api.said('U1').find((t) => t.includes(long));
    expect(full).toBeTruthy();
    expect(tpl.template.actions).toHaveLength(2);
  });
});

describe('voice', () => {
  async function paired(llm: ScriptedLlm, stt?: FakeStt) {
    const s = await setup(w);
    const b = build(llm, stt ? { stt } : {});
    await b.send(text('U1', `/pair ${await pairCode(s.grant.id, s.alice)}`));
    api.replies.length = 0;
    return { ...s, ...b };
  }

  it('downloads the audio message, transcribes it as m4a, shows what was heard, then answers — in one reply', async () => {
    const stt = new FakeStt('列出資料夾');
    const llm = new ScriptedLlm([say('There are 2 items.')]);
    const { send } = await paired(llm, stt);
    await send(audio('U1', 7200));
    expect(api.contents).toEqual([{ id: expect.stringMatching(/^a/), maxBytes: 5 * 1024 * 1024 }]);
    expect(stt.calls).toEqual([{ filename: 'voice.m4a', mime: 'audio/m4a' }]);
    expect(api.replies).toHaveLength(1);
    expect(api.replies[0]!.messages.map((m) => (m.type === 'text' ? m.text : ''))).toEqual(['🎤 「列出資料夾」', 'There are 2 items.']);
    expect(llm.calls[0]!.messages[0]!.content).toBe('[Voice message, transcribed automatically; it may contain recognition errors] 列出資料夾');
  });

  it('unpaired: hint only, nothing downloaded; no speech service: says so; too long: refused before download', async () => {
    const s = await setup(w);
    const withStt = build(new ScriptedLlm([]), { stt: new FakeStt() });
    const withoutStt = build(new ScriptedLlm([]));
    await withStt.send(audio('U7'));
    expect(api.said('U7')[0]).toMatch(/not linked/);
    expect(api.contents).toHaveLength(0);

    await withStt.send(text('U1', `/pair ${await pairCode(s.grant.id, s.alice)}`)); // pairing is in the database: every gateway sees it
    api.replies.length = 0;
    await withoutStt.send(audio('U1'));
    expect(api.said('U1').at(-1)).toMatch(/not enabled/);
    await withStt.send(audio('U1', 200_000));
    expect(api.said('U1').at(-1)).toMatch(/too long/);
    expect(api.contents).toHaveLength(0);
  });
});

describe('the Messaging API client', () => {
  const TOKEN = 'LINE-ACCESS-TOKEN-SECRET';
  const j = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));

  it('sends reply, push and loading requests with the token only in the header', async () => {
    const seen: Array<{ url: string; auth: string | null; body: unknown }> = [];
    const c = lineBotApi(TOKEN, (async (url: string, init: RequestInit) => {
      seen.push({ url, auth: new Headers(init.headers).get('authorization'), body: JSON.parse(init.body as string) });
      return j({});
    }) as unknown as typeof fetch);
    await c.reply('rt', [{ type: 'text', text: 'hi' }]);
    await c.push('U1', [{ type: 'text', text: 'yo' }]);
    await c.loading('U1', 20);
    expect(seen.map((s) => s.url)).toEqual(['https://api.line.me/v2/bot/message/reply', 'https://api.line.me/v2/bot/message/push', 'https://api.line.me/v2/bot/chat/loading/start']);
    expect(seen.every((s) => s.auth === `Bearer ${TOKEN}`)).toBe(true);
    expect(seen[0]!.body).toEqual({ replyToken: 'rt', messages: [{ type: 'text', text: 'hi' }] });
    expect(seen[1]!.body).toEqual({ to: 'U1', messages: [{ type: 'text', text: 'yo' }] });
    expect(seen[2]!.body).toEqual({ chatId: 'U1', loadingSeconds: 20 });
    expect(JSON.stringify(seen.map((s) => s.body))).not.toContain(TOKEN);
  });

  it('errors say what LINE said (status and its short message) but never the token', async () => {
    const quota = lineBotApi(TOKEN, (() => j({ message: 'You have reached your monthly limit.' }, 429)) as unknown as typeof fetch);
    const err = (await quota.push('U1', [{ type: 'text', text: 'x' }]).catch((e: Error) => e)) as Error;
    expect(err.message).toBe('line push: HTTP 429 (You have reached your monthly limit.)');
    const down = lineBotApi(TOKEN, (() => Promise.reject(new TypeError(`fetch failed Bearer ${TOKEN}`))) as unknown as typeof fetch);
    const err2 = (await down.reply('rt', []).catch((e: Error) => e)) as Error;
    expect(err2.message).toBe('line reply: network error');
    expect(JSON.stringify([err.message, err2.message])).not.toContain('SECRET');
  });

  it('downloads message content within the size limit only', async () => {
    let url = '';
    const ok = lineBotApi(TOKEN, (async (u: string) => ((url = u), new Response(new Uint8Array(20)))) as unknown as typeof fetch);
    expect((await ok.content('a/1', 1000)).length).toBe(20);
    expect(url).toBe('https://api-data.line.me/v2/bot/message/a%2F1/content');
    const big = lineBotApi(TOKEN, (async () => new Response(new Uint8Array(5000))) as unknown as typeof fetch);
    await expect(big.content('1', 1000)).rejects.toThrow('too large');
    const declared = lineBotApi(TOKEN, (async () => new Response(new Uint8Array(10), { headers: { 'content-length': '9999' } })) as unknown as typeof fetch);
    await expect(declared.content('1', 1000)).rejects.toThrow('too large');
    const missing = lineBotApi(TOKEN, (async () => new Response('no', { status: 404 })) as unknown as typeof fetch);
    await expect(missing.content('1', 1000)).rejects.toThrow('line content: HTTP 404');
  });
});

describe('the public webhook route', () => {
  it('needs no sign-in, only the signature; refuses forged, oversized and unrouted requests', async () => {
    const { grant, alice } = await setup(w);
    const llm = new ScriptedLlm([say('pong')]);
    const tools = createAgentTools(w.ctx);
    const assistant = createAssistant({ ctx: w.ctx, tools, llm, dailyUnits: 1e6 });
    const gw = createLineGateway({ ctx: w.ctx, api, assistant, tools, channelSecret: SECRET });
    const app = createApp(w.ctx, [agentPlugin({ lineWebhook: gw.handleWebhook })]);
    const post = (body: string, sig?: string) => app.request('/agent/line/webhook', { method: 'POST', headers: { ...(sig ? { 'x-line-signature': sig } : {}), 'content-type': 'application/json' }, body });

    const body = JSON.stringify({ events: [{ ...text('U1', `/pair ${await pairCode(grant.id, alice)}`), timestamp: Date.now() }] });
    expect((await post(body)).status).toBe(401);
    expect((await post(body, sign(body, 'forged'))).status).toBe(401);
    expect((await post(body, sign(body))).status).toBe(200);
    await new Promise((r) => setTimeout(r, 200)); // events are worked through after the 200
    expect(api.said('U1').join('\n')).toMatch(/Linked/);

    const huge = 'x'.repeat(300 * 1024);
    expect((await post(huge, sign(huge))).status).toBe(413);

    const off = createApp(w.ctx, [agentPlugin()]);
    expect((await off.request('/agent/line/webhook', { method: 'POST', body: '{}' })).status).toBe(404);
  });
});
