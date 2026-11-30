import type { Ctx } from './context';
import { userGroupsSql } from './acl';
import { all, one, run } from './db';
import { AppError } from './errors';

/**
 * Bytes a drive owner is charged for: every distinct blob referenced by any version (all history,
 * trash included until purged) of nodes they own. Identical content is stored, and counted, once.
 */
export async function usedBytes(ctx: Ctx, ownerId: string): Promise<number> {
  return (await one<{ n: number }>(
    ctx.db,
    `SELECT COALESCE(SUM(size), 0) AS n FROM blobs WHERE hash IN (
       SELECT v.blob_hash FROM versions v JOIN nodes n ON n.id = v.node_id WHERE n.owner_id = ?)`,
    ownerId,
  ))!.n;
}

export type QuotaSource = 'user' | 'group' | 'default';

/**
 * Where a person's storage limit comes from, most specific first:
 *  1. their own setting (admin override),
 *  2. a group tier: among every group they belong to (nesting included) that has a limit, the most generous one
 *     (a group set to 0 = unlimited wins outright),
 *  3. the instance default.
 * 0 always means unlimited.
 */
export async function effectiveQuota(ctx: Ctx, userId: string): Promise<{ bytes: number; source: QuotaSource; group?: string; inherited: number; inheritedSource: QuotaSource; inheritedGroup?: string }> {
  const own = (await one<{ quota_bytes: number | null }>(ctx.db, 'SELECT quota_bytes FROM users WHERE id = ?', userId))?.quota_bytes ?? null;
  const tiers = await all<{ name: string; quota_bytes: number }>(
    ctx.db,
    `SELECT name, quota_bytes FROM groups WHERE quota_bytes IS NOT NULL AND id IN (${userGroupsSql('?1')})`,
    userId,
  );
  let inherited: { bytes: number; source: QuotaSource; group?: string };
  if (tiers.length) {
    const best = tiers.find((t) => t.quota_bytes === 0) ?? tiers.reduce((x, y) => (y.quota_bytes > x.quota_bytes ? y : x));
    inherited = { bytes: best.quota_bytes, source: 'group', group: best.name };
  } else {
    inherited = { bytes: ctx.config.defaultQuotaBytes, source: 'default' };
  }
  const base = { inherited: inherited.bytes, inheritedSource: inherited.source, inheritedGroup: inherited.group };
  return own !== null ? { bytes: own, source: 'user', ...base } : { ...inherited, ...base };
}

/** Effective quota in bytes; 0 = unlimited. */
export async function quotaFor(ctx: Ctx, userId: string): Promise<number> {
  return (await effectiveQuota(ctx, userId)).bytes;
}

export async function storageInfo(ctx: Ctx, userId: string): Promise<{ used: number; quota: number }> {
  return { used: await usedBytes(ctx, userId), quota: await quotaFor(ctx, userId) };
}

const exceeded = () => new AppError(507, 'quota_exceeded', 'Storage quota exceeded');

/** Reject early (before any bytes are sent) when a declared upload size can never fit. */
export async function assertFits(ctx: Ctx, ownerId: string, incomingBytes: number): Promise<void> {
  const quota = await quotaFor(ctx, ownerId);
  if (quota > 0 && await usedBytes(ctx, ownerId) + incomingBytes > quota) throw exceeded();
}

/** Exact check for a received blob: content the owner already stores costs nothing extra. */
export async function assertBlobFits(ctx: Ctx, ownerId: string, blob: { hash: string; size: number }): Promise<void> {
  const quota = await quotaFor(ctx, ownerId);
  if (quota <= 0) return;
  const already = await one(
    ctx.db,
    `SELECT 1 FROM versions v JOIN nodes n ON n.id = v.node_id WHERE n.owner_id = ? AND v.blob_hash = ? LIMIT 1`,
    ownerId,
    blob.hash,
  );
  if (!already && await usedBytes(ctx, ownerId) + blob.size > quota) throw exceeded();
}

export async function setUserQuota(ctx: Ctx, userId: string, quotaBytes: number | null): Promise<void> {
  if (quotaBytes !== null && (!Number.isSafeInteger(quotaBytes) || quotaBytes < 0)) throw new AppError(400, 'invalid_quota');
  const r = await run(ctx.db, 'UPDATE users SET quota_bytes = ? WHERE id = ?', quotaBytes, userId);
  if (r.changes === 0) throw new AppError(404, 'not_found', 'No such user');
}
