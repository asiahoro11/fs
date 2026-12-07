import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OAuth2Server } from 'oauth2-mock-server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type Ctx } from '@fs/core';
import { testContext } from '../../core/test/testdb';
import { ssoPluginLive } from '../src';
import { BASE, SVC, startFakeLdap, type FakeLdap } from './fake-ldap';

const PUBLIC = 'http://files.test';
let idp: OAuth2Server;
let issuer: string;
let ldapDir: FakeLdap;
beforeAll(async () => {
  idp = new OAuth2Server();
  await idp.issuer.keys.generate('RS256');
  await idp.start(0, 'localhost');
  issuer = idp.issuer.url!;
  ldapDir = await startFakeLdap();
});
afterAll(async () => {
  await idp.stop();
  await ldapDir.close();
});

let dir: string;
let ctx: Ctx;
let app: ReturnType<typeof createApp>;
const H = { 'content-type': 'application/json' };

async function boot(env: Record<string, string> = {}, over: { publicUrl?: string; localLogin?: boolean } = {}) {
  dir = mkdtempSync(join(tmpdir(), 'fs-sso-live-'));
  ctx = await testContext({ dataDir: dir, publicUrl: over.publicUrl ?? PUBLIC, ...(over.localLogin === false ? { localLogin: false } : {}) });
  app = createApp(ctx, [ssoPluginLive({ FS_PUBLIC_URL: PUBLIC, ...env })]);
}
afterEach(async () => {
  await ctx.db.close();
  rmSync(dir, { recursive: true, force: true });
});

async function signup(email: string) {
  await app.request('/api/auth/register', { method: 'POST', headers: H, body: JSON.stringify({ email, name: email, password: 'password123' }) });
  const { token } = await (await app.request('/api/auth/login', { method: 'POST', headers: H, body: JSON.stringify({ email, password: 'password123' }) })).json();
  const req = (method: string, path: string, body?: unknown) => app.request(path, { method, headers: { ...H, authorization: `Bearer ${token}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { req, json: async (m: string, p: string, b?: unknown) => (await req(m, p, b)).json() };
}
const providers = async () => (await (await app.request('/api/auth/providers')).json()).providers as Array<{ id: string; label: string }>;

const oidcForm = (over: Record<string, unknown> = {}) => ({
  label: 'Company login', issuer, clientId: 'fs', clientSecret: 'oidc-secret-123', allowedDomains: 'corp.example', requireVerifiedEmail: true, autoProvision: true, linkByEmail: false, adminClaim: '', adminValue: '', ...over,
});
const ldapForm = (over: Record<string, unknown> = {}) => ({
  label: 'Windows account', preset: 'openldap', url: ldapDir.url, startTls: false, allowInsecure: true, baseDn: BASE, bindDn: SVC.dn, bindPassword: SVC.pw, userFilter: '', requiredGroupDn: '', adminGroupDn: '', caPem: '', rejectUnauthorized: true, autoProvision: true, linkByEmail: false, ...over,
});

describe('sign-in settings in the web app', () => {
  beforeEach(() => boot({ FS_OIDC_ALLOW_INSECURE_HTTP: 'true' }));

  it('only an administrator may see or change them, and nothing is configured at first', async () => {
    const admin = await signup('admin@example.com');
    const other = await signup('other@example.com');
    expect((await other.req('GET', '/api/admin/sso')).status).toBe(403);
    expect((await other.req('PUT', '/api/admin/sso/oidc', oidcForm())).status).toBe(403);
    expect((await other.req('POST', '/api/admin/sso/oidc/test', oidcForm())).status).toBe(403);
    const v = await admin.json('GET', '/api/admin/sso');
    expect(v).toMatchObject({ redirectUri: `${PUBLIC}/api/auth/oidc/callback`, localLogin: true, oidc: { source: 'none', form: null }, ldap: { source: 'none', form: null } });
    expect(await providers()).toEqual([]);
    expect((await admin.req('PUT', '/api/admin/sso/saml', {})).status).toBe(404);
  });

  it('OpenID Connect: saved, shown on the login page at once, secret never returned, blank secret keeps the saved one', async () => {
    const admin = await signup('admin@example.com');
    const saved = await admin.json('PUT', '/api/admin/sso/oidc', oidcForm());
    expect(saved.oidc).toMatchObject({ source: 'ui', hasSecret: true, form: { label: 'Company login', issuer, clientId: 'fs', allowedDomains: 'corp.example' } });
    expect(JSON.stringify(saved)).not.toContain('oidc-secret-123');
    expect((await providers()).map((p) => p.label)).toEqual(['Company login']);
    expect((await app.request('/api/auth/oidc/login', { redirect: 'manual' })).status).toBe(302); // the live provider answers
    const again = await admin.json('PUT', '/api/admin/sso/oidc', oidcForm({ clientSecret: '', label: 'Renamed' }));
    expect(again.oidc).toMatchObject({ hasSecret: true, form: { label: 'Renamed' } });
    expect((await providers()).map((p) => p.label)).toEqual(['Renamed']);
    expect((await admin.json('DELETE', '/api/admin/sso/oidc')).oidc.source).toBe('none');
    expect(await providers()).toEqual([]);
    expect((await app.request('/api/auth/oidc/login')).status).toBe(404);
  });

  it('refuses what the server would refuse, in words about the form (not environment variables)', async () => {
    const admin = await signup('admin@example.com');
    const bad = await admin.req('PUT', '/api/admin/sso/oidc', oidcForm({ issuer: 'ftp://nope' }));
    expect(bad.status).toBe(400);
    const msg = (await bad.json()).error.message as string;
    expect(msg).toMatch(/Issuer/);
    expect(msg).not.toMatch(/FS_/);
    expect((await admin.req('PUT', '/api/admin/sso/oidc', oidcForm({ adminClaim: 'groups' }))).status).toBe(400); // claim and value go together
    expect((await admin.req('PUT', '/api/admin/sso/ldap', ldapForm({ url: 'ldap://x', allowInsecure: false }))).status).toBe(400); // passwords over plain ldap
    expect((await admin.req('PUT', '/api/admin/sso/ldap', ldapForm({ userFilter: '(uid=nobody)', preset: 'custom' }))).status).toBe(400); // filter needs {{username}}
    expect(await providers()).toEqual([]);
  });

  it('LDAP: the test button tells a good service account from a bad one, and a saved directory signs people in', async () => {
    const admin = await signup('admin@example.com');
    expect((await admin.req('POST', '/api/admin/sso/ldap/test', ldapForm())).status).toBe(200);
    const wrong = await admin.req('POST', '/api/admin/sso/ldap/test', ldapForm({ bindPassword: 'nope' }));
    expect(wrong.status).toBe(400);
    expect(JSON.stringify(await wrong.json())).not.toContain('nope');
    expect((await app.request('/api/auth/ldap/login', { method: 'POST', headers: H, body: JSON.stringify({ username: 'alice', password: 'alice-pw' }) })).status).toBe(404); // not on yet
    await admin.json('PUT', '/api/admin/sso/ldap', ldapForm());
    const res = await app.request('/api/auth/ldap/login', { method: 'POST', headers: H, body: JSON.stringify({ username: 'alice', password: 'alice-pw' }) });
    expect(res.status).toBe(200);
    expect((await res.json()).user.email).toBe('alice@corp.example');
    expect((await providers()).map((p) => p.id)).toEqual(['ldap']);
    // a blank password keeps the saved one, so the test still passes
    expect((await admin.req('POST', '/api/admin/sso/ldap/test', ldapForm({ bindPassword: '' }))).status).toBe(200);
  });

  it('the OpenID test button reaches the provider (and says so when it cannot)', async () => {
    const admin = await signup('admin@example.com');
    expect((await admin.req('POST', '/api/admin/sso/oidc/test', oidcForm())).status).toBe(200);
    const down = await admin.req('POST', '/api/admin/sso/oidc/test', oidcForm({ issuer: 'http://127.0.0.1:1' }));
    expect(down.status).toBe(400);
    expect((await down.json()).error.code).toBe('sso_test_failed');
  });
});

describe('where the settings come from', () => {
  it('saved settings win over the environment, and removing them falls back to it', async () => {
    await boot({ FS_OIDC_ALLOW_INSECURE_HTTP: 'true', FS_OIDC_ISSUER: issuer, FS_OIDC_CLIENT_ID: 'env-client', FS_OIDC_CLIENT_SECRET: 'env-secret', FS_OIDC_LABEL: 'From env' });
    const admin = await signup('admin@example.com');
    expect((await admin.json('GET', '/api/admin/sso')).oidc).toMatchObject({ source: 'env', hasSecret: true, form: { clientId: 'env-client', label: 'From env' } });
    expect((await providers()).map((p) => p.label)).toEqual(['From env']);
    await admin.json('PUT', '/api/admin/sso/oidc', oidcForm());
    expect((await providers()).map((p) => p.label)).toEqual(['Company login']);
    await admin.json('DELETE', '/api/admin/sso/oidc');
    expect((await providers()).map((p) => p.label)).toEqual(['From env']);
  });

  it('OpenID Connect needs the public address; without it the save is refused', async () => {
    await boot({ FS_PUBLIC_URL: '' }, { publicUrl: '' });
    const admin = await signup('admin@example.com');
    const r = await admin.req('PUT', '/api/admin/sso/oidc', oidcForm());
    expect(r.status).toBe(400);
    expect((await r.json()).error.code).toBe('public_url_required');
  });

  it('cannot remove the last way in when password sign-in is off', async () => {
    await boot();
    const admin = await signup('admin@example.com');
    await admin.json('PUT', '/api/admin/sso/ldap', ldapForm());
    (ctx.config as { localLogin: boolean }).localLogin = false;
    const del = await admin.req('DELETE', '/api/admin/sso/ldap');
    expect(del.status).toBe(409);
    expect((await del.json()).error.code).toBe('would_lock_out');
    expect((await providers()).map((p) => p.id)).toEqual(['ldap']); // still there, and still saved
    expect((await admin.json('GET', '/api/admin/sso')).ldap.source).toBe('ui');
    (ctx.config as { localLogin: boolean }).localLogin = true;
    expect((await admin.req('DELETE', '/api/admin/sso/ldap')).status).toBe(200);
  });
});
