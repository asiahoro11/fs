import { randomUUID } from 'node:crypto';
import { requireRole, type Role } from './acl';
import type { Ctx } from './context';
import { all, one, run } from './db';
import { AppError, notFound } from './errors';
import { resolveVersion } from './files';
import { hashPassword, randomToken, sha256, verifyPassword } from './security';
import type { ByteRange } from './storage';
import type { NodeRow, User } from './types';

// ---------------------------------------------------------------- user grants

export interface GrantDto {
  userId: string;
  email: string;
  name: string;
  role: 'viewer' | 'editor';
}

export async function listGrants(ctx: Ctx, user: User, nodeId: string): Promise<GrantDto[]> {
  await requireRole(ctx, user.id, nodeId, 'owner');
  return (await all<{ user_id: string; email: string; name: string; role: 'viewer' | 'editor' }>(
    ctx.db,
    `SELECT p.user_id, u.email, u.name, p.role FROM permissions p
     JOIN users u ON u.id = p.user_id WHERE p.node_id = ? ORDER BY u.email`,
    nodeId,
  )).map((r) => ({ userId: r.user_id, email: r.email, name: r.name, role: r.role }));
}

export async function grant(ctx: Ctx, user: User, nodeId: string, email: string, role: 'viewer' | 'editor'): Promise<GrantDto> {
  const node = await requireRole(ctx, user.id, nodeId, 'owner');
  if (node.parent_id === null) throw new AppError(400, 'cannot_share_root', 'Share a folder inside your drive instead');
  const target = await one<{ id: string; email: string; name: string }>(
    ctx.db,
    'SELECT id, email, name FROM users WHERE email = ?',
    email.trim().toLowerCase(),
  );
  if (!target) throw new AppError(404, 'user_not_found', 'No such user');
  if (target.id === node.owner_id) throw new AppError(400, 'already_owner', 'User owns this drive');
  await run(
    ctx.db,
    `INSERT INTO permissions(node_id,user_id,role,created_at) VALUES (?,?,?,?)
     ON CONFLICT(node_id,user_id) DO UPDATE SET role = excluded.role`,
    nodeId,
    target.id,
    role,
    Date.now(),
  );
  return { userId: target.id, email: target.email, name: target.name, role };
}

export async function revoke(ctx: Ctx, user: User, nodeId: string, targetUserId: string): Promise<void> {
  await requireRole(ctx, user.id, nodeId, 'owner');
  await run(ctx.db, 'DELETE FROM permissions WHERE node_id = ? AND user_id = ?', nodeId, targetUserId);
}

// ---------------------------------------------------------------- share links

export interface ShareDto {
  id: string;
  nodeId: string;
  hasPassword: boolean;
  expiresAt: number | null;
  createdAt: number;
  revoked: boolean;
}

interface ShareRow {
  id: string;
  token_hash: string;
  node_id: string;
  password_hash: string | null;
  expires_at: number | null;
  created_by: string;
  created_at: number;
  revoked_at: number | null;
}

const toShareDto = (s: ShareRow): ShareDto => ({
  id: s.id,
  nodeId: s.node_id,
  hasPassword: s.password_hash !== null,
  expiresAt: s.expires_at,
  createdAt: s.created_at,
  revoked: s.revoked_at !== null,
});

/** Returns the raw token exactly once; only its hash is stored. */
export async function createShare(
  ctx: Ctx,
  user: User,
  nodeId: string,
  opts: { password?: string; expiresAt?: number },
): Promise<{ share: ShareDto; token: string }> {
  await requireRole(ctx, user.id, nodeId, 'owner');
  if (opts.expiresAt !== undefined && opts.expiresAt <= Date.now()) {
    throw new AppError(400, 'invalid_expiry', 'Expiry must be in the future');
  }
  const token = randomToken(24);
  const id = randomUUID();
  await run(
    ctx.db,
    `INSERT INTO share_links(id,token_hash,node_id,password_hash,expires_at,created_by,created_at)
     VALUES (?,?,?,?,?,?,?)`,
    id,
    sha256(token),
    nodeId,
    opts.password ? await hashPassword(opts.password) : null,
    opts.expiresAt ?? null,
    user.id,
    Date.now(),
  );
  ctx.events.emit('share.created', { userId: user.id, nodeId, shareId: id });
  return { share: toShareDto((await one<ShareRow>(ctx.db, 'SELECT * FROM share_links WHERE id = ?', id))!), token };
}

export async function listShares(ctx: Ctx, user: User, nodeId: string): Promise<ShareDto[]> {
  await requireRole(ctx, user.id, nodeId, 'owner');
  return (await all<ShareRow>(ctx.db, 'SELECT * FROM share_links WHERE node_id = ? ORDER BY created_at DESC', nodeId)).map(
    toShareDto,
  );
}

export async function revokeShare(ctx: Ctx, user: User, shareId: string): Promise<void> {
  const s = await one<ShareRow>(ctx.db, 'SELECT * FROM share_links WHERE id = ?', shareId);
  if (!s) throw notFound();
  await requireRole(ctx, user.id, s.node_id, 'owner');
  await run(ctx.db, 'UPDATE share_links SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', Date.now(), shareId);
}

/**
 * Resolve a public token (+ optional password) to the shared root node.
 * Every failure that could reveal whether a token exists is a plain 404.
 */
export async function openShare(ctx: Ctx, token: string, password?: string): Promise<NodeRow> {
  return (await openShareDetailed(ctx, token, password)).node;
}

/** The shared node if its link is still usable (not revoked/expired, node and ancestors alive). */
async function liveShareNode(ctx: Ctx, s: ShareRow | undefined): Promise<NodeRow> {
  if (!s || s.revoked_at !== null || (s.expires_at !== null && s.expires_at <= Date.now())) throw notFound();
  const node = await one<NodeRow>(ctx.db, 'SELECT * FROM nodes WHERE id = ? AND deleted_at IS NULL', s.node_id);
  if (!node) throw notFound();
  // The shared node's ancestors must also be alive.
  for (let cur = node.parent_id; cur; ) {
    const p = await one<{ parent_id: string | null; deleted_at: number | null }>(
      ctx.db,
      'SELECT parent_id, deleted_at FROM nodes WHERE id = ?',
      cur,
    );
    if (!p || p.deleted_at !== null) throw notFound();
    cur = p.parent_id;
  }
  return node;
}

/** Like openShare, but also returns the share's id (so an integration can re-check the link later without the password). */
export async function openShareDetailed(ctx: Ctx, token: string, password?: string): Promise<{ node: NodeRow; shareId: string }> {
  const s = await one<ShareRow>(ctx.db, 'SELECT * FROM share_links WHERE token_hash = ?', sha256(token));
  const node = await liveShareNode(ctx, s);
  if (s!.password_hash) {
    if (!password) throw new AppError(401, 'password_required', 'Password required');
    if (!(await verifyPassword(password, s!.password_hash))) throw new AppError(401, 'wrong_password', 'Wrong password');
  }
  return { node, shareId: s!.id };
}

/**
 * Read a file through a share that was already authenticated earlier (password checked when the link was opened):
 * revalidates that the link is still alive, that the file is inside it, and returns exactly `versionNo`.
 */
export async function shareFileById(ctx: Ctx, shareId: string, nodeId: string, versionNo: number) {
  const root = await liveShareNode(ctx, await one<ShareRow>(ctx.db, 'SELECT * FROM share_links WHERE id = ?', shareId));
  const node = await resolveSharedDescendant(ctx, root, nodeId);
  const version = await resolveVersion(ctx, node, versionNo);
  return { node, version, open: (range?: ByteRange) => ctx.blobs.open(version.blob_hash, range) };
}

/** A node reachable through a share: the shared node itself or any live descendant. */
export async function resolveSharedDescendant(ctx: Ctx, shared: NodeRow, nodeId: string): Promise<NodeRow> {
  let cur: string | null = nodeId;
  while (cur) {
    const n: NodeRow | undefined = await one<NodeRow>(ctx.db, 'SELECT * FROM nodes WHERE id = ?', cur);
    if (!n || n.deleted_at !== null) throw notFound();
    if (n.id === shared.id) return (await one<NodeRow>(ctx.db, 'SELECT * FROM nodes WHERE id = ?', nodeId))!;
    cur = n.parent_id;
  }
  throw notFound();
}

export async function sharedFileForDownload(ctx: Ctx, shared: NodeRow, nodeId: string) {
  const node = await resolveSharedDescendant(ctx, shared, nodeId);
  const version = await resolveVersion(ctx, node);
  return { node, version, open: (range?: ByteRange) => ctx.blobs.open(version.blob_hash, range) };
}

export type { Role };
