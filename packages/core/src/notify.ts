import type { Ctx } from './context';
import { one } from './db';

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
