import type { Ctx } from './context';
import { all, one, run } from './db';
import { AppError } from './errors';

/**
 * Bytes a drive owner is charged for: every distinct blob referenced by any version (all history,
 * trash included until purged) of nodes they own. Identical content is stored, and counted, once.
 */
export function usedBytes(ctx: Ctx, ownerId: string): number {
  return one<{ n: number }>(
    ctx.db,
    `SELECT COALESCE(SUM(size), 0) AS n FROM blobs WHERE hash IN (
       SELECT v.blob_hash FROM versions v JOIN nodes n ON n.id = v.node_id WHERE n.owner_id = ?)`,
    ownerId,
  )!.n;
}

/** Effective quota in bytes; 0 = unlimited. A per-user value overrides the instance default. */
export function quotaFor(ctx: Ctx, userId: string): number {
  const row = one<{ quota_bytes: number | null }>(ctx.db, 'SELECT quota_bytes FROM users WHERE id = ?', userId);
  return row?.quota_bytes ?? ctx.config.defaultQuotaBytes;
}

export function storageInfo(ctx: Ctx, userId: string): { used: number; quota: number } {
  return { used: usedBytes(ctx, userId), quota: quotaFor(ctx, userId) };
}

const exceeded = () => new AppError(507, 'quota_exceeded', 'Storage quota exceeded');

/** Reject early (before any bytes are sent) when a declared upload size can never fit. */
export function assertFits(ctx: Ctx, ownerId: string, incomingBytes: number): void {
  const quota = quotaFor(ctx, ownerId);
  if (quota > 0 && usedBytes(ctx, ownerId) + incomingBytes > quota) throw exceeded();
}

/** Exact check for a received blob: content the owner already stores costs nothing extra. */
export function assertBlobFits(ctx: Ctx, ownerId: string, blob: { hash: string; size: number }): void {
  const quota = quotaFor(ctx, ownerId);
  if (quota <= 0) return;
  const already = one(
    ctx.db,
    `SELECT 1 FROM versions v JOIN nodes n ON n.id = v.node_id WHERE n.owner_id = ? AND v.blob_hash = ? LIMIT 1`,
    ownerId,
    blob.hash,
  );
  if (!already && usedBytes(ctx, ownerId) + blob.size > quota) throw exceeded();
}

export function setUserQuota(ctx: Ctx, userId: string, quotaBytes: number | null): void {
  if (quotaBytes !== null && (!Number.isSafeInteger(quotaBytes) || quotaBytes < 0)) throw new AppError(400, 'invalid_quota');
  const r = run(ctx.db, 'UPDATE users SET quota_bytes = ? WHERE id = ?', quotaBytes, userId);
  if (r.changes === 0) throw new AppError(404, 'not_found', 'No such user');
}

export function listUsersWithUsage(ctx: Ctx) {
  return all<{ id: string; email: string; name: string; is_admin: number; quota_bytes: number | null }>(
    ctx.db,
    'SELECT id,email,name,is_admin,quota_bytes FROM users ORDER BY created_at',
  ).map((u) => ({
    id: u.id,
    email: u.email,
    name: u.name,
    isAdmin: !!u.is_admin,
    used: usedBytes(ctx, u.id),
    quota: u.quota_bytes ?? ctx.config.defaultQuotaBytes,
    customQuota: u.quota_bytes !== null,
  }));
}
