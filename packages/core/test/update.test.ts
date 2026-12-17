import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type Ctx } from '../src';
import { compareVersions, signedMessage } from '../src/update';
import { testContext } from './testdb';

const j = { 'content-type': 'application/json' };
let root: string;
let ctx: Ctx;
let app: ReturnType<typeof createApp>;
let appDir: string;
let restarts: number;
let admin: string;
let user: string;
let publisher: { pub: string; priv: KeyObject };
let server: Server;
let base: string;
const routes = new Map<string, Buffer>();

const newKey = () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { pub: publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64'), priv: privateKey };
};

beforeAll(async () => {
  server = createServer((req, res) => {
    const body = routes.get(req.url ?? '');
    if (!body) return void res.writeHead(404).end();
    res.writeHead(200).end(body);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => void server.close());

function writeApp(dir: string, version: string, lock: string): void {
  mkdirSync(join(dir, 'apps/server/src'), { recursive: true });
  mkdirSync(join(dir, 'apps/web/dist'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), '{"name":"fs-monorepo"}');
  writeFileSync(join(dir, 'apps/server/package.json'), JSON.stringify({ version }));
  writeFileSync(join(dir, 'apps/server/src/main.ts'), '// main');
  writeFileSync(join(dir, 'apps/web/dist/index.html'), `<html>${version}</html>`);
  writeFileSync(join(dir, 'package-lock.json'), lock);
}

/** Pack a package, publish it with a manifest, and return what was published. */
function publish(opts: { version?: string; key?: ReturnType<typeof newKey>; lock?: string; mutate?: (dir: string) => void; badSha?: boolean; tarball?: Buffer } = {}) {
  const version = opts.version ?? '0.2.0';
  const src = mkdtempSync(join(root, 'pkg-'));
  writeApp(src, version, opts.lock ?? 'lock-1');
  opts.mutate?.(src);
  const file = join(root, `pkg-${version}.tgz`);
  execFileSync('tar', ['-czf', file, '-C', src, '.']);
  const bytes = opts.tarball ?? readFileSync(file);
  const sha256 = opts.badSha ? '0'.repeat(64) : createHash('sha256').update(bytes).digest('hex');
  const m = { version, releasedAt: '2026-12-20', notes: 'Changes', package: { url: `/pkg-${version}.tgz`, sha256, size: bytes.length } };
  const k = opts.key ?? publisher;
  routes.set(`/pkg-${version}.tgz`, bytes);
  routes.set('/latest.json', Buffer.from(JSON.stringify({ ...m, signature: sign(null, signedMessage(m), k.priv).toString('base64') })));
}

const call = (token: string, method: string, path: string, body?: unknown) =>
  app.request(path, { method, headers: { ...j, authorization: `Bearer ${token}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
async function person(email: string) {
  await app.request('/api/auth/register', { method: 'POST', headers: j, body: JSON.stringify({ email, name: email.split('@')[0], password: 'password123' }) });
  return (await (await app.request('/api/auth/login', { method: 'POST', headers: j, body: JSON.stringify({ email, password: 'password123' }) })).json()).token as string;
}
const apply = (version = '0.2.0') => call(admin, 'POST', '/api/admin/update/apply', { version });
const versionOnDisk = () => (JSON.parse(readFileSync(join(appDir, 'apps/server/package.json'), 'utf8')) as { version: string }).version;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'fs-upd-'));
  appDir = join(root, 'fs-app');
  writeApp(appDir, '0.1.0', 'lock-1');
  mkdirSync(join(appDir, 'node_modules/x'), { recursive: true });
  writeFileSync(join(appDir, 'node_modules/x/marker'), 'm');
  restarts = 0;
  ctx = await testContext({ dataDir: join(root, 'data') });
  ctx.updateEnv = { appDir, supervised: true, restart: () => void restarts++ };
  app = createApp(ctx);
  admin = await person('admin@example.com');
  user = await person('user@example.com');
  publisher = newKey();
  routes.clear();
  // the test server is "our own server" and its key is added as a trusted one
  await call(admin, 'PUT', '/api/admin/update', { url: `${base}/latest.json`, keys: [publisher.pub] });
});
afterEach(async () => {
  await ctx.db.close();
  rmSync(root, { recursive: true, force: true });
});

describe('versions', () => {
  it('compares numbers, not text, and puts a pre-release before its release', () => {
    expect(compareVersions('0.10.0', '0.9.9')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0);
    expect(compareVersions('1.0.0-rc.1', '1.0.0')).toBeLessThan(0);
    expect(() => compareVersions('1.0', '1.0.0')).toThrow();
  });
});

describe('settings', () => {
  it('is for administrators only and validates the address and keys', async () => {
    expect((await call(user, 'GET', '/api/admin/update')).status).toBe(403);
    expect((await call(admin, 'PUT', '/api/admin/update', { url: 'ftp://x/y', keys: [] })).status).toBe(400);
    expect((await call(admin, 'PUT', '/api/admin/update', { url: null, keys: ['nope'] })).status).toBe(400);
    const back = await (await call(admin, 'PUT', '/api/admin/update', { url: null, keys: [] })).json();
    expect(back.source.isDefault).toBe(true);
    expect(back.source.url).toBe(back.source.defaultUrl);
  });
  it('reports the installed version and whether it can update itself', async () => {
    const st = await (await call(admin, 'GET', '/api/admin/update')).json();
    expect(st.current.version).toBe('0.1.0');
    expect(st.canApply).toBe(true);
    ctx.updateEnv = { ...ctx.updateEnv, supervised: false };
    expect(await (await call(admin, 'GET', '/api/admin/update')).json()).toMatchObject({ canApply: false, reason: 'not_supervised' });
  });
});

describe('check', () => {
  it('shows a newer, signed version', async () => {
    publish();
    expect(await (await call(admin, 'POST', '/api/admin/update/check')).json()).toMatchObject({ version: '0.2.0', newer: true, verified: true, notes: 'Changes' });
  });
  it('says so when there is nothing newer, and when the signature is from nobody we trust', async () => {
    publish({ version: '0.1.0' });
    expect((await (await call(admin, 'POST', '/api/admin/update/check')).json()).newer).toBe(false);
    publish({ key: newKey() });
    expect((await (await call(admin, 'POST', '/api/admin/update/check')).json()).verified).toBe(false);
  });
  it('reports a missing or broken source instead of failing', async () => {
    expect((await call(admin, 'POST', '/api/admin/update/check')).status).toBe(502);
    routes.set('/latest.json', Buffer.from('not json'));
    expect((await (await call(admin, 'POST', '/api/admin/update/check')).json()).error.code).toBe('update_bad_manifest');
  });
});

describe('apply', () => {
  it('puts the new version in place, keeps the old one, reuses node_modules and restarts', async () => {
    publish();
    const r = await apply();
    expect(r.status).toBe(202);
    expect(await r.json()).toEqual({ from: '0.1.0', to: '0.2.0' });
    expect(versionOnDisk()).toBe('0.2.0');
    expect(readFileSync(join(appDir, 'node_modules/x/marker'), 'utf8')).toBe('m');
    expect(JSON.parse(readFileSync(join(`${appDir}.prev`, 'apps/server/package.json'), 'utf8')).version).toBe('0.1.0');
    expect(restarts).toBe(1);
    expect(existsSync(`${appDir}.new`)).toBe(false);
  });
  it('refuses an unsigned update, a changed version and a non-administrator, and changes nothing', async () => {
    publish({ key: newKey() });
    expect((await (await apply()).json()).error.code).toBe('update_unsigned');
    publish();
    expect((await (await apply('9.9.9')).json()).error.code).toBe('update_changed');
    expect((await call(user, 'POST', '/api/admin/update/apply', { version: '0.2.0' })).status).toBe(403);
    expect(versionOnDisk()).toBe('0.1.0');
    expect(restarts).toBe(0);
  });
  it('refuses a version that is not newer', async () => {
    publish({ version: '0.1.0' });
    expect((await (await apply('0.1.0')).json()).error.code).toBe('update_not_newer');
  });
  it('refuses a package that does not match its checksum', async () => {
    publish({ badSha: true });
    expect((await (await apply()).json()).error.code).toBe('update_bad_package');
    expect(versionOnDisk()).toBe('0.1.0');
    expect(existsSync(`${appDir}.new`)).toBe(false);
  });
  it('refuses links and paths that climb out of the folder', async () => {
    publish({ mutate: (d) => symlinkSync('/etc/passwd', join(d, 'evil-link')) });
    expect((await (await apply()).json()).error.code).toBe('update_bad_package');
    const evil = join(root, 'evil.tgz');
    execFileSync('python3', ['-c', `import tarfile,io\nt=tarfile.open(${JSON.stringify(evil)},'w:gz')\ni=tarfile.TarInfo('../escape.txt');d=b'x';i.size=len(d);t.addfile(i,io.BytesIO(d));t.close()`]);
    publish({ tarball: readFileSync(evil) });
    expect((await (await apply()).json()).error.code).toBe('update_bad_package');
    expect(existsSync(join(root, 'escape.txt'))).toBe(false);
    expect(versionOnDisk()).toBe('0.1.0');
  });
  it('refuses a package that lacks the files it needs or holds another version', async () => {
    publish({ mutate: (d) => rmSync(join(d, 'apps/web/dist'), { recursive: true }) });
    expect((await (await apply()).json()).error.code).toBe('update_bad_package');
    publish({ mutate: (d) => writeFileSync(join(d, 'apps/server/package.json'), '{"version":"0.3.0"}') });
    expect((await (await apply()).json()).error.code).toBe('update_bad_package');
  });
  it('stops when the backup fails', async () => {
    mkdirSync(join(appDir, 'deploy'));
    writeFileSync(join(appDir, 'deploy/backup.sh'), '#!/usr/bin/env bash\necho disk full >&2\nexit 1\n');
    publish();
    expect((await (await apply()).json()).error.code).toBe('update_backup_failed');
    expect(versionOnDisk()).toBe('0.1.0');
    expect(restarts).toBe(0);
  });
  it('is unavailable when the data lives inside the app folder', async () => {
    ctx.config.dataDir = join(appDir, 'data');
    publish();
    expect((await (await apply()).json()).error.code).toBe('update_unavailable');
  });
});

describe('rollback', () => {
  it('brings the previous version back, node_modules with it', async () => {
    expect((await call(admin, 'POST', '/api/admin/update/rollback')).status).toBe(404);
    publish();
    await apply();
    const r = await call(admin, 'POST', '/api/admin/update/rollback');
    expect(r.status).toBe(202);
    expect(versionOnDisk()).toBe('0.1.0');
    expect(existsSync(join(appDir, 'node_modules/x/marker'))).toBe(true);
    expect(restarts).toBe(2);
  });
});
