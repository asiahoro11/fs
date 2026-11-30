import { randomUUID } from 'node:crypto';
import type { Ctx } from './context';
import { isUniqueViolation, one, run, tx } from './db';
import { AppError } from './errors';
import { hashPassword, randomToken, sha256 } from './security';
import { toUser } from './auth';
import type { User, UserRow } from './types';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface ExternalLogin {
  /** Stable id of the configured provider, e.g. "oidc" or "ldap". */
  provider: string;
  /** The provider's immutable id for this person (OIDC `sub`, LDAP entryUUID/objectGUID). NOT the email. */
  subject: string;
  email: string;
  name: string;
  /** Only meaningful with `policy.linkByEmail`: did the provider verify ownership of the email? */
  emailVerified: boolean;
  /** Set only when the provider has an admin mapping configured; then it is re-synced on every login. */
  isAdmin?: boolean;
  policy: {
    /** Create the local user on first sign-in. */
    autoProvision: boolean;
    /** Attach this identity to an existing local user with the same email (needs a verified email). */
    linkByEmail: boolean;
  };
  /** Session lifetime; directory accounts can be disabled at the source, so keep this short. */
  sessionTtlMs?: number;
}

/** Create a session for a user, returning the bearer token (only its hash is stored). */
export function startSession(ctx: Ctx, userId: string, ttlMs = ctx.config.sessionTtlMs): { token: string; user: User } {
  const row = one<UserRow>(ctx.db, 'SELECT * FROM users WHERE id = ?', userId);
  if (!row) throw new AppError(401, 'unauthorized');
  const token = randomToken();
  const now = Date.now();
  run(ctx.db, 'INSERT INTO sessions(token_hash,user_id,created_at,expires_at) VALUES (?,?,?,?)', sha256(token), userId, now, now + ttlMs);
  return { token, user: toUser(ctx, row) };
}

/**
 * Sign in a person authenticated by an external provider. The caller has ALREADY verified them
 * (LDAP bind / OIDC code exchange); this only maps the identity to a local user:
 *  1. known (provider, subject)  -> that user (name / admin flag refreshed)
 *  2. else a local user has the same email -> link only if allowed AND the email is verified,
 *     otherwise refuse (409) — never silently merge accounts by an unverified email
 *  3. else create the user (if auto-provisioning is on)
 */
export async function loginExternal(ctx: Ctx, input: ExternalLogin): Promise<{ token: string; user: User }> {
  const email = input.email.trim().toLowerCase();
  if (!EMAIL_RE.test(email) || email.length > 254) throw new AppError(403, 'no_email', 'The provider did not supply a valid email address');
  const name = (input.name.trim() || email.split('@')[0]!).slice(0, 100);
  if (!input.subject || input.subject.length > 512) throw new AppError(403, 'invalid_identity');

  const known = one<{ user_id: string }>(
    ctx.db,
    'SELECT user_id FROM identities WHERE provider = ? AND subject = ?',
    input.provider,
    input.subject,
  );
  let userId = known?.user_id;
  const now = Date.now();

  if (!userId) {
    const existing = one<UserRow>(ctx.db, 'SELECT * FROM users WHERE email = ?', email);
    if (existing) {
      if (!input.policy.linkByEmail || !input.emailVerified) {
        throw new AppError(409, 'account_exists', 'A local account with this email already exists and is not linked to this sign-in');
      }
      userId = existing.id;
    } else {
      if (!input.policy.autoProvision) throw new AppError(403, 'not_provisioned', 'No account exists for this identity');
      // Never "first user becomes admin" here: that would hand the instance to whichever directory user signs in first.
      const passwordHash = await hashPassword(randomToken(32)); // unusable: nobody knows it
      userId = randomUUID();
      try {
        tx(ctx.db, () => {
          run(
            ctx.db,
            'INSERT INTO users(id,email,name,password_hash,is_admin,created_at) VALUES (?,?,?,?,0,?)',
            userId!,
            email,
            name,
            passwordHash,
            now,
          );
          run(
            ctx.db,
            "INSERT INTO nodes(id,parent_id,name,type,owner_id,created_at,updated_at) VALUES (?,NULL,'','folder',?,?,?)",
            randomUUID(),
            userId!,
            now,
            now,
          );
        });
      } catch (err) {
        if (isUniqueViolation(err)) throw new AppError(409, 'account_exists', 'Account already exists');
        throw err;
      }
      ctx.events.emit('user.registered', { userId });
    }
    run(
      ctx.db,
      `INSERT INTO identities(provider,subject,user_id,created_at,last_login_at) VALUES (?,?,?,?,?)
       ON CONFLICT(provider,subject) DO NOTHING`,
      input.provider,
      input.subject,
      userId,
      now,
      now,
    );
  } else {
    run(ctx.db, 'UPDATE identities SET last_login_at = ? WHERE provider = ? AND subject = ?', now, input.provider, input.subject);
  }

  // Keep the display name in sync with the directory; the email is the login key elsewhere, so leave it alone.
  run(ctx.db, 'UPDATE users SET name = ? WHERE id = ?', name, userId);
  if (input.isAdmin !== undefined) run(ctx.db, 'UPDATE users SET is_admin = ? WHERE id = ?', input.isAdmin ? 1 : 0, userId);
  return startSession(ctx, userId, input.sessionTtlMs);
}
