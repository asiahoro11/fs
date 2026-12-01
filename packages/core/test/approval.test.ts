import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, notifyAdminsOfSignup, notifyOnApproval, type Ctx, type MailMessage } from '../src';
import { base32Decode, hotp, stepAt } from '../src/totp';
import { testContext } from './testdb';

describe('sign-up: register > approve > bind TOTP', () => {
  let dir: string;
  let ctx: Ctx;
  let app: ReturnType<typeof createApp>;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'fs-approval-'));
    ctx = await testContext({ dataDir: dir });
    ctx.config.registrationApproval = true;
    app = createApp(ctx);
  });
  afterEach(async () => {
    Date.now = realNow;
    await ctx.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const realNow = Date.now;

  const post = (path: string, body: unknown = {}, token?: string) =>
    app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
  const PW = 'password123';

  async function adminToken() {
    const r = await post('/api/auth/register', { email: 'admin@example.com', name: 'admin', password: PW });
    expect((await r.json()).status).toBe('active'); // the first account bootstraps the instance
    return (await (await post('/api/auth/login', { email: 'admin@example.com', password: PW })).json()).token as string;
  }
  const users = async (token: string) =>
    (await (await app.request('/api/admin/users', { headers: { authorization: `Bearer ${token}` } })).json()).users as Array<{ id: string; email: string; status: string }>;

  it('goes through every step, and each step gates the next', async () => {
    const admin = await adminToken();
    const reg = await post('/api/auth/register', { email: 'bob@example.com', name: 'bob', password: PW });
    expect(reg.status).toBe(201);
    expect((await reg.json()).status).toBe('pending');

    // 1. pending: right password still gets no session
    const pending = await post('/api/auth/login', { email: 'bob@example.com', password: PW });
    expect(pending.status).toBe(403);
    expect((await pending.json()).error.code).toBe('account_pending');
    const bob = (await users(admin)).find((u) => u.email === 'bob@example.com')!;
    expect(bob.status).toBe('pending');

    // a normal user cannot approve
    expect((await post(`/api/admin/users/${bob.id}/approve`, {}, undefined)).status).toBe(401);

    // 2. approved: the password step yields a setup challenge, not a session
    expect((await post(`/api/admin/users/${bob.id}/approve`, {}, admin)).status).toBe(200);
    expect((await post(`/api/admin/users/${bob.id}/approve`, {}, admin)).status).toBe(409); // already approved
    const step = await (await post('/api/auth/login', { email: 'bob@example.com', password: PW })).json();
    expect(step.setupRequired).toBe(true);
    expect(step.token).toBeUndefined();
    expect((await app.request('/api/me', { headers: { authorization: `Bearer ${step.challenge}` } })).status).toBe(401);

    // 3. bind: a wrong code is refused, the right one starts the first session
    const setup = await (await post('/api/auth/setup-2fa/begin', { challenge: step.challenge })).json();
    expect(setup.uri).toContain('otpauth://totp/');
    expect((await post('/api/auth/setup-2fa/complete', { challenge: step.challenge, code: '000000' })).status).toBe(401);
    const at = Date.now() + 30_000;
    Date.now = () => at;
    const done = await post('/api/auth/setup-2fa/complete', { challenge: step.challenge, code: hotp(base32Decode(setup.secret), stepAt(at)) });
    expect(done.status).toBe(200);
    const body = await done.json();
    expect(body.token).toBeTruthy();
    expect(body.recoveryCodes).toHaveLength(10);
    expect(body.user.twoFactor).toBe(true);
    expect((await app.request('/api/me', { headers: { authorization: `Bearer ${body.token}` } })).status).toBe(200);
    expect((await users(admin)).find((u) => u.email === 'bob@example.com')!.status).toBe('active');

    // from now on it is an ordinary two-step account
    const next = await (await post('/api/auth/login', { email: 'bob@example.com', password: PW })).json();
    expect(next.twoFactor).toBe(true);
  });

  it('reject removes the pending account, so the address can apply again', async () => {
    const admin = await adminToken();
    await post('/api/auth/register', { email: 'eve@example.com', name: 'eve', password: PW });
    const eve = (await users(admin)).find((u) => u.email === 'eve@example.com')!;
    expect((await post(`/api/admin/users/${eve.id}/reject`, {}, admin)).status).toBe(204);
    expect((await users(admin)).some((u) => u.email === 'eve@example.com')).toBe(false);
    expect((await post('/api/auth/register', { email: 'eve@example.com', name: 'eve', password: PW })).status).toBe(201);
    // only a pending account can be rejected
    const active = (await users(admin)).find((u) => u.email === 'admin@example.com')!;
    expect((await post(`/api/admin/users/${active.id}/reject`, {}, admin)).status).toBe(409);
  });

  it('with approval switched off, sign-up is active at once as before', async () => {
    ctx.config.registrationApproval = false;
    await adminToken();
    const r = await post('/api/auth/register', { email: 'fay@example.com', name: 'fay', password: PW });
    expect((await r.json()).status).toBe('active');
    expect((await (await post('/api/auth/login', { email: 'fay@example.com', password: PW })).json()).token).toBeTruthy();
  });

  it('emails the person when approved (and only then); a failing mail server does not undo the approval', async () => {
    const sent: MailMessage[] = [];
    let fail = false;
    notifyOnApproval(ctx, async (m) => {
      if (fail) throw new Error('smtp down');
      sent.push(m);
    }, { publicUrl: 'https://fs.example.com' });
    const admin = await adminToken();
    const settle = () => new Promise((r) => setTimeout(r, 50));
    await post('/api/auth/register', { email: 'gus@example.com', name: 'Gus', password: PW });
    await settle();
    expect(sent).toHaveLength(0); // registering alone sends nothing
    const gus = (await users(admin)).find((u) => u.email === 'gus@example.com')!;
    await post(`/api/admin/users/${gus.id}/approve`, {}, admin);
    await settle();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe('gus@example.com');
    expect(sent[0]!.text).toContain('https://fs.example.com');
    expect(sent[0]!.text).not.toContain(PW);

    fail = true;
    await post('/api/auth/register', { email: 'hal@example.com', name: 'Hal', password: PW });
    const hal = (await users(admin)).find((u) => u.email === 'hal@example.com')!;
    expect((await post(`/api/admin/users/${hal.id}/approve`, {}, admin)).status).toBe(200);
    await settle();
    expect((await users(admin)).find((u) => u.email === 'hal@example.com')!.status).toBe('approved');
  });

  it('tells administrators about new requests, coalescing bursts into one summary (no flooding)', async () => {
    const sent: MailMessage[] = [];
    notifyAdminsOfSignup(ctx, async (m) => void sent.push(m), { publicUrl: 'https://fs.example.com', windowMs: 2000 }); // long enough that a slow, busy machine still finishes the burst inside it
    const admin = await adminToken();
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    // admin-created and first accounts are not "waiting": nothing is sent
    await post('/api/admin/users', { email: 'made@example.com', name: 'made', password: PW }, admin);
    await wait(40);
    expect(sent).toHaveLength(0);

    await post('/api/auth/register', { email: 'one@example.com', name: 'One', password: PW });
    await wait(40);
    expect(sent).toHaveLength(1); // the first goes out at once, to the administrator only
    expect(sent[0]!.to).toBe('admin@example.com');
    expect(sent[0]!.text).toContain('one@example.com');
    expect(sent[0]!.text).toContain('https://fs.example.com/admin');

    // a burst inside the window: held, then one summary
    for (const n of ['two', 'three', 'four']) await post('/api/auth/register', { email: `${n}@example.com`, name: n === 'two' ? 'Two\nInjected: line' : n, password: PW });
    expect(sent).toHaveLength(1); // still held
    for (let i = 0; i < 100 && sent.length < 2; i++) await wait(100); // the summary comes when the window ends
    expect(sent).toHaveLength(2);
    expect(sent[1]!.subject).toContain('3');
    for (const n of ['two', 'three', 'four']) expect(sent[1]!.text).toContain(`${n}@example.com`);
    expect(sent[1]!.text).not.toMatch(/^Injected: line/m); // a name cannot start a line of its own
  }, 20_000);
});
