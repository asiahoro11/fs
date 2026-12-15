import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type Ctx } from '../src';
import { base32Decode, base32Encode, decryptSecret, encryptSecret, hotp, otpauthUri, stepAt, verifyTotp } from '../src/totp';
import { testContext } from './testdb';

describe('TOTP primitives', () => {
  // RFC 6238 appendix B (SHA-1): secret "12345678901234567890"; 6-digit values are the last 6 of the 8-digit ones
  const secret = Buffer.from('12345678901234567890');
  it('matches the RFC 6238 test vectors', () => {
    expect(hotp(secret, stepAt(59_000))).toBe('287082');
    expect(hotp(secret, stepAt(1_111_111_109_000))).toBe('081804');
    expect(hotp(secret, stepAt(1_234_567_890_000))).toBe('005924');
    expect(hotp(secret, stepAt(20_000_000_000_000))).toBe('353130');
  });
  it('base32 round-trips and tolerates spaces, dashes, lowercase', () => {
    expect(base32Encode(secret)).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(base32Decode('gezd gnbv-GY3TQOJQGEZDGNBVGY3TQOJQ').equals(secret)).toBe(true);
    expect(() => base32Decode('not*base32')).toThrow();
  });
  it('accepts +/- one step, rejects others and malformed codes', () => {
    const b32 = base32Encode(secret);
    const t = 1_111_111_109_000;
    expect(verifyTotp(b32, '081804', t)).toBe(stepAt(t));
    expect(verifyTotp(b32, '081804', t + 30_000)).toBe(stepAt(t)); // one step late
    expect(verifyTotp(b32, '081804', t + 90_000)).toBeNull(); // three steps late
    expect(verifyTotp(b32, '08180', t)).toBeNull();
    expect(verifyTotp(b32, 'abcdef', t)).toBeNull();
    expect(verifyTotp(b32, '081 804', t)).toBe(stepAt(t)); // spaces are what people copy
  });
  it('builds an otpauth URI authenticator apps understand', () => {
    const u = otpauthUri('a+b@example.com', 'ABC', 'fs');
    expect(u).toBe('otpauth://totp/fs%3Aa%2Bb%40example.com?secret=ABC&issuer=fs&algorithm=SHA1&digits=6&period=30');
  });
});

describe('two-step sign-in', () => {
  let dir: string;
  let ctx: Ctx;
  let app: ReturnType<typeof createApp>;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'fs-2fa-'));
    ctx = await testContext({ dataDir: dir });
    app = createApp(ctx);
  });
  afterEach(async () => {
    await ctx.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const post = (path: string, body: unknown, token?: string) =>
    app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
  const PW = 'password123';
  async function signup(email: string) {
    await post('/api/auth/register', { email, name: email.split('@')[0], password: PW });
    const r = await (await post('/api/auth/login', { email, password: PW })).json();
    return r.token as string;
  }
  /** A fresh valid code, in a time step later than any code used before (replay protection is per step). */
  let offset = 0;
  const codeFor = (secret: string) => {
    offset += 30_000;
    return { code: hotp(base32Decode(secret), stepAt(Date.now() + offset)), at: Date.now() + offset };
  };
  const realNow = Date.now;
  afterEach(() => void (Date.now = realNow));
  /** Drive the clock so the code for `at` is the current one. */
  const withClock = (at: number) => void (Date.now = () => at);

  async function enroll(token: string) {
    const setup = await (await post('/api/me/2fa/setup', {}, token)).json();
    const { code, at } = codeFor(setup.secret);
    withClock(at);
    const r = await post('/api/me/2fa/enable', { code }, token);
    expect(r.status).toBe(200);
    return { secret: setup.secret as string, recovery: (await r.json()).recoveryCodes as string[] };
  }

  it('enrols with a confirmation code, then login needs a second step', async () => {
    const token = await signup('a@example.com');
    const setup = await (await post('/api/me/2fa/setup', {}, token)).json();
    expect(setup.uri).toContain('otpauth://totp/');
    expect((await post('/api/me/2fa/enable', { code: '000000' }, token)).status).toBe(401); // wrong code: not enabled
    let me = await (await app.request('/api/me', { headers: { authorization: `Bearer ${token}` } })).json();
    expect(me.user.twoFactor).toBe(false);

    const { secret, recovery } = await enroll(token);
    expect(recovery).toHaveLength(10);
    me = await (await app.request('/api/me', { headers: { authorization: `Bearer ${token}` } })).json();
    expect(me.user.twoFactor).toBe(true);

    const first = await (await post('/api/auth/login', { email: 'a@example.com', password: PW })).json();
    expect(first.token).toBeUndefined(); // no session from the password alone
    expect(first.twoFactor).toBe(true);
    // the challenge alone is worthless
    expect((await app.request('/api/me', { headers: { authorization: `Bearer ${first.challenge}` } })).status).toBe(401);

    const { code, at } = codeFor(secret);
    withClock(at);
    const done = await post('/api/auth/login/2fa', { challenge: first.challenge, code });
    expect(done.status).toBe(200);
    expect((await done.json()).token).toBeTruthy();
  });

  it('a code works once (replay), a wrong code is refused, and the challenge dies after 5 tries', async () => {
    const token = await signup('b@example.com');
    const { secret } = await enroll(token);
    const login = async () => (await (await post('/api/auth/login', { email: 'b@example.com', password: PW })).json()).challenge as string;

    const { code, at } = codeFor(secret);
    withClock(at);
    expect((await post('/api/auth/login/2fa', { challenge: await login(), code })).status).toBe(200);
    expect((await post('/api/auth/login/2fa', { challenge: await login(), code })).status).toBe(401); // same step again

    const ch = await login();
    for (let i = 0; i < 5; i++) expect((await post('/api/auth/login/2fa', { challenge: ch, code: '000000' })).status).toBe(401);
    const sixth = await post('/api/auth/login/2fa', { challenge: ch, code: '000000' });
    expect(sixth.status).toBe(429);
    expect((await post('/api/auth/login/2fa', { challenge: ch, code })).status).toBe(401); // gone: even a right code fails now
  });

  it('recovery codes work once each, case and dashes aside', async () => {
    const token = await signup('c@example.com');
    const { recovery } = await enroll(token);
    const login = async () => (await (await post('/api/auth/login', { email: 'c@example.com', password: PW })).json()).challenge as string;
    const r = recovery[0]!;
    expect((await post('/api/auth/login/2fa', { challenge: await login(), code: r.toUpperCase().replace('-', ' ') })).status).toBe(200);
    expect((await post('/api/auth/login/2fa', { challenge: await login(), code: r })).status).toBe(401);
    expect((await post('/api/auth/login/2fa', { challenge: await login(), code: recovery[1]! })).status).toBe(200);
    const status = await (await app.request('/api/me/2fa', { headers: { authorization: `Bearer ${token}` } })).json();
    expect(status).toEqual({ enabled: true, recoveryCodesLeft: 8 });
  });

  it('turning it off needs the password AND a code; then login is one step again', async () => {
    const token = await signup('d@example.com');
    const { secret, recovery } = await enroll(token);
    expect((await post('/api/me/2fa/disable', { password: 'wrong-password', code: recovery[0]! }, token)).status).toBe(401);
    expect((await post('/api/me/2fa/disable', { password: PW, code: '123456' }, token)).status).toBe(401);
    expect((await post('/api/me/2fa/disable', { password: PW, code: recovery[0]! }, token)).status).toBe(204);
    const r = await (await post('/api/auth/login', { email: 'd@example.com', password: PW })).json();
    expect(r.token).toBeTruthy();
    expect(secret).toBeTruthy();
  });

  it('an administrator can reset it (audited, signs the person out); the secret is encrypted at rest; admins can be required to use it', async () => {
    const adminToken = await signup('root@example.com'); // first account = administrator
    const userToken = await signup('e@example.com');
    await enroll(userToken);
    const raw = (await ctx.db.query<{ totp_secret: string }>('SELECT totp_secret FROM users WHERE email = ?', ['e@example.com'])).rows[0]!.totp_secret;
    expect(raw.startsWith('v1.')).toBe(true);
    expect(decryptSecret(ctx, raw)).toMatch(/^[A-Z2-7]{32}$/);
    expect(statSync(join(dir, 'totp.key')).mode & 0o777).toBe(0o600);

    const users = await (await app.request('/api/admin/users', { headers: { authorization: `Bearer ${adminToken}` } })).json();
    const e = users.users.find((u: { email: string }) => u.email === 'e@example.com');
    expect(e.twoFactor).toBe(true);
    expect((await post(`/api/admin/users/${e.id}/reset-2fa`, {}, userToken)).status).toBe(403); // not an admin
    expect((await post(`/api/admin/users/${e.id}/reset-2fa`, {}, adminToken)).status).toBe(204);
    expect((await app.request('/api/me', { headers: { authorization: `Bearer ${userToken}` } })).status).toBe(401); // signed out
    expect((await (await post('/api/auth/login', { email: 'e@example.com', password: PW })).json()).token).toBeTruthy();
    const audit = await (await app.request('/api/admin/audit', { headers: { authorization: `Bearer ${adminToken}` } })).json();
    expect(audit.entries.some((x: { action: string }) => x.action === 'user.reset_2fa')).toBe(true);

    ctx.config.require2faAdmin = true;
    const blocked = await app.request('/api/admin/users', { headers: { authorization: `Bearer ${adminToken}` } });
    expect(blocked.status).toBe(403);
    expect((await blocked.json()).error.code).toBe('two_factor_required');
  });

  it('encryption round-trips and detects tampering', () => {
    const enc = encryptSecret(ctx, 'JBSWY3DPEHPK3PXP');
    expect(enc).not.toContain('JBSWY3DP');
    expect(decryptSecret(ctx, enc)).toBe('JBSWY3DPEHPK3PXP');
    const parts = enc.split('.');
    parts[2] = Buffer.from('tampered-secret').toString('base64');
    expect(() => decryptSecret(ctx, parts.join('.'))).toThrow();
  });
});
