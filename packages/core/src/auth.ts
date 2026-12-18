import { randomUUID } from 'node:crypto';
import { inTx, type Ctx } from './context';
import { isUniqueViolation, one, run } from './db';
import { AppError } from './errors';
import { hashPassword, randomToken, sha256, verifyPassword } from './security';
import { createChallenge } from './twofactor';
import type { User, UserRow } from './types';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// A sign-in ID: 3-32 of a-z 0-9 . _ - starting with a letter or digit. No '@', so an ID can never be mistaken for an email.
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,31}$/;

/** Normalize and validate a username (lower-cased). Empty / missing means "none". */
export function parseUsername(raw: string | null | undefined): string | null {
  const v = (raw ?? '').trim().toLowerCase();
  if (!v) return null;
  if (!USERNAME_RE.test(v)) throw new AppError(400, 'invalid_username', 'Use 3-32 letters, digits, dot, dash or underscore');
  return v;
}

// Precomputed so that login timing does not reveal whether an email exists.
let dummyHash: Promise<string> | undefined;

// Naive in-memory brute-force guard: 10 failures / 15 min per email.
const failures = new Map<string, { count: number; resetAt: number }>();
const MAX_FAILURES = 10;
const WINDOW_MS = 15 * 60 * 1000;

export function checkLoginRate(email: string): void {
  const f = failures.get(email);
  if (f && f.resetAt > Date.now() && f.count >= MAX_FAILURES) {
    throw new AppError(429, 'too_many_attempts', 'Too many failed attempts, try again later');
  }
}
export function recordFailure(email: string): void {
  const now = Date.now();
  const f = failures.get(email);
  if (!f || f.resetAt <= now) failures.set(email, { count: 1, resetAt: now + WINDOW_MS });
  else f.count++;
}

export async function toUser(ctx: Ctx, row: UserRow): Promise<User> {
  const root = await one<{ id: string }>(
    ctx.db,
    'SELECT id FROM nodes WHERE owner_id = ? AND parent_id IS NULL',
    row.id,
  );
  if (!root) throw new Error(`user ${row.id} has no root folder`);
  return { id: row.id, email: row.email, username: row.username ?? null, name: row.name, isAdmin: !!row.is_admin, rootId: root.id, twoFactor: !!row.totp_enabled };
}

/** Insert a user and their (empty) root folder. The caller wraps this in a transaction. */
export async function insertUser(
  ctx: Ctx,
  u: { id: string; email: string; username?: string | null; name: string; passwordHash: string; isAdmin: boolean; now: number },
): Promise<void> {
  await run(
    ctx.db,
    'INSERT INTO users(id,email,username,name,password_hash,is_admin,created_at) VALUES (?,?,?,?,?,?,?)',
    u.id,
    u.email,
    u.username ?? null,
    u.name,
    u.passwordHash,
    u.isAdmin ? 1 : 0,
    u.now,
  );
  await run(
    ctx.db,
    "INSERT INTO nodes(id,parent_id,name,type,owner_id,created_at,updated_at) VALUES (?,NULL,'','folder',?,?,?)",
    randomUUID(),
    u.id,
    u.now,
    u.now,
  );
}

/** Which unique constraint failed: the sign-in ID or the email. */
export function uniqueError(err: unknown): AppError {
  return /username/i.test((err as Error).message ?? '')
    ? new AppError(409, 'username_taken', 'That ID is already taken')
    : new AppError(409, 'email_taken', 'Email already registered');
}

/** Set or clear (null) an account's own sign-in ID. */
export async function setUsername(ctx: Ctx, userId: string, raw: string | null): Promise<string | null> {
  const username = parseUsername(raw);
  // A person may choose their ID once; changing or removing it afterwards is for an administrator (PATCH /api/admin/users/:id).
  const current = await one<{ username: string | null }>(ctx.db, 'SELECT username FROM users WHERE id = ?', userId);
  if (current?.username) {
    if (username === current.username) return username;
    throw new AppError(403, 'username_locked', 'Your sign-in ID is already set; ask an administrator to change it');
  }
  try {
    await run(ctx.db, 'UPDATE users SET username = ? WHERE id = ? AND username IS NULL', username, userId);
  } catch (err) {
    if (isUniqueViolation(err)) throw uniqueError(err);
    throw err;
  }
  return username;
}

/**
 * Self sign-up. With approval on, the account is created `pending`: no session until an administrator approves it, and then
 * not until it has bound an authenticator app. The very first account (the instance's admin) is always active at once.
 */
export async function register(
  ctx: Ctx,
  input: { email: string; username?: string | null; name: string; password: string },
): Promise<{ status: 'pending' | 'active' }> {
  const email = input.email.trim().toLowerCase();
  if (!EMAIL_RE.test(email) || email.length > 254) throw new AppError(400, 'invalid_email');
  const username = parseUsername(input.username);
  if (input.password.length < 8) throw new AppError(400, 'weak_password', 'Password too short');

  const count = (await one<{ n: number }>(ctx.db, 'SELECT COUNT(*) AS n FROM users'))!.n;
  // The very first account bootstraps the instance even when registration is closed.
  if (count > 0 && !ctx.config.allowRegistration) {
    throw new AppError(403, 'registration_closed', 'Registration is disabled');
  }
  const passwordHash = await hashPassword(input.password);
  const id = randomUUID();
  const now = Date.now();
  let status: 'pending' | 'active' = 'active';
  try {
    await inTx(ctx, async (ctx) => {
      const first = (await one<{ n: number }>(ctx.db, 'SELECT COUNT(*) AS n FROM users'))!.n === 0;
      status = ctx.config.registrationApproval && !first ? 'pending' : 'active';
      await insertUser(ctx, { id, email, username, name: input.name.trim(), passwordHash, isAdmin: first, now });
      if (status === 'pending') await run(ctx.db, "UPDATE users SET status = 'pending' WHERE id = ?", id);
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw uniqueError(err);
    throw err;
  }
  ctx.events.emit('user.registered', { userId: id });
  return { status };
}

export type LoginResult =
  | { token: string; user: User }
  | { twoFactor: true; challenge: string }
  /** Approved but no authenticator bound yet: finish at `completeTwoFactorSetup` with this challenge. */
  | { setupRequired: true; challenge: string; passwordChange: boolean };

/** Start a session for a user whose identity (and second step, if any) has been proven. */
export async function issueSession(ctx: Ctx, row: UserRow): Promise<{ token: string; user: User }> {
  if (row.status !== 'active') throw new AppError(403, 'account_pending', 'This account is not active yet');
  const token = randomToken();
  const now = Date.now();
  await run(
    ctx.db,
    'INSERT INTO sessions(token_hash,user_id,created_at,expires_at) VALUES (?,?,?,?)',
    sha256(token),
    row.id,
    now,
    now + ctx.config.sessionTtlMs,
  );
  return { token, user: await toUser(ctx, row) };
}

/**
 * Password step. For an account with two-step sign-in on, no session is issued: the caller gets a short-lived challenge
 * to exchange, together with a code from the authenticator app, at `completeTwoFactorLogin`.
 */
export async function login(ctx: Ctx, idRaw: string, password: string): Promise<LoginResult> {
  // The identifier is an email when it has an '@' (a username never does), otherwise a username.
  const email = idRaw.trim().toLowerCase();
  checkLoginRate(email);
  const row = email.includes('@')
    ? await one<UserRow>(ctx.db, 'SELECT * FROM users WHERE email = ?', email)
    : await one<UserRow>(ctx.db, 'SELECT * FROM users WHERE lower(username) = ?', email);
  dummyHash ??= hashPassword('dummy-password-for-timing');
  const ok = await verifyPassword(password, row ? row.password_hash : await dummyHash);
  if (!row || !ok) {
    recordFailure(email);
    throw new AppError(401, 'invalid_credentials', 'Invalid ID/email or password');
  }
  // Only after the password is proven, so this does not reveal which addresses have accounts.
  if (row.disabled_at !== null) throw new AppError(403, 'account_disabled', 'This account has been disabled');
  if (row.status === 'pending') throw new AppError(403, 'account_pending', 'This account is waiting for approval');
  failures.delete(email);
  if (row.status === 'approved') return { setupRequired: true, challenge: createChallenge(row.id), passwordChange: !!row.must_change_password };
  if (row.totp_enabled) return { twoFactor: true, challenge: createChallenge(row.id) };
  return issueSession(ctx, row);
}

export async function authenticate(ctx: Ctx, token: string): Promise<User | null> {
  const s = await one<{ user_id: string; expires_at: number }>(
    ctx.db,
    'SELECT user_id, expires_at FROM sessions WHERE token_hash = ?',
    sha256(token),
  );
  if (!s) return null;
  if (s.expires_at <= Date.now()) {
    await run(ctx.db, 'DELETE FROM sessions WHERE token_hash = ?', sha256(token));
    return null;
  }
  const row = await one<UserRow>(ctx.db, 'SELECT * FROM users WHERE id = ?', s.user_id);
  // A disabled account stops working at once, even with a session issued earlier.
  return row && row.disabled_at === null && row.status === 'active' ? toUser(ctx, row) : null;
}

/** A user by id, or null if they do not exist or are disabled. For token-authenticated integrations. */
export async function userById(ctx: Ctx, id: string): Promise<User | null> {
  const row = await one<UserRow>(ctx.db, 'SELECT * FROM users WHERE id = ?', id);
  return row && row.disabled_at === null && row.status === 'active' ? toUser(ctx, row) : null;
}

export async function logout(ctx: Ctx, token: string): Promise<void> {
  await run(ctx.db, 'DELETE FROM sessions WHERE token_hash = ?', sha256(token));
}
