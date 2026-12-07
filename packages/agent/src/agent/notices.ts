import { all, one, type Ctx } from '@fs/core';

/** One chat a person has paired with the bot (any channel). Revoked and expired grants do not count: that person turned it off. */
export async function chatsOf(ctx: Ctx, userId: string, now = Date.now()): Promise<Array<{ channel: string; chatId: string }>> {
  const rows = await all<{ channel: string; chat_id: string }>(
    ctx.db,
    `SELECT DISTINCT c.channel, c.chat_id FROM agent_chats c JOIN agent_grants g ON g.id = c.grant_id
     WHERE g.user_id = ? AND g.revoked_at IS NULL AND g.expires_at > ?`,
    userId,
    now,
  );
  return rows.map((r) => ({ channel: r.channel, chatId: r.chat_id }));
}

/** Free text typed by a stranger, made safe to put in a message: one line, no control characters, shortened. */
const clean = (s: string, max = 60): string => s.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);

/**
 * Tell every administrator who has paired a chat that someone is waiting for approval. Sign-up is public, so it must not become a
 * flood: the first request goes out at once, later ones within `windowMs` are held and sent as ONE summary. Best effort, like mail.
 * `send` delivers one text to one person's paired chats (and does nothing if they have none).
 */
export function notifyAdminsInChat(ctx: Ctx, send: (userId: string, text: string) => Promise<void>, opts: { windowMs?: number } = {}): void {
  const windowMs = opts.windowMs ?? 5 * 60_000;
  let lastSent = 0;
  let queued: Array<{ name: string; email: string }> = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  const flush = async () => {
    const batch = queued;
    queued = [];
    if (batch.length === 0) return;
    lastSent = Date.now();
    const admins = await all<{ id: string }>(ctx.db, "SELECT id FROM users WHERE is_admin = 1 AND disabled_at IS NULL AND status = 'active'");
    const shown = batch.slice(0, 10).map((u) => `- ${u.name} <${u.email}>`);
    if (batch.length > shown.length) shown.push(`… (+${batch.length - shown.length})`);
    const text = [`有 ${batch.length} 筆新的帳號申請等待審核 / ${batch.length} new account request(s) waiting for approval:`, ...shown, '請到管理後台審核 / Review them in the admin console.'].join('\n');
    for (const a of admins) await send(a.id, text).catch((err) => console.error('[notify] chat notice failed:', (err as Error).message));
  };

  ctx.events.on('user.registered', async ({ userId }) => {
    const u = await one<{ email: string; name: string; status: string }>(ctx.db, 'SELECT email, name, status FROM users WHERE id = ?', userId);
    if (!u || u.status !== 'pending') return;
    queued.push({ name: clean(u.name), email: clean(u.email, 254) });
    if (timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      flush().catch((err) => console.error('[notify] chat summary failed:', (err as Error).message));
    }, Math.max(0, lastSent + windowMs - Date.now()));
    timer.unref?.();
  });
}
