import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import { AppError, RateLimiter, auth, clientIp, loginExternal, type Ctx, type Env, type Plugin } from '@fs/core';
import { ssoConfigFromEnv, type SsoConfig } from './config';
import { KINDS, clearForm, configFromForm, loadSsoConfig, publicUrlOf, readRaw, saveForm, storedForm, viewOf, withSavedSecret, writeRaw, type Form, type Kind } from './store';
import { LdapAuthenticator } from './ldap';
import { OidcClient, type Pending } from './oidc';

export { KINDS, type Form, type Kind, type LdapForm, type OidcForm } from './store';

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

interface Live {
  cfg: SsoConfig;
  ldap?: LdapAuthenticator;
  oidc?: OidcClient;
}
const build = (cfg: SsoConfig): Live => ({
  cfg,
  ...(cfg.ldap ? { ldap: new LdapAuthenticator(cfg.ldap) } : {}),
  ...(cfg.oidc ? { oidc: new OidcClient(cfg.oidc, `${cfg.publicUrl}/api/auth/oidc/callback`) } : {}),
});
const off = () => new AppError(404, 'not_found', 'This sign-in method is not turned on');

/**
 * LDAP / Active Directory and OpenID Connect sign-in. Authentication is done here; mapping the person
 * to a local user (and the safety rules around that) lives in core's `loginExternal`.
 *
 * With a fixed `cfg` (tests) the settings never change. With `env` (the server) they are the environment plus whatever an
 * administrator saved in the web app (Admin > Advanced > Sign-in), and take effect at once, without a restart.
 */
function createSso(source: { cfg: SsoConfig } | { env: Record<string, string | undefined> }): Plugin & { active(ctx: Ctx): Promise<boolean> } {
  const env = 'env' in source ? source.env : undefined;
  let live: Live | undefined = 'cfg' in source ? build(source.cfg) : undefined;
  let ready: Promise<void> | undefined;
  const pending = new Map<string, Pending & { expires: number }>();

  async function reload(ctx: Ctx): Promise<Live | undefined> {
    if (env) {
      const { cfg } = await loadSsoConfig(ctx, env);
      live = cfg ? build(cfg) : undefined;
    }
    pending.clear();
    for (let i = ctx.authProviders.length - 1; i >= 0; i--) if (ctx.authProviders[i]!.id === 'ldap' || ctx.authProviders[i]!.id === 'oidc') ctx.authProviders.splice(i, 1);
    if (live?.cfg.ldap) ctx.authProviders.push({ id: 'ldap', type: 'ldap', label: live.cfg.ldap.label });
    if (live?.cfg.oidc) ctx.authProviders.push({ id: 'oidc', type: 'oidc', label: live.cfg.oidc.label });
    return live;
  }
  const init = (ctx: Ctx): Promise<void> => (ready ??= reload(ctx).then(() => undefined));
  const current = async (ctx: Ctx): Promise<Live | undefined> => (await init(ctx), live);

  const adminByEmail = (cfg: SsoConfig, email: string) => cfg.adminEmails.includes(email.trim().toLowerCase());
  /** Group/claim mapping decides when configured; the e-mail allow-list can only PROMOTE. */
  const resolveAdmin = (cfg: SsoConfig, mapped: boolean | undefined, email: string): boolean | undefined =>
    mapped === undefined ? (adminByEmail(cfg, email) ? true : undefined) : mapped || adminByEmail(cfg, email);

  return {
    name: 'sso',
    async active(ctx) {
      return !!(await current(ctx));
    },
    setup(ctx, app) {
      void init(ctx);
      if (!env) return;
      // ------------------------------------------------ the administrator's settings page
      const adminOnly = (c: { get(k: 'user'): import('@fs/core').User }) => {
        const u = c.get('user');
        if (!u.isAdmin) throw new AppError(403, 'forbidden', 'Admin only');
        if (ctx.config.require2faAdmin && !u.twoFactor) throw new AppError(403, 'two_factor_required', 'Turn on two-step sign-in to use the admin settings');
        return u;
      };
      const kindOf = (s: string): Kind => {
        if (!KINDS.includes(s as Kind)) throw new AppError(404, 'not_found', 'Not found');
        return s as Kind;
      };
      const formBody = async (c: { req: { json(): Promise<unknown> } }): Promise<Form> => {
        const b = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
        if (!b || typeof b !== 'object') throw new AppError(400, 'invalid_json', 'Body must be valid JSON');
        return b as unknown as Form;
      };
      const overview = async () => {
        const { cfg, sources } = await loadSsoConfig(ctx, env);
        const publicUrl = publicUrlOf(ctx, env);
        const [so, sl] = await Promise.all([storedForm(ctx, 'oidc'), storedForm(ctx, 'ldap')]);
        return {
          publicUrl,
          redirectUri: publicUrl ? `${publicUrl}/api/auth/oidc/callback` : null,
          localLogin: ctx.config.localLogin,
          oidc: viewOf('oidc', cfg?.oidc, sources.oidc, so),
          ldap: viewOf('ldap', cfg?.ldap, sources.ldap, sl),
        };
      };

      app.get('/api/admin/sso', async (c) => (adminOnly(c), c.json(await overview())));

      app.put('/api/admin/sso/:kind', async (c) => {
        const u = adminOnly(c);
        const kind = kindOf(c.req.param('kind'));
        const form = await formBody(c);
        if (kind === 'oidc' && !/^https?:\/\/[^/]+/i.test(publicUrlOf(ctx, env))) {
          throw new AppError(400, 'public_url_required', 'The server needs its public address (FS_PUBLIC_URL) to build the redirect address');
        }
        await saveForm(ctx, u, kind, form, env);
        await reload(ctx);
        return c.json(await overview());
      });

      app.delete('/api/admin/sso/:kind', async (c) => {
        const u = adminOnly(c);
        const kind = kindOf(c.req.param('kind'));
        const before = await readRaw(ctx, kind);
        await clearForm(ctx, u, kind);
        // Never remove the last way in when people cannot use a password.
        if (!ctx.config.localLogin && !(await loadSsoConfig(ctx, env)).cfg) {
          if (before) await writeRaw(ctx, kind, before);
          throw new AppError(409, 'would_lock_out', 'Password sign-in is off, so this is the only way in. Turn on password sign-in on the server first.');
        }
        await reload(ctx);
        return c.json(await overview());
      });

      // "Test": does the provider answer / can the service account sign in, with the typed settings (a blank secret uses the saved one).
      app.post('/api/admin/sso/:kind/test', async (c) => {
        adminOnly(c);
        const kind = kindOf(c.req.param('kind'));
        const form = await withSavedSecret(ctx, kind, await formBody(c));
        const cfg = configFromForm(kind, form, env);
        try {
          if (kind === 'oidc') await new OidcClient(cfg as import('./config').OidcConfig, 'https://unused.example/cb').check();
          else await new LdapAuthenticator(cfg as import('./config').LdapConfig).check();
        } catch (e) {
          const msg = e instanceof AppError ? e.message : (e as Error).message;
          throw new AppError(400, 'sso_test_failed', msg.slice(0, 200));
        }
        return c.json({ ok: true });
      });
    },
    setupPublic(ctx: Ctx, app: Hono<Env>) {
      void init(ctx);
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
      const perUser = new RateLimiter({ max: 10, windowMs: 15 * 60_000 });
      app.post('/api/auth/ldap/login', async (c) => {
        const L = await current(ctx);
        if (!L?.ldap || !L.cfg.ldap) throw off();
        const cfg = L.cfg;
        const ldapCfg = cfg.ldap!;
        const { username, password } = z
          .object({ username: z.string().max(300), password: z.string().max(2000) })
          .parse(await c.req.json().catch(() => ({})));
        const ip = clientIp(ctx, c);
        const userKey = username.trim().toLowerCase();
        ctx.limits.loginFailIp.assert(ip);
        perUser.assert(userKey);
        try {
          const u = await L.ldap.authenticate(username, password);
          const session = await loginExternal(ctx, {
            provider: 'ldap',
            subject: u.subject,
            email: u.email,
            name: u.name,
            emailVerified: true, // the directory is the authority for its own addresses
            isAdmin: resolveAdmin(cfg, u.isAdmin, u.email),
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

      // ------------------------------------------------ OpenID Connect
      const backTo = (c: Context, cfg: SsoConfig, params: Record<string, string>) => c.redirect(`${cfg.publicUrl}/?${new URLSearchParams(params).toString()}`, 302);

      app.get('/api/auth/oidc/login', async (c) => {
        const L = await current(ctx);
        if (!L?.oidc) throw off();
        const now = Date.now();
        for (const [k, v] of pending) if (v.expires <= now) pending.delete(k);
        if (pending.size >= MAX_PENDING) throw new AppError(503, 'busy', 'Try again shortly');
        const { url, pending: p } = await L.oidc.begin();
        pending.set(p.state, { ...p, expires: now + PENDING_TTL_MS });
        setCookie(c, COOKIE, p.binding, {
          httpOnly: true,
          sameSite: 'Lax', // must survive the top-level redirect back from the IdP
          secure: L.cfg.publicUrl.startsWith('https://'),
          path: '/api/auth/oidc',
          maxAge: PENDING_TTL_MS / 1000,
        });
        return c.redirect(url, 302);
      });

      app.get('/api/auth/oidc/callback', async (c) => {
        const L = await current(ctx);
        if (!L?.oidc || !L.cfg.oidc) throw off();
        const cfg = L.cfg;
        const oidcCfg = cfg.oidc!;
        const back = (params: Record<string, string>) => backTo(c, cfg, params);
        const bound = getCookie(c, COOKIE);
        deleteCookie(c, COOKIE, { path: '/api/auth/oidc' });
        const state = c.req.query('state') ?? '';
        const p = pending.get(state);
        pending.delete(state); // single use
        if (c.req.query('error')) return back({ sso_error: 'idp_denied' });
        // Unknown/expired state, or a callback from a different browser than the one that began the login.
        if (!p || p.expires <= Date.now() || !bound || !safeEqual(bound, p.binding)) {
          return back({ sso_error: 'login_expired' });
        }
        try {
          const callback = new URL(`${cfg.publicUrl}/api/auth/oidc/callback${new URL(c.req.url).search}`);
          const id = await L.oidc.complete(callback, p);
          const session = await loginExternal(ctx, {
            provider: 'oidc',
            subject: id.subject,
            email: id.email,
            name: id.name,
            emailVerified: id.emailVerified,
            isAdmin: resolveAdmin(cfg, id.isAdmin, id.email),
            policy: { autoProvision: oidcCfg.autoProvision, linkByEmail: oidcCfg.linkByEmail },
            sessionTtlMs: cfg.sessionTtlMs,
          });
          return back({ sso: issueCode(session.token) });
        } catch (e) {
          const code = e instanceof AppError && SHOWN_ERRORS.has(e.code) ? e.code : 'sso_failed';
          if (code === 'sso_failed') console.error('[oidc] sign-in failed:', e);
          return back({ sso_error: code });
        }
      });
    },
  };
}

/** Fixed settings: used by tests and by anything that builds its own configuration. */
export function ssoPlugin(cfg: SsoConfig): Plugin {
  return createSso({ cfg });
}

/** The server's sign-in: environment variables plus the settings saved in the web app, changeable without a restart. Always installed. */
export function ssoPluginLive(env: Record<string, string | undefined>): Plugin & { active(ctx: Ctx): Promise<boolean> } {
  return createSso({ env });
}

/** Build the plugin from environment variables, or return undefined when SSO is not configured. */
export function ssoPluginFromEnv(env: Record<string, string | undefined>): Plugin | undefined {
  const cfg = ssoConfigFromEnv(env);
  return cfg ? ssoPlugin(cfg) : undefined;
}
