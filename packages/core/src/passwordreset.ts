import { inTx, type Ctx } from './context';
import { one, run } from './db';
import { AppError } from './errors';
import { recordAudit } from './admin';
import { hashPassword, randomToken, sha256 } from './security';
import type { User, UserRow } from './types';

const TTL_MS = 60 * 60 * 1000;

/** Forgot-password needs a way to send mail AND an address to put in the link; without both the feature is off. */
export const passwordResetAvailable = (ctx: Ctx): boolean => !!ctx.mail && !!ctx.config.publicUrl && ctx.config.localLogin;

/** Only local password accounts that can sign in: not waiting for approval, not disabled, not a directory / SSO identity. */
async function eligible(ctx: Ctx, row: UserRow | undefined): Promise<boolean> {
  if (!row || row.status === 'pending' || row.disabled_at !== null) return false;
  return !(await one(ctx.db, 'SELECT 1 AS x FROM identities WHERE user_id = ? LIMIT 1', row.id));
}

/**
 * Email a one-time reset link. Never says whether the address has an account (the caller answers the same either way and
 * should not wait for this, so timing does not tell either). A new request cancels earlier links.
 * Resetting only changes the password: two-step verification still applies at the next sign-in.
 */
export async function requestPasswordReset(ctx: Ctx, emailRaw: string): Promise<void> {
  if (!passwordResetAvailable(ctx)) return;
  const row = await one<UserRow>(ctx.db, 'SELECT * FROM users WHERE email = ?', emailRaw.trim().toLowerCase());
  if (!row || !(await eligible(ctx, row))) return;
  const token = randomToken();
  const now = Date.now();
  await inTx(ctx, async (ctx) => {
    await run(ctx.db, 'DELETE FROM password_resets WHERE user_id = ?', row.id);
    await run(ctx.db, 'INSERT INTO password_resets(token_hash, user_id, created_at, expires_at) VALUES (?,?,?,?)', sha256(token), row.id, now, now + TTL_MS);
  });
  const link = `${ctx.config.publicUrl!.replace(/\/+$/, '')}/reset-password?token=${token}`;
  await ctx.mail!({
    to: row.email,
    subject: '重設密碼 / Reset your password',
    text: [
      `${row.name} 您好，`,
      '',
      '我們收到重設密碼的申請。請在 1 小時內開啟下方連結設定新密碼（連結只能使用一次）：',
      link,
      '',
      '重設密碼不會關閉二步驟驗證，登入時仍需輸入驗證器 App 的代碼。若不是您本人申請，請忽略此信，您的密碼不會變動。',
      '',
      `Hello ${row.name},`,
      '',
      'We received a request to reset your password. Open the link below within 1 hour to choose a new one (it works once):',
      link,
      '',
      'Resetting the password does not turn off two-step verification: you will still need the code from your authenticator app to sign in. If you did not ask for this, ignore this message and your password stays as it is.',
    ].join('\n'),
  });
}

/** Set a new password with a link's token. Signs the account out everywhere and cancels its other links. */
export async function completePasswordReset(ctx: Ctx, token: string, password: string): Promise<void> {
  if (password.length < 8) throw new AppError(400, 'weak_password', 'Password too short');
  const hash = sha256(token);
  const invalid = () => new AppError(400, 'invalid_reset_token', 'This link is invalid or has expired');
  const link = await one<{ user_id: string }>(ctx.db, 'SELECT user_id FROM password_resets WHERE token_hash = ? AND expires_at > ?', hash, Date.now());
  if (!link) throw invalid();
  const row = await one<UserRow>(ctx.db, 'SELECT * FROM users WHERE id = ?', link.user_id);
  if (!row || !(await eligible(ctx, row))) throw invalid();
  const passwordHash = await hashPassword(password);
  await inTx(ctx, async (ctx) => {
    // Atomic single use: of two parallel attempts with the same link only one deletes the row.
    const used = await run(ctx.db, 'DELETE FROM password_resets WHERE token_hash = ? AND expires_at > ?', hash, Date.now());
    if (used.changes !== 1) throw invalid();
    await run(ctx.db, 'DELETE FROM password_resets WHERE user_id = ?', row.id);
    await run(ctx.db, 'UPDATE users SET password_hash = ? WHERE id = ?', passwordHash, row.id);
    await run(ctx.db, 'DELETE FROM sessions WHERE user_id = ?', row.id);
    const self = { id: row.id, email: row.email, name: row.name } as User;
    await recordAudit(ctx, self, 'user.password_reset_self', { id: row.id, email: row.email });
  });
  ctx.events.emit('user.credentialsReset', { userId: row.id, reason: 'self_password_reset' });
}
