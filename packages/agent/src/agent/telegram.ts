import type { Ctx } from '@fs/core';
import type { Assistant } from './assistant';
import { createChatCore, type Button, type Sink } from './chat';
import type { Transcriber } from './stt';
import type { AgentTools } from './tools';

// ------------------------------------------------------------------------------------------------ Bot API client

export interface TgUpdate {
  update_id: number;
  message?: { message_id: number; date: number; text?: string; voice?: { file_id: string; duration: number; mime_type?: string; file_size?: number }; caption?: string; photo?: Array<{ file_id: string; width: number; height: number; file_size?: number }>; document?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number }; chat: { id: number; type: string } };
  callback_query?: { id: string; data?: string; message?: { message_id: number; chat: { id: number; type: string } } };
}
export type { Button } from './chat';

export interface TelegramApi {
  getUpdates(offset: number, timeoutSec: number, signal?: AbortSignal): Promise<TgUpdate[]>;
  sendMessage(chatId: string, text: string, buttons?: Button[][]): Promise<void>;
  answerCallback(callbackId: string, text?: string): Promise<void>;
  clearButtons(chatId: string, messageId: number): Promise<void>;
  typing(chatId: string): Promise<void>;
  /** A voice message's, photo's or file's bytes (Telegram: getFile, then download). Refuses anything over `maxBytes`. */
  downloadVoice(fileId: string, maxBytes: number): Promise<Buffer>;
}

/**
 * Telegram Bot API over plain HTTPS (long polling, no public address needed). Errors name the method and Telegram's description
 * only: the URL carries the bot token, so it must never end up in a message or a log.
 */
export function telegramBotApi(token: string, fetchImpl: typeof fetch = fetch): TelegramApi {
  async function call<T>(method: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    let res: Response;
    try {
      res = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      if ((err as Error).name === 'AbortError') throw err;
      throw new Error(`telegram ${method}: network error`);
    }
    const json = (await res.json().catch(() => null)) as { ok?: boolean; result?: T; description?: string } | null;
    if (!json?.ok) throw new Error(`telegram ${method}: ${json?.description ?? `HTTP ${res.status}`}`);
    return json.result as T;
  }
  return {
    getUpdates: (offset, timeout, signal) => call<TgUpdate[]>('getUpdates', { offset, timeout, allowed_updates: ['message', 'callback_query'] }, signal),
    async sendMessage(chatId, text, buttons) {
      await call('sendMessage', {
        chat_id: chatId,
        text,
        disable_web_page_preview: true,
        ...(buttons ? { reply_markup: { inline_keyboard: buttons.map((row) => row.map((b) => ({ text: b.text, callback_data: b.data }))) } } : {}),
      });
    },
    async answerCallback(id, text) {
      await call('answerCallbackQuery', { callback_query_id: id, ...(text ? { text: text.slice(0, 200) } : {}) });
    },
    async clearButtons(chatId, messageId) {
      await call('editMessageReplyMarkup', { chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } });
    },
    async typing(chatId) {
      await call('sendChatAction', { chat_id: chatId, action: 'typing' });
    },
    async downloadVoice(fileId, maxBytes) {
      const info = await call<{ file_path?: string; file_size?: number }>('getFile', { file_id: fileId });
      if (!info.file_path) throw new Error('telegram getFile: no file path');
      if (info.file_size !== undefined && info.file_size > maxBytes) throw new Error('telegram download: file too large');
      let res: Response;
      try {
        res = await fetchImpl(`https://api.telegram.org/file/bot${token}/${info.file_path}`);
      } catch {
        throw new Error('telegram download: network error');
      }
      if (!res.ok || !res.body) throw new Error(`telegram download: HTTP ${res.status}`);
      const chunks: Uint8Array[] = [];
      let n = 0;
      for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
        n += c.length;
        if (n > maxBytes) throw new Error('telegram download: file too large');
        chunks.push(c);
      }
      return Buffer.concat(chunks);
    },
  };
}

/** Telegram refuses messages over 4096 characters: cut at line ends where possible. */
export function splitMessage(text: string, max = 4000): string[] {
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

// ------------------------------------------------------------------------------------------------ gateway

export interface GatewayOptions {
  ctx: Ctx;
  api: TelegramApi;
  assistant: Assistant;
  tools: AgentTools;
  /** Turns voice messages into text. Without it, voice messages are answered with a note that voice is off. */
  stt?: Transcriber | undefined;
  /** Longest voice message accepted, in seconds (default 120). */
  maxVoiceSeconds?: number;
  /** Messages per chat per minute. */
  perMinute?: number;
  /** Messages older than this (seconds) are skipped: nothing the person wrote while the server was off runs later by surprise. */
  maxAgeSec?: number;
  now?: () => number;
}

/**
 * Telegram front door: turns Telegram updates into calls on the shared chat core (pairing, rate limits, voice, the deletion button
 * all live there) and its replies into Bot API calls. Only private chats are served.
 */
export function createGateway(opts: GatewayOptions) {
  const { api } = opts;
  const now = opts.now ?? Date.now;
  const maxAgeSec = opts.maxAgeSec ?? 300;
  const core = createChatCore({
    ctx: opts.ctx,
    channel: 'telegram',
    assistant: opts.assistant,
    tools: opts.tools,
    stt: opts.stt,
    ...(opts.maxVoiceSeconds !== undefined ? { maxVoiceSeconds: opts.maxVoiceSeconds } : {}),
    ...(opts.perMinute !== undefined ? { perMinute: opts.perMinute } : {}),
    now,
  });

  const sinkFor = (chatId: string): Sink => ({
    async say(text, buttons) {
      const parts = splitMessage(text);
      for (let i = 0; i < parts.length; i++) await api.sendMessage(chatId, parts[i]!, i === parts.length - 1 ? buttons : undefined);
    },
    typing: () => void api.typing(chatId).catch(() => {}),
  });

  async function onCallback(cb: NonNullable<TgUpdate['callback_query']>): Promise<void> {
    const chat = cb.message?.chat;
    if (!chat || chat.type !== 'private') return void api.answerCallback(cb.id).catch(() => {});
    const chatId = String(chat.id);
    const r = await core.button(chatId, cb.data);
    if (!r) return void api.answerCallback(cb.id).catch(() => {});
    await api.answerCallback(cb.id, r.toast).catch(() => {});
    if (r.say) await sinkFor(chatId).say(r.say);
    if (r.clear && cb.message) await api.clearButtons(chatId, cb.message.message_id).catch(() => {});
  }

  const gateway = {
    /** One update from Telegram. Never throws. */
    handleUpdate(u: TgUpdate): Promise<void> {
      const msg = u.message;
      if (msg?.voice && msg.chat.type === 'private') {
        if (now() / 1000 - msg.date > maxAgeSec) return Promise.resolve();
        const chatId = String(msg.chat.id);
        const v = msg.voice;
        return core.serial(chatId, () =>
          core.voice(chatId, { durationSec: v.duration, mime: v.mime_type ?? 'audio/ogg', filename: 'voice.ogg', fetch: (max) => api.downloadVoice(v.file_id, max) }, sinkFor(chatId)),
        );
      }
      if ((msg?.photo?.length || msg?.document) && msg.chat.type === 'private') {
        if (now() / 1000 - msg.date > maxAgeSec) return Promise.resolve();
        const chatId = String(msg.chat.id);
        const m = msg;
        // A photo comes in several sizes; the last is the largest. Telegram recompresses photos to jpeg and gives them no name.
        const best = m.photo?.length ? m.photo[m.photo.length - 1]! : undefined;
        const stamp = new Date(m.date * 1000).toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
        const file = best
          ? { id: best.file_id, name: `photo-${stamp}-${m.message_id}.jpg`, mime: 'image/jpeg' }
          : { id: m.document!.file_id, name: m.document!.file_name ?? `file-${stamp}-${m.message_id}`, mime: m.document!.mime_type ?? 'application/octet-stream' };
        return core.serial(chatId, () => core.file(chatId, { name: file.name, mime: file.mime, caption: m.caption, fetch: (max) => api.downloadVoice(file.id, max) }, sinkFor(chatId)));
      }
      if (msg?.text && msg.chat.type === 'private') {
        if (now() / 1000 - msg.date > maxAgeSec) return Promise.resolve();
        const chatId = String(msg.chat.id);
        return core.serial(chatId, () => core.text(chatId, msg.text!, sinkFor(chatId)));
      }
      if (u.callback_query?.message) return core.serial(String(u.callback_query.message.chat.id), () => onCallback(u.callback_query!));
      return Promise.resolve();
    },

    /** Long-poll until `stop()`. Transient errors back off for five seconds; the bot token never appears in the log. */
    start(): { stop(): void; done: Promise<void> } {
      const ac = new AbortController();
      const done = (async () => {
        let offset = 0;
        while (!ac.signal.aborted) {
          try {
            const updates = await api.getUpdates(offset, 30, ac.signal);
            for (const u of updates) {
              offset = Math.max(offset, u.update_id + 1);
              void gateway.handleUpdate(u);
            }
          } catch (err) {
            if (ac.signal.aborted) break;
            console.error('[agent] telegram polling:', (err as Error).message);
            await new Promise((r) => setTimeout(r, 5000));
          }
        }
      })();
      return { stop: () => ac.abort(), done };
    },
  };
  return gateway;
}
