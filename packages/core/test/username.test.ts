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
  dir = mkdtempSync(join(tmpdir(), 'fs-test-'));
  ctx = await testContext({ dataDir: dir });
  app = createApp(ctx);
});
afterEach(async () => {
  await ctx.db.close();
  rmSync(dir, { recursive: true, force: true });
});

const post = (path: string, body: unknown, token?: string) =>
  app.request(path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });

describe('sign-in by ID or email', () => {
  it('accepts either, case-insensitively, and keeps IDs unique', async () => {
    expect((await post('/api/auth/register', { email: 'a@example.com', username: 'Alice', name: 'A', password: 'password123' })).status).toBe(201);
    for (const id of ['alice', 'ALICE', 'a@example.com']) {
      const r = await post('/api/auth/login', { email: id, password: 'password123' });
      expect(r.status, id).toBe(200);
    }
    expect((await post('/api/auth/login', { email: 'alice', password: 'wrong-password' })).status).toBe(401);
    const dup = await post('/api/auth/register', { email: 'b@example.com', username: 'alice', name: 'B', password: 'password123' });
    expect(dup.status).toBe(409);
    expect((await dup.json()).error?.code ?? (await dup.clone().json()).code).toBeDefined();
    expect((await post('/api/auth/register', { email: 'c@example.com', username: 'a@b', name: 'C', password: 'password123' })).status).toBe(400);
  });

  it('lets a person choose their ID once; only an administrator can change or remove it afterwards', async () => {
    const send = (method: string, path: string, body: unknown, token: string) =>
      app.request(path, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    await post('/api/auth/register', { email: 'root@example.com', name: 'Root', password: 'password123' }); // first account = admin
    await post('/api/auth/register', { email: 'u@example.com', name: 'U', password: 'password123' });
    const admin = (await (await post('/api/auth/login', { email: 'root@example.com', password: 'password123' })).json()) as { token: string };
    const user = (await (await post('/api/auth/login', { email: 'u@example.com', password: 'password123' })).json()) as { token: string; user: { id: string } };

    expect((await send('PUT', '/api/me/username', { username: 'Uma' }, user.token)).status).toBe(200); // first time: fine
    expect((await send('PUT', '/api/me/username', { username: 'uma' }, user.token)).status).toBe(200); // same value: harmless
    const change = await send('PUT', '/api/me/username', { username: 'other' }, user.token);
    expect(change.status).toBe(403);
    expect(((await change.json()) as { error: { code: string } }).error.code).toBe('username_locked');
    expect((await send('PUT', '/api/me/username', { username: null }, user.token)).status).toBe(403); // cannot remove it either
    expect((await post('/api/auth/login', { email: 'uma', password: 'password123' })).status).toBe(200);

    expect((await send('PATCH', `/api/admin/users/${user.user.id}`, { username: 'other' }, admin.token)).status).toBe(200); // admin can
    expect((await post('/api/auth/login', { email: 'other', password: 'password123' })).status).toBe(200);
    expect((await post('/api/auth/login', { email: 'uma', password: 'password123' })).status).toBe(401);
    expect((await send('PATCH', `/api/admin/users/${user.user.id}`, { username: null }, user.token)).status).toBe(403); // a non-admin cannot use the admin route
  });
});
