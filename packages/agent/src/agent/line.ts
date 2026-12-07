import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Ctx } from '@fs/core';
import type { Assistant } from './assistant';
import { createChatCore, type Button, type Sink } from './chat';
import type { Transcriber } from './stt';
import type { AgentTools } from './tools';

// ------------------------------------------------------------------------------------------------ Messaging API client

export type LineMessage =
  | { type: 'text'; text: string }
  | {
      type: 'template';
      altText: string;
      template: { type: 'buttons'; text: string; actions: Array<{ type: 'postback'; label: string; data: string; displayText: string }> };
    };

export interface LineApi {
  /** Free, but the token is single-use and short-lived. At most 5 messages. */
  reply(replyToken: string, messages: LineMessage[]): Promise<void>;
  /** Counts against the account's monthly message quota. At most 5 messages. */
  push(to: string, messages: LineMessage[]): Promise<void>;
  /** The bytes of an audio message. Refuses anything over `maxBytes`. */
  content(messageId: string, maxBytes: number): Promise<Buffer>;
  /** The "..." loading animation in a 1:1 chat. */
  loading(chatId: string, seconds: number): Promise<void>;
}

/**
 * LINE Messaging API over plain HTTPS. Errors carry the HTTP status and LINE's own short `message` (for example "Invalid reply
 * token" or "You have reached your monthly limit"): never the access token, which only travels in the Authorization header.
 */
export function lineBotApi(accessToken: string, fetchImpl: typeof fetch = fetch): LineApi {
  const auth = { authorization: `Bearer ${accessToken}` };
  async function post(what: string, url: string, body: unknown): Promise<void> {
    let res: Response;
    try {
      res = await fetchImpl(url, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    } catch {
      throw new Error(`line ${what}: network error`);
    }
    if (!res.ok) {
      const detail = ((await res.json().catch(() => null)) as { message?: unknown } | null)?.message;
      throw new Error(`line ${what}: HTTP ${res.status}${typeof detail === 'string' ? ` (${detail.slice(0, 100)})` : ''}`);
    }
  }
  return {
    reply: (replyToken, messages) => post('reply', 'https://api.line.me/v2/bot/message/reply', { replyToken, messages }),
    push: (to, messages) => post('push', 'https://api.line.me/v2/bot/message/push', { to, messages }),
    loading: (chatId, seconds) => post('loading', 'https://api.line.me/v2/bot/chat/loading/start', { chatId, loadingSeconds: seconds }),
    async content(messageId, maxBytes) {
      let res: Response;
      try {
        res = await fetchImpl(`https://api-data.line.me/v2/bot/message/${encodeURIComponent(messageId)}/content`, { headers: auth });
      } catch {
        throw new Error('line content: network error');
      }
      if (!res.ok || !res.body) throw new Error(`line content: HTTP ${res.status}`);
      const declared = Number(res.headers.get('content-length') ?? 0);
      if (declared > maxBytes) throw new Error('line content: file too large');
      const chunks: Uint8Array[] = [];
      let n = 0;
      for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
        n += c.length;
        if (n > maxBytes) throw new Error('line content: file too large');
        chunks.push(c);
      }
      return Buffer.concat(chunks);
    },
  };
}

// ------------------------------------------------------------------------------------------------ webhook

/** LINE signs the exact request body with the channel secret (HMAC-SHA256, base64) and sends it in `X-Line-Signature`. */
export function verifyLineSignature(channelSecret: string, body: Buffer, signature: string | undefined): boolean {
  if (!signature) return false;
  const expected = createHmac('sha256', channelSecret).update(body).digest();
  const given = Buffer.from(signature, 'base64');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

interface LineEvent {
  type: string;
  mode?: string;
  timestamp?: number;
  webhookEventId?: string;
  replyToken?: string;
  source?: { type?: string; userId?: string };
  message?: { id?: string; type?: string; text?: string; duration?: number; fileName?: string };
  postback?: { data?: string };
}

export interface LineOptions {
  ctx: Ctx;
  api: LineApi;
  assistant: Assistant;
  tools: AgentTools;
  channelSecret: string;
  stt?: Transcriber | undefined;
  maxVoiceSeconds?: number;
  perMinute?: number;
  /** Events older than this (seconds) are skipped. */
  maxAgeSec?: number;
  now?: () => number;
}

/** Text messages are limited to 5000 characters, a reply or push to 5 messages. */
const TEXT_LIMIT = 4500;
const MAX_MESSAGES = 5;
const BUTTON_TEXT_LIMIT = 160;

function textMessages(text: string): LineMessage[] {
  const out: LineMessage[] = [];
  for (let rest = text || ' '; rest.length > 0; ) {
    let cut = rest.length <= TEXT_LIMIT ? rest.length : rest.lastIndexOf('\n', TEXT_LIMIT);
    if (cut < TEXT_LIMIT / 2 && rest.length > TEXT_LIMIT) cut = TEXT_LIMIT;
    out.push({ type: 'text', text: rest.slice(0, cut) });
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  return out;
}

/** A question with buttons. The buttons template shows at most 160 characters; a longer question goes out in full first. */
function buttonMessages(text: string, buttons: Button[][]): LineMessage[] {
  const actions = (buttons[0] ?? []).slice(0, 4).map((b) => ({ type: 'postback' as const, label: b.text.slice(0, 20), data: b.data, displayText: b.text }));
  if (text.length <= BUTTON_TEXT_LIMIT) return [{ type: 'template', altText: text.slice(0, 400), template: { type: 'buttons', text, actions } }];
  return [...textMessages(text), { type: 'template', altText: '請確認 / Please confirm', template: { type: 'buttons', text: '請確認\nPlease confirm', actions } }];
}

/**
 * LINE front door: `handleWebhook` is what the public webhook route calls. It checks the signature FIRST (nothing else is looked at
 * for an unsigned request), answers 200 at once, and works through the events afterwards, because LINE wants a quick answer and
 * the model is slow. Only 1:1 chats are served. Pairing, rate limits, voice and the deletion button are the shared chat core's.
 */
export function createLineGateway(opts: LineOptions) {
  const { api } = opts;
  const now = opts.now ?? Date.now;
  const maxAgeMs = (opts.maxAgeSec ?? 300) * 1000;
  const core = createChatCore({
    ctx: opts.ctx,
    channel: 'line',
    assistant: opts.assistant,
    tools: opts.tools,
    stt: opts.stt,
    ...(opts.maxVoiceSeconds !== undefined ? { maxVoiceSeconds: opts.maxVoiceSeconds } : {}),
    ...(opts.perMinute !== undefined ? { perMinute: opts.perMinute } : {}),
    now,
  });
  const seen = new Map<string, number>(); // webhookEventId -> when: LINE redelivers events it thinks were not received
  let lastBadSignatureLog = 0;

  /**
   * Replies for one event are collected and sent together: the (free) reply token is used once, for up to five messages. If it has
   * expired (the model took too long) or anything is left over, the rest goes out as push messages, which use the monthly quota.
   */
  function sinkFor(chatId: string, replyToken: string | undefined) {
    const out: LineMessage[] = [];
    const sink: Sink = {
      async say(text, buttons) {
        out.push(...(buttons ? buttonMessages(text, buttons) : textMessages(text)));
      },
      typing: () => void api.loading(chatId, 20).catch(() => {}),
    };
    async function flush(): Promise<void> {
      let rest = out.splice(0);
      if (!rest.length) return;
      if (replyToken) {
        try {
          await api.reply(replyToken, rest.slice(0, MAX_MESSAGES));
          rest = rest.slice(MAX_MESSAGES);
        } catch (err) {
          console.error('[agent] line reply failed, sending as push:', (err as Error).message);
        }
      }
      while (rest.length) {
        await api.push(chatId, rest.slice(0, MAX_MESSAGES));
        rest = rest.slice(MAX_MESSAGES);
      }
    }
    return { sink, flush };
  }

  const fresh = (ev: LineEvent): boolean => {
    if (ev.webhookEventId) {
      for (const [id, t] of seen) if (now() - t > 600_000) seen.delete(id);
      if (seen.has(ev.webhookEventId)) return false;
      seen.set(ev.webhookEventId, now());
    }
    return !(typeof ev.timestamp === 'number' && now() - ev.timestamp > maxAgeMs);
  };

  function handleEvent(ev: LineEvent): Promise<void> {
    if (ev.mode === 'standby' || ev.source?.type !== 'user' || !ev.source.userId) return Promise.resolve(); // groups and rooms are never served
    if (!fresh(ev)) return Promise.resolve();
    const chatId = ev.source.userId;
    const { sink, flush } = sinkFor(chatId, ev.replyToken);
    const run = (fn: () => Promise<void>) =>
      core.serial(chatId, async () => {
        try {
          await fn();
        } finally {
          await flush();
        }
      });

    if (ev.type === 'follow') return run(() => core.hello(chatId, sink));
    if (ev.type === 'unfollow') return core.serial(chatId, () => core.gone(chatId));
    if (ev.type === 'postback') {
      return run(async () => {
        const r = await core.button(chatId, ev.postback?.data);
        if (r) await sink.say(r.say ?? r.toast); // LINE has no toast: the note becomes a message
      });
    }
    if (ev.type === 'message' && ev.message?.type === 'text' && typeof ev.message.text === 'string') {
      const text = ev.message.text;
      return run(() => core.text(chatId, text, sink));
    }
    if (ev.type === 'message' && ev.message?.type === 'audio' && ev.message.id) {
      const id = ev.message.id;
      const seconds = Math.ceil((ev.message.duration ?? 0) / 1000);
      return run(() => core.voice(chatId, { durationSec: seconds, mime: 'audio/m4a', filename: 'voice.m4a', fetch: (max) => api.content(id, max) }, sink));
    }
    if (ev.type === 'message' && (ev.message?.type === 'image' || ev.message?.type === 'file') && ev.message.id) {
      const id = ev.message.id;
      const isImage = ev.message.type === 'image';
      const name = isImage ? `photo-${new Date(ev.timestamp ?? now()).toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-')}-${id}.jpg` : ev.message.fileName || `file-${id}`;
      return run(() => core.file(chatId, { name, mime: isImage ? 'image/jpeg' : 'application/octet-stream', fetch: (max) => api.content(id, max) }, sink));
    }
    return Promise.resolve(); // stickers, location...: ignored
  }

  return {
    /**
     * The status to answer LINE with, and `done` for when the events have been worked through (tests wait on it; the route does not).
     * 401 for a bad or missing signature, 400 for a body that is not LINE's JSON, otherwise 200.
     */
    async handleWebhook(body: Buffer, signature: string | undefined): Promise<{ status: number; done: Promise<void> }> {
      const none = Promise.resolve();
      if (!verifyLineSignature(opts.channelSecret, body, signature)) {
        if (now() - lastBadSignatureLog > 60_000) {
          lastBadSignatureLog = now();
          console.error('[agent] line webhook: request with a bad or missing signature refused');
        }
        return { status: 401, done: none };
      }
      let events: LineEvent[];
      try {
        const json = JSON.parse(body.toString('utf8')) as { events?: unknown };
        if (!Array.isArray(json.events)) return { status: 400, done: none };
        events = json.events as LineEvent[];
      } catch {
        return { status: 400, done: none };
      }
      return { status: 200, done: Promise.all(events.map((e) => handleEvent(e).catch((err) => console.error('[agent] line event failed:', (err as Error).message)))).then(() => undefined) };
    },
  };
}

export type LineGateway = ReturnType<typeof createLineGateway>;
