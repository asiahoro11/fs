import { randomUUID } from 'node:crypto';
import { inTx, type Ctx } from './context';
import { all, isUniqueViolation, one, run } from './db';
import { AppError, notFound } from './errors';
import { hashPassword } from './security';
import { insertUser, parseUsername, uniqueError } from './auth';
import { clearTwoFactor } from './twofactor';
import { discardUserUploads } from './uploads';
import { gcBlobs } from './files';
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

let lastOrd = 0;
/** Strictly increasing within this process, and in step with the clock: orders entries that share a millisecond. */
const nextOrd = () => (lastOrd = Math.max(lastOrd + 1, Date.now() * 1000));

/** Record an administrative action. Emails are stored alongside ids so the trail survives later changes. */
export async function recordAudit(
  ctx: Ctx,
  actor: User,
  action: string,
  target?: { id: string; email: string } | null,
  detail?: Record<string, unknown>,
): Promise<void> {
  await run(
    ctx.db,
    'INSERT INTO admin_audit(id,at,ord,actor_id,actor_email,target_id,target_email,action,detail) VALUES (?,?,?,?,?,?,?,?,?)',
    randomUUID(),
    Date.now(),
    nextOrd(),
    actor.id,
    actor.email,
    target?.id ?? null,
    target?.email ?? null,
    action,
    detail ? JSON.stringify(detail) : null,
  );
}

export async function auditLog(ctx: Ctx, actor: User, limit = 100): Promise<AuditDto[]> {
  requireAdmin(actor);
  return (await all<{ id: string; at: number; actor_email: string; target_email: string | null; action: string; detail: string | null }>(
    ctx.db,
    'SELECT * FROM admin_audit ORDER BY at DESC, COALESCE(ord, 0) DESC, id DESC LIMIT ?',
    Math.min(Math.max(1, Math.trunc(limit) || 100), 500),
  )).map((r) => ({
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
  /** Sign-in ID, if the account has one. */
  username: string | null;
  name: string;
  isAdmin: boolean;
  /** Two-step sign-in is on. */
  twoFactor: boolean;
  disabled: boolean;
  /** pending = waiting for approval; approved = approved, has not bound an authenticator yet; active = normal. */
  status: 'pending' | 'approved' | 'active';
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

export async function listUsers(ctx: Ctx, actor: User): Promise<AdminUserDto[]> {
  requireAdmin(actor);
  // One pass for every user's usage: distinct blobs referenced by versions of the nodes they own.
  const used = new Map(
    (await all<{ owner_id: string; n: number }>(
      ctx.db,
      `SELECT owner_id, SUM(size) AS n FROM (
         SELECT DISTINCT n.owner_id, v.blob_hash, b.size
         FROM versions v JOIN nodes n ON n.id = v.node_id JOIN blobs b ON b.hash = v.blob_hash)
       GROUP BY owner_id`,
    )).map((r) => [r.owner_id, r.n]),
  );
  const sources = new Map<string, string[]>();
  for (const r of await all<{ user_id: string; provider: string }>(ctx.db, 'SELECT DISTINCT user_id, provider FROM identities ORDER BY provider')) {
    sources.set(r.user_id, [...(sources.get(r.user_id) ?? []), r.provider]);
  }
  const lastLogin = new Map(
    (await all<{ user_id: string; t: number }>(ctx.db, 'SELECT user_id, MAX(created_at) AS t FROM sessions GROUP BY user_id')).map((r) => [r.user_id, r.t]),
  );
  const users = await all<UserRow & { quota_bytes: number | null }>(ctx.db, 'SELECT * FROM users ORDER BY email COLLATE NOCASE');
  return Promise.all(users.map(async (u) => {
    const q = await effectiveQuota(ctx, u.id);
    return {
    id: u.id,
    email: u.email,
    username: u.username ?? null,
    name: u.name,
    isAdmin: !!u.is_admin,
    twoFactor: !!u.totp_enabled,
    disabled: u.disabled_at !== null,
    status: u.status,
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
  }));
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

export async function listGroups(ctx: Ctx, actor: User): Promise<AdminGroupDto[]> {
  requireAdmin(actor);
  const rows = await all<{ id: string; name: string; email: string; quota_bytes: number | null; direct: number; subs: number }>(
    ctx.db,
    `SELECT g.id, g.name, u.email, g.quota_bytes,
            (SELECT COUNT(*) FROM group_members m WHERE m.group_id = g.id) AS direct,
            (SELECT COUNT(*) FROM group_groups gg WHERE gg.parent_group_id = g.id) AS subs
     FROM groups g JOIN users u ON u.id = g.owner_id ORDER BY g.name COLLATE NOCASE, u.email`,
  );
  return Promise.all(rows.map(async (r) => ({
    id: r.id,
    name: r.name,
    manager: r.email,
    members: await effectiveMemberCount(ctx, r.id),
    directMembers: r.direct,
    subgroups: r.subs,
    quotaBytes: r.quota_bytes,
  })));
}

/** A group's storage tier is an administrator decision: managers must not be able to raise their own members' limits. */
export async function setGroupQuota(ctx: Ctx, actor: User, groupId: string, quotaBytes: number | null): Promise<AdminGroupDto> {
  requireAdmin(actor);
  if (quotaBytes !== null && (!Number.isSafeInteger(quotaBytes) || quotaBytes < 0)) throw new AppError(400, 'invalid_quota');
  const g = await one<{ id: string; name: string; quota_bytes: number | null }>(ctx.db, 'SELECT id, name, quota_bytes FROM groups WHERE id = ?', groupId);
  if (!g) throw notFound();
  await inTx(ctx, async (ctx) => {
    if (g.quota_bytes === quotaBytes) return;
    await run(ctx.db, 'UPDATE groups SET quota_bytes = ? WHERE id = ?', quotaBytes, g.id);
    await recordAudit(ctx, actor, 'group.quota_set', null, { group: g.name, from: g.quota_bytes, to: quotaBytes });
  });
  return (await listGroups(ctx, actor)).find((x) => x.id === groupId)!;
}

const getUser = async (ctx: Ctx, id: string): Promise<UserRow> => {
  const u = await one<UserRow>(ctx.db, 'SELECT * FROM users WHERE id = ?', id);
  if (!u) throw notFound();
  return u;
};

const activeAdmins = async (ctx: Ctx): Promise<number> =>
  (await one<{ n: number }>(ctx.db, 'SELECT COUNT(*) AS n FROM users WHERE is_admin = 1 AND disabled_at IS NULL'))!.n;

export async function createUser(
  ctx: Ctx,
  actor: User,
  input: { email: string; username?: string | null; name: string; password: string; isAdmin?: boolean; quotaBytes?: number | null; requireSetup?: boolean },
): Promise<AdminUserDto> {
  requireAdmin(actor);
  const email = input.email.trim().toLowerCase();
  if (!EMAIL_RE.test(email) || email.length > 254) throw new AppError(400, 'invalid_email');
  const username = parseUsername(input.username);
  if (input.password.length < 8) throw new AppError(400, 'weak_password', 'Password too short');
  const name = input.name.trim().slice(0, 100);
  if (!name) throw new AppError(400, 'invalid_name');
  if (input.quotaBytes != null && (!Number.isSafeInteger(input.quotaBytes) || input.quotaBytes < 0)) throw new AppError(400, 'invalid_quota');
  const passwordHash = await hashPassword(input.password);
  const id = randomUUID();
  try {
    await inTx(ctx, async (ctx) => {
      await insertUser(ctx, { id, email, username, name, passwordHash, isAdmin: !!input.isAdmin, now: Date.now() });
      if (input.quotaBytes != null) await run(ctx.db, 'UPDATE users SET quota_bytes = ? WHERE id = ?', input.quotaBytes, id);
      // Default: the person picks their own password and binds an authenticator app at first sign-in ('approved' is the
      // state that sends the sign-in through the setup step).
      if (input.requireSetup !== false) await run(ctx.db, "UPDATE users SET status = 'approved', must_change_password = 1 WHERE id = ?", id);
      await recordAudit(ctx, actor, 'user.create', { id, email }, { isAdmin: !!input.isAdmin, quotaBytes: input.quotaBytes ?? null, requireSetup: input.requireSetup !== false });
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw uniqueError(err);
    throw err;
  }
  ctx.events.emit('user.registered', { userId: id });
  return (await listUsers(ctx, actor)).find((u) => u.id === id)!;
}

export interface UserChanges {
  username?: string | null;
  name?: string;
  isAdmin?: boolean;
  disabled?: boolean;
  /** bytes; 0 = unlimited; null = use the instance default */
  quotaBytes?: number | null;
}

export async function updateUser(ctx: Ctx, actor: User, userId: string, changes: UserChanges): Promise<AdminUserDto> {
  requireAdmin(actor);
  if (changes.quotaBytes != null && (!Number.isSafeInteger(changes.quotaBytes) || changes.quotaBytes < 0)) {
    throw new AppError(400, 'invalid_quota');
  }
  await inTx(ctx, async (ctx) => {
    const u = await getUser(ctx, userId);
    const wasActiveAdmin = !!u.is_admin && u.disabled_at === null;
    const willBeAdmin = changes.isAdmin ?? !!u.is_admin;
    const willBeDisabled = changes.disabled ?? u.disabled_at !== null;

    // Locking yourself out, or removing the last way to administer the instance, is never what anyone meant.
    if (u.id === actor.id && ((changes.isAdmin === false) || changes.disabled === true)) {
      throw new AppError(400, 'cannot_modify_self', 'You cannot disable or demote your own account');
    }
    if (wasActiveAdmin && (!willBeAdmin || willBeDisabled) && await activeAdmins(ctx) <= 1) {
      throw new AppError(409, 'last_admin', 'This is the last active administrator');
    }

    const target = { id: u.id, email: u.email };
    const applied: Record<string, unknown> = {};
    if (changes.name !== undefined) {
      const name = changes.name.trim().slice(0, 100);
      if (!name) throw new AppError(400, 'invalid_name');
      if (name !== u.name) {
        await run(ctx.db, 'UPDATE users SET name = ? WHERE id = ?', name, u.id);
        applied.name = { from: u.name, to: name };
      }
    }
    if (changes.username !== undefined) {
      const username = parseUsername(changes.username);
      if (username !== (u.username ?? null)) {
        try {
          await run(ctx.db, 'UPDATE users SET username = ? WHERE id = ?', username, u.id);
        } catch (err) {
          if (isUniqueViolation(err)) throw uniqueError(err);
          throw err;
        }
        applied.username = { from: u.username ?? null, to: username };
      }
    }
    if (changes.isAdmin !== undefined && changes.isAdmin !== !!u.is_admin) {
      await run(ctx.db, 'UPDATE users SET is_admin = ? WHERE id = ?', changes.isAdmin ? 1 : 0, u.id);
      await recordAudit(ctx, actor, changes.isAdmin ? 'role.admin_granted' : 'role.admin_revoked', target);
    }
    if (changes.disabled !== undefined && changes.disabled !== (u.disabled_at !== null)) {
      await run(ctx.db, 'UPDATE users SET disabled_at = ? WHERE id = ?', changes.disabled ? Date.now() : null, u.id);
      if (changes.disabled) await run(ctx.db, 'DELETE FROM sessions WHERE user_id = ?', u.id); // belt and braces: authenticate() already refuses them
      await recordAudit(ctx, actor, changes.disabled ? 'user.disabled' : 'user.enabled', target);
    }
    if (changes.quotaBytes !== undefined) {
      const before = (u as UserRow & { quota_bytes: number | null }).quota_bytes;
      if (changes.quotaBytes !== before) {
        await run(ctx.db, 'UPDATE users SET quota_bytes = ? WHERE id = ?', changes.quotaBytes, u.id);
        await recordAudit(ctx, actor, 'quota.set', target, { from: before, to: changes.quotaBytes });
      }
    }
    if (Object.keys(applied).length) await recordAudit(ctx, actor, 'user.update', target, applied);
  });
  return (await listUsers(ctx, actor)).find((u) => u.id === userId)!;
}

export async function resetPassword(ctx: Ctx, actor: User, userId: string, password: string): Promise<void> {
  requireAdmin(actor);
  if (password.length < 8) throw new AppError(400, 'weak_password', 'Password too short');
  const u = await getUser(ctx, userId);
  const hash = await hashPassword(password);
  await inTx(ctx, async (ctx) => {
    await run(ctx.db, 'UPDATE users SET password_hash = ? WHERE id = ?', hash, u.id);
    await run(ctx.db, 'DELETE FROM sessions WHERE user_id = ?', u.id); // whoever held the old password is signed out
    await recordAudit(ctx, actor, 'user.reset_password', { id: u.id, email: u.email });
  });
  ctx.events.emit('user.credentialsReset', { userId: u.id, reason: 'admin_reset_password' });
}

export interface DeleteUserResult {
  files: number;
  groups: number;
  reattributedVersions: number;
  /** Blob files reclaimed right away (the rest follow the normal grace period of the storage clean-up). */
  blobsReclaimed: number;
}

/**
 * Permanently delete an account and everything it owns: its drive (all files, versions, share links), the groups it created,
 * its sessions, grants, group memberships and unfinished uploads. Cannot be undone.
 * What it does NOT take with it: versions this person added to OTHER people's files stay (re-attributed to that drive's owner),
 * and the audit trail keeps their email. The caller must type the account's email to confirm.
 */
export async function deleteUser(ctx: Ctx, actor: User, userId: string, confirmEmail: string): Promise<DeleteUserResult> {
  requireAdmin(actor);
  const u = await getUser(ctx, userId);
  if (u.id === actor.id) throw new AppError(400, 'cannot_modify_self', 'You cannot delete your own account');
  if (confirmEmail.trim().toLowerCase() !== u.email.toLowerCase()) throw new AppError(400, 'confirm_mismatch', 'Type the exact email address to confirm');
  if (!!u.is_admin && u.disabled_at === null && (await activeAdmins(ctx)) <= 1) throw new AppError(409, 'last_admin', 'This is the last active administrator');
  await discardUserUploads(ctx, u.id);

  const result = await inTx(ctx, async (ctx) => {
    const files = (await one<{ n: number }>(ctx.db, "SELECT COUNT(*) AS n FROM nodes WHERE owner_id = ? AND type = 'file'", u.id))!.n;
    const groups = (await one<{ n: number }>(ctx.db, 'SELECT COUNT(*) AS n FROM groups WHERE owner_id = ?', u.id))!.n;
    // Versions they added inside other people's drives: keep the content, attribute it to the drive's owner.
    const reattributedVersions = (
      await run(
        ctx.db,
        `UPDATE versions SET created_by = (SELECT n.owner_id FROM nodes n WHERE n.id = versions.node_id)
         WHERE created_by = ? AND node_id IN (SELECT id FROM nodes WHERE owner_id <> ?)`,
        u.id,
        u.id,
      )
    ).changes as number;
    await run(ctx.db, 'DELETE FROM share_links WHERE created_by = ?', u.id); // links they made, including on others' files
    await run(ctx.db, 'DELETE FROM groups WHERE owner_id = ?', u.id); // members, grants and nesting of those groups go with them
    await run(ctx.db, 'DELETE FROM office_recovery WHERE user_id = ? OR owner_id = ?', u.id, u.id);
    await run(ctx.db, 'DELETE FROM nodes WHERE owner_id = ? AND parent_id IS NULL', u.id); // their drive: the whole tree cascades
    await run(ctx.db, 'DELETE FROM nodes WHERE owner_id = ?', u.id);
    await run(ctx.db, 'DELETE FROM users WHERE id = ?', u.id); // sessions, grants, memberships, identities, recovery codes cascade
    await recordAudit(ctx, actor, 'user.deleted', { id: u.id, email: u.email }, { files, groups, reattributedVersions });
    return { files, groups, reattributedVersions };
  });
  const blobsReclaimed = await gcBlobs(ctx, { graceMs: 0 });
  return { ...result, blobsReclaimed };
}

/** Lost phone and recovery codes: remove the second step so the person can sign in with their password and enrol again. */
export async function resetTwoFactor(ctx: Ctx, actor: User, userId: string): Promise<void> {
  requireAdmin(actor);
  const u = await getUser(ctx, userId);
  await clearTwoFactor(ctx, u.id);
  await run(ctx.db, 'DELETE FROM sessions WHERE user_id = ?', u.id);
  await recordAudit(ctx, actor, 'user.reset_2fa', { id: u.id, email: u.email });
  ctx.events.emit('user.credentialsReset', { userId: u.id, reason: 'admin_reset_2fa' });
}

/** Approve a sign-up. The person can then sign in with their password, and must bind an authenticator app before getting in. */
export async function approveUser(ctx: Ctx, actor: User, userId: string): Promise<AdminUserDto> {
  requireAdmin(actor);
  const u = await getUser(ctx, userId);
  if (u.status !== 'pending') throw new AppError(409, 'not_pending', 'This account is not waiting for approval');
  await inTx(ctx, async (ctx) => {
    await run(ctx.db, "UPDATE users SET status = 'approved' WHERE id = ? AND status = 'pending'", u.id);
    await recordAudit(ctx, actor, 'user.approved', { id: u.id, email: u.email });
  });
  ctx.events.emit('user.approved', { userId: u.id });
  return (await listUsers(ctx, actor)).find((x) => x.id === userId)!;
}

/** Turn a sign-up down. The account (it has only an empty drive) is removed, so the person may apply again. */
export async function rejectUser(ctx: Ctx, actor: User, userId: string): Promise<void> {
  requireAdmin(actor);
  const u = await getUser(ctx, userId);
  if (u.status !== 'pending') throw new AppError(409, 'not_pending', 'This account is not waiting for approval');
  await inTx(ctx, async (ctx) => {
    await run(ctx.db, 'DELETE FROM nodes WHERE owner_id = ?', u.id);
    await run(ctx.db, "DELETE FROM users WHERE id = ? AND status = 'pending'", u.id);
    await recordAudit(ctx, actor, 'user.rejected', { id: u.id, email: u.email });
  });
}

export async function revokeSessions(ctx: Ctx, actor: User, userId: string): Promise<number> {
  requireAdmin(actor);
  const u = await getUser(ctx, userId);
  const n = await inTx(ctx, async (ctx) => {
    const n = (await run(ctx.db, 'DELETE FROM sessions WHERE user_id = ?', u.id)).changes as number;
    await recordAudit(ctx, actor, 'user.sessions_revoked', { id: u.id, email: u.email }, { sessions: n });
    return n;
  });
  ctx.events.emit('user.credentialsReset', { userId: u.id, reason: 'admin_signed_out' });
  return n;
}

// ---------------------------------------------------------------- overview

export async function overview(ctx: Ctx, actor: User) {
  requireAdmin(actor);
  const q = async (sql: string) => (await one<{ n: number }>(ctx.db, sql))!.n;
  return {
    users: await q('SELECT COUNT(*) AS n FROM users'),
    admins: await q('SELECT COUNT(*) AS n FROM users WHERE is_admin = 1 AND disabled_at IS NULL'),
    disabled: await q('SELECT COUNT(*) AS n FROM users WHERE disabled_at IS NOT NULL'),
    pending: await q("SELECT COUNT(*) AS n FROM users WHERE status = 'pending'"),
    storedBytes: await q('SELECT COALESCE(SUM(size),0) AS n FROM blobs'),
    blobs: await q('SELECT COUNT(*) AS n FROM blobs'),
    orphanedBlobs: await q('SELECT COUNT(*) AS n FROM blobs WHERE orphaned_at IS NOT NULL'),
    defaultQuotaBytes: ctx.config.defaultQuotaBytes,
    localLogin: ctx.config.localLogin,
    providers: ctx.authProviders,
    versionKeepLast: ctx.config.versionKeepLast,
    versionKeepDays: Math.round(ctx.config.versionKeepMs / 86_400_000),
  };
}

export { usedBytes };
