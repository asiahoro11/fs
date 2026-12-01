import { randomUUID } from 'node:crypto';
import { inTx, type Ctx } from './context';
import { isUniqueViolation, one, run } from './db';
import { AppError } from './errors';
import { hashPassword, randomToken, sha256, verifyPassword } from './security';
import { createChallenge } from './twofactor';
import type { User, UserRow } from './types';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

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
  return { id: row.id, email: row.email, name: row.name, isAdmin: !!row.is_admin, rootId: root.id, twoFactor: !!row.totp_enabled };
}

/** Insert a user and their (empty) root folder. The caller wraps this in a transaction. */
export async function insertUser(
  ctx: Ctx,
  u: { id: string; email: string; name: string; passwordHash: string; isAdmin: boolean; now: number },
): Promise<void> {
  await run(
    ctx.db,
    'INSERT INTO users(id,email,name,password_hash,is_admin,created_at) VALUES (?,?,?,?,?,?)',
    u.id,
    u.email,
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

export async function register(
  ctx: Ctx,
  input: { email: string; name: string; password: string },
): Promise<User> {
  const email = input.email.trim().toLowerCase();
  if (!EMAIL_RE.test(email) || email.length > 254) throw new AppError(400, 'invalid_email');
  if (input.password.length < 8) throw new AppError(400, 'weak_password', 'Password too short');

  const count = (await one<{ n: number }>(ctx.db, 'SELECT COUNT(*) AS n FROM users'))!.n;
  // The very first account bootstraps the instance even when registration is closed.
  if (count > 0 && !ctx.config.allowRegistration) {
    throw new AppError(403, 'registration_closed', 'Registration is disabled');
  }
  const passwordHash = await hashPassword(input.password);
  const id = randomUUID();
  const now = Date.now();
  try {
    await inTx(ctx, async (ctx) => {
      const first = (await one<{ n: number }>(ctx.db, 'SELECT COUNT(*) AS n FROM users'))!.n === 0;
      await insertUser(ctx, { id, email, name: input.name.trim(), passwordHash, isAdmin: first, now });
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new AppError(409, 'email_taken', 'Email already registered');
    throw err;
  }
  ctx.events.emit('user.registered', { userId: id });
  return toUser(ctx, (await one<UserRow>(ctx.db, 'SELECT * FROM users WHERE id = ?', id))!);
}

export type LoginResult = { token: string; user: User } | { twoFactor: true; challenge: string };

/** Start a session for a user whose identity (and second step, if any) has been proven. */
export async function issueSession(ctx: Ctx, row: UserRow): Promise<{ token: string; user: User }> {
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
export async function login(ctx: Ctx, emailRaw: string, password: string): Promise<LoginResult> {
  const email = emailRaw.trim().toLowerCase();
  checkLoginRate(email);
  const row = await one<UserRow>(ctx.db, 'SELECT * FROM users WHERE email = ?', email);
  dummyHash ??= hashPassword('dummy-password-for-timing');
  const ok = await verifyPassword(password, row ? row.password_hash : await dummyHash);
  if (!row || !ok) {
    recordFailure(email);
    throw new AppError(401, 'invalid_credentials', 'Invalid email or password');
  }
  // Only after the password is proven, so this does not reveal which addresses have accounts.
  if (row.disabled_at !== null) throw new AppError(403, 'account_disabled', 'This account has been disabled');
  failures.delete(email);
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
  return row && row.disabled_at === null ? toUser(ctx, row) : null;
}

/** A user by id, or null if they do not exist or are disabled. For token-authenticated integrations. */
export async function userById(ctx: Ctx, id: string): Promise<User | null> {
  const row = await one<UserRow>(ctx.db, 'SELECT * FROM users WHERE id = ?', id);
  return row && row.disabled_at === null ? toUser(ctx, row) : null;
}

export async function logout(ctx: Ctx, token: string): Promise<void> {
  await run(ctx.db, 'DELETE FROM sessions WHERE token_hash = ?', sha256(token));
}
