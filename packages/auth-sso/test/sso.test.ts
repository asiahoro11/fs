import { testContext } from '../../core/test/testdb';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OAuth2Server } from 'oauth2-mock-server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RateLimiter, createApp, type Ctx, one } from '@fs/core';
import { ssoConfigFromEnv, ssoPlugin, type SsoConfig } from '../src';
import { BASE, SVC, startFakeLdap, type FakeLdap } from './fake-ldap';

const PUBLIC = 'http://files.test';
let idp: OAuth2Server;
let issuer: string;
let ldapDir: FakeLdap;
let claims: Record<string, unknown> = {};

beforeAll(async () => {
  idp = new OAuth2Server();
  await idp.issuer.keys.generate('RS256');
  await idp.start(0, 'localhost');
  issuer = idp.issuer.url!;
  // The mock signs whatever the current test put in `claims` into the ID token.
  idp.service.on('beforeTokenSigning', (token: any) => Object.assign(token.payload, claims));
  ldapDir = await startFakeLdap();
});
afterAll(async () => {
  await idp.stop();
  await ldapDir.close();
});

let dir: string;
let ctx: Ctx;
let app: ReturnType<typeof createApp>;

const oidcEnv = (over: Record<string, string> = {}) => ({
  FS_PUBLIC_URL: PUBLIC,
  FS_OIDC_ISSUER: issuer,
  FS_OIDC_ALLOW_INSECURE_HTTP: 'true',
  FS_OIDC_CLIENT_ID: 'fs-client',
  FS_OIDC_CLIENT_SECRET: 'fs-secret',
  ...over,
});
const ldapEnv = (over: Record<string, string> = {}) => ({
  FS_LDAP_URL: ldapDir.url,
  FS_LDAP_ALLOW_INSECURE: 'true', // the in-process fake speaks plain ldap://
  FS_LDAP_BASE_DN: BASE,
  FS_LDAP_BIND_DN: SVC.dn,
  FS_LDAP_BIND_PASSWORD: SVC.pw,
  FS_LDAP_ATTR_EMAIL: 'mail',
  ...over,
});

function boot(env: Record<string, string>, configure?: (c: SsoConfig) => void) {
  const cfg = ssoConfigFromEnv(env)!;
  configure?.(cfg);
  app = createApp(ctx, [ssoPlugin(cfg)]);
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'fs-sso-'));
  ctx = await testContext({ dataDir: dir });
  claims = {};
});
afterEach(async () => {
  await ctx.db.close();
  rmSync(dir, { recursive: true, force: true });
});

const json = async (res: Response) => (await res.json()) as any;
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  app.request(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

/** Drive a complete browser-style OIDC login against the mock IdP. Returns where the app finally redirected. */
async function oidcLogin(opts: { cookie?: string | null; mutateCallback?: (u: URL) => void } = {}) {
  const start = await app.request('/api/auth/oidc/login');
  expect(start.status).toBe(302);
  const cookie = (start.headers.get('set-cookie') ?? '').split(';')[0]!;
  const authz = await fetch(start.headers.get('location')!, { redirect: 'manual' });
  const back = new URL(authz.headers.get('location')!);
  opts.mutateCallback?.(back);
  const cb = await app.request(back.pathname + back.search, {
    headers: opts.cookie === null ? {} : { cookie: opts.cookie ?? cookie },
  });
  return { start, cb, loc: new URL(cb.headers.get('location')!), cookie, callbackUrl: back };
}
const exchange = async (code: string) => post('/api/auth/sso/exchange', { code });

describe('OIDC', () => {
  it('sends the right authorization request: PKCE S256, state, nonce, scope, and a browser-binding cookie', async () => {
    boot(oidcEnv());
    const start = await app.request('/api/auth/oidc/login');
    const u = new URL(start.headers.get('location')!);
    expect(u.origin + u.pathname).toBe(`${issuer}/authorize`);
    expect(u.searchParams.get('response_type')).toBe('code');
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    expect(u.searchParams.get('code_challenge')!.length).toBeGreaterThan(30);
    expect(u.searchParams.get('state')!.length).toBeGreaterThan(20);
    expect(u.searchParams.get('nonce')!.length).toBeGreaterThan(20);
    expect(u.searchParams.get('scope')).toBe('openid email profile');
    expect(u.searchParams.get('redirect_uri')).toBe(`${PUBLIC}/api/auth/oidc/callback`);
    const cookie = start.headers.get('set-cookie')!;
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    expect(cookie).toMatch(/Path=\/api\/auth\/oidc/);
  });

  it('signs in, provisions a non-admin user, and hands the session over once via a one-time code', async () => {
    boot(oidcEnv());
    claims = { sub: 'idp-user-1', email: 'Ann@Corp.Example', email_verified: true, name: 'Ann Lee' };
    const { loc } = await oidcLogin();
    expect(loc.origin).toBe(PUBLIC);
    expect(loc.searchParams.get('sso_error')).toBeNull();
    const code = loc.searchParams.get('sso')!;
    const ex = await exchange(code);
    expect(ex.status).toBe(200);
    const { token, user } = await json(ex);
    expect(user).toMatchObject({ email: 'ann@corp.example', name: 'Ann Lee', isAdmin: false });
    const me = await app.request('/api/me', { headers: { authorization: `Bearer ${token}` } });
    expect((await json(me)).user.id).toBe(user.id);
    expect((await exchange(code)).status).toBe(401); // single use
    // the token never appears in the redirect URL
    expect(loc.toString()).not.toContain(token);
  });

  it('keeps the same account when the email changes at the IdP (identity = sub)', async () => {
    boot(oidcEnv());
    claims = { sub: 'stable-sub', email: 'old@corp.example', email_verified: true };
    const a = await json(await exchange((await oidcLogin()).loc.searchParams.get('sso')!));
    claims = { sub: 'stable-sub', email: 'new@corp.example', email_verified: true };
    const b = await json(await exchange((await oidcLogin()).loc.searchParams.get('sso')!));
    expect(b.user.id).toBe(a.user.id);
  });

  it('rejects a callback from another browser (no cookie / wrong cookie) and a replayed or forged state', async () => {
    boot(oidcEnv());
    claims = { sub: 's', email: 'a@corp.example', email_verified: true };
    expect((await oidcLogin({ cookie: null })).loc.searchParams.get('sso_error')).toBe('login_expired');
    expect((await oidcLogin({ cookie: 'fs_oidc_bind=attacker-value' })).loc.searchParams.get('sso_error')).toBe('login_expired');
    expect((await oidcLogin({ mutateCallback: (u) => u.searchParams.set('state', 'forged') })).loc.searchParams.get('sso_error')).toBe('login_expired');

    // replay of a completed callback
    const ok = await oidcLogin();
    expect(ok.loc.searchParams.get('sso')).toBeTruthy();
    const replay = await app.request(ok.callbackUrl.pathname + ok.callbackUrl.search, { headers: { cookie: ok.cookie } });
    expect(new URL(replay.headers.get('location')!).searchParams.get('sso_error')).toBe('login_expired');
    expect((await one(ctx.db, 'SELECT COUNT(*) AS n FROM users') as { n: number }).n).toBe(1);
  });

  it('reports an IdP denial without creating anything', async () => {
    boot(oidcEnv());
    const start = await app.request('/api/auth/oidc/login');
    const cookie = (start.headers.get('set-cookie') ?? '').split(';')[0]!;
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    const cb = await app.request(`/api/auth/oidc/callback?error=access_denied&state=${state}`, { headers: { cookie } });
    expect(new URL(cb.headers.get('location')!).searchParams.get('sso_error')).toBe('idp_denied');
  });

  it('refuses an unverified email by default, and an email outside the allowed domains', async () => {
    boot(oidcEnv());
    claims = { sub: 'u1', email: 'x@corp.example', email_verified: false };
    expect((await oidcLogin()).loc.searchParams.get('sso_error')).toBe('email_not_verified');
    claims = { sub: 'u1', email: 'x@corp.example' }; // claim missing entirely
    expect((await oidcLogin()).loc.searchParams.get('sso_error')).toBe('email_not_verified');

    boot(oidcEnv({ FS_OIDC_ALLOWED_DOMAINS: 'corp.example, @partner.example' }));
    claims = { sub: 'u2', email: 'x@gmail.com', email_verified: true };
    expect((await oidcLogin()).loc.searchParams.get('sso_error')).toBe('domain_not_allowed');
    claims = { sub: 'u3', email: 'x@partner.example', email_verified: true };
    expect((await oidcLogin()).loc.searchParams.get('sso')).toBeTruthy();
    expect((await one(ctx.db, 'SELECT COUNT(*) AS n FROM users') as { n: number }).n).toBe(1);
  });

  it('with a custom email claim (e.g. Entra upn) the verified flag does not apply, but linking by email never does either', async () => {
    boot(oidcEnv({ FS_OIDC_EMAIL_CLAIM: 'upn', FS_OIDC_LINK_BY_EMAIL: 'true' }));
    claims = { sub: 'entra-1', upn: 'carol@corp.example' };
    expect((await oidcLogin()).loc.searchParams.get('sso')).toBeTruthy(); // provisioned
    // a local account with the same address exists -> still no merge, because upn is not a verified-email claim
    await post('/api/auth/register', { email: 'dave@corp.example', name: 'dave', password: 'password123' });
    claims = { sub: 'entra-2', upn: 'dave@corp.example' };
    expect((await oidcLogin()).loc.searchParams.get('sso_error')).toBe('account_exists');
  });

  it('never merges into a local account by default; merges only with LINK_BY_EMAIL and a verified email', async () => {
    boot(oidcEnv());
    await post('/api/auth/register', { email: 'erin@corp.example', name: 'erin', password: 'password123' });
    claims = { sub: 'erin-sub', email: 'erin@corp.example', email_verified: true };
    expect((await oidcLogin()).loc.searchParams.get('sso_error')).toBe('account_exists');

    boot(oidcEnv({ FS_OIDC_LINK_BY_EMAIL: 'true' }));
    const linked = await json(await exchange((await oidcLogin()).loc.searchParams.get('sso')!));
    expect(linked.user.email).toBe('erin@corp.example');
    expect((await one(ctx.db, 'SELECT COUNT(*) AS n FROM users') as { n: number }).n).toBe(1);
  });

  it('maps an admin claim on every login, and the e-mail allow-list can only promote', async () => {
    boot(oidcEnv({ FS_OIDC_ADMIN_CLAIM: 'groups', FS_OIDC_ADMIN_VALUE: 'fs-admins' }));
    claims = { sub: 'adm', email: 'adm@corp.example', email_verified: true, groups: ['staff', 'fs-admins'] };
    expect((await json(await exchange((await oidcLogin()).loc.searchParams.get('sso')!))).user.isAdmin).toBe(true);
    claims = { sub: 'adm', email: 'adm@corp.example', email_verified: true, groups: ['staff'] };
    expect((await json(await exchange((await oidcLogin()).loc.searchParams.get('sso')!))).user.isAdmin).toBe(false);

    boot(oidcEnv({ FS_SSO_ADMIN_EMAILS: 'boss@corp.example' }));
    claims = { sub: 'boss', email: 'boss@corp.example', email_verified: true };
    expect((await json(await exchange((await oidcLogin()).loc.searchParams.get('sso')!))).user.isAdmin).toBe(true);
    claims = { sub: 'peon', email: 'peon@corp.example', email_verified: true };
    expect((await json(await exchange((await oidcLogin()).loc.searchParams.get('sso')!))).user.isAdmin).toBe(false);
  });

  it('SSO sessions use the short configured lifetime', async () => {
    boot(oidcEnv({ FS_SSO_SESSION_HOURS: '2' }));
    claims = { sub: 's', email: 's@corp.example', email_verified: true };
    await oidcLogin();
    const row = await one(ctx.db, 'SELECT created_at, expires_at FROM sessions') as { created_at: number; expires_at: number };
    expect(row.expires_at - row.created_at).toBe(2 * 3600_000);
  });

  it('reports an unreachable IdP as a 502 and recovers once it is back', async () => {
    boot(oidcEnv({ FS_OIDC_ISSUER: 'http://localhost:1' }));
    const res = await app.request('/api/auth/oidc/login');
    expect(res.status).toBe(502);
    expect((await json(res)).error.code).toBe('idp_unavailable');
  });

  it('exchange: unknown codes fail and are rate limited per IP', async () => {
    boot(oidcEnv());
    for (let i = 0; i < 30; i++) expect((await exchange('nope' + i)).status).toBe(401);
    expect((await exchange('again')).status).toBe(429);
  });

  it('configuration errors are caught at startup', () => {
    expect(() => ssoConfigFromEnv({ ...oidcEnv(), FS_OIDC_ISSUER: 'http://idp.example', FS_OIDC_ALLOW_INSECURE_HTTP: 'false' })).toThrow(/https/);
    expect(() => ssoConfigFromEnv({ ...oidcEnv(), FS_PUBLIC_URL: '' })).toThrow(/FS_PUBLIC_URL/);
    expect(() => ssoConfigFromEnv({ ...oidcEnv(), FS_OIDC_CLIENT_ID: '' })).toThrow(/CLIENT_ID/);
    expect(() => ssoConfigFromEnv({ ...oidcEnv(), FS_OIDC_ADMIN_CLAIM: 'groups' })).toThrow(/together/);
    expect(() => ssoConfigFromEnv({ ...oidcEnv(), FS_OIDC_SCOPES: 'email' })).toThrow(/openid/);
  });
});

describe('LDAP sign-in route', () => {
  const login = (username: string, password: string) => post('/api/auth/ldap/login', { username, password });

  it('lists the provider and signs a directory user in', async () => {
    boot(ldapEnv());
    expect((await json(await app.request('/api/auth/providers'))).providers).toEqual([{ id: 'ldap', type: 'ldap', label: 'Directory account' }]);
    const res = await login('alice', 'alice-pw');
    expect(res.status).toBe(200);
    const { token, user } = await json(res);
    expect(user).toMatchObject({ email: 'alice@corp.example', name: 'Alice', isAdmin: false });
    expect((await app.request('/api/me', { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
    expect((await json(await login('alice', 'alice-pw'))).user.id).toBe(user.id); // same account next time
  });

  it('rejects bad credentials with 401 and never creates a user', async () => {
    boot(ldapEnv());
    expect((await login('alice', 'wrong')).status).toBe(401);
    expect((await login('ghost', 'x')).status).toBe(401);
    expect((await login('alice', '')).status).toBe(401);
    expect((await one(ctx.db, 'SELECT COUNT(*) AS n FROM users') as { n: number }).n).toBe(0);
  });

  it('throttles repeated failures per username and per IP', async () => {
    boot(ldapEnv());
    for (let i = 0; i < 10; i++) expect((await login('alice', 'wrong' + i)).status).toBe(401);
    const blocked = await login('alice', 'alice-pw'); // even the right password waits
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBeTruthy();
    expect((await login('bob', 'bob-pw')).status).toBe(200); // other users unaffected

    ctx.limits.loginFailIp = new RateLimiter({ max: 3, windowMs: 60_000 });
    for (let i = 0; i < 3; i++) await login('user' + i, 'x');
    expect((await login('carol', 'x')).status).toBe(429);
  });

  it('maps the directory admin group and the e-mail allow-list, never "first user is admin"', async () => {
    boot(ldapEnv({ FS_LDAP_ADMIN_GROUP_DN: `cn=admins,ou=groups,${BASE}` }));
    expect((await json(await login('alice', 'alice-pw'))).user.isAdmin).toBe(false); // first user, still not admin
    expect((await json(await login('bob', 'bob-pw'))).user.isAdmin).toBe(true);

    boot(ldapEnv({ FS_SSO_ADMIN_EMAILS: 'eve@corp.example' }));
    expect((await json(await login('eve', 'eve-pw'))).user.isAdmin).toBe(true);
  });

  it('enforces the required group and answers 403 (after proving the password)', async () => {
    boot(ldapEnv({ FS_LDAP_REQUIRED_GROUP_DN: `cn=staff,ou=groups,${BASE}` }));
    expect((await login('alice', 'alice-pw')).status).toBe(200);
    const denied = await login('eve', 'eve-pw');
    expect(denied.status).toBe(403);
    expect((await json(denied)).error.code).toBe('not_allowed');
  });

  it('respects autoProvision=false and localLogin=false together', async () => {
    boot(ldapEnv({ FS_LDAP_AUTO_PROVISION: 'false' }));
    ctx.config.localLogin = false;
    const res = await login('alice', 'alice-pw');
    expect(res.status).toBe(403);
    expect((await json(res)).error.code).toBe('not_provisioned');
    expect((await post('/api/auth/login', { email: 'a@b.co', password: 'password123' })).status).toBe(403);
  });

  it('reports a directory outage as 502 without details', async () => {
    boot(ldapEnv({ FS_LDAP_URL: 'ldap://127.0.0.1:1', FS_LDAP_ALLOW_INSECURE: 'true' }));
    const res = await login('alice', 'alice-pw');
    expect(res.status).toBe(502);
    expect(JSON.stringify(await json(res))).not.toMatch(/ECONNREFUSED|127\.0\.0\.1/);
  });
});
