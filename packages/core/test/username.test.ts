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
});
