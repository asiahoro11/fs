import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { MailSender } from '@fs/core';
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
 * SMTP sender, or undefined when mail is not configured (then no mail is sent at all).
 * Settings come from the private file (`FS_SMTP_FILE`, default `~/.fs-smtp`, see readSmtpFile) when it exists, otherwise
 * from the environment:
 *   FS_SMTP_HOST, FS_SMTP_PORT (465 = TLS from the start, 587 = STARTTLS; default 465)
 *   FS_SMTP_USER           the mailbox that logs in
 *   FS_SMTP_PASSWORD       (file) / FS_SMTP_PASSWORD_FILE (env: path of a file holding the password)
 *   FS_MAIL_FROM           what recipients see, e.g. `fs <admin@example.com>`; may differ from FS_SMTP_USER if the
 *                          provider lets that mailbox send as it (an alias)
 * A settings file that others can read is NOT used: it throws, so the caller can log it and keep running without mail.
 */
export function smtpSenderFromEnv(processEnv: NodeJS.ProcessEnv): MailSender | undefined {
  const file = readSmtpFile(processEnv.FS_SMTP_FILE || defaultSmtpFile());
  const env: Record<string, string | undefined> = file ?? processEnv;
  const host = env.FS_SMTP_HOST;
  if (!host) return undefined;
  const from = env.FS_MAIL_FROM;
  const user = env.FS_SMTP_USER;
  const pass = env.FS_SMTP_PASSWORD_FILE ? readFileSync(env.FS_SMTP_PASSWORD_FILE, 'utf8').trim() : env.FS_SMTP_PASSWORD;
  if (!from || !user || !pass) throw new Error('mail settings incomplete: need FS_SMTP_HOST, FS_SMTP_USER, FS_SMTP_PASSWORD and FS_MAIL_FROM');
  const port = Number(env.FS_SMTP_PORT ?? 465);
  const transport = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    requireTLS: port !== 465,
    auth: { user, pass },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
  return async (m) => {
    await transport.sendMail({ from, to: m.to, subject: m.subject, text: m.text });
  };
}
