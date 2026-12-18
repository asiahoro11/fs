import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type Ctx } from '../src';
import { base32Decode, hotp, stepAt } from '../src/totp';
import { testContext } from './testdb';

describe('admin-created account: new password + authenticator app at first sign-in', () => {
  let dir: string;
  let ctx: Ctx;
  let app: ReturnType<typeof createApp>;
  const realNow = Date.now;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'fs-forced-'));
    ctx = await testContext({ dataDir: dir });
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
  const TEMP = 'temporary-pass1';
  const NEW = 'my-own-password9';

  async function adminToken() {
    await post('/api/auth/register', { email: 'admin@example.com', name: 'admin', password: 'password123' });
    return (await (await post('/api/auth/login', { email: 'admin@example.com', password: 'password123' })).json()).token as string;
  }

  it('forces a new password and OTP, then behaves like an ordinary two-step account', async () => {
    const admin = await adminToken();
    const made = await post('/api/admin/users', { email: 'bob@example.com', name: 'bob', password: TEMP }, admin);
    expect(made.status).toBe(201);

    const step = await (await post('/api/auth/login', { email: 'bob@example.com', password: TEMP })).json();
    expect(step.setupRequired).toBe(true);
    expect(step.passwordChange).toBe(true);
    expect(step.token).toBeUndefined();

    const setup = await (await post('/api/auth/setup-2fa/begin', { challenge: step.challenge })).json();
    const at = Date.now() + 30_000;
    Date.now = () => at;
    const code = hotp(base32Decode(setup.secret), stepAt(at));

    // no new password / too short / same as the temporary one: refused, and the code is not used up
    for (const [newPassword, err] of [[undefined, 'password_change_required'], ['short', 'weak_password'], [TEMP, 'same_password']] as const) {
      const r = await post('/api/auth/setup-2fa/complete', { challenge: step.challenge, code, ...(newPassword ? { newPassword } : {}) });
      expect(r.status).toBe(400);
      expect((await r.json()).error.code).toBe(err);
    }

    const done = await post('/api/auth/setup-2fa/complete', { challenge: step.challenge, code, newPassword: NEW });
    expect(done.status).toBe(200);
    const body = await done.json();
    expect(body.token).toBeTruthy();
    expect(body.recoveryCodes).toHaveLength(10);

    // the temporary password no longer works; the new one asks for the code
    expect((await post('/api/auth/login', { email: 'bob@example.com', password: TEMP })).status).toBe(401);
    const next = await (await post('/api/auth/login', { email: 'bob@example.com', password: NEW })).json();
    expect(next.twoFactor).toBe(true);
  });

  it('requireSetup: false makes a normal account that can sign in at once', async () => {
    const admin = await adminToken();
    await post('/api/admin/users', { email: 'carol@example.com', name: 'carol', password: TEMP, requireSetup: false }, admin);
    const r = await (await post('/api/auth/login', { email: 'carol@example.com', password: TEMP })).json();
    expect(r.token).toBeTruthy();
  });

  it('a self-registered, approved account is not asked for a password change', async () => {
    ctx.config.registrationApproval = true;
    const admin = await adminToken();
    await post('/api/auth/register', { email: 'dave@example.com', name: 'dave', password: TEMP });
    const users = (await (await app.request('/api/admin/users', { headers: { authorization: `Bearer ${admin}` } })).json()).users as Array<{ id: string; email: string }>;
    await post(`/api/admin/users/${users.find((u) => u.email === 'dave@example.com')!.id}/approve`, {}, admin);
    const step = await (await post('/api/auth/login', { email: 'dave@example.com', password: TEMP })).json();
    expect(step.setupRequired).toBe(true);
    expect(step.passwordChange).toBe(false);
  });
});
