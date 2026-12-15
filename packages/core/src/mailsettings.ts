import type { Ctx, MailStatus } from './context';
import { one, run } from './db';
import { AppError } from './errors';
import { recordAudit } from './admin';
import { decryptSecret, encryptSecret } from './totp';
import type { User } from './types';

/** SMTP settings an administrator saved in the web UI. Overrides the private file and the environment while it exists. */
export interface SmtpSettings {
  host: string;
  port: number;
  user: string;
  password: string;
  /** What recipients see, e.g. `fs <admin@example.com>`. */
  from: string;
}

/** What the form starts with. The admin page shows only these, never what was saved before. */
export const SMTP_DEFAULTS = { port: 465 } as const;

const KEY = 'smtp';

function requireAdmin(actor: User): void {
  if (!actor.isAdmin) throw new AppError(403, 'forbidden', 'Admin only');
}

/** Saved settings (password decrypted), or undefined when none are saved. Throws if the stored copy cannot be read. */
export async function loadStoredSmtp(ctx: Ctx): Promise<SmtpSettings | undefined> {
  const row = await one<{ value: string }>(ctx.db, 'SELECT value FROM settings WHERE key = ?', KEY);
  if (!row) return undefined;
  const v = JSON.parse(row.value) as Omit<SmtpSettings, 'password'> & { password: string };
  return { host: v.host, port: v.port, user: v.user, from: v.from, password: decryptSecret(ctx, v.password) };
}

const noCtl = (s: string) => !/[\u0000-\u001f\u007f]/.test(s);

/** Normalise and validate what the form sent. Throws a 400 that names the field. */
export function validateSmtp(input: SmtpSettings): SmtpSettings {
  const bad = (field: string) => new AppError(400, 'invalid_mail_settings', `Invalid ${field}`);
  const host = input.host.trim();
  const user = input.user.trim();
  const from = input.from.trim();
  if (!host || host.length > 253 || /[\s/@]/.test(host) || !noCtl(host)) throw bad('host');
  if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) throw bad('port');
  if (!user || user.length > 254 || !noCtl(user)) throw bad('user');
  if (!input.password || input.password.length > 500 || !noCtl(input.password)) throw bad('password');
  // `from` ends up in a message header: no line breaks, or one admin typo could inject headers.
  if (!from || from.length > 320 || !noCtl(from) || !/[^\s<>@]+@[^\s<>@]+/.test(from)) throw bad('from');
  return { host, port: input.port, user, password: input.password, from };
}

export interface MailAdminDto extends MailStatus {
  /** Mail is being sent with some configuration. */
  active: boolean;
  /** Settings saved in the UI exist (and so can be removed to fall back to the file / environment). */
  hasSaved: boolean;
  defaults: typeof SMTP_DEFAULTS;
  /** false when this server has no mail control (nothing can be applied without a restart). */
  available: boolean;
}

/** Status only: where the settings in force come from. Deliberately returns NO saved value (not even the host). */
export async function mailStatus(ctx: Ctx, actor: User): Promise<MailAdminDto> {
  requireAdmin(actor);
  const st = ctx.mailControl?.status() ?? { source: 'none' as const };
  const saved = await one<{ key: string }>(ctx.db, 'SELECT key FROM settings WHERE key = ?', KEY);
  return { ...st, active: !!ctx.mail, hasSaved: !!saved, defaults: SMTP_DEFAULTS, available: !!ctx.mailControl };
}

export async function saveMailSettings(ctx: Ctx, actor: User, input: SmtpSettings): Promise<MailAdminDto> {
  requireAdmin(actor);
  if (!ctx.mailControl) throw new AppError(409, 'mail_unavailable', 'This server cannot change mail settings at runtime');
  const s = validateSmtp(input);
  const value = JSON.stringify({ host: s.host, port: s.port, user: s.user, from: s.from, password: encryptSecret(ctx, s.password) });
  const now = Date.now();
  await run(
    ctx.db,
    'INSERT INTO settings(key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    KEY,
    value,
    now,
  );
  await recordAudit(ctx, actor, 'mail.settings_update', null, { host: s.host, port: s.port, user: s.user });
  await ctx.mailControl.reload();
  return mailStatus(ctx, actor);
}

/** Drop the saved settings: the private file / environment apply again. */
export async function resetMailSettings(ctx: Ctx, actor: User): Promise<MailAdminDto> {
  requireAdmin(actor);
  if (!ctx.mailControl) throw new AppError(409, 'mail_unavailable', 'This server cannot change mail settings at runtime');
  await run(ctx.db, 'DELETE FROM settings WHERE key = ?', KEY);
  await recordAudit(ctx, actor, 'mail.settings_reset');
  await ctx.mailControl.reload();
  return mailStatus(ctx, actor);
}

/** Send one test message, so the administrator learns at once whether the settings work. `to` defaults to the admin's own address. */
export async function sendTestMail(ctx: Ctx, actor: User, to?: string): Promise<void> {
  requireAdmin(actor);
  if (!ctx.mail) throw new AppError(409, 'mail_off', 'Mail is not configured');
  const rcpt = (to ?? actor.email).trim();
  if (!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(rcpt) || rcpt.length > 254) throw new AppError(400, 'invalid_recipient', 'Invalid recipient');
  try {
    await ctx.mail({
      to: rcpt,
      subject: '測試郵件 / Test message',
      text: '這是一封測試郵件，表示 SMTP 設定可以正常寄信。\n\nThis is a test message: the SMTP settings work.',
    });
  } catch (err) {
    // Say why (bad login, refused connection, TLS...) so it can be fixed; the message never contains the password.
    throw new AppError(502, 'mail_failed', (err as Error).message.slice(0, 300));
  }
}
