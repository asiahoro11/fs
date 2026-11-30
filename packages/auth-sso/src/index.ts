import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import { AppError, RateLimiter, auth, clientIp, loginExternal, type Ctx, type Env, type Plugin } from '@fs/core';
import { ssoConfigFromEnv, type SsoConfig } from './config';
import { LdapAuthenticator } from './ldap';
import { OidcClient, type Pending } from './oidc';

export { ssoConfigFromEnv, type SsoConfig } from './config';
export { LdapAuthenticator } from './ldap';

const PENDING_TTL_MS = 10 * 60_000;
const CODE_TTL_MS = 60_000;
const MAX_PENDING = 5000;
const COOKIE = 'fs_oidc_bind';

/** Error codes that are safe and useful to show on the login page; anything else becomes `sso_failed`. */
const SHOWN_ERRORS = new Set([
  'idp_unavailable', 'idp_rejected', 'idp_denied', 'email_not_verified', 'domain_not_allowed', 'no_email',
  'account_exists', 'not_provisioned', 'invalid_identity', 'login_expired',
]);

const safeEqual = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * LDAP / Active Directory and OpenID Connect sign-in. Authentication is done here; mapping the person
 * to a local user (and the safety rules around that) lives in core's `loginExternal`.
 */
export function ssoPlugin(cfg: SsoConfig): Plugin {
  const adminByEmail = (email: string) => cfg.adminEmails.includes(email.trim().toLowerCase());
  /** Group/claim mapping decides when configured; the e-mail allow-list can only PROMOTE. */
  const resolveAdmin = (mapped: boolean | undefined, email: string): boolean | undefined =>
    mapped === undefined ? (adminByEmail(email) ? true : undefined) : mapped || adminByEmail(email);

  return {
    name: 'sso',
    setup() {},
    setupPublic(ctx: Ctx, app: Hono<Env>) {
      // One-time codes hand the finished session to the SPA without putting a token in a URL.
      const codes = new Map<string, { token: string; expires: number }>();
      const exchangeFailures = new RateLimiter({ max: 30, windowMs: 15 * 60_000 });

      const issueCode = (token: string): string => {
        const now = Date.now();
        for (const [k, v] of codes) if (v.expires <= now) codes.delete(k);
        if (codes.size > 10_000) throw new AppError(503, 'busy', 'Try again shortly');
        const code = randomBytes(32).toString('base64url');
        codes.set(code, { token, expires: now + CODE_TTL_MS });
        return code;
      };

      app.post('/api/auth/sso/exchange', async (c) => {
        const ip = clientIp(ctx, c);
        exchangeFailures.assert(ip);
        const { code } = z.object({ code: z.string().max(200) }).parse(await c.req.json().catch(() => ({})));
        const entry = codes.get(code);
        codes.delete(code); // single use, even when expired
        if (!entry || entry.expires <= Date.now()) {
          exchangeFailures.record(ip);
          throw new AppError(401, 'login_expired', 'This sign-in link has expired');
        }
        const user = await auth.authenticate(ctx, entry.token);
        if (!user) throw new AppError(401, 'login_expired', 'This sign-in link has expired');
        return c.json({ token: entry.token, user });
      });

      // ------------------------------------------------ LDAP / Active Directory
      if (cfg.ldap) {
        const ldapCfg = cfg.ldap;
        const ldap = new LdapAuthenticator(ldapCfg);
        const perUser = new RateLimiter({ max: 10, windowMs: 15 * 60_000 });
        ctx.authProviders.push({ id: 'ldap', type: 'ldap', label: ldapCfg.label });

        app.post('/api/auth/ldap/login', async (c) => {
          const { username, password } = z
            .object({ username: z.string().max(300), password: z.string().max(2000) })
            .parse(await c.req.json().catch(() => ({})));
          const ip = clientIp(ctx, c);
          const userKey = username.trim().toLowerCase();
          ctx.limits.loginFailIp.assert(ip);
          perUser.assert(userKey);
          try {
            const u = await ldap.authenticate(username, password);
            const session = await loginExternal(ctx, {
              provider: 'ldap',
              subject: u.subject,
              email: u.email,
              name: u.name,
              emailVerified: true, // the directory is the authority for its own addresses
              isAdmin: resolveAdmin(u.isAdmin, u.email),
              policy: { autoProvision: ldapCfg.autoProvision, linkByEmail: ldapCfg.linkByEmail },
              sessionTtlMs: cfg.sessionTtlMs,
            });
            return c.json(session);
          } catch (e) {
            if (e instanceof AppError && e.status === 401) {
              ctx.limits.loginFailIp.record(ip);
              perUser.record(userKey);
            }
            throw e;
          }
        });
      }

      // ------------------------------------------------ OpenID Connect
      if (cfg.oidc) {
        const oidcCfg = cfg.oidc;
        const oidc = new OidcClient(oidcCfg, `${cfg.publicUrl}/api/auth/oidc/callback`);
        const pending = new Map<string, Pending & { expires: number }>();
        const secure = cfg.publicUrl.startsWith('https://');
        ctx.authProviders.push({ id: 'oidc', type: 'oidc', label: oidcCfg.label });

        const back = (c: Context, params: Record<string, string>) =>
          c.redirect(`${cfg.publicUrl}/?${new URLSearchParams(params).toString()}`, 302);

        app.get('/api/auth/oidc/login', async (c) => {
          const now = Date.now();
          for (const [k, v] of pending) if (v.expires <= now) pending.delete(k);
          if (pending.size >= MAX_PENDING) throw new AppError(503, 'busy', 'Try again shortly');
          const { url, pending: p } = await oidc.begin();
          pending.set(p.state, { ...p, expires: now + PENDING_TTL_MS });
          setCookie(c, COOKIE, p.binding, {
            httpOnly: true,
            sameSite: 'Lax', // must survive the top-level redirect back from the IdP
            secure,
            path: '/api/auth/oidc',
            maxAge: PENDING_TTL_MS / 1000,
          });
          return c.redirect(url, 302);
        });

        app.get('/api/auth/oidc/callback', async (c) => {
          const bound = getCookie(c, COOKIE);
          deleteCookie(c, COOKIE, { path: '/api/auth/oidc' });
          const state = c.req.query('state') ?? '';
          const p = pending.get(state);
          pending.delete(state); // single use
          if (c.req.query('error')) return back(c, { sso_error: 'idp_denied' });
          // Unknown/expired state, or a callback from a different browser than the one that began the login.
          if (!p || p.expires <= Date.now() || !bound || !safeEqual(bound, p.binding)) {
            return back(c, { sso_error: 'login_expired' });
          }
          try {
            const callback = new URL(`${cfg.publicUrl}/api/auth/oidc/callback${new URL(c.req.url).search}`);
            const id = await oidc.complete(callback, p);
            const session = await loginExternal(ctx, {
              provider: 'oidc',
              subject: id.subject,
              email: id.email,
              name: id.name,
              emailVerified: id.emailVerified,
              isAdmin: resolveAdmin(id.isAdmin, id.email),
              policy: { autoProvision: oidcCfg.autoProvision, linkByEmail: oidcCfg.linkByEmail },
              sessionTtlMs: cfg.sessionTtlMs,
            });
            return back(c, { sso: issueCode(session.token) });
          } catch (e) {
            const code = e instanceof AppError && SHOWN_ERRORS.has(e.code) ? e.code : 'sso_failed';
            if (code === 'sso_failed') console.error('[oidc] sign-in failed:', e);
            return back(c, { sso_error: code });
          }
        });
      }
    },
  };
}

/** Build the plugin from environment variables, or return undefined when SSO is not configured. */
export function ssoPluginFromEnv(env: Record<string, string | undefined>): Plugin | undefined {
  const cfg = ssoConfigFromEnv(env);
  return cfg ? ssoPlugin(cfg) : undefined;
}
