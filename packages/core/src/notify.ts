import type { Ctx } from './context';
import { all, one } from './db';

/** A plain-text message. The transport (SMTP, …) is supplied by the server; core only decides what to say and to whom. */
export interface MailMessage {
  to: string;
  subject: string;
  text: string;
}
export type MailSender = (message: MailMessage) => Promise<void>;

/**
 * Tell a person their sign-up was approved. Sending is best effort: a failing mail server is logged and never undoes or
 * delays the approval (the event bus already runs handlers off the request path). Nothing secret goes in the message.
 */
export function notifyOnApproval(ctx: Ctx, send: MailSender, opts: { publicUrl?: string } = {}): void {
  ctx.events.on('user.approved', async ({ userId }) => {
    const u = await one<{ email: string; name: string }>(ctx.db, 'SELECT email, name FROM users WHERE id = ?', userId);
    if (!u) return;
    const link = opts.publicUrl ? `\n${opts.publicUrl}\n` : '';
    const text = [
      `${u.name} 您好，`,
      '',
      '您的帳號申請已通過審核。請用申請時設定的密碼登入，並依畫面指示綁定驗證器 App（Google Authenticator、Microsoft Authenticator、1Password…）以完成開通。',
      link,
      `Hello ${u.name},`,
      '',
      'Your account request has been approved. Sign in with the password you chose, then follow the prompts to bind an authenticator app to finish setting up your account.',
      link,
      '若這不是您本人申請的，請忽略此信。 / If you did not request this, ignore this message.',
    ]
      .join('\n')
      .replace(/\n{3,}/g, '\n\n');
    try {
      await send({ to: u.email, subject: '帳號申請已通過 / Your account request was approved', text });
    } catch (err) {
      console.error(`[mail] could not notify ${u.email} of approval: ${(err as Error).message}`);
    }
  });
}

/** Free text typed by a stranger, made safe to put in a message: one line, no control characters, shortened. */
const clean = (s: string, max = 60): string => s.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);

/**
 * Tell the administrators that someone is waiting for approval. Sign-up is public, so this must not become a way to flood
 * their mailboxes: the first request is sent at once, and anything arriving within `windowMs` after a mail is held and
 * sent as ONE summary when the window ends. Best effort, like every notification: failures are logged only.
 */
export function notifyAdminsOfSignup(ctx: Ctx, send: MailSender, opts: { publicUrl?: string; windowMs?: number } = {}): void {
  const windowMs = opts.windowMs ?? 5 * 60_000;
  let lastSent = 0;
  let queued: Array<{ name: string; email: string }> = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  const flush = async () => {
    const batch = queued;
    queued = [];
    if (batch.length === 0) return;
    lastSent = Date.now();
    const admins = await all<{ email: string }>(ctx.db, "SELECT email FROM users WHERE is_admin = 1 AND disabled_at IS NULL AND status = 'active'");
    const link = opts.publicUrl ? `\n${opts.publicUrl.replace(/\/+$/, '')}/admin\n` : '';
    const shown = batch.slice(0, 10).map((u) => `  - ${u.name} <${u.email}>`);
    if (batch.length > shown.length) shown.push(`  … (+${batch.length - shown.length})`);
    const text = [
      batch.length === 1 ? '有 1 筆新的帳號申請等待審核：' : `有 ${batch.length} 筆新的帳號申請等待審核：`,
      ...shown,
      link,
      batch.length === 1 ? '1 new account request is waiting for approval:' : `${batch.length} new account requests are waiting for approval:`,
      ...shown,
      link,
      '請到管理後台審核 / Review them in the admin console.',
    ]
      .join('\n')
      .replace(/\n{3,}/g, '\n\n');
    const subject = batch.length === 1 ? '新的帳號申請待審核 / New account request' : `${batch.length} 筆帳號申請待審核 / ${batch.length} new account requests`;
    for (const a of admins) {
      try {
        await send({ to: a.email, subject, text });
      } catch (err) {
        console.error(`[mail] could not notify an administrator of new sign-ups: ${(err as Error).message}`);
      }
    }
  };

  ctx.events.on('user.registered', async ({ userId }) => {
    const u = await one<{ email: string; name: string; status: string }>(ctx.db, 'SELECT email, name, status FROM users WHERE id = ?', userId);
    if (!u || u.status !== 'pending') return; // admin-created, SSO and the first account are never "waiting"
    queued.push({ name: clean(u.name), email: clean(u.email, 254) });
    if (timer) return; // a summary is already scheduled
    const wait = Math.max(0, lastSent + windowMs - Date.now());
    timer = setTimeout(() => {
      timer = undefined;
      flush().catch((err) => console.error('[mail] admin sign-up notice failed:', (err as Error).message));
    }, wait);
    timer.unref?.();
  });
}
