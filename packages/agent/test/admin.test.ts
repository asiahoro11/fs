import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, run } from '@fs/core';
import { adminPlugin } from '../src/admin/plugin';
import { agentFilePath, channelStates, effectiveAgentEnv } from '../src/admin/channels';
import { readPrivateFile } from '../src/admin/privatefile';
import { agentPlugin } from '../src/agent/plugin';
import { agentConfigFromEnv } from '../src/agent/config';
import { listAudit } from '../src/agent/grants';
import { person, world, type World } from './helpers';

let w: World;
let dir: string;
let env: Record<string, string | undefined>;
let changed: number;
let checked: Array<{ url: string; auth: string | null }>;
let tokenOk: boolean;
let app: ReturnType<typeof createApp>;
let admin: { token: string; user: { id: string } };
let bob: { token: string };

beforeEach(async () => {
  w = await world();
  dir = mkdtempSync(join(tmpdir(), 'fs-pro-admin-'));
  env = { FS_AGENT_FILE: join(dir, 'agent') };
  changed = 0;
  checked = [];
  tokenOk = true;
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    checked.push({ url, auth: new Headers(init?.headers).get('authorization') });
    return tokenOk ? new Response(JSON.stringify({ ok: true, result: { username: 'fs_bot' }, username: 'fs-bot', displayName: 'fs line' })) : new Response('{}', { status: 401 });
  }) as unknown as typeof fetch;
  app = createApp(w.ctx, [agentPlugin(), adminPlugin({ env, onChannelsChanged: () => void changed++, agentError: () => null, fetchImpl })]);
  admin = await person(w, 'alice@example.com'); // the first account is the administrator
  await w.app.request('/api/auth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'bob@example.com', name: 'bob', password: 'password123' }) });
  await run(w.ctx.db, "UPDATE users SET status = 'active' WHERE email = 'bob@example.com'");
  const login = await (await w.app.request('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'bob@example.com', password: 'password123' }) })).json();
  bob = { token: login.token };
});
afterEach(async () => {
  await w.close();
  rmSync(dir, { recursive: true, force: true });
});

const call = (method: string, path: string, token: string | undefined, body?: unknown) =>
  app.request(path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body && method !== 'GET' ? { 'content-type': 'application/json' } : {}) }, ...(body && method !== 'GET' ? { body: JSON.stringify(body) } : {}) });

describe('who may use it', () => {
  it('needs a sign-in and an administrator', async () => {
    for (const [m, p] of [['GET', '/api/agent/admin/settings'], ['PUT', '/api/agent/admin/channels/discord'], ['DELETE', '/api/agent/admin/channels/discord']] as const) {
      expect((await call(m, p, undefined, {})).status, `${m} ${p}`).toBe(401);
      expect((await call(m, p, bob.token, {})).status, `${m} ${p}`).toBe(403);
    }
    expect(existsSync(env.FS_AGENT_FILE!)).toBe(false);
  });

  it('the page is served locked down, from its own files, and writes no markup from data', async () => {
    for (const [path, type] of [['/agent/admin', 'text/html'], ['/agent/admin/admin.js', 'text/javascript']] as const) {
      const r = await call('GET', path, undefined);
      expect(r.status, path).toBe(200);
      expect(r.headers.get('content-type')).toContain(type);
      expect(r.headers.get('content-security-policy')).toContain("default-src 'none'");
      expect(r.headers.get('x-frame-options')).toBe('DENY');
    }
    const html = await (await call('GET', '/agent/admin', undefined)).text();
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=|style\s*=|<style/i);
    expect([...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]).sort()).toEqual(['/agent/admin/admin.js', '/agent/app.css']);
    const js = readFileSync(new URL('../src/admin/ui/admin.js', import.meta.url), 'utf8');
    for (const bad of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function', 'srcdoc', 'javascript:']) expect(js, bad).not.toContain(bad);
    expect(js.match(/\bfetch\(/g)).toHaveLength(1);
    expect(js).not.toMatch(/https?:\/\//);
  });
});

describe('chat apps and AI', () => {
  it('saves a token only after the service accepts it, restarts the bots, and never sends it back', async () => {
    const r = await call('PUT', '/api/agent/admin/channels/discord', admin.token, { token: 'MTAx.abcdef.0123456789abcdefghijklmnop' });
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body.bot).toBe('fs-bot');
    expect(body.channels.discord).toEqual({ configured: true, source: 'file' });
    expect(checked[0]).toEqual({ url: 'https://discord.com/api/v10/users/@me', auth: 'Bot MTAx.abcdef.0123456789abcdefghijklmnop' });
    expect(changed).toBe(1);
    expect(JSON.stringify(body)).not.toContain('abcdef');
    expect(readPrivateFile(env.FS_AGENT_FILE!, ['FS_AGENT_DISCORD_TOKEN'])).toEqual({ FS_AGENT_DISCORD_TOKEN: 'MTAx.abcdef.0123456789abcdefghijklmnop' });
    if (process.platform !== 'win32') expect(statSync(env.FS_AGENT_FILE!).mode & 0o777).toBe(0o600);
  });

  it('a refused token is not kept, and the message does not contain it', async () => {
    tokenOk = false;
    const r = await call('PUT', '/api/agent/admin/channels/telegram', admin.token, { token: '123456:SECRET-TOKEN-VALUE' });
    expect(r.status).toBe(400);
    expect(JSON.stringify(await r.json())).not.toContain('SECRET');
    expect(existsSync(env.FS_AGENT_FILE!)).toBe(false);
    expect(changed).toBe(0);
  });

  it('removing one group leaves the others alone; LINE needs both halves; the AI group keeps what it was not given', async () => {
    await call('PUT', '/api/agent/admin/channels/telegram', admin.token, { token: '123456:abcdefghijklmnopqrstuvwxyz' });
    await call('PUT', '/api/agent/admin/channels/discord', admin.token, { token: 'MTAx.abcdef.0123456789abcdefghijklmnop' });
    expect((await call('PUT', '/api/agent/admin/channels/line', admin.token, { channelSecret: 'only-one-half' })).status).toBe(400);
    await call('PUT', '/api/agent/admin/channels/ai', admin.token, { model: 'claude-sonnet-5-5' });
    await call('PUT', '/api/agent/admin/channels/ai', admin.token, { effort: 'low' }); // replaces the group: the model is no longer set
    const s = await (await call('DELETE', '/api/agent/admin/channels/telegram', admin.token)).json();
    expect(s.channels.telegram).toEqual({ configured: false, source: 'none' });
    expect(s.channels.discord.configured).toBe(true);
    expect(readPrivateFile(env.FS_AGENT_FILE!, ['FS_AGENT_TELEGRAM_TOKEN', 'FS_AGENT_DISCORD_TOKEN', 'FS_AGENT_MODEL', 'FS_AGENT_EFFORT'])).toEqual({ FS_AGENT_DISCORD_TOKEN: 'MTAx.abcdef.0123456789abcdefghijklmnop', FS_AGENT_EFFORT: 'low' });
    expect((await call('PUT', '/api/agent/admin/channels/nope', admin.token, {})).status).toBe(404);
    expect((await call('PUT', '/api/agent/admin/channels/ai', admin.token, { effort: 'turbo' })).status).toBe(400);
  });

  it('the saved file wins over the environment, including a NAME_FILE variable that would hide it', async () => {
    const tokenFile = join(dir, 'tg-token');
    writeFileSync(tokenFile, 'env-token\n');
    const e = { ...env, FS_AGENT_TELEGRAM_TOKEN_FILE: tokenFile, FS_AGENT_DISCORD_TOKEN: 'env-discord' };
    expect(channelStates(e).telegram).toEqual({ configured: true, source: 'env' });
    writeFileSync(agentFilePath(e), 'FS_AGENT_TELEGRAM_TOKEN="file-token"\n', { mode: 0o600 });
    const eff = effectiveAgentEnv(e);
    expect(agentConfigFromEnv(eff)).toMatchObject({ telegram: { token: 'file-token' }, discord: { token: 'env-discord' } });
    expect(channelStates(e).telegram).toEqual({ configured: true, source: 'file' });
  });

  it('Discord alone is enough to turn the agent on', () => {
    expect(agentConfigFromEnv({ FS_AGENT_DISCORD_TOKEN: 'x' })).toMatchObject({ discord: { token: 'x' }, telegram: undefined, line: undefined });
  });
});
