import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { loadStoredSmtp, type Ctx, type MailControl, type MailSender, type MailSource, type MailStatus, type SmtpSettings } from '@fs/core';
import nodemailer from 'nodemailer';

const KEYS = ['FS_SMTP_HOST', 'FS_SMTP_PORT', 'FS_SMTP_USER', 'FS_SMTP_PASSWORD', 'FS_MAIL_FROM'] as const;

/** Where the private mail settings live unless FS_SMTP_FILE says otherwise. */
export const defaultSmtpFile = (): string => join(homedir(), '.fs-smtp');

/**
 * Read the private mail settings file: `KEY=value` lines (FS_SMTP_HOST, FS_SMTP_PORT, FS_SMTP_USER, FS_SMTP_PASSWORD,
 * FS_MAIL_FROM), `#` comments, optional quotes. It is refused unless only its owner (the user running the server) can
 * read it: not group- or world-accessible (chmod 600) and owned by the current user. Returns undefined if it does not exist.
 */
export function readSmtpFile(path: string): Record<string, string> | undefined {
  if (!existsSync(path)) return undefined;
  const st = statSync(path);
  if (!st.isFile()) throw new Error(`${path} is not a regular file`);
  if (process.platform !== 'win32') {
    if ((st.mode & 0o077) !== 0) {
      throw new Error(`${path} can be read by other users (mode ${(st.mode & 0o777).toString(8)}); run: chmod 600 ${path}`);
    }
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error(`${path} is not owned by the user running the server`);
  }
  const out: Record<string, string> = {};
  for (const raw of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const line = raw.trim().replace(/^export\s+/, '');
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    if (!(KEYS as readonly string[]).includes(key)) continue; // only the mail keys are taken from this file
    out[key] = line.slice(eq + 1).trim().replace(/^(["'])(.*)\1$/, '$2');
  }
  return out;
}

/**
 * Turn `FS_SMTP_*` style settings (from the private file or the environment) into SmtpSettings.
 * Undefined when no host is set (mail off); throws when a host is set but the rest is missing.
 *   FS_SMTP_HOST, FS_SMTP_PORT (465 = TLS from the start, 587 = STARTTLS; default 465)
 *   FS_SMTP_USER           the mailbox that logs in
 *   FS_SMTP_PASSWORD       (file) / FS_SMTP_PASSWORD_FILE (env: path of a file holding the password)
 *   FS_MAIL_FROM           what recipients see, e.g. `fs <admin@example.com>`; may differ from FS_SMTP_USER if the
 *                          provider lets that mailbox send as it (an alias)
 */
export function smtpSettingsFrom(env: Record<string, string | undefined>): SmtpSettings | undefined {
  const host = env.FS_SMTP_HOST;
  if (!host) return undefined;
  const from = env.FS_MAIL_FROM;
  const user = env.FS_SMTP_USER;
  const pass = env.FS_SMTP_PASSWORD_FILE ? readFileSync(env.FS_SMTP_PASSWORD_FILE, 'utf8').trim() : env.FS_SMTP_PASSWORD;
  if (!from || !user || !pass) throw new Error('mail settings incomplete: need FS_SMTP_HOST, FS_SMTP_USER, FS_SMTP_PASSWORD and FS_MAIL_FROM');
  return { host, port: Number(env.FS_SMTP_PORT ?? 465), user, password: pass, from };
}

/** A sender that talks to the SMTP server in `s` (nothing connects until the first message). */
export function senderFromSettings(s: SmtpSettings): MailSender {
  const transport = nodemailer.createTransport({
    host: s.host,
    port: s.port,
    secure: s.port === 465,
    requireTLS: s.port !== 465,
    auth: { user: s.user, pass: s.password },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
  return async (m) => {
    await transport.sendMail({ from: s.from, to: m.to, subject: m.subject, text: m.text });
  };
}

/**
 * SMTP sender, or undefined when mail is not configured (then no mail is sent at all).
 * Settings come from the private file (`FS_SMTP_FILE`, default `~/.fs-smtp`, see readSmtpFile) when it exists, otherwise
 * from the environment (see smtpSettingsFrom).
 * A settings file that others can read is NOT used: it throws, so the caller can log it and keep running without mail.
 */
export function smtpSenderFromEnv(processEnv: NodeJS.ProcessEnv): MailSender | undefined {
  const file = readSmtpFile(processEnv.FS_SMTP_FILE || defaultSmtpFile());
  const settings = smtpSettingsFrom(file ?? processEnv);
  return settings ? senderFromSettings(settings) : undefined;
}

/**
 * Mail settings that can change while the server runs. Precedence: saved in the admin UI > private file > environment.
 * `reload()` re-reads all three and swaps `ctx.mail`; a broken source is reported in the status and mail stays off (or
 * falls back to the next source when the saved copy is the broken one).
 */
export function createMailer(ctx: Ctx, processEnv: NodeJS.ProcessEnv): MailControl {
  let state: MailStatus = { source: 'none' };
  const reload = async (): Promise<MailStatus> => {
    let sender: MailSender | undefined;
    let source: MailSource = 'none';
    let error: string | undefined;
    try {
      const saved = await loadStoredSmtp(ctx);
      if (saved) {
        sender = senderFromSettings(saved);
        source = 'ui';
      }
    } catch (err) {
      error = `saved mail settings cannot be used: ${(err as Error).message}`;
    }
    if (!sender) {
      try {
        const path = processEnv.FS_SMTP_FILE || defaultSmtpFile();
        const file = readSmtpFile(path);
        const settings = smtpSettingsFrom(file ?? processEnv);
        if (settings) {
          sender = senderFromSettings(settings);
          source = file ? 'file' : 'env';
        }
      } catch (err) {
        error = [error, (err as Error).message].filter(Boolean).join('; ');
      }
    }
    ctx.mail = sender;
    state = { source: sender ? source : 'none', ...(error ? { error } : {}) };
    return state;
  };
  return { status: () => state, reload };
}
