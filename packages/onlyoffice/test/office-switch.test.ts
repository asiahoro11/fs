import { testContext } from '../../core/test/testdb';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type Ctx } from '@fs/core';
import { officePlugin, signJwt, type OfficeConfig } from '../src';

const SECRET = 's'.repeat(40);
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

let ooSrv: Server;
let ooBase: string;
let oeSrv: Server;
let oeBase: string;
const oeHits: Array<{ url: string; prefix?: string }> = [];

const listen = (srv: Server) =>
  new Promise<string>((resolve) => srv.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`)));

beforeAll(async () => {
  ooSrv = createServer((req, res) => {
    if (req.url === '/healthcheck') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('true');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end('oo-edited');
  });
  oeSrv = createServer((req, res) => {
    oeHits.push({ url: req.url ?? '', prefix: String(req.headers['x-forwarded-prefix'] ?? '') });
    if (req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, libreoffice: false }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end('oe-edited');
  });
  ooBase = await listen(ooSrv);
  oeBase = await listen(oeSrv);
});

afterAll(() => {
  ooSrv.close();
  oeSrv.close();
});

let dir: string;
let ctx: Ctx;
let app: ReturnType<typeof createApp>;
let cfg: OfficeConfig;

beforeEach(async () => {
  oeHits.length = 0;
  dir = mkdtempSync(join(tmpdir(), 'fs-office-switch-'));
  ctx = await testContext({ dataDir: dir });
  cfg = {
    url: 'https://office.example.com',
    internalUrl: ooBase,
    fsUrl: 'https://files.example.com',
    jwtSecret: SECRET,
    jwtHeader: 'Authorization',
    maxBytes: 1024 * 1024,
    weakSecret: false,
    recoveryDays: 30,
    recoveryMaxBytes: 10 * 1024 * 1024,
  };
  app = createApp(ctx, [officePlugin(cfg, { PORT: '3000', FS_PUBLIC_URL: 'https://files.example.com' })]);
});

afterEach(async () => {
  await ctx.db.close();
  rmSync(dir, { recursive: true, force: true });
});

async function signup(email: string) {
  const j = { 'content-type': 'application/json' };
  await app.request('/api/auth/register', { method: 'POST', headers: j, body: JSON.stringify({ email, name: email.split('@')[0], password: 'password123' }) });
  const { token, user } = await (await app.request('/api/auth/login', { method: 'POST', headers: j, body: JSON.stringify({ email, password: 'password123' }) })).json();
  const req = async (method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? j : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  return {
    user,
    req,
    json: async (m: string, p: string, b?: unknown) => (await req(m, p, b)).json(),
    upload: async (name: string, content: string) => {
      const res = await app.request(`/api/nodes/${user.rootId}/files?name=${encodeURIComponent(name)}`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${token}`, 'content-type': DOCX },
        body: content,
      });
      return (await res.json()).node.id as string;
    },
    text: async (id: string) => (await req('GET', `/api/nodes/${id}/content`)).text(),
  };
}

describe('office engine admin switching (OnlyOffice <-> OfficeEditor)', () => {
  it('restricts /api/admin/office to admins and defaults to onlyoffice', async () => {
    const adminUser = await signup('admin@example.com');
    const regularUser = await signup('user@example.com');

    expect((await regularUser.req('GET', '/api/admin/office')).status).toBe(403);
    expect((await regularUser.req('PUT', '/api/admin/office', { engine: 'officeeditor' })).status).toBe(403);

    const status = await adminUser.json('GET', '/api/admin/office');
    expect(status.engine).toBe('onlyoffice');
    expect(status.source).toBe('env');
    expect(status.hasSaved).toBe(false);
    expect(status.officeeditor.effectiveUrl).toBe('https://files.example.com/_officeeditor');
  });

  it('switches to officeeditor proxy mode, serves config, proxies /_officeeditor, and saves callbacks safely', async () => {
    const adminUser = await signup('admin@example.com');
    const docId = await adminUser.upload('report.docx', 'initial bytes');

    // Open an OnlyOffice session BEFORE switching.
    const ooCfg = await adminUser.json('GET', `/api/nodes/${docId}/office-config?mode=edit&lang=zh-TW`);
    expect(ooCfg.engine).toBe('onlyoffice');
    expect(ooCfg.documentServerUrl).toBe('https://office.example.com');

    // Switch admin setting to OfficeEditor using built-in proxy pointing at mock oeBase.
    const saved = await adminUser.json('PUT', '/api/admin/office', {
      engine: 'officeeditor',
      officeeditorMode: 'proxy',
      officeeditorInternalUrl: oeBase,
    });
    expect(saved.engine).toBe('officeeditor');
    expect(saved.source).toBe('ui');
    expect(saved.hasSaved).toBe(true);
    expect(saved.officeeditor.effectiveUrl).toBe('https://files.example.com/_officeeditor');

    // Health probes work for both engines.
    const testOo = await adminUser.json('POST', '/api/admin/office/test', { engine: 'onlyoffice' });
    expect(testOo.ok).toBe(true);
    const testOe = await adminUser.json('POST', '/api/admin/office/test', { engine: 'officeeditor' });
    expect(testOe.ok).toBe(true);

    // New sessions now point to OfficeEditor via same-origin /_officeeditor proxy & loopback callback.
    const oeCfg = await adminUser.json('GET', `/api/nodes/${docId}/office-config?mode=edit&lang=zh-TW`);
    expect(oeCfg.engine).toBe('officeeditor');
    expect(oeCfg.documentServerUrl).toBe('https://files.example.com/_officeeditor');
    expect(oeCfg.config.editorConfig.callbackUrl).toMatch(/^http:\/\/127\.0\.0\.1:3000\/api\/onlyoffice\/callback/);

    // /_officeeditor/* public HTTP proxy forwards path & X-Forwarded-Prefix.
    const proxied = await app.request('/_officeeditor/healthz');
    expect(proxied.status).toBe(200);
    expect(await proxied.json()).toMatchObject({ ok: true });
    expect(oeHits.at(-1)).toEqual({ url: '/healthz', prefix: '/_officeeditor' });

    // SSRF guard: officeeditor callback refuses OnlyOffice /cache/files/ paths or arbitrary paths.
    const cbUrl = new URL(oeCfg.config.editorConfig.callbackUrl as string);
    const badBody = {
      key: `${docId}.1`,
      status: 2,
      url: 'https://files.example.com/_officeeditor/cache/files/evil.docx',
      users: [adminUser.user.id],
    };
    const badRes = await app.request(cbUrl.pathname + cbUrl.search, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...badBody, token: signJwt(badBody, SECRET) }),
    });
    expect(await badRes.json()).toEqual({ error: 1 });

    // Valid OfficeEditor callback fetches /api/v1/documents/<key>/raw from oeBase and saves v2.
    const goodBody = {
      key: `${docId}.1`,
      status: 2,
      url: `https://files.example.com/_officeeditor/api/v1/documents/${docId}.1/raw?token=dl123`,
      users: [adminUser.user.id],
    };
    const goodRes = await app.request(cbUrl.pathname + cbUrl.search, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...goodBody, token: signJwt(goodBody, SECRET) }),
    });
    expect(await goodRes.json()).toEqual({ error: 0 });
    expect(await adminUser.text(docId)).toBe('oe-edited');

    // Reverts cleanly back to OnlyOffice default.
    const reset = await adminUser.json('DELETE', '/api/admin/office');
    expect(reset.engine).toBe('onlyoffice');
    expect(reset.hasSaved).toBe(false);
  });
});
