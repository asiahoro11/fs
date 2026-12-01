import { randomBytes } from 'node:crypto';
import { checkLoginRate, issueSession, recordFailure } from './auth';
import { inTx, type Ctx } from './context';
import { all, one, run } from './db';
import { AppError } from './errors';
import { randomToken, sha256, verifyPassword } from './security';
import { base32Encode, decryptSecret, encryptSecret, newSecret, otpauthUri, verifyTotp } from './totp';
import type { User, UserRow } from './types';

export const ISSUER = 'fs';
const RECOVERY_CODES = 10;

// ---------------------------------------------------------------- login challenge (in memory, like the rate limits)
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const challenges = new Map<string, { userId: string; expires: number; attempts: number }>();

/** Proof that the password step passed. Only its sha-256 is kept; the token itself goes to the browser. */
export function createChallenge(userId: string): string {
  const now = Date.now();
  for (const [k, c] of challenges) if (c.expires <= now) challenges.delete(k);
  const token = randomToken();
  challenges.set(sha256(token), { userId, expires: now + CHALLENGE_TTL_MS, attempts: 0 });
  return token;
}

// ---------------------------------------------------------------- codes
/** Recovery codes look like `abcde-fghij`; compared without case, spaces or dashes. */
const normalizeRecovery = (s: string) => s.toLowerCase().replace(/[\s-]/g, '');
const newRecoveryCode = () => {
  const c = base32Encode(randomBytes(7)).slice(0, 10).toLowerCase(); // 50 bits
  return `${c.slice(0, 5)}-${c.slice(5)}`;
};

/** Accept a code from the app (once per time step) or a recovery code (once). */
async function checkSecondFactor(ctx: Ctx, row: UserRow, codeRaw: string): Promise<boolean> {
  const code = codeRaw.trim();
  if (row.totp_secret && /^\d[\d\s]{4,}$/.test(code)) {
    const step = verifyTotp(decryptSecret(ctx, row.totp_secret), code);
    if (step === null) return false;
    // Atomic: only a step newer than the last accepted one wins, so a replayed code (or a parallel attempt) fails.
    const r = await run(ctx.db, 'UPDATE users SET totp_last_step = ? WHERE id = ? AND (totp_last_step IS NULL OR totp_last_step < ?)', step, row.id, step);
    return r.changes === 1;
  }
  const n = normalizeRecovery(code);
  if (n.length !== 10) return false;
  const r = await run(
    ctx.db,
    'UPDATE recovery_codes SET used_at = ? WHERE user_id = ? AND code_hash = ? AND used_at IS NULL',
    Date.now(),
    row.id,
    sha256(n),
  );
  return r.changes === 1;
}

/** Second step of sign-in: exchange the challenge from the password step plus a code for a session. */
export async function completeTwoFactorLogin(ctx: Ctx, challenge: string, code: string): Promise<{ token: string; user: User }> {
  const key = sha256(challenge);
  const c = challenges.get(key);
  if (!c || c.expires <= Date.now()) {
    challenges.delete(key);
    throw new AppError(401, 'challenge_expired', 'Sign in again');
  }
  const row = await one<UserRow>(ctx.db, 'SELECT * FROM users WHERE id = ?', c.userId);
  if (!row || !row.totp_enabled || row.disabled_at !== null) {
    challenges.delete(key);
    throw new AppError(401, 'challenge_expired', 'Sign in again');
  }
  checkLoginRate(row.email); // failed codes count against the same per-account limit as failed passwords
  if (++c.attempts > MAX_ATTEMPTS) {
    challenges.delete(key);
    throw new AppError(429, 'too_many_attempts', 'Too many failed attempts, sign in again');
  }
  if (!(await checkSecondFactor(ctx, row, code))) {
    recordFailure(row.email);
    throw new AppError(401, 'invalid_code', 'Wrong code');
  }
  challenges.delete(key);
  return issueSession(ctx, row);
}

// ---------------------------------------------------------------- enrolment (signed-in user)
async function getRow(ctx: Ctx, user: User): Promise<UserRow> {
  const row = await one<UserRow>(ctx.db, 'SELECT * FROM users WHERE id = ?', user.id);
  if (!row) throw new AppError(404, 'not_found');
  return row;
}

/** Create (or replace a half-finished) secret. It is not in force until `enableTwoFactor` sees a valid code. */
export async function beginTwoFactorSetup(ctx: Ctx, user: User): Promise<{ secret: string; uri: string }> {
  const row = await getRow(ctx, user);
  if (row.totp_enabled) throw new AppError(409, 'two_factor_enabled', 'Two-step sign-in is already on');
  const secret = newSecret();
  await run(ctx.db, 'UPDATE users SET totp_secret = ?, totp_last_step = NULL WHERE id = ?', encryptSecret(ctx, secret), user.id);
  return { secret, uri: otpauthUri(row.email, secret, ISSUER) };
}

/** Confirm with a code from the app, switch it on, and return the recovery codes (shown once; only hashes are stored). */
export async function enableTwoFactor(ctx: Ctx, user: User, code: string): Promise<string[]> {
  const row = await getRow(ctx, user);
  if (row.totp_enabled) throw new AppError(409, 'two_factor_enabled', 'Two-step sign-in is already on');
  if (!row.totp_secret) throw new AppError(400, 'two_factor_not_started', 'Start the setup first');
  const step = verifyTotp(decryptSecret(ctx, row.totp_secret), code);
  if (step === null) throw new AppError(401, 'invalid_code', 'Wrong code');
  const codes = Array.from({ length: RECOVERY_CODES }, newRecoveryCode);
  await inTx(ctx, async (ctx) => {
    await run(ctx.db, 'DELETE FROM recovery_codes WHERE user_id = ?', user.id);
    for (const c of codes) await run(ctx.db, 'INSERT INTO recovery_codes(user_id, code_hash) VALUES (?,?)', user.id, sha256(normalizeRecovery(c)));
    await run(ctx.db, 'UPDATE users SET totp_enabled = 1, totp_last_step = ? WHERE id = ?', step, user.id);
  });
  return codes;
}

/** Turning it off needs the current password AND a valid code (app or recovery), so a stolen session cannot remove it. */
export async function disableTwoFactor(ctx: Ctx, user: User, password: string, code: string): Promise<void> {
  const row = await getRow(ctx, user);
  if (!row.totp_enabled) throw new AppError(409, 'two_factor_not_enabled', 'Two-step sign-in is not on');
  checkLoginRate(row.email);
  if (!(await verifyPassword(password, row.password_hash)) || !(await checkSecondFactor(ctx, row, code))) {
    recordFailure(row.email);
    throw new AppError(401, 'invalid_credentials_or_code', 'Wrong password or code');
  }
  await clearTwoFactor(ctx, user.id);
}

/** Remove the secret and recovery codes (also used by the administrator reset). */
export async function clearTwoFactor(ctx: Ctx, userId: string): Promise<void> {
  await inTx(ctx, async (ctx) => {
    await run(ctx.db, 'UPDATE users SET totp_enabled = 0, totp_secret = NULL, totp_last_step = NULL WHERE id = ?', userId);
    await run(ctx.db, 'DELETE FROM recovery_codes WHERE user_id = ?', userId);
  });
}

export async function recoveryCodesLeft(ctx: Ctx, userId: string): Promise<number> {
  return (await all<{ n: number }>(ctx.db, 'SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ? AND used_at IS NULL', userId))[0]?.n ?? 0;
}


