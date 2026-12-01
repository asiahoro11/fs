import { readFileSync } from 'node:fs';
import type { MailSender } from '@fs/core';
import nodemailer from 'nodemailer';

/**
 * SMTP sender from the environment, or undefined when FS_SMTP_HOST is not set (then no mail is sent at all).
 *   FS_SMTP_HOST, FS_SMTP_PORT (465 = TLS from the start, 587 = STARTTLS; default 465)
 *   FS_SMTP_USER           the mailbox that logs in
 *   FS_SMTP_PASSWORD_FILE  path of a file holding the password (mode 600), or FS_SMTP_PASSWORD
 *   FS_MAIL_FROM           what recipients see, e.g. `fs <admin@example.com>`; may differ from FS_SMTP_USER if the
 *                          provider lets that mailbox send as it (an alias)
 */
export function smtpSenderFromEnv(env: NodeJS.ProcessEnv): MailSender | undefined {
  const host = env.FS_SMTP_HOST;
  if (!host) return undefined;
  const from = env.FS_MAIL_FROM;
  const user = env.FS_SMTP_USER;
  const pass = env.FS_SMTP_PASSWORD_FILE ? readFileSync(env.FS_SMTP_PASSWORD_FILE, 'utf8').trim() : env.FS_SMTP_PASSWORD;
  if (!from || !user || !pass) throw new Error('FS_SMTP_HOST is set: also set FS_MAIL_FROM, FS_SMTP_USER and FS_SMTP_PASSWORD_FILE');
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
