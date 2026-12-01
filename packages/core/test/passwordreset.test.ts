import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type Ctx } from '../src';
import { base32Decode, hotp, stepAt } from '../src/totp';
import { testContext } from './testdb';

describe('forgot password', () => {
  let dir: string;
  let ctx: Ctx;
  let app: ReturnType<typeof createApp>;
  let sent: Array<{ to: string; subject: string; text: string }>;
  const realNow = Date.now;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'fs-reset-'));
    ctx = await testContext({ dataDir: dir });
    ctx.config.publicUrl = 'https://fs.example.com';
    sent = [];
    ctx.mail = async (m) => void sent.push(m);
    app = createApp(ctx);
  });
  afterEach(async () => {
    Date.now = realNow;
    await ctx.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const post = (path: string, body: unknown = {}, token?: string) =>
    app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
  const settle = () => new Promise((r) => setTimeout(r, 60));
  const PW = 'password123';
  async function signup(email: string) {
    await post('/api/auth/register', { email, name: email.split('@')[0], password: PW });
    return (await (await post('/api/auth/login', { email, password: PW })).json()).token as string;
  }
  const tokenOf = (text: string) => /reset-password\?token=([\w-]+)/.exec(text)![1]!;
  const request = async (email: string) => {
    const r = await post('/api/auth/password-reset/request', { email });
    await settle();
    return r;
  };

  it('answers the same for known and unknown addresses, and only mails real accounts', async () => {
    await signup('a@example.com');
    const known = await request('a@example.com');
    const unknown = await request('nobody@example.com');
    expect(known.status).toBe(202);
    expect(unknown.status).toBe(202);
    expect(await known.json()).toEqual(await unknown.json());
    expect(sent.map((m) => m.to)).toEqual(['a@example.com']);
    expect(sent[0]!.text).toContain('https://fs.example.com/reset-password?token=');
  });

  it('resets the password, signs out every session, and the link works only once', async () => {
    const old = await signup('b@example.com');
    await request('b@example.com');
    const token = tokenOf(sent[0]!.text);
    expect((await post('/api/auth/password-reset/complete', { token, password: 'short' })).status).toBe(400);
    expect((await post('/api/auth/password-reset/complete', { token, password: 'a-new-password' })).status).toBe(204);
    expect((await app.request('/api/me', { headers: { authorization: `Bearer ${old}` } })).status).toBe(401); // signed out
    expect((await post('/api/auth/login', { email: 'b@example.com', password: PW })).status).toBe(401);
    expect((await post('/api/auth/login', { email: 'b@example.com', password: 'a-new-password' })).status).toBe(200);
    const again = await post('/api/auth/password-reset/complete', { token, password: 'another-password' });
    expect(again.status).toBe(400);
    expect((await again.json()).error.code).toBe('invalid_reset_token');
  });

  it('a newer request cancels the older link, and a link expires after an hour', async () => {
    await signup('c@example.com');
    await request('c@example.com');
    await request('c@example.com');
    const [first, second] = sent.map((m) => tokenOf(m.text));
    expect((await post('/api/auth/password-reset/complete', { token: first, password: 'a-new-password' })).status).toBe(400);
    const at = Date.now() + 61 * 60_000;
    Date.now = () => at;
    expect((await post('/api/auth/password-reset/complete', { token: second, password: 'a-new-password' })).status).toBe(400);
    Date.now = realNow;
    expect((await post('/api/auth/password-reset/complete', { token: second, password: 'a-new-password' })).status).toBe(204);
  });

  it('does not bypass two-step verification', async () => {
    const token = await signup('d@example.com');
    const setup = await (await post('/api/me/2fa/setup', {}, token)).json();
    const at = Date.now() + 30_000;
    Date.now = () => at;
    expect((await post('/api/me/2fa/enable', { code: hotp(base32Decode(setup.secret), stepAt(at)) }, token)).status).toBe(200);
    Date.now = realNow;
    await request('d@example.com');
    expect((await post('/api/auth/password-reset/complete', { token: tokenOf(sent[0]!.text), password: 'a-new-password' })).status).toBe(204);
    const next = await (await post('/api/auth/login', { email: 'd@example.com', password: 'a-new-password' })).json();
    expect(next.token).toBeUndefined();
    expect(next.twoFactor).toBe(true); // the new password alone still gets no session
  });

  it('sends nothing for pending, disabled or directory accounts, and nothing without mail', async () => {
    const admin = await signup('admin@example.com');
    ctx.config.registrationApproval = true;
    await post('/api/auth/register', { email: 'p@example.com', name: 'p', password: PW });
    await request('p@example.com'); // pending
    expect(sent.filter((m) => m.to === 'p@example.com')).toHaveLength(0);

    ctx.config.registrationApproval = false;
    await signup('f@example.com');
    const f = (await (await app.request('/api/admin/users', { headers: { authorization: `Bearer ${admin}` } })).json()).users.find((u: { email: string }) => u.email === 'f@example.com');
    await app.request(`/api/admin/users/${f.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json', authorization: `Bearer ${admin}` }, body: JSON.stringify({ disabled: true }) });
    await request('f@example.com');
    expect(sent.filter((m) => m.to === 'f@example.com')).toHaveLength(0);

    await signup('h@example.com'); // linked to a directory / SSO identity: its password is not ours to reset
    const hid = (await ctx.db.query<{ id: string }>('SELECT id FROM users WHERE email = ?', ['h@example.com'])).rows[0]!.id;
    await ctx.db.query("INSERT INTO identities(provider, subject, user_id, created_at, last_login_at) VALUES ('ldap','h',?,?,?)", [hid, 1, 1]);
    await request('h@example.com');
    expect(sent.filter((m) => m.to === 'h@example.com')).toHaveLength(0);

    delete ctx.mail;
    await request('admin@example.com');
    expect(sent.filter((m) => m.to === 'admin@example.com')).toHaveLength(0);
    const providers = await (await app.request('/api/auth/providers')).json();
    expect(providers.passwordReset).toBe(false);
  });

  it('limits requests per address (3 per hour) without telling the requester', async () => {
    await signup('g@example.com');
    for (let i = 0; i < 5; i++) expect((await request('g@example.com')).status).toBe(202);
    expect(sent.filter((m) => m.to === 'g@example.com')).toHaveLength(3);
  });
});
