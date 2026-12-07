import { AppError, type Ctx } from '@fs/core';
import type { Assistant } from './assistant';
import { addUsage, boundGrant, claimPairing, unbind } from './chats';
import type { Transcriber } from './stt';
import type { AgentTools } from './tools';

/**
 * The part of a chat front door that does not depend on which app it is: pairing, commands, who may talk, rate limits, voice,
 * and the confirmation button for deletions. Telegram and LINE are thin adapters that turn their own events into these calls and
 * their own send/button APIs into a `Sink`. The security rules live here, once, so the channels cannot drift apart.
 */
export type Button = { text: string; data: string };

/** Where replies go for one incoming event. */
export interface Sink {
  say(text: string, buttons?: Button[][]): Promise<void>;
  /** Show "typing" / a loading animation if the app has one. Fire and forget. */
  typing(): void;
}

export interface VoiceInput {
  durationSec: number;
  mime: string;
  filename: string;
  /** Download the audio, refusing anything over `maxBytes`. Only called for a paired chat that is allowed to talk. */
  fetch(maxBytes: number): Promise<Buffer>;
}

/** A photo or file the person sent. */
export interface FileInput {
  /** The name the app gave it; photos have none, so a dated one is made. */
  name: string;
  mime: string;
  /** What the person wrote with it (their own words, so it counts as an instruction). */
  caption?: string | undefined;
  /** Download it, refusing anything over `maxBytes`. Only called for a paired chat that is allowed to talk. */
  fetch(maxBytes: number): Promise<Buffer>;
}

export interface ButtonResult {
  /** A short note shown by apps that have one (Telegram's toast). */
  toast: string;
  /** A normal message to send as well. */
  say?: string;
  /** Take the buttons off the message that held them. */
  clear: boolean;
}

/** Telegram and LINE both allow downloads far above this; a 2-minute voice note is well under 1 MB. */
export const MAX_VOICE_BYTES = 5 * 1024 * 1024;
/** The most a chat may drop into the inbox in one file (Telegram's own bot download limit is 20 MB). */
export const MAX_FILE_BYTES = 15 * 1024 * 1024;
/** Charged to the chat's daily limit per second of audio (the speech service bills by time, and this stops voice being a free loophole). */
export const UNITS_PER_VOICE_SECOND = 200;

const HELP = `這是你的檔案助理 / your file assistant.
直接用文字描述要做的事，例如「列出資料夾」「找名稱含 invoice 的檔案」「把 notes.txt 的內容念給我」。
傳照片或檔案給我會先存進資料夾的 inbox；再說「幫我整理成 Word 和 PDF」就會做成文件。
/reset  清除目前對話
/unpair 解除這個聊天室與檔案伺服器的連結
刪除一定會先問你，按下按鈕才會執行。`;
export const NOT_PAIRED = '這個聊天室還沒有連結到檔案伺服器。\nThis chat is not linked yet. In the web app create a pairing code, then send: /pair ABCD-EFGH';

export interface ChatCoreOptions {
  ctx: Ctx;
  /** Stored with the pairing and in the conversation key: 'telegram', 'line'. */
  channel: string;
  assistant: Assistant;
  tools: AgentTools;
  /** Turns voice messages into text. Without it, voice messages are answered with a note that voice is off. */
  stt?: Transcriber | undefined;
  /** Longest voice message accepted, in seconds (default 120). */
  maxVoiceSeconds?: number;
  /** Requests per chat per minute, text and voice together. */
  perMinute?: number;
  now?: () => number;
}

export function createChatCore(opts: ChatCoreOptions) {
  const { ctx, channel, assistant, tools } = opts;
  const now = opts.now ?? Date.now;
  const perMinute = opts.perMinute ?? 10;
  const maxVoiceSeconds = opts.maxVoiceSeconds ?? 120;
  const key = (chatId: string) => `${channel}:${chatId}`;
  const queues = new Map<string, Promise<void>>();
  const recent = new Map<string, number[]>();
  const hinted = new Map<string, number>();
  const badPairs = new Map<string, number[]>();
  let globalBad: number[] = [];

  const within = (list: number[] | undefined, ms: number): number[] => (list ?? []).filter((t) => now() - t < ms);

  /** One event at a time per chat, so a person's messages are answered in order. Never rejects. */
  function serial(chatId: string, fn: () => Promise<void>): Promise<void> {
    const next = (queues.get(chatId) ?? Promise.resolve()).then(fn, fn).catch((err) => console.error(`[agent] ${channel} handler failed:`, (err as Error).message));
    queues.set(chatId, next);
    void next.finally(() => queues.get(chatId) === next && queues.delete(chatId));
    return next;
  }

  /** A stranger gets one short hint per ten minutes, never more: the bot is not a free amplifier. */
  async function hint(chatId: string, sink: Sink): Promise<void> {
    if (now() - (hinted.get(chatId) ?? 0) > 600_000) {
      hinted.set(chatId, now());
      await sink.say(NOT_PAIRED);
    }
  }

  async function pair(chatId: string, code: string, sink: Sink): Promise<void> {
    badPairs.set(chatId, within(badPairs.get(chatId), 3600_000));
    globalBad = within(globalBad, 600_000);
    if (badPairs.get(chatId)!.length >= 5 || globalBad.length >= 20) {
      await sink.say('嘗試次數太多，請稍後再試。\nToo many attempts; try again later.');
      return;
    }
    const r = await claimPairing(ctx, channel, chatId, code);
    if (!r) {
      badPairs.get(chatId)!.push(now());
      globalBad.push(now());
      await sink.say('配對碼無效或已過期。\nThat code is invalid or has expired.');
      return;
    }
    await sink.say(`已連結：「${r.label}」。\nLinked to "${r.label}".\n\n${HELP}`);
  }

  /** At most `perMinute` requests per chat per minute, for text and voice alike. False (and the person is told) when over. */
  async function allow(chatId: string, sink: Sink): Promise<boolean> {
    const times = within(recent.get(chatId), 60_000);
    recent.set(chatId, times);
    if (times.length >= perMinute) {
      await sink.say('訊息太頻繁，請稍等一下。\nSlow down a little.');
      return false;
    }
    times.push(now());
    return true;
  }

  /** Run one request from the person through the assistant and send what comes back, with a button for each deletion it asked for. */
  async function ask(chatId: string, grantId: string, text: string, sink: Sink): Promise<void> {
    sink.typing();
    let reply;
    try {
      reply = await assistant.handle(grantId, key(chatId), text);
    } catch (err) {
      if (err instanceof AppError && (err.code === 'grant_invalid' || err.code === 'account_unavailable')) {
        return sink.say('這個授權已被撤銷、已過期，或帳號已停用。請在網頁重新建立授權，再用 /pair 連結。\nThis access was revoked or has expired, or the account is disabled. Create a new one in the web app and /pair again.');
      }
      if (err instanceof AppError) return sink.say(`${err.code}: ${err.message}`);
      console.error('[agent] assistant failed:', (err as Error).message);
      return sink.say('出了點問題，請稍後再試。\nSomething went wrong; try again later.');
    }
    await sink.say(reply.text);
    for (const p of reply.confirmations) {
      await sink.say(`${p.summary}？\n(5 分鐘內有效 / valid 5 minutes)`, [[{ text: '確認 Confirm', data: `c:${p.id}` }, { text: '取消 Cancel', data: `x:${p.id}` }]]);
    }
  }

  return {
    serial,

    /** A typed message (commands included) from a private chat. */
    async text(chatId: string, text: string, sink: Sink): Promise<void> {
      const cmd = /^\/([a-z_]+)(?:@\w+)?(?:\s+(.*))?$/i.exec(text.trim());
      const name = cmd?.[1]?.toLowerCase();
      const arg = cmd?.[2]?.trim() ?? '';
      if ((name === 'start' || name === 'pair') && arg) return pair(chatId, arg, sink);

      const grantId = await boundGrant(ctx, channel, chatId);
      if (!grantId) return hint(chatId, sink);
      if (name === 'start' || name === 'help') return sink.say(HELP);
      if (name === 'reset') {
        assistant.reset(key(chatId));
        return sink.say('對話已清除。\nConversation cleared.');
      }
      if (name === 'unpair') {
        await unbind(ctx, channel, chatId);
        assistant.reset(key(chatId));
        return sink.say('已解除連結。\nUnlinked.');
      }
      if (name) return sink.say(HELP);

      if (!(await allow(chatId, sink))) return;
      return ask(chatId, grantId, text, sink);
    },

    /**
     * A voice message: download it, transcribe it, SHOW the person what was heard, then treat it like typed text. The model is told
     * it came from speech, so it asks before changing anything when the words look odd. Deleting still needs the button, as ever.
     * Nothing is downloaded or sent to the speech service for a chat that is not paired.
     */
    async voice(chatId: string, voice: VoiceInput, sink: Sink): Promise<void> {
      const grantId = await boundGrant(ctx, channel, chatId);
      if (!grantId) return hint(chatId, sink);
      if (!opts.stt) return sink.say('語音功能尚未啟用，請用文字。\nVoice messages are not enabled; please type.');
      if (voice.durationSec > maxVoiceSeconds) return sink.say(`語音太長（上限 ${maxVoiceSeconds} 秒）。\nThat voice message is too long (limit ${maxVoiceSeconds} s).`);
      if (!(await allow(chatId, sink))) return;

      sink.typing();
      let heard: string;
      try {
        const audio = await voice.fetch(MAX_VOICE_BYTES);
        heard = (await opts.stt.transcribe(audio, { filename: voice.filename, mime: voice.mime })).trim().slice(0, 2000);
        await addUsage(ctx, key(chatId), voice.durationSec * UNITS_PER_VOICE_SECOND);
      } catch (err) {
        console.error('[agent] voice failed:', (err as Error).message);
        return sink.say('語音處理失敗，請再試一次或改用文字。\nI could not process that voice message; try again or type.');
      }
      if (!heard) return sink.say('沒聽清楚，請再說一次。\nI did not catch that; please try again.');
      await sink.say(`🎤 「${heard}」`);
      return ask(chatId, grantId, `[Voice message, transcribed automatically; it may contain recognition errors] ${heard}`, sink);
    },

    /**
     * A photo or file: keep the original in the folder's "inbox". With a caption (the person's own words) it is then worked on at
     * once; without one the bot just confirms, and the next message says what to do (the assistant finds the file in the inbox).
     * Nothing is downloaded for a chat that is not paired, and the original is never changed afterwards.
     */
    async file(chatId: string, file: FileInput, sink: Sink): Promise<void> {
      const grantId = await boundGrant(ctx, channel, chatId);
      if (!grantId) return hint(chatId, sink);
      // Saving is cheap, so an album of photos is fine; the model is only called for one caption and counts as a request.
      const times = within(recent.get(chatId), 60_000);
      recent.set(chatId, times);
      if (times.length >= perMinute * 4) return sink.say('檔案太頻繁，請稍等一下。\nSlow down a little.');
      times.push(now());
      let saved;
      try {
        saved = await tools.receive(grantId, file.name, file.mime, await file.fetch(MAX_FILE_BYTES));
      } catch (err) {
        if (err instanceof AppError && err.code === 'level_too_low') return sink.say('這個授權只能讀取，不能存入檔案。請在網頁建立「讀寫」授權。\nThis access is read-only, so it cannot keep files. Create a read-and-write access in the web app.');
        if (err instanceof AppError && err.code === 'too_large') return sink.say(`檔案太大（上限 ${MAX_FILE_BYTES / 1048576} MB）。\nThat file is too large (limit ${MAX_FILE_BYTES / 1048576} MB).`);
        if (err instanceof AppError && (err.code === 'grant_invalid' || err.code === 'account_unavailable')) return sink.say('這個授權已被撤銷、已過期，或帳號已停用。\nThis access was revoked or has expired, or the account is disabled.');
        if (err instanceof AppError) return sink.say(`${err.code}: ${err.message}`);
        console.error('[agent] file failed:', (err as Error).message);
        return sink.say('檔案處理失敗，請再試一次。\nI could not save that file; try again.');
      }
      const caption = file.caption?.trim();
      if (!caption) return sink.say(`📥 已存到 inbox：${saved.name}\n接著告訴我要怎麼處理，例如「整理成 Word 和 PDF」。\nSaved to the inbox. Tell me what to do with it.`);
      if (!(await allow(chatId, sink))) return;
      const info = JSON.stringify({ file_id: saved.id, name: saved.name, mime: saved.mime, size: saved.size, inbox_folder_id: saved.inboxId });
      return ask(chatId, grantId, `[The person just sent a file; it is saved in the inbox: ${info}. Their other recent files are in the same folder.] ${caption}`, sink);
    },

    /**
     * The person just added the bot: say how to link, or (if already linked) how to use it. Adding is something they chose to do,
     * not a stranger's message, so this is not held back by the once-per-ten-minutes limit on hints.
     */
    async hello(chatId: string, sink: Sink): Promise<void> {
      if (await boundGrant(ctx, channel, chatId)) return sink.say(HELP);
      hinted.set(chatId, now());
      return sink.say(NOT_PAIRED);
    },

    /** The person blocked or removed the bot: forget the link, so adding it again means pairing again. */
    async gone(chatId: string): Promise<void> {
      hinted.delete(chatId);
      await unbind(ctx, channel, chatId);
      assistant.reset(key(chatId));
    },

    /**
     * A button press. Null when it is not ours to act on (unpaired chat, malformed data): nothing happens. Otherwise it is run
     * HERE, as the person, never by the model; the grant must be the one the chat is paired to, and the request one-time and live.
     */
    async button(chatId: string, data: string | undefined): Promise<ButtonResult | null> {
      const grantId = await boundGrant(ctx, channel, chatId);
      const m = /^([cx]):([0-9a-f-]{36})$/.exec(data ?? '');
      if (!grantId || !m) return null;
      try {
        if (m[1] === 'x') {
          await tools.cancel(grantId, m[2]!);
          return { toast: '已取消 Cancelled', say: '已取消。\nCancelled.', clear: true };
        }
        const r = await tools.confirm(grantId, m[2]!);
        return { toast: '已移到垃圾桶 Done', say: `已完成：${r.summary}\n(可在檔案伺服器的垃圾桶還原 / restorable from the trash)`, clear: true };
      } catch (err) {
        return { toast: err instanceof AppError ? err.message : 'failed', clear: !(err instanceof AppError) || err.code === 'no_pending' };
      }
    },
  };
}

export type ChatCore = ReturnType<typeof createChatCore>;
