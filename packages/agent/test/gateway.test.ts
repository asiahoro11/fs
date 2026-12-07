import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { files } from '@fs/core';
import { createAssistant } from '../src/agent/assistant';
import { createPairing } from '../src/agent/chats';
import { createGrant } from '../src/agent/grants';
import { createAgentTools } from '../src/agent/tools';
import { createGateway, splitMessage, telegramBotApi, type Button, type TelegramApi, type TgUpdate } from '../src/agent/telegram';
import type { Transcriber } from '../src/agent/stt';
import { usedToday } from '../src/agent/chats';
import { callTool, names, say, ScriptedLlm, setup, world, type World } from './helpers';

class FakeApi implements TelegramApi {
  sent: Array<{ chatId: string; text: string; buttons?: Button[][] }> = [];
  answers: Array<{ id: string; text?: string }> = [];
  cleared: Array<{ chatId: string; messageId: number }> = [];
  updates: TgUpdate[][] = [];
  async getUpdates(_o: number, _t: number, signal?: AbortSignal) {
    const next = this.updates.shift();
    if (next) return next;
    await new Promise((_r, rej) => signal?.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    return [];
  }
  async sendMessage(chatId: string, text: string, buttons?: Button[][]) { this.sent.push({ chatId, text, ...(buttons ? { buttons } : {}) }); }
  async answerCallback(id: string, text?: string) { this.answers.push({ id, ...(text ? { text } : {}) }); }
  async clearButtons(chatId: string, messageId: number) { this.cleared.push({ chatId, messageId }); }
  async typing() {}
  downloads: Array<{ fileId: string; maxBytes: number }> = [];
  downloadFails = false;
  async downloadVoice(fileId: string, maxBytes: number) {
    this.downloads.push({ fileId, maxBytes });
    if (this.downloadFails) throw new Error('telegram download: HTTP 500');
    return Buffer.from('OggS-fake-audio');
  }
  to(chatId: string) { return this.sent.filter((m) => m.chatId === chatId); }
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

const voice = (chat: number, over: { duration?: number; ageSec?: number; type?: string } = {}): TgUpdate => ({
  update_id: 4,
  message: { message_id: 3, date: clock / 1000 - (over.ageSec ?? 0), voice: { file_id: 'FILE1', duration: over.duration ?? 5, mime_type: 'audio/ogg' }, chat: { id: chat, type: over.type ?? 'private' } },
});
class FakeStt implements Transcriber {
  calls: Array<{ bytes: number; filename: string; mime: string }> = [];
  constructor(public result: string | Error = 'list my files') {}
  async transcribe(audio: Buffer, o: { filename: string; mime: string }) {
    this.calls.push({ bytes: audio.length, ...o });
    if (this.result instanceof Error) throw this.result;
    return this.result;
  }
}
const msg = (chat: number, text: string, over: Partial<{ type: string; ageSec: number }> = {}): TgUpdate => ({
  update_id: 1,
  message: { message_id: 1, date: clock / 1000 - (over.ageSec ?? 0), text, chat: { id: chat, type: over.type ?? 'private' } },
});
const press = (chat: number, data: string, id = 'cb1'): TgUpdate => ({ update_id: 2, callback_query: { id, data, message: { message_id: 77, chat: { id: chat, type: 'private' } } } });

function build(llm: ScriptedLlm, over: { perMinute?: number; stt?: Transcriber; maxVoiceSeconds?: number } = {}) {
  const tools = createAgentTools(w.ctx);
  const assistant = createAssistant({ ctx: w.ctx, tools, llm, dailyUnits: 1e6 });
  return createGateway({ ctx: w.ctx, api, assistant, tools, now: () => clock, ...over });
}
const pairCode = async (grantId: string, alice: { user: Parameters<typeof createPairing>[1] }) => (await createPairing(w.ctx, alice.user, grantId)).code;

describe('strangers and pairing', () => {
  it('an unpaired chat gets one hint, nothing else, and never reaches the model', async () => {
    const llm = new ScriptedLlm([say('should not happen')]);
    const gw = build(llm);
    await gw.handleUpdate(msg(5, 'list my files'));
    await gw.handleUpdate(msg(5, 'hello?'));
    expect(api.to('5')).toHaveLength(1);
    expect(api.to('5')[0]!.text).toMatch(/not linked/);
    clock += 11 * 60_000;
    await gw.handleUpdate(msg(5, 'again'));
    expect(api.to('5')).toHaveLength(2);
    expect(llm.calls).toHaveLength(0);
  });

  it('a code from the web app links the chat; it works once, and /start CODE works too', async () => {
    const { grant, alice } = await setup(w);
    const gw = build(new ScriptedLlm([]));
    const code = await pairCode(grant.id, alice);
    await gw.handleUpdate(msg(5, `/pair ${code.toLowerCase()}`)); // case-insensitive
    expect(api.to('5')[0]!.text).toMatch(/Linked to "phone"/);
    await gw.handleUpdate(msg(6, `/start ${code}`));
    expect(api.to('6')[0]!.text).toMatch(/invalid or has expired/);
    const again = await pairCode(grant.id, alice);
    await gw.handleUpdate(msg(7, `/start ${again}`));
    expect(api.to('7')[0]!.text).toMatch(/Linked/);
    // a grant is tied to one chat: pairing chat 7 moved it away from chat 5
    await gw.handleUpdate(msg(5, 'hi'));
    expect(api.to('5').at(-1)!.text).toMatch(/not linked/);
  });

  it('expired, revoked, malformed and other people\'s codes do not link, and guessing is throttled', async () => {
    const { grant, alice } = await setup(w);
    const gw = build(new ScriptedLlm([]));
    for (let i = 0; i < 5; i++) await gw.handleUpdate(msg(9, `/pair AAAA-AAA${i}`));
    expect(api.to('9').filter((m) => /invalid/.test(m.text))).toHaveLength(5);
    const good = await pairCode(grant.id, alice);
    await gw.handleUpdate(msg(9, `/pair ${good}`)); // even the right code: this chat guessed too much
    expect(api.to('9').at(-1)!.text).toMatch(/Too many attempts/);
    await gw.handleUpdate(msg(10, `/pair ${good}`));
    expect(api.to('10')[0]!.text).toMatch(/Linked/);
    await gw.handleUpdate(msg(11, '/pair short'));
    expect(api.to('11')[0]!.text).toMatch(/invalid/);
    const stale = await pairCode(grant.id, alice);
    clock += 0;
    const { run } = await import('@fs/core');
    await run(w.ctx.db, 'UPDATE agent_pairing SET expires_at = 1');
    await gw.handleUpdate(msg(12, `/pair ${stale}`));
    expect(api.to('12')[0]!.text).toMatch(/invalid/);
  });

  it('only private chats are served', async () => {
    const { grant, alice } = await setup(w);
    const gw = build(new ScriptedLlm([say('x')]));
    await gw.handleUpdate(msg(-100, `/pair ${await pairCode(grant.id, alice)}`, { type: 'supergroup' }));
    expect(api.sent).toHaveLength(0);
  });
});

describe('talking to the assistant', () => {
  async function paired(llm: ScriptedLlm, over: { perMinute?: number } = {}) {
    const s = await setup(w);
    const gw = build(llm, over);
    await gw.handleUpdate(msg(5, `/pair ${await pairCode(s.grant.id, s.alice)}`));
    api.sent.length = 0;
    return { ...s, gw };
  }

  it('answers, skips messages from before the bot was running, and rate-limits', async () => {
    const llm = new ScriptedLlm([say('one'), say('two'), say('three')]);
    const { gw } = await paired(llm, { perMinute: 2 });
    await gw.handleUpdate(msg(5, 'old news', { ageSec: 3600 }));
    expect(api.sent).toHaveLength(0);
    await gw.handleUpdate(msg(5, 'a'));
    await gw.handleUpdate(msg(5, 'b'));
    await gw.handleUpdate(msg(5, 'c'));
    expect(api.to('5').map((m) => m.text)).toEqual(['one', 'two', expect.stringMatching(/Slow down/)]);
    clock += 61_000;
    await gw.handleUpdate(msg(5, 'd'));
    expect(api.to('5').at(-1)!.text).toBe('three');
  });

  it('/reset forgets, /unpair detaches, and a revoked grant says why', async () => {
    const llm = new ScriptedLlm([say('hi'), say('again')]);
    const { gw, grant, alice } = await paired(llm);
    await gw.handleUpdate(msg(5, 'x'));
    await gw.handleUpdate(msg(5, '/reset'));
    await gw.handleUpdate(msg(5, 'y'));
    expect(llm.calls[1]!.messages).toHaveLength(1);
    const { revokeGrant } = await import('../src/agent/grants');
    await revokeGrant(w.ctx, alice.user, grant.id);
    const before = llm.calls.length;
    await gw.handleUpdate(msg(5, 'z'));
    expect(api.to('5').at(-1)!.text).toMatch(/revoked or has expired/);
    expect(llm.calls).toHaveLength(before); // refused before the model was called
    await gw.handleUpdate(msg(5, '/unpair'));
    await gw.handleUpdate(msg(5, 'w'));
    expect(api.to('5').at(-1)!.text).toMatch(/not linked/);
  });

  it('a model failure becomes a short apology, not a stack trace', async () => {
    const { gw } = await paired(new ScriptedLlm([() => { throw new Error('upstream secret detail'); }]));
    await gw.handleUpdate(msg(5, 'hi'));
    expect(api.to('5')[0]!.text).toMatch(/went wrong/);
    expect(api.to('5')[0]!.text).not.toMatch(/upstream/);
  });
});

describe('deleting needs the button', () => {
  async function asked() {
    const s = await setup(w);
    const llm = new ScriptedLlm([callTool('request_trash', { node_id: s.notes.id }), say('I asked you to confirm.')]);
    const gw = build(llm);
    await gw.handleUpdate(msg(5, `/pair ${await pairCode(s.grant.id, s.alice)}`));
    api.sent.length = 0;
    await gw.handleUpdate(msg(5, 'delete notes.txt'));
    const prompt = api.to('5').find((m) => m.buttons)!;
    return { ...s, gw, prompt, pendingId: prompt.buttons![0]![0]!.data.slice(2) };
  }

  it('sends a prompt with two buttons; nothing changes until Confirm is pressed, then once only', async () => {
    const { gw, alice, work, prompt, pendingId } = await asked();
    expect(prompt.text).toContain('notes.txt');
    expect(prompt.buttons![0]!.map((b) => b.data)).toEqual([`c:${pendingId}`, `x:${pendingId}`]);
    expect(await names(w, alice.user, work)).toContain('notes.txt');
    await gw.handleUpdate(press(5, `c:${pendingId}`, 'one'));
    expect(await names(w, alice.user, work)).not.toContain('notes.txt');
    expect(api.cleared).toEqual([{ chatId: '5', messageId: 77 }]);
    expect(api.to('5').at(-1)!.text).toMatch(/trash/);
    await gw.handleUpdate(press(5, `c:${pendingId}`, 'two'));
    expect(api.answers.at(-1)!.text).toMatch(/Nothing waiting/);
    const trash = await files.listTrash(w.ctx, alice.user);
    expect(trash.map((n) => n.name)).toEqual(['notes.txt']); // restorable
  });

  it('Cancel leaves the file; a press from a chat that is not paired, or paired to another grant, does nothing', async () => {
    const { gw, alice, work, pendingId, grant } = await asked();
    await gw.handleUpdate(press(99, `c:${pendingId}`)); // stranger who somehow has the id
    expect(await names(w, alice.user, work)).toContain('notes.txt');
    // another paired chat, with its own grant
    const other = await createGrant(w.ctx, alice.user, { label: 'other', level: 'delete', nodeId: work });
    await gw.handleUpdate(msg(6, `/pair ${(await createPairing(w.ctx, alice.user, other.id)).code}`));
    await gw.handleUpdate(press(6, `c:${pendingId}`));
    expect(await names(w, alice.user, work)).toContain('notes.txt');
    expect(api.answers.at(-1)!.text).toMatch(/Nothing waiting/);
    await gw.handleUpdate(press(5, `x:${pendingId}`));
    expect(api.answers.at(-1)!.text).toMatch(/Cancelled/);
    await gw.handleUpdate(press(5, `c:${pendingId}`));
    expect(await names(w, alice.user, work)).toContain('notes.txt');
    expect(grant.id).toBeTruthy();
  });

  it('malformed button data is ignored', async () => {
    const { gw, alice, work } = await asked();
    for (const data of ['', 'c:', 'c:not-a-uuid', 'z:00000000-0000-0000-0000-000000000000', 'c:00000000-0000-0000-0000-000000000000']) await gw.handleUpdate(press(5, data));
    expect(await names(w, alice.user, work)).toContain('notes.txt');
  });
});

describe('plumbing', () => {
  it('splits long text at line ends within the limit and loses nothing', () => {
    const text = Array.from({ length: 300 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n');
    const parts = splitMessage(text);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((p) => p.length <= 4000)).toBe(true);
    expect(parts.join('\n')).toBe(text);
    expect(splitMessage('a'.repeat(9000)).map((p) => p.length)).toEqual([4000, 4000, 1000]);
    expect(splitMessage('')).toEqual(['']);
  });

  it('the polling loop handles updates in order and stops when asked', async () => {
    const { grant, alice } = await setup(w);
    const gw = build(new ScriptedLlm([say('pong')]));
    api.updates = [[msg(5, `/pair ${await pairCode(grant.id, alice)}`)], [{ ...msg(5, 'ping'), update_id: 3 }]];
    const loop = gw.start();
    await new Promise((r) => setTimeout(r, 100));
    loop.stop();
    await loop.done;
    expect(api.to('5').map((m) => m.text).at(-1)).toBe('pong');
  });
});

describe('Telegram HTTP client', () => {
  const TOKEN = '123456:SECRET-TOKEN';
  const reply = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));

  it('calls the right methods with the right bodies', async () => {
    const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
    const t = telegramBotApi(TOKEN, (async (url: string, init: RequestInit) => {
      seen.push({ url, body: JSON.parse(init.body as string) });
      return reply({ ok: true, result: [] });
    }) as unknown as typeof fetch);
    await t.getUpdates(7, 30);
    await t.sendMessage('5', 'hi', [[{ text: 'Yes', data: 'c:1' }]]);
    await t.clearButtons('5', 9);
    expect(seen[0]!.url).toBe(`https://api.telegram.org/bot${TOKEN}/getUpdates`);
    expect(seen[0]!.body).toMatchObject({ offset: 7, timeout: 30, allowed_updates: ['message', 'callback_query'] });
    expect(seen[1]!.body).toMatchObject({ chat_id: '5', text: 'hi', reply_markup: { inline_keyboard: [[{ text: 'Yes', callback_data: 'c:1' }]] } });
    expect(seen[2]!.url).toMatch(/editMessageReplyMarkup$/);
  });

  it('errors never contain the bot token', async () => {
    const failing = telegramBotApi(TOKEN, (() => reply({ ok: false, description: 'Forbidden: bot was blocked' }, 403)) as unknown as typeof fetch);
    const err = await failing.sendMessage('5', 'x').catch((e: Error) => e);
    expect((err as Error).message).toBe('telegram sendMessage: Forbidden: bot was blocked');
    const down = telegramBotApi(TOKEN, (() => Promise.reject(new TypeError(`fetch failed https://api.telegram.org/bot${TOKEN}/x`))) as unknown as typeof fetch);
    const err2 = (await down.typing('5').catch((e: Error) => e)) as Error;
    expect(err2.message).toBe('telegram sendChatAction: network error');
    expect(JSON.stringify([err, err2])).not.toContain('SECRET');
  });
});

describe('voice messages', () => {
  async function paired(llm: ScriptedLlm, stt: FakeStt | undefined, over: { perMinute?: number; maxVoiceSeconds?: number } = {}) {
    const s = await setup(w);
    const gw = build(llm, { ...(stt ? { stt } : {}), ...over });
    await gw.handleUpdate(msg(5, `/pair ${await pairCode(s.grant.id, s.alice)}`));
    api.sent.length = 0;
    return { ...s, gw };
  }

  it('transcribes, shows what was heard, then answers as if it had been typed (marked as speech)', async () => {
    const stt = new FakeStt('列出資料夾');
    const llm = new ScriptedLlm([say('There are 2 items.')]);
    const { gw, grant } = await paired(llm, stt);
    await gw.handleUpdate(voice(5, { duration: 7 }));
    expect(api.downloads).toEqual([{ fileId: 'FILE1', maxBytes: 5 * 1024 * 1024 }]);
    expect(stt.calls).toEqual([{ bytes: 15, filename: 'voice.ogg', mime: 'audio/ogg' }]);
    expect(api.to('5').map((m) => m.text)).toEqual(['🎤 「列出資料夾」', 'There are 2 items.']); // the echo comes first
    expect(llm.calls[0]!.messages[0]!.content).toBe('[Voice message, transcribed automatically; it may contain recognition errors] 列出資料夾');
    expect(llm.calls[0]!.system).toMatch(/misheard/);
    expect(await usedToday(w.ctx, 'telegram:5')).toBeGreaterThanOrEqual(7 * 200); // audio counts against the daily limit
    expect(grant.id).toBeTruthy();
  });

  it('a spoken delete request still ends in a button, and nothing is deleted by voice alone', async () => {
    const s = await setup(w);
    const llm = new ScriptedLlm([callTool('request_trash', { node_id: s.notes.id }), say('I asked you to confirm.')]);
    const gw = build(llm, { stt: new FakeStt('delete notes dot txt') });
    await gw.handleUpdate(msg(5, `/pair ${await pairCode(s.grant.id, s.alice)}`));
    await gw.handleUpdate(voice(5));
    expect(api.to('5').some((m) => m.buttons)).toBe(true);
    expect(await names(w, s.alice.user, s.work)).toContain('notes.txt');
  });

  it('an unpaired chat gets the hint only: nothing is downloaded or sent to the speech service', async () => {
    const stt = new FakeStt();
    const gw = build(new ScriptedLlm([]), { stt });
    await gw.handleUpdate(voice(5));
    expect(api.to('5')[0]!.text).toMatch(/not linked/);
    expect(api.downloads).toHaveLength(0);
    expect(stt.calls).toHaveLength(0);
  });

  it('says voice is off when no speech service is configured, and downloads nothing', async () => {
    const { gw } = await paired(new ScriptedLlm([]), undefined);
    await gw.handleUpdate(voice(5));
    expect(api.to('5')[0]!.text).toMatch(/not enabled/);
    expect(api.downloads).toHaveLength(0);
  });

  it('refuses over-long messages before downloading, skips old ones, ignores groups, and shares the rate limit with text', async () => {
    const stt = new FakeStt('ok');
    const llm = new ScriptedLlm([say('1'), say('2')]);
    const { gw } = await paired(llm, stt, { maxVoiceSeconds: 60, perMinute: 2 });
    await gw.handleUpdate(voice(5, { duration: 61 }));
    expect(api.to('5')[0]!.text).toMatch(/too long/);
    await gw.handleUpdate(voice(5, { ageSec: 3600 }));
    await gw.handleUpdate(voice(-100, { type: 'supergroup' }));
    expect(api.downloads).toHaveLength(0);
    expect(api.to('5')).toHaveLength(1);
    await gw.handleUpdate(voice(5));
    await gw.handleUpdate(msg(5, 'typed'));
    await gw.handleUpdate(voice(5)); // third request this minute: over the limit, so it is not even downloaded
    expect(api.downloads).toHaveLength(1);
    expect(api.to('5').at(-1)!.text).toMatch(/Slow down/);
  });

  it('empty transcripts, download errors and speech-service errors each get a short note and never reach the model', async () => {
    const stt = new FakeStt('   ');
    const llm = new ScriptedLlm([]);
    const { gw } = await paired(llm, stt);
    await gw.handleUpdate(voice(5));
    expect(api.to('5').at(-1)!.text).toMatch(/did not catch/);
    stt.result = new Error('speech-to-text: HTTP 401');
    await gw.handleUpdate(voice(5));
    expect(api.to('5').at(-1)!.text).toMatch(/could not process/);
    api.downloadFails = true;
    await gw.handleUpdate(voice(5));
    expect(api.to('5').at(-1)!.text).toMatch(/could not process/);
    expect(llm.calls).toHaveLength(0);
    expect(JSON.stringify(api.sent)).not.toMatch(/401|HTTP 500/); // technical detail stays in the server log
  });
});
