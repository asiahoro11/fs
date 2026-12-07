import { randomUUID } from 'node:crypto';
import { AppError, all, auth, one, requireRole, run, type Ctx, type User } from '@fs/core';

/** What a grant allows. Each level includes the ones before it. */
export type Level = 'read' | 'write' | 'delete';
const RANK: Record<Level, number> = { read: 1, write: 2, delete: 3 };
export const levelAtLeast = (have: Level, need: Level): boolean => RANK[have] >= RANK[need];

export interface Grant {
  id: string;
  userId: string;
  label: string;
  level: Level;
  rootNodeId: string;
  createdAt: number;
  expiresAt: number;
  revokedAt: number | null;
}

interface GrantRow {
  id: string;
  user_id: string;
  label: string;
  level: Level;
  root_node_id: string;
  created_at: number;
  expires_at: number;
  revoked_at: number | null;
}
const toGrant = (r: GrantRow): Grant => ({
  id: r.id,
  userId: r.user_id,
  label: r.label,
  level: r.level,
  rootNodeId: r.root_node_id,
  createdAt: Number(r.created_at),
  expiresAt: Number(r.expires_at),
  revokedAt: r.revoked_at === null ? null : Number(r.revoked_at),
});

const DAY = 24 * 3600 * 1000;
export const DEFAULT_TTL_MS = 30 * DAY;
export const MAX_TTL_MS = 180 * DAY;
export const MAX_ACTIVE_GRANTS = 20;

/**
 * Create a grant for `user` over a folder they can reach. The person must hold at least `viewer` (level read) or `editor`
 * (write / delete) on that folder themselves: an agent can never be given more than its owner has.
 */
export async function createGrant(
  ctx: Ctx,
  user: User,
  input: { label: string; level: Level; nodeId: string; ttlMs?: number },
): Promise<Grant> {
  const label = input.label.trim();
  if (!label || label.length > 60) throw new AppError(400, 'invalid_label', 'Label must be 1-60 characters');
  const ttl = input.ttlMs ?? DEFAULT_TTL_MS;
  if (!Number.isFinite(ttl) || ttl < 60_000 || ttl > MAX_TTL_MS) throw new AppError(400, 'invalid_ttl', 'Lifetime must be between 1 minute and 180 days');
  const node = await requireRole(ctx, user.id, input.nodeId, input.level === 'read' ? 'viewer' : 'editor');
  if (node.type !== 'folder') throw new AppError(400, 'not_a_folder', 'A grant covers a folder');
  const now = Date.now();
  const active = (await one<{ n: number }>(
    ctx.db,
    'SELECT COUNT(*) AS n FROM agent_grants WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?',
    user.id,
    now,
  ))!.n;
  if (Number(active) >= MAX_ACTIVE_GRANTS) throw new AppError(400, 'too_many_grants', `At most ${MAX_ACTIVE_GRANTS} active grants`);
  const id = randomUUID();
  await run(
    ctx.db,
    'INSERT INTO agent_grants(id,user_id,label,level,root_node_id,created_at,expires_at) VALUES (?,?,?,?,?,?,?)',
    id,
    user.id,
    label,
    input.level,
    node.id,
    now,
    now + ttl,
  );
  await audit(ctx, { id, userId: user.id }, 'grant.create', node.id, `${input.level} "${label}"`, 'ok');
  return (await getGrant(ctx, id))!;
}

export async function getGrant(ctx: Ctx, id: string): Promise<Grant | null> {
  const r = await one<GrantRow>(ctx.db, 'SELECT * FROM agent_grants WHERE id = ?', id);
  return r ? toGrant(r) : null;
}

export async function listGrants(ctx: Ctx, userId: string): Promise<Grant[]> {
  return (await all<GrantRow>(ctx.db, 'SELECT * FROM agent_grants WHERE user_id = ? ORDER BY created_at DESC', userId)).map(toGrant);
}

/** Revoke one of the person's own grants. Anything already waiting for confirmation under it can no longer be confirmed. */
export async function revokeGrant(ctx: Ctx, user: User, id: string): Promise<void> {
  const g = await getGrant(ctx, id);
  if (!g || g.userId !== user.id) throw new AppError(404, 'not_found', 'Not found');
  await run(ctx.db, 'UPDATE agent_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', Date.now(), id);
  await audit(ctx, g, 'grant.revoke', g.rootNodeId, `"${g.label}"`, 'ok');
}

/**
 * The grant and the person behind it, if both are still usable: not revoked, not expired, account active.
 * Everything the agent does starts here, so one revoke (or disabling the account) stops it at once.
 */
export async function loadActive(ctx: Ctx, grantId: string): Promise<{ grant: Grant; user: User }> {
  const grant = await getGrant(ctx, grantId);
  if (!grant || grant.revokedAt !== null || grant.expiresAt <= Date.now()) throw new AppError(403, 'grant_invalid', 'This agent grant is revoked or expired');
  const user = await auth.userById(ctx, grant.userId);
  if (!user) throw new AppError(403, 'account_unavailable', 'The account behind this grant is not active');
  return { grant, user };
}

/** Is `nodeId` the grant's folder or somewhere below it (and not in the trash)? */
export async function inScope(ctx: Ctx, rootNodeId: string, nodeId: string): Promise<boolean> {
  let cur: string | null = nodeId;
  for (let depth = 0; cur && depth < 10_000; depth++) {
    const n: { parent_id: string | null; deleted_at: number | null } | undefined = await one(
      ctx.db,
      'SELECT parent_id, deleted_at FROM nodes WHERE id = ?',
      cur,
    );
    if (!n || n.deleted_at !== null) return false;
    if (cur === rootNodeId) return true;
    cur = n.parent_id;
  }
  return false;
}

export interface AuditEntry {
  id: string;
  grantId: string | null;
  action: string;
  nodeId: string | null;
  detail: string | null;
  outcome: string;
  at: number;
}

/** Record what the agent did or was refused. `detail` is a short description (a name, a level), never file contents. */
export async function audit(
  ctx: Ctx,
  who: { id: string | null; userId: string },
  action: string,
  nodeId: string | null,
  detail: string | null,
  outcome: string,
): Promise<void> {
  await run(
    ctx.db,
    'INSERT INTO agent_audit(id,grant_id,user_id,action,node_id,detail,outcome,at) VALUES (?,?,?,?,?,?,?,?)',
    randomUUID(),
    who.id,
    who.userId,
    action,
    nodeId,
    detail === null ? null : detail.slice(0, 500),
    outcome.slice(0, 200),
    Date.now(),
  );
}

export async function listAudit(ctx: Ctx, userId: string, limit = 50): Promise<AuditEntry[]> {
  const rows = await all<{ id: string; grant_id: string | null; action: string; node_id: string | null; detail: string | null; outcome: string; at: number }>(
    ctx.db,
    'SELECT id, grant_id, action, node_id, detail, outcome, at FROM agent_audit WHERE user_id = ? ORDER BY at DESC LIMIT ?',
    userId,
    Math.min(Math.max(1, Math.floor(limit)), 500),
  );
  return rows.map((r) => ({ id: r.id, grantId: r.grant_id, action: r.action, nodeId: r.node_id, detail: r.detail, outcome: r.outcome, at: Number(r.at) }));
}
