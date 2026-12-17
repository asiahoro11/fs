import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type Ctx } from '../src';
import { testContext } from './testdb';

let dir: string;
let ctx: Ctx;
let app: ReturnType<typeof createApp>;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'fs-brand-'));
  ctx = await testContext({ dataDir: dir });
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
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8"/></svg>');
const put = (token: string, variant: string, type: string, body: Buffer) =>
  app.request(`/api/admin/branding/logo/${variant}`, { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': type }, body: new Uint8Array(body) });

describe('branding', () => {
  it('is public and empty to begin with', async () => {
    const r = await app.request('/api/branding');
    expect(await r.json()).toEqual({ name: null, footer: null, light: false, dark: false, rev: 0 });
    expect((await app.request('/api/branding/logo/light')).status).toBe(404);
  });

  it('lets only the administrator change it', async () => {
    const admin = await person('admin@example.com'); // the first account is the administrator
    const user = await person('user@example.com');
    expect((await put(user, 'light', 'image/png', PNG)).status).toBe(403);
    expect((await put(admin, 'light', 'image/png', PNG)).status).toBe(200);
    const rename = await app.request('/api/admin/branding', { method: 'PUT', headers: { ...j, authorization: `Bearer ${user}` }, body: JSON.stringify({ name: 'x', footer: null }) });
    expect(rename.status).toBe(403);
  });

  it('stores a logo, serves it with safe headers and falls back from dark to light', async () => {
    const admin = await person('admin@example.com');
    const r = await put(admin, 'light', 'image/svg+xml', SVG);
    expect(await r.json()).toMatchObject({ light: true, dark: false, rev: 1 });
    const light = await app.request('/api/branding/logo/light');
    expect(light.headers.get('content-type')).toBe('image/svg+xml');
    expect(light.headers.get('content-security-policy')).toContain('sandbox');
    expect(light.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await (await app.request('/api/branding/logo/dark')).arrayBuffer()).equals(SVG)).toBe(true);
  });

  it('rejects wrong types, fake images, active SVG and oversize files', async () => {
    const admin = await person('admin@example.com');
    expect((await put(admin, 'light', 'text/html', Buffer.from('<p>'))).status).toBe(400);
    expect((await put(admin, 'light', 'image/png', Buffer.from('not a png at all'))).status).toBe(400);
    expect((await put(admin, 'light', 'image/svg+xml', Buffer.from('<svg><script>alert(1)</script></svg>'))).status).toBe(400);
    expect((await put(admin, 'light', 'image/svg+xml', Buffer.from('<svg onload="x()"></svg>'))).status).toBe(400);
    expect((await put(admin, 'light', 'image/png', Buffer.concat([PNG, Buffer.alloc(513 * 1024)]))).status).toBe(413);
    expect((await put(admin, 'sepia', 'image/png', PNG)).status).toBe(404);
  });

  it('sets, trims, limits and clears the name; removing a logo bumps the revision', async () => {
    const admin = await person('admin@example.com');
    const auth = { ...j, authorization: `Bearer ${admin}` };
    const set = (name: string | null, footer: string | null = null) => app.request('/api/admin/branding', { method: 'PUT', headers: auth, body: JSON.stringify({ name, footer }) });
    expect(await (await set('  Acme Files ')).json()).toMatchObject({ name: 'Acme Files' });
    expect((await set('x'.repeat(41))).status).toBe(400);
    expect((await set('ok', 'y'.repeat(121))).status).toBe(400);
    expect(await (await set('Acme Files', ' © Acme ')).json()).toMatchObject({ footer: '© Acme' });
    await put(admin, 'light', 'image/png', PNG);
    const del = await app.request('/api/admin/branding/logo/light', { method: 'DELETE', headers: auth });
    expect(await del.json()).toMatchObject({ name: 'Acme Files', light: false });
    expect(await (await set(null)).json()).toMatchObject({ name: null });
    expect((await (await app.request('/api/branding')).json()).rev).toBeGreaterThan(2);
  });
});
