import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { accessLogLine, createApp, type Ctx } from '../src';
import { testContext } from './testdb';

let dir: string;
let ctx: Ctx;
let lines: string[];
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'fs-accesslog-'));
  lines = [];
  ctx = await testContext({ dataDir: dir, accessLog: (l) => lines.push(l) });
  app = createApp(ctx);
});
afterEach(async () => {
  await ctx.db.close();
  rmSync(dir, { recursive: true, force: true });
});

const json = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('access log', () => {
  it('formats one compact line and omits empty fields', () => {
    const l = accessLogLine({ time: new Date('2026-12-01T00:00:00Z'), ip: '10.0.0.5', method: 'GET', route: '/api/me', status: 200, ms: 7 });
    expect(l).toBe('2026-12-01T00:00:00.000Z 10.0.0.5 GET /api/me 200 7ms');
    expect(accessLogLine({ time: new Date(0), ip: 'x', method: 'GET', route: '/r', status: 404, ms: 1, user: 'abcdef123456', err: 'not_found' })).toContain('user=abcdef12 err=not_found');
  });

  it('logs API calls with the error code, never the real URL (share tokens, ids, query strings are credentials)', async () => {
    const secret = 'SECRETTOKEN123456';
    expect((await app.request(`/api/s/${secret}/nodes/abc/content?x=hunter2`)).status).toBeGreaterThanOrEqual(400);
    expect((await app.request('/api/auth/login', json({ email: 'nobody@example.com', password: 'wrong-password-1' }))).status).toBe(401);
    expect(lines).toHaveLength(2);
    expect(lines.join('\n')).not.toMatch(/SECRETTOKEN|hunter2|nobody@example|wrong-password/);
    expect(lines[0]).toMatch(/GET \/api\/s\/:token\/nodes\/:id\/content 4\d\d \d+ms/);
    expect(lines[1]).toMatch(/POST \/api\/auth\/login 401 \d+ms err=\w+/);
  });

  it('records the user once authenticated, skips /healthz, and is silent when not configured', async () => {
    await app.request('/api/auth/register', json({ email: 'a@example.com', name: 'a', password: 'password123' }));
    const login = await (await app.request('/api/auth/login', json({ email: 'a@example.com', password: 'password123' }))).json();
    lines.length = 0;
    await app.request('/api/me', { headers: { authorization: `Bearer ${login.token}` } });
    await app.request('/healthz');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/GET \/api\/me 200 \d+ms user=[0-9a-f-]{8}$/);
    expect(lines[0]).not.toContain(login.token);

    const quiet = createApp(await testContext({ dataDir: mkdtempSync(join(tmpdir(), 'fs-accesslog2-')) }));
    expect((await quiet.request('/healthz')).status).toBe(200); // no accessLog configured: nothing to call, nothing breaks
  });
});
