import type { Ctx } from '@fs/core';
import type { Assistant } from './assistant';
import { createChatCore, type Button, type Sink } from './chat';
import type { Transcriber } from './stt';
import type { AgentTools } from './tools';

// ------------------------------------------------------------------------------------------------ REST client

const API = 'https://discord.com/api/v10';

export interface DiscordApi {
  gatewayUrl(): Promise<string>;
  send(channelId: string, text: string, buttons?: Button[][]): Promise<void>;
  typing(channelId: string): Promise<void>;
  /** Open (or find) the direct-message channel with a person, for messages the bot starts. */
  dm(userId: string): Promise<string>;
  /** Answer a button press (interaction callback). */
  respond(interactionId: string, interactionToken: string, body: Record<string, unknown>): Promise<void>;
  /** Download an attachment from Discord's CDN, refusing anything over `maxBytes`. */
  download(url: string, maxBytes: number): Promise<Buffer>;
}

/** Only Discord's own CDN: attachment URLs come from Discord, but a download is never aimed anywhere else. */
export const isDiscordCdn = (url: string): boolean => {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && /(^|\.)discord(app)?\.(com|net)$/.test(u.hostname);
  } catch {
    return false;
  }
};

/**
 * Discord REST over plain HTTPS. Errors name the call and Discord's reason only: the Authorization header carries the bot token, so it
 * must never reach a message or a log.
 */
export function discordBotApi(token: string, fetchImpl: typeof fetch = fetch): DiscordApi {
  async function call<T>(what: string, method: string, path: string, body?: unknown): Promise<T | null> {
    let res: Response;
    try {
      res = await fetchImpl(`${API}${path}`, {
        method,
        headers: { authorization: `Bot ${token}`, 'user-agent': 'fs (agent, 0.1)', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new Error(`discord ${what}: network error`);
    }
    if (res.status === 204) return null;
    const json = (await res.json().catch(() => null)) as (T & { message?: string }) | null;
    if (!res.ok) throw new Error(`discord ${what}: ${json?.message ?? `HTTP ${res.status}`}`);
    return json;
  }
  return {
    async gatewayUrl() {
      const r = await call<{ url: string }>('gateway', 'GET', '/gateway/bot');
      if (!r?.url) throw new Error('discord gateway: no url');
      return r.url;
    },
    async send(channelId, text, buttons) {
      const components = buttons?.map((row) => ({
        type: 1,
        components: row.slice(0, 5).map((b) => ({ type: 2, style: b.data.startsWith('c:') ? 3 : 2, label: b.text.slice(0, 80), custom_id: b.data })),
      }));
      await call('send', 'POST', `/channels/${encodeURIComponent(channelId)}/messages`, { content: text, allowed_mentions: { parse: [] }, ...(components ? { components } : {}) });
    },
    async typing(channelId) {
      await call('typing', 'POST', `/channels/${encodeURIComponent(channelId)}/typing`);
    },
    async dm(userId) {
      const r = await call<{ id: string }>('dm', 'POST', '/users/@me/channels', { recipient_id: userId });
      if (!r?.id) throw new Error('discord dm: no channel');
      return r.id;
    },
    async respond(id, interactionToken, body) {
      await call('respond', 'POST', `/interactions/${encodeURIComponent(id)}/${encodeURIComponent(interactionToken)}/callback`, body);
    },
    async download(url, maxBytes) {
      if (!isDiscordCdn(url)) throw new Error('discord download: not a Discord address');
      let res: Response;
      try {
        res = await fetchImpl(url, { signal: AbortSignal.timeout(30_000) });
      } catch {
        throw new Error('discord download: network error');
      }
      if (!res.ok || !res.body) throw new Error(`discord download: HTTP ${res.status}`);
      const chunks: Uint8Array[] = [];
      let n = 0;
      for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
        n += c.length;
        if (n > maxBytes) throw new Error('discord download: file too large');
        chunks.push(c);
      }
      return Buffer.concat(chunks);
    },
  };
}

/** Discord refuses messages over 2000 characters: cut at line ends where possible. */
export function splitDiscord(text: string, max = 1900): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max / 2) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  if (rest) out.push(rest);
  return out.length ? out : [''];
}

// ------------------------------------------------------------------------------------------------ gateway (WebSocket)

export interface DcMessage {
  id: string;
  channel_id: string;
  guild_id?: string;
  content: string;
  timestamp: string;
  type?: number;
  author: { id: string; bot?: boolean };
  attachments?: Array<{ url: string; filename?: string; content_type?: string; duration_secs?: number; size?: number }>;
}
export interface DcInteraction {
  id: string;
  token: string;
  type: number;
  guild_id?: string;
  channel_id?: string;
  user?: { id: string };
  data?: { custom_id?: string };
}

/** The small part of a WebSocket the gateway needs; tests supply their own. */
export interface DcSocket {
  send(data: string): void;
  close(code?: number): void;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number }) => void) | null;
}
const nodeSocket = (url: string): DcSocket => {
  const ws = new WebSocket(url);
  const s: DcSocket = { send: (d) => ws.send(d), close: (c) => ws.close(c), onmessage: null, onclose: null };
  ws.addEventListener('message', (e) => s.onmessage?.({ data: e.data }));
  ws.addEventListener('close', (e) => s.onclose?.({ code: e.code }));
  return s;
};

/** Close codes after which retrying cannot help: bad token, bad or not-allowed intents, bad shard/version. */
const FATAL = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
/** DIRECT_MESSAGES. Direct messages to the bot carry their text without any privileged intent. */
const INTENT_DM = 1 << 12;

export interface DiscordOptions {
  ctx: Ctx;
  api: DiscordApi;
  assistant: Assistant;
  tools: AgentTools;
  stt?: Transcriber | undefined;
  maxVoiceSeconds?: number;
  perMinute?: number;
  maxAgeSec?: number;
  now?: () => number;
  token?: string;
  socket?: (url: string) => DcSocket;
  /** Wait between reconnects (ms); tests shorten it. */
  retryMs?: number;
}

/**
 * Discord front door, for direct messages only (servers and group chats are ignored). It turns Discord events into calls on the shared
 * chat core (pairing, rate limits, voice, the deletion button) and its replies into REST calls. A person types `/pair CODE` or
 * `!pair CODE` (Discord's own slash-command box can get in the way of a plain `/`, so `!` works too).
 */
export function createDiscordGateway(opts: DiscordOptions) {
  const { api } = opts;
  const now = opts.now ?? Date.now;
  const maxAgeMs = (opts.maxAgeSec ?? 300) * 1000;
  const core = createChatCore({
    ctx: opts.ctx,
    channel: 'discord',
    assistant: opts.assistant,
    tools: opts.tools,
    stt: opts.stt,
    ...(opts.maxVoiceSeconds !== undefined ? { maxVoiceSeconds: opts.maxVoiceSeconds } : {}),
    ...(opts.perMinute !== undefined ? { perMinute: opts.perMinute } : {}),
    now,
  });
  let selfId: string | undefined;

  const sinkFor = (channelId: string): Sink => ({
    async say(text, buttons) {
      const parts = splitDiscord(text);
      for (let i = 0; i < parts.length; i++) await api.send(channelId, parts[i]!, i === parts.length - 1 ? buttons : undefined);
    },
    typing: () => void api.typing(channelId).catch(() => {}),
  });

  const gateway = {
    /** A message the bot can see. Never throws. */
    handleMessage(m: DcMessage): Promise<void> {
      if (m.guild_id || m.author.bot || m.author.id === selfId) return Promise.resolve(); // DMs from people only
      if (m.type !== undefined && m.type !== 0 && m.type !== 19) return Promise.resolve();
      const sent = Date.parse(m.timestamp);
      if (Number.isFinite(sent) && now() - sent > maxAgeMs) return Promise.resolve(); // nothing written while the server was off runs later
      const chatId = m.author.id;
      const sink = sinkFor(m.channel_id);
      const audio = m.attachments?.find((a) => a.content_type?.startsWith('audio/') && a.duration_secs !== undefined);
      if (audio) {
        return core.serial(chatId, () =>
          core.voice(chatId, { durationSec: audio.duration_secs!, mime: audio.content_type!.split(';')[0]!, filename: 'voice.ogg', fetch: (max) => api.download(audio.url, max) }, sink),
        );
      }
      const att = m.attachments?.find((a) => a.url && !a.content_type?.startsWith('audio/'));
      if (att) {
        const name = att.filename || `file-${m.id ?? Date.now()}`;
        return core.serial(chatId, () => core.file(chatId, { name, mime: att.content_type?.split(';')[0] ?? 'application/octet-stream', caption: m.content, fetch: (max) => api.download(att.url, max) }, sink));
      }
      const text = m.content.trim().replace(/^[!！]/, '/');
      if (!text) return Promise.resolve();
      return core.serial(chatId, () => core.text(chatId, text, sink));
    },

    /** A button press. Only direct-message presses by a person are looked at. Never throws. */
    handleInteraction(i: DcInteraction): Promise<void> {
      if (i.type !== 3 || i.guild_id || !i.user || !i.channel_id) return Promise.resolve();
      const chatId = i.user.id;
      const channelId = i.channel_id;
      return core.serial(chatId, async () => {
        const r = await core.button(chatId, i.data?.custom_id);
        if (!r) return void (await api.respond(i.id, i.token, { type: 6 }).catch(() => {})); // not ours: acknowledge, change nothing
        if (r.clear) {
          await api.respond(i.id, i.token, { type: 7, data: { components: [] } }).catch(() => {}); // take the buttons off
          await sinkFor(channelId).say(r.say ?? r.toast); // an interaction can be answered once, so a note goes as a message
        } else {
          await api.respond(i.id, i.token, { type: 4, data: { content: r.toast.slice(0, 200), flags: 64 } }).catch(() => {});
        }
      });
    },

    /** Stay connected until `stop()`: heartbeat, resume after a drop, give up only when Discord says the token or intents are wrong. */
    start(): { stop(): void; done: Promise<void> } {
      const token = opts.token ?? '';
      const open = opts.socket ?? nodeSocket;
      const retryMs = opts.retryMs ?? 5000;
      let stopped = false;
      let sock: DcSocket | undefined;
      let seq: number | null = null;
      let sessionId: string | undefined;
      let resumeUrl: string | undefined;

      async function session(): Promise<number> {
        const base = sessionId && resumeUrl ? resumeUrl : await api.gatewayUrl();
        return new Promise<number>((resolve) => {
          const s = open(`${base}/?v=10&encoding=json`);
          sock = s;
          let beat: ReturnType<typeof setInterval> | undefined;
          let first: ReturnType<typeof setTimeout> | undefined;
          let acked = true;
          const heartbeat = () => {
            if (!acked) return s.close(4000); // the connection went quiet: drop it and resume
            acked = false;
            s.send(JSON.stringify({ op: 1, d: seq }));
          };
          s.onclose = (ev) => {
            clearInterval(beat);
            clearTimeout(first);
            resolve(ev.code);
          };
          s.onmessage = (ev) => {
            let p: { op: number; d?: any; s?: number | null; t?: string };
            try {
              p = JSON.parse(String(ev.data));
            } catch {
              return;
            }
            if (typeof p.s === 'number') seq = p.s;
            if (p.op === 10) {
              const every = Number(p.d?.heartbeat_interval) || 41_250;
              first = setTimeout(() => {
                heartbeat();
                beat = setInterval(heartbeat, every);
              }, Math.floor(every * Math.random()));
              s.send(
                JSON.stringify(
                  sessionId
                    ? { op: 6, d: { token, session_id: sessionId, seq } }
                    : { op: 2, d: { token, intents: INTENT_DM, properties: { os: 'linux', browser: 'fs', device: 'fs' } } },
                ),
              );
            } else if (p.op === 11) acked = true;
            else if (p.op === 1) heartbeat();
            else if (p.op === 7) s.close(4000);
            else if (p.op === 9) {
              if (p.d !== true) { sessionId = undefined; seq = null; }
              setTimeout(() => s.close(4000), 1000 + Math.floor(Math.random() * 4000));
            } else if (p.op === 0) {
              if (p.t === 'READY') {
                sessionId = p.d?.session_id;
                resumeUrl = p.d?.resume_gateway_url;
                selfId = p.d?.user?.id;
                console.log('[agent] discord connected');
              } else if (p.t === 'MESSAGE_CREATE') void gateway.handleMessage(p.d);
              else if (p.t === 'INTERACTION_CREATE') void gateway.handleInteraction(p.d);
            }
          };
        });
      }

      const done = (async () => {
        let delay = retryMs;
        while (!stopped) {
          try {
            const code = await session();
            if (stopped) break;
            if (FATAL.has(code)) {
              console.error(`[agent] discord stopped: Discord closed the connection with code ${code} (check the bot token and its intents)`);
              break;
            }
            delay = retryMs;
          } catch (err) {
            if (stopped) break;
            console.error('[agent] discord connection:', (err as Error).message);
            delay = Math.min(delay * 2, 60_000);
          }
          await new Promise((r) => setTimeout(r, delay));
        }
      })();
      return {
        stop: () => {
          stopped = true;
          sock?.close(1000);
        },
        done,
      };
    },
  };
  return gateway;
}
