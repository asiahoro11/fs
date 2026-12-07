import { createHash, randomInt } from 'node:crypto';
import { AppError, all, one, run, type Ctx, type User } from '@fs/core';
import { audit, getGrant, loadActive } from './grants';

/** 32 symbols without 0/O/1/I/L: easy to type from a phone screen. 8 of them is 40 bits, and a code lives ten minutes. */
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const PAIRING_TTL_MS = 10 * 60 * 1000;

const normalise = (c: string): string => c.toUpperCase().replace(/[^A-Z0-9]/g, '');
const hashOf = (c: string): string => createHash('sha256').update('pro-agent-pairing:' + normalise(c)).digest('hex');

/**
 * A one-time code the person types into the bot (`/pair ABCD-EFGH`) to tie that chat to the grant. Made from the signed-in web
 * session, so nobody can attach a chat to an account without being logged in as it. Older unused codes of the same grant die.
 */
export async function createPairing(ctx: Ctx, user: User, grantId: string): Promise<{ code: string; expiresAt: number }> {
  const g = await getGrant(ctx, grantId);
  if (!g || g.userId !== user.id) throw new AppError(404, 'not_found', 'Not found');
  await loadActive(ctx, grantId);
  let code = '';
  for (let i = 0; i < 8; i++) code += ALPHABET[randomInt(ALPHABET.length)];
  const expiresAt = Date.now() + PAIRING_TTL_MS;
  await run(ctx.db, 'DELETE FROM agent_pairing WHERE grant_id = ?', grantId);
  await run(ctx.db, 'INSERT INTO agent_pairing(code_hash,grant_id,expires_at) VALUES (?,?,?)', hashOf(code), grantId, expiresAt);
  return { code: `${code.slice(0, 4)}-${code.slice(4)}`, expiresAt };
}

/**
 * Spend a code from a chat. Returns the grant on success, null for anything wrong (unknown, used, expired, grant revoked) so the
 * caller cannot tell the cases apart. A chat is tied to one grant, and a grant to one chat per channel: pairing again moves it.
 */
export async function claimPairing(ctx: Ctx, channel: string, chatId: string, code: string): Promise<{ grantId: string; label: string } | null> {
  if (normalise(code).length !== 8) return null;
  const h = hashOf(code);
  const claimed = await run(ctx.db, 'UPDATE agent_pairing SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?', Date.now(), h, Date.now());
  if (claimed.changes !== 1) return null;
  const row = await one<{ grant_id: string }>(ctx.db, 'SELECT grant_id FROM agent_pairing WHERE code_hash = ?', h);
  if (!row) return null;
  let grant;
  try {
    grant = (await loadActive(ctx, row.grant_id)).grant;
  } catch {
    return null;
  }
  await run(ctx.db, 'DELETE FROM agent_chats WHERE channel = ? AND (chat_id = ? OR grant_id = ?)', channel, chatId, grant.id);
  await run(ctx.db, 'INSERT INTO agent_chats(channel,chat_id,grant_id,created_at) VALUES (?,?,?,?)', channel, chatId, grant.id, Date.now());
  await audit(ctx, { id: grant.id, userId: grant.userId }, 'chat.pair', null, channel, 'ok');
  return { grantId: grant.id, label: grant.label };
}

/** The grant this chat may use, or null. A revoked or expired grant is still returned: using it fails with a clear message. */
export async function boundGrant(ctx: Ctx, channel: string, chatId: string): Promise<string | null> {
  return (await one<{ grant_id: string }>(ctx.db, 'SELECT grant_id FROM agent_chats WHERE channel = ? AND chat_id = ?', channel, chatId))?.grant_id ?? null;
}

/** From inside the chat (`/unpair`). */
export async function unbind(ctx: Ctx, channel: string, chatId: string): Promise<void> {
  const grantId = await boundGrant(ctx, channel, chatId);
  await run(ctx.db, 'DELETE FROM agent_chats WHERE channel = ? AND chat_id = ?', channel, chatId);
  const g = grantId ? await getGrant(ctx, grantId) : null;
  if (g) await audit(ctx, { id: g.id, userId: g.userId }, 'chat.unpair', null, channel, 'ok');
}

export interface ChatBinding {
  channel: string;
  chatId: string;
  grantId: string;
  label: string;
  createdAt: number;
}

export async function listChats(ctx: Ctx, userId: string): Promise<ChatBinding[]> {
  const rows = await all<{ channel: string; chat_id: string; grant_id: string; label: string; created_at: number }>(
    ctx.db,
    `SELECT c.channel, c.chat_id, c.grant_id, g.label, c.created_at FROM agent_chats c
       JOIN agent_grants g ON g.id = c.grant_id WHERE g.user_id = ? ORDER BY c.created_at DESC`,
    userId,
  );
  return rows.map((r) => ({ channel: r.channel, chatId: r.chat_id, grantId: r.grant_id, label: r.label, createdAt: Number(r.created_at) }));
}

/** From the web side: detach a chat of the person's own. */
export async function unbindForUser(ctx: Ctx, user: User, channel: string, chatId: string): Promise<void> {
  const r = await run(
    ctx.db,
    'DELETE FROM agent_chats WHERE channel = ? AND chat_id = ? AND grant_id IN (SELECT id FROM agent_grants WHERE user_id = ?)',
    channel,
    chatId,
    user.id,
  );
  if (r.changes !== 1) throw new AppError(404, 'not_found', 'Not found');
  await audit(ctx, { id: null, userId: user.id }, 'chat.unpair', null, `${channel} (from the web)`, 'ok');
}

// ------------------------------------------------------------------------------------------------ daily usage

const today = (): string => new Date().toISOString().slice(0, 10);

export async function usedToday(ctx: Ctx, chatKey: string): Promise<number> {
  return Number((await one<{ units: number }>(ctx.db, 'SELECT units FROM agent_usage WHERE chat_key = ? AND day = ?', chatKey, today()))?.units ?? 0);
}

export async function addUsage(ctx: Ctx, chatKey: string, units: number): Promise<void> {
  await run(
    ctx.db,
    'INSERT INTO agent_usage(chat_key,day,units) VALUES (?,?,?) ON CONFLICT(chat_key,day) DO UPDATE SET units = agent_usage.units + excluded.units',
    chatKey,
    today(),
    Math.max(0, Math.round(units)),
  );
}
