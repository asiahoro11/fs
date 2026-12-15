import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, loadStoredSmtp, one, type Ctx, type MailStatus } from '../src';
import { testContext } from './testdb';

let dir: string;
let ctx: Ctx;
let app: ReturnType<typeof createApp>;
let reloads: number;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'fs-mailset-'));
  ctx = await testContext({ dataDir: dir });
  reloads = 0;
  // Stand-in for the server's mailer: "ui" while settings are saved, otherwise off.
  let st: MailStatus = { source: 'none' };
  ctx.mailControl = {
    status: () => st,
    reload: async () => {
      reloads++;
      const saved = await loadStoredSmtp(ctx);
      ctx.mail = saved ? async () => {} : undefined;
      return (st = { source: saved ? 'ui' : 'none' });
    },
  };
  app = createApp(ctx);
});
afterEach(async () => {
  await ctx.db.close();
  rmSync(dir, { recursive: true, force: true });
});

const j = { 'content-type': 'application/json' };
async function person(email: string) {
  await app.request('/api/auth/register', { method: 'POST', headers: j, body: JSON.stringify({ email, name: email.split('@')[0], password: 'password123' }) });
  const login = await (await app.request('/api/auth/login', { method: 'POST', headers: j, body: JSON.stringify({ email, password: 'password123' }) })).json();
  return login.token as string;
}
const call = (token: string, method: string, path: string, body?: unknown) =>
  app.request(path, { method, headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? j : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
const good = { host: 'smtp.example.com', port: 587, user: 'me@example.com', password: 'p@ss-w0rd', from: 'fs <admin@example.com>' };

describe('admin: mail (SMTP) settings', () => {
  it('is admin only', async () => {
    await person('root@example.com');
    const bob = await person('bob@example.com');
    expect((await call(bob, 'GET', '/api/admin/mail')).status).toBe(403);
    expect((await call(bob, 'PUT', '/api/admin/mail', good)).status).toBe(403);
    expect((await call(bob, 'DELETE', '/api/admin/mail')).status).toBe(403);
    expect((await call(bob, 'POST', '/api/admin/mail/test', {})).status).toBe(403);
  });

  it('starts at the defaults, saves, applies at once, and never gives a saved value back', async () => {
    const admin = await person('root@example.com');
    const first = await (await call(admin, 'GET', '/api/admin/mail')).json();
    expect(first).toMatchObject({ source: 'none', active: false, hasSaved: false, defaults: { port: 465 }, available: true });

    const r = await call(admin, 'PUT', '/api/admin/mail', good);
    expect(r.status).toBe(200);
    const text = await r.text();
    expect(JSON.parse(text)).toMatchObject({ source: 'ui', active: true, hasSaved: true });
    expect(reloads).toBe(1);
    // neither the password nor any other value comes back, on save or on read
    for (const v of Object.values(good)) {
      expect(text).not.toContain(String(v));
      expect(await (await call(admin, 'GET', '/api/admin/mail')).text()).not.toContain(String(v));
    }

    // stored encrypted, readable by the server
    const row = await one<{ value: string }>(ctx.db, "SELECT value FROM settings WHERE key = 'smtp'");
    expect(row!.value).not.toContain(good.password);
    expect(await loadStoredSmtp(ctx)).toEqual({ ...good });

    // the audit trail names what changed but holds no password
    const audit = JSON.stringify(await (await call(admin, 'GET', '/api/admin/audit')).json());
    expect(audit).toContain('mail.settings_update');
    expect(audit).not.toContain(good.password);
  });

  it('rejects invalid input (including header injection in the sender) and saves nothing', async () => {
    const admin = await person('root@example.com');
    for (const bad of [
      { ...good, host: '' },
      { ...good, host: 'smtp.example.com/evil' },
      { ...good, port: 70000 },
      { ...good, port: 0 },
      { ...good, user: '' },
      { ...good, password: '' },
      { ...good, from: 'a@b.com\r\nBcc: x@y.com' },
      { ...good, from: 'no address here' },
    ]) {
      expect([400]).toContain((await call(admin, 'PUT', '/api/admin/mail', bad)).status);
    }
    expect(await loadStoredSmtp(ctx)).toBeUndefined();
    expect(reloads).toBe(0);
  });

  it('removing the saved settings falls back (mail off here) and is audited', async () => {
    const admin = await person('root@example.com');
    await call(admin, 'PUT', '/api/admin/mail', good);
    const r = await (await call(admin, 'DELETE', '/api/admin/mail')).json();
    expect(r).toMatchObject({ source: 'none', active: false, hasSaved: false });
    expect(await loadStoredSmtp(ctx)).toBeUndefined();
    expect(JSON.stringify(await (await call(admin, 'GET', '/api/admin/audit')).json())).toContain('mail.settings_reset');
  });

  it('sends a test message to the admin by default, and reports a failing server', async () => {
    const admin = await person('root@example.com');
    expect((await call(admin, 'POST', '/api/admin/mail/test', {})).status).toBe(409); // not configured
    await call(admin, 'PUT', '/api/admin/mail', good);
    const sent: Array<{ to: string }> = [];
    ctx.mail = async (m) => void sent.push(m);
    expect((await call(admin, 'POST', '/api/admin/mail/test', {})).status).toBe(204);
    expect(sent[0]!.to).toBe('root@example.com');
    expect((await call(admin, 'POST', '/api/admin/mail/test', { to: 'x@example.com, y@example.com' })).status).toBe(400);
    ctx.mail = async () => {
      throw new Error('535 Authentication failed');
    };
    const r = await call(admin, 'POST', '/api/admin/mail/test', {});
    expect(r.status).toBe(502);
    expect((await r.json()).error?.message ?? (await r.clone().text())).toContain('535');
  });

  it('says so when the server cannot change mail settings at runtime', async () => {
    const admin = await person('root@example.com');
    ctx.mailControl = undefined;
    expect((await (await call(admin, 'GET', '/api/admin/mail')).json()).available).toBe(false);
    expect((await call(admin, 'PUT', '/api/admin/mail', good)).status).toBe(409);
  });
});
