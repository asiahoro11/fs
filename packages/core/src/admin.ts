import { randomUUID } from 'node:crypto';
import type { Ctx } from './context';
import { all, isUniqueViolation, one, run, tx } from './db';
import { AppError, notFound } from './errors';
import { hashPassword } from './security';
import { insertUser } from './auth';
import { effectiveQuota, usedBytes, type QuotaSource } from './quota';
import { effectiveMemberCount } from './groups';
import type { User, UserRow } from './types';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function requireAdmin(actor: User): void {
  if (!actor.isAdmin) throw new AppError(403, 'forbidden', 'Admin only');
}

// ---------------------------------------------------------------- audit log

export interface AuditDto {
  id: string;
  at: number;
  actor: string;
  target: string | null;
  action: string;
  detail: unknown;
}

/** Record an administrative action. Emails are stored alongside ids so the trail survives later changes. */
export function recordAudit(
  ctx: Ctx,
  actor: User,
  action: string,
  target?: { id: string; email: string } | null,
  detail?: Record<string, unknown>,
): void {
  run(
    ctx.db,
    'INSERT INTO admin_audit(id,at,actor_id,actor_email,target_id,target_email,action,detail) VALUES (?,?,?,?,?,?,?,?)',
    randomUUID(),
    Date.now(),
    actor.id,
    actor.email,
    target?.id ?? null,
    target?.email ?? null,
    action,
    detail ? JSON.stringify(detail) : null,
  );
}

export function auditLog(ctx: Ctx, actor: User, limit = 100): AuditDto[] {
  requireAdmin(actor);
  return all<{ id: string; at: number; actor_email: string; target_email: string | null; action: string; detail: string | null }>(
    ctx.db,
    'SELECT * FROM admin_audit ORDER BY at DESC, rowid DESC LIMIT ?',
    Math.min(Math.max(1, Math.trunc(limit) || 100), 500),
  ).map((r) => ({
    id: r.id,
    at: r.at,
    actor: r.actor_email,
    target: r.target_email,
    action: r.action,
    detail: r.detail ? JSON.parse(r.detail) : null,
  }));
}

// ---------------------------------------------------------------- users

export interface AdminUserDto {
  id: string;
  email: string;
  name: string;
  isAdmin: boolean;
  disabled: boolean;
  createdAt: number;
  lastLoginAt: number | null;
  /** 'local' for password accounts, otherwise the provider ids the account is linked to (ldap, oidc). */
  sources: string[];
  used: number;
  /** Effective quota in bytes (0 = unlimited). */
  quota: number;
  /** true when this user has an explicit quota of their own (an override). */
  customQuota: boolean;
  /** Where `quota` comes from, and the group when it is a group tier. */
  quotaSource: QuotaSource;
  quotaGroup?: string;
  /** What they would get without a personal override (group tier or instance default). */
  inheritedQuota: number;
  inheritedSource: QuotaSource;
  inheritedGroup?: string;
}

export function listUsers(ctx: Ctx, actor: User): AdminUserDto[] {
  requireAdmin(actor);
  // One pass for every user's usage: distinct blobs referenced by versions of the nodes they own.
  const used = new Map(
    all<{ owner_id: string; n: number }>(
      ctx.db,
      `SELECT owner_id, SUM(size) AS n FROM (
         SELECT DISTINCT n.owner_id, v.blob_hash, b.size
         FROM versions v JOIN nodes n ON n.id = v.node_id JOIN blobs b ON b.hash = v.blob_hash)
       GROUP BY owner_id`,
    ).map((r) => [r.owner_id, r.n]),
  );
  const sources = new Map<string, string[]>();
  for (const r of all<{ user_id: string; provider: string }>(ctx.db, 'SELECT DISTINCT user_id, provider FROM identities ORDER BY provider')) {
    sources.set(r.user_id, [...(sources.get(r.user_id) ?? []), r.provider]);
  }
  const lastLogin = new Map(
    all<{ user_id: string; t: number }>(ctx.db, 'SELECT user_id, MAX(created_at) AS t FROM sessions GROUP BY user_id').map((r) => [r.user_id, r.t]),
  );
  return all<UserRow & { quota_bytes: number | null }>(ctx.db, 'SELECT * FROM users ORDER BY email COLLATE NOCASE').map((u) => {
    const q = effectiveQuota(ctx, u.id);
    return {
    id: u.id,
    email: u.email,
    name: u.name,
    isAdmin: !!u.is_admin,
    disabled: u.disabled_at !== null,
    createdAt: u.created_at,
    lastLoginAt: lastLogin.get(u.id) ?? null,
    sources: sources.get(u.id) ?? ['local'],
    used: used.get(u.id) ?? 0,
    quota: q.bytes,
    customQuota: u.quota_bytes !== null,
    quotaSource: q.source,
    quotaGroup: q.group,
    inheritedQuota: q.inherited,
    inheritedSource: q.inheritedSource,
    inheritedGroup: q.inheritedGroup,
    };
  });
}

// ---------------------------------------------------------------- groups (all of them; managers only see their own)

export interface AdminGroupDto {
  id: string;
  name: string;
  manager: string;
  /** Distinct people reached, nesting included. */
  members: number;
  directMembers: number;
  subgroups: number;
  /** Storage tier for the members, bytes (0 = unlimited), or null when the group sets none. */
  quotaBytes: number | null;
}

export function listGroups(ctx: Ctx, actor: User): AdminGroupDto[] {
  requireAdmin(actor);
  return all<{ id: string; name: string; email: string; quota_bytes: number | null; direct: number; subs: number }>(
    ctx.db,
    `SELECT g.id, g.name, u.email, g.quota_bytes,
            (SELECT COUNT(*) FROM group_members m WHERE m.group_id = g.id) AS direct,
            (SELECT COUNT(*) FROM group_groups gg WHERE gg.parent_group_id = g.id) AS subs
     FROM groups g JOIN users u ON u.id = g.owner_id ORDER BY g.name COLLATE NOCASE, u.email`,
  ).map((r) => ({
    id: r.id,
    name: r.name,
    manager: r.email,
    members: effectiveMemberCount(ctx, r.id),
    directMembers: r.direct,
    subgroups: r.subs,
    quotaBytes: r.quota_bytes,
  }));
}

/** A group's storage tier is an administrator decision: managers must not be able to raise their own members' limits. */
export function setGroupQuota(ctx: Ctx, actor: User, groupId: string, quotaBytes: number | null): AdminGroupDto {
  requireAdmin(actor);
  if (quotaBytes !== null && (!Number.isSafeInteger(quotaBytes) || quotaBytes < 0)) throw new AppError(400, 'invalid_quota');
  const g = one<{ id: string; name: string; quota_bytes: number | null }>(ctx.db, 'SELECT id, name, quota_bytes FROM groups WHERE id = ?', groupId);
  if (!g) throw notFound();
  tx(ctx.db, () => {
    if (g.quota_bytes === quotaBytes) return;
    run(ctx.db, 'UPDATE groups SET quota_bytes = ? WHERE id = ?', quotaBytes, g.id);
    recordAudit(ctx, actor, 'group.quota_set', null, { group: g.name, from: g.quota_bytes, to: quotaBytes });
  });
  return listGroups(ctx, actor).find((x) => x.id === groupId)!;
}

const getUser = (ctx: Ctx, id: string): UserRow => {
  const u = one<UserRow>(ctx.db, 'SELECT * FROM users WHERE id = ?', id);
  if (!u) throw notFound();
  return u;
};

const activeAdmins = (ctx: Ctx): number =>
  one<{ n: number }>(ctx.db, 'SELECT COUNT(*) AS n FROM users WHERE is_admin = 1 AND disabled_at IS NULL')!.n;

export async function createUser(
  ctx: Ctx,
  actor: User,
  input: { email: string; name: string; password: string; isAdmin?: boolean; quotaBytes?: number | null },
): Promise<AdminUserDto> {
  requireAdmin(actor);
  const email = input.email.trim().toLowerCase();
  if (!EMAIL_RE.test(email) || email.length > 254) throw new AppError(400, 'invalid_email');
  if (input.password.length < 8) throw new AppError(400, 'weak_password', 'Password too short');
  const name = input.name.trim().slice(0, 100);
  if (!name) throw new AppError(400, 'invalid_name');
  if (input.quotaBytes != null && (!Number.isSafeInteger(input.quotaBytes) || input.quotaBytes < 0)) throw new AppError(400, 'invalid_quota');
  const passwordHash = await hashPassword(input.password);
  const id = randomUUID();
  try {
    tx(ctx.db, () => {
      insertUser(ctx, { id, email, name, passwordHash, isAdmin: !!input.isAdmin, now: Date.now() });
      if (input.quotaBytes != null) run(ctx.db, 'UPDATE users SET quota_bytes = ? WHERE id = ?', input.quotaBytes, id);
      recordAudit(ctx, actor, 'user.create', { id, email }, { isAdmin: !!input.isAdmin, quotaBytes: input.quotaBytes ?? null });
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new AppError(409, 'email_taken', 'Email already registered');
    throw err;
  }
  ctx.events.emit('user.registered', { userId: id });
  return listUsers(ctx, actor).find((u) => u.id === id)!;
}

export interface UserChanges {
  name?: string;
  isAdmin?: boolean;
  disabled?: boolean;
  /** bytes; 0 = unlimited; null = use the instance default */
  quotaBytes?: number | null;
}

export function updateUser(ctx: Ctx, actor: User, userId: string, changes: UserChanges): AdminUserDto {
  requireAdmin(actor);
  if (changes.quotaBytes != null && (!Number.isSafeInteger(changes.quotaBytes) || changes.quotaBytes < 0)) {
    throw new AppError(400, 'invalid_quota');
  }
  tx(ctx.db, () => {
    const u = getUser(ctx, userId);
    const wasActiveAdmin = !!u.is_admin && u.disabled_at === null;
    const willBeAdmin = changes.isAdmin ?? !!u.is_admin;
    const willBeDisabled = changes.disabled ?? u.disabled_at !== null;

    // Locking yourself out, or removing the last way to administer the instance, is never what anyone meant.
    if (u.id === actor.id && ((changes.isAdmin === false) || changes.disabled === true)) {
      throw new AppError(400, 'cannot_modify_self', 'You cannot disable or demote your own account');
    }
    if (wasActiveAdmin && (!willBeAdmin || willBeDisabled) && activeAdmins(ctx) <= 1) {
      throw new AppError(409, 'last_admin', 'This is the last active administrator');
    }

    const target = { id: u.id, email: u.email };
    const applied: Record<string, unknown> = {};
    if (changes.name !== undefined) {
      const name = changes.name.trim().slice(0, 100);
      if (!name) throw new AppError(400, 'invalid_name');
      if (name !== u.name) {
        run(ctx.db, 'UPDATE users SET name = ? WHERE id = ?', name, u.id);
        applied.name = { from: u.name, to: name };
      }
    }
    if (changes.isAdmin !== undefined && changes.isAdmin !== !!u.is_admin) {
      run(ctx.db, 'UPDATE users SET is_admin = ? WHERE id = ?', changes.isAdmin ? 1 : 0, u.id);
      recordAudit(ctx, actor, changes.isAdmin ? 'role.admin_granted' : 'role.admin_revoked', target);
    }
    if (changes.disabled !== undefined && changes.disabled !== (u.disabled_at !== null)) {
      run(ctx.db, 'UPDATE users SET disabled_at = ? WHERE id = ?', changes.disabled ? Date.now() : null, u.id);
      if (changes.disabled) run(ctx.db, 'DELETE FROM sessions WHERE user_id = ?', u.id); // belt and braces: authenticate() already refuses them
      recordAudit(ctx, actor, changes.disabled ? 'user.disabled' : 'user.enabled', target);
    }
    if (changes.quotaBytes !== undefined) {
      const before = (u as UserRow & { quota_bytes: number | null }).quota_bytes;
      if (changes.quotaBytes !== before) {
        run(ctx.db, 'UPDATE users SET quota_bytes = ? WHERE id = ?', changes.quotaBytes, u.id);
        recordAudit(ctx, actor, 'quota.set', target, { from: before, to: changes.quotaBytes });
      }
    }
    if (Object.keys(applied).length) recordAudit(ctx, actor, 'user.update', target, applied);
  });
  return listUsers(ctx, actor).find((u) => u.id === userId)!;
}

export async function resetPassword(ctx: Ctx, actor: User, userId: string, password: string): Promise<void> {
  requireAdmin(actor);
  if (password.length < 8) throw new AppError(400, 'weak_password', 'Password too short');
  const u = getUser(ctx, userId);
  const hash = await hashPassword(password);
  tx(ctx.db, () => {
    run(ctx.db, 'UPDATE users SET password_hash = ? WHERE id = ?', hash, u.id);
    run(ctx.db, 'DELETE FROM sessions WHERE user_id = ?', u.id); // whoever held the old password is signed out
    recordAudit(ctx, actor, 'user.reset_password', { id: u.id, email: u.email });
  });
}

export function revokeSessions(ctx: Ctx, actor: User, userId: string): number {
  requireAdmin(actor);
  const u = getUser(ctx, userId);
  return tx(ctx.db, () => {
    const n = run(ctx.db, 'DELETE FROM sessions WHERE user_id = ?', u.id).changes as number;
    recordAudit(ctx, actor, 'user.sessions_revoked', { id: u.id, email: u.email }, { sessions: n });
    return n;
  });
}

// ---------------------------------------------------------------- overview

export function overview(ctx: Ctx, actor: User) {
  requireAdmin(actor);
  const q = <T>(sql: string) => one<T>(ctx.db, sql)!;
  return {
    users: q<{ n: number }>('SELECT COUNT(*) AS n FROM users').n,
    admins: q<{ n: number }>('SELECT COUNT(*) AS n FROM users WHERE is_admin = 1 AND disabled_at IS NULL').n,
    disabled: q<{ n: number }>('SELECT COUNT(*) AS n FROM users WHERE disabled_at IS NOT NULL').n,
    storedBytes: q<{ n: number }>('SELECT COALESCE(SUM(size),0) AS n FROM blobs').n,
    blobs: q<{ n: number }>('SELECT COUNT(*) AS n FROM blobs').n,
    orphanedBlobs: q<{ n: number }>('SELECT COUNT(*) AS n FROM blobs WHERE orphaned_at IS NOT NULL').n,
    defaultQuotaBytes: ctx.config.defaultQuotaBytes,
    localLogin: ctx.config.localLogin,
    providers: ctx.authProviders,
    versionKeepLast: ctx.config.versionKeepLast,
    versionKeepDays: Math.round(ctx.config.versionKeepMs / 86_400_000),
  };
}

export { usedBytes };
