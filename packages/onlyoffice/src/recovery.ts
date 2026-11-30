import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { AppError, all, notFound, one, run, type Ctx, type User } from '@fs/core';

/**
 * Edits that Document Server delivered but that could not become a version yet (quota full, edit rights removed,
 * file trashed…). Rather than make Document Server retry forever, the bytes are kept here, on local disk, until
 * someone retries, downloads or discards them — or they expire.
 */
export interface RecoveryRow {
  id: string;
  node_id: string;
  node_name: string;
  owner_id: string;
  user_id: string;
  base_version: number;
  reason: string;
  size: number;
  mime: string;
  created_at: number;
}

export interface RecoveryDto {
  id: string;
  name: string;
  reason: string;
  size: number;
  createdAt: number;
  baseVersion: number;
}

/** Failures that mean "the edit is fine, the destination is not (yet)": hold it. Anything else is retried by Document Server. */
export const HOLDABLE_STATUSES = new Set([403, 404, 409, 413, 507]);

export const recoveryDir = (ctx: Ctx) => join(ctx.config.dataDir, 'recovery');
export const recoveryFile = (ctx: Ctx, id: string) => join(recoveryDir(ctx), id);

export async function holdFile(
  ctx: Ctx,
  limits: { maxBytes: number },
  e: { nodeId: string; name: string; ownerId: string; userId: string; baseVersion: number; mime: string; reason: string; size: number },
  srcPath: string,
): Promise<string> {
  const used = (await one<{ n: number }>(ctx.db, 'SELECT COALESCE(SUM(size),0) AS n FROM office_recovery'))!.n;
  if (used + e.size > limits.maxBytes) throw new AppError(507, 'recovery_full', 'The recovery area is full');
  const id = randomUUID();
  await mkdir(recoveryDir(ctx), { recursive: true, mode: 0o700 });
  await copyFile(srcPath, recoveryFile(ctx, id)); // not rename: the temp dir may be on another filesystem
  await run(
    ctx.db,
    `INSERT INTO office_recovery(id,node_id,node_name,owner_id,user_id,base_version,reason,size,mime,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
    id,
    e.nodeId,
    e.name,
    e.ownerId,
    e.userId,
    e.baseVersion,
    e.reason,
    e.size,
    e.mime,
    Date.now(),
  );
  return id;
}

/** Who may see an entry: the person whose session it was, the drive owner, and administrators. */
const visible = (r: RecoveryRow, u: User) => r.user_id === u.id || r.owner_id === u.id || u.isAdmin;

export async function listFor(ctx: Ctx, user: User): Promise<RecoveryDto[]> {
  return (await all<RecoveryRow>(ctx.db, 'SELECT * FROM office_recovery ORDER BY created_at DESC'))
    .filter((r) => visible(r, user))
    .map((r) => ({ id: r.id, name: r.node_name, reason: r.reason, size: r.size, createdAt: r.created_at, baseVersion: r.base_version }));
}

export async function getFor(ctx: Ctx, user: User, id: string): Promise<RecoveryRow> {
  const r = await one<RecoveryRow>(ctx.db, 'SELECT * FROM office_recovery WHERE id = ?', id);
  if (!r || !visible(r, user)) throw notFound();
  return r;
}

export async function removeEntry(ctx: Ctx, id: string): Promise<void> {
  await run(ctx.db, 'DELETE FROM office_recovery WHERE id = ?', id);
  await rm(recoveryFile(ctx, id), { force: true });
}

/** Drop entries older than `days` (and their files). Returns how many were removed. */
export async function sweep(ctx: Ctx, days: number): Promise<number> {
  const old = await all<{ id: string }>(ctx.db, 'SELECT id FROM office_recovery WHERE created_at < ?', Date.now() - days * 86_400_000);
  for (const { id } of old) await removeEntry(ctx, id);
  return old.length;
}
