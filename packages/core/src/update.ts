import { createHash, createPublicKey, verify } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { Ctx } from './context';
import { one, run } from './db';
import { AppError } from './errors';
import { recordAudit } from './admin';
import type { User } from './types';
import { BUILT_IN_UPDATE_KEYS, DEFAULT_UPDATE_URL } from './update-defaults';

const execFileP = promisify(execFile);

/** What the update code needs to know about the running installation. Tests (and special setups) can override it through `ctx.updateEnv`. */
export interface UpdateEnv {
  /** The directory the server runs from (the one with package.json and apps/). */
  appDir: string;
  /** A supervisor (systemd) restarts the process when it exits; without one an update cannot restart by itself. */
  supervised: boolean;
  /** Called after an update or rollback has been put in place. */
  restart: () => void;
  /** Package size ceiling in bytes. */
  maxPackageBytes: number;
}

const here = dirname(fileURLToPath(import.meta.url));
export function updateEnv(ctx: Ctx): UpdateEnv {
  return {
    appDir: resolve(here, '../../..'),
    supervised: !!process.env.INVOCATION_ID && !existsSync('/.dockerenv'),
    restart: () => setTimeout(() => process.exit(0), 1500).unref(),
    maxPackageBytes: 500 * 1024 * 1024,
    ...ctx.updateEnv,
  };
}

const KEY = 'update';
const MANIFEST_MAX = 256 * 1024;
const FETCH_TIMEOUT_MS = 15_000;

interface Stored {
  url?: string;
  keys?: string[];
}

function requireAdmin(actor: User): void {
  if (!actor.isAdmin) throw new AppError(403, 'forbidden', 'Admin only');
}

async function load(ctx: Ctx): Promise<Stored> {
  const row = await one<{ value: string }>(ctx.db, 'SELECT value FROM settings WHERE key = ?', KEY);
  try {
    return row ? (JSON.parse(row.value) as Stored) : {};
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------- versions

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
/** <0 when a is older than b. A pre-release (1.2.0-rc.1) is older than its release. */
export function compareVersions(a: string, b: string): number {
  const pa = SEMVER.exec(a);
  const pb = SEMVER.exec(b);
  if (!pa || !pb) throw new AppError(400, 'invalid_version', `Not a version: ${!pa ? a : b}`);
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d) return d;
  }
  if (pa[4] === pb[4]) return 0;
  if (!pa[4]) return 1;
  if (!pb[4]) return -1;
  return pa[4] < pb[4] ? -1 : 1;
}

export function currentVersion(env: UpdateEnv): { version: string; revision: string | null } {
  const pkg = JSON.parse(readFileSync(join(env.appDir, 'apps/server/package.json'), 'utf8')) as { version: string };
  const revFile = join(env.appDir, 'REVISION');
  return { version: pkg.version, revision: existsSync(revFile) ? readFileSync(revFile, 'utf8').trim() : null };
}

// ---------------------------------------------------------------- manifest

const Manifest = z.object({
  version: z.string().regex(SEMVER),
  releasedAt: z.string().max(40).optional(),
  notes: z.string().max(20_000).optional(),
  notesUrl: z.string().max(500).optional(),
  package: z.object({ url: z.string().max(1000), sha256: z.string().regex(/^[0-9a-f]{64}$/), size: z.number().int().positive() }),
  /** base64 Ed25519 signature over signedMessage(). */
  signature: z.string().max(200),
});
export type Manifest = z.infer<typeof Manifest>;

/** The exact bytes the publisher signs: they bind the version to the package hash and size, so none can be swapped alone. */
export function signedMessage(m: Pick<Manifest, 'version'> & { package: { sha256: string; size: number } }): Buffer {
  return Buffer.from(`fs-update\n${m.version}\n${m.package.sha256}\n${m.package.size}\n`);
}

const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
function verifySignature(m: Manifest, keys: string[]): boolean {
  const sig = Buffer.from(m.signature, 'base64');
  for (const k of keys) {
    try {
      const raw = Buffer.from(k, 'base64');
      if (raw.length !== 32) continue;
      const pub = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
      if (verify(null, signedMessage(m), pub, sig)) return true;
    } catch {
      /* a malformed key never verifies anything */
    }
  }
  return false;
}

function httpUrl(text: string, base?: string): URL {
  let u: URL;
  try {
    u = new URL(text, base);
  } catch {
    throw new AppError(400, 'invalid_update_url', 'That is not a web address');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new AppError(400, 'invalid_update_url', 'Use an http:// or https:// address');
  return u;
}

async function trustedKeys(ctx: Ctx): Promise<string[]> {
  return [...BUILT_IN_UPDATE_KEYS, ...((await load(ctx)).keys ?? [])];
}

async function sourceUrl(ctx: Ctx): Promise<string> {
  return (await load(ctx)).url ?? DEFAULT_UPDATE_URL;
}

async function fetchManifest(ctx: Ctx): Promise<{ manifest: Manifest; url: URL; verified: boolean }> {
  const url = httpUrl(await sourceUrl(ctx));
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { accept: 'application/json' }, redirect: 'follow' });
  } catch {
    throw new AppError(502, 'update_unreachable', 'The update server did not answer');
  }
  if (!res.ok) throw new AppError(502, 'update_unreachable', `The update server answered ${res.status}`);
  const text = await res.text();
  if (text.length > MANIFEST_MAX) throw new AppError(502, 'update_bad_manifest', 'The update information is too large');
  let parsed: Manifest;
  try {
    parsed = Manifest.parse(JSON.parse(text));
  } catch {
    throw new AppError(502, 'update_bad_manifest', 'The update server did not return valid update information');
  }
  return { manifest: parsed, url, verified: verifySignature(parsed, await trustedKeys(ctx)) };
}

// ---------------------------------------------------------------- public API

export interface UpdateStatus {
  current: { version: string; revision: string | null };
  source: { url: string; isDefault: boolean; defaultUrl: string; extraKeys: string[] };
  /** Can this installation put an update in place by itself? `reason` says why not. */
  canApply: boolean;
  reason: 'not_supervised' | 'data_inside_app' | 'no_tar' | null;
  hasPrevious: boolean;
}

function dataInsideApp(ctx: Ctx, env: UpdateEnv): boolean {
  const data = resolve(ctx.config.dataDir) + sep;
  return data.startsWith(resolve(env.appDir) + sep);
}

async function hasTar(): Promise<boolean> {
  try {
    await execFileP('tar', ['--version']);
    return true;
  } catch {
    return false;
  }
}

export async function updateStatus(ctx: Ctx, actor: User): Promise<UpdateStatus> {
  requireAdmin(actor);
  const env = updateEnv(ctx);
  const s = await load(ctx);
  const reason = !env.supervised ? 'not_supervised' : dataInsideApp(ctx, env) ? 'data_inside_app' : !(await hasTar()) ? 'no_tar' : null;
  return {
    current: currentVersion(env),
    source: { url: s.url ?? DEFAULT_UPDATE_URL, isDefault: !s.url, defaultUrl: DEFAULT_UPDATE_URL, extraKeys: s.keys ?? [] },
    canApply: reason === null,
    reason,
    hasPrevious: existsSync(`${env.appDir}.prev`),
  };
}

export async function saveUpdateSource(ctx: Ctx, actor: User, input: { url: string | null; keys: string[] }): Promise<UpdateStatus> {
  requireAdmin(actor);
  const url = (input.url ?? '').trim();
  if (url) httpUrl(url);
  const keys = input.keys.map((k) => k.trim()).filter(Boolean);
  for (const k of keys) if (!/^[A-Za-z0-9+/]{43}=$/.test(k) || Buffer.from(k, 'base64').length !== 32) throw new AppError(400, 'invalid_update_key', 'A key is 32 bytes in base64 (44 characters)');
  const stored: Stored = { ...(url && url !== DEFAULT_UPDATE_URL ? { url } : {}), ...(keys.length ? { keys } : {}) };
  if (!stored.url && !stored.keys) await run(ctx.db, 'DELETE FROM settings WHERE key = ?', KEY);
  else
    await run(
      ctx.db,
      'INSERT INTO settings(key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      KEY,
      JSON.stringify(stored),
      Date.now(),
    );
  await recordAudit(ctx, actor, 'update.source_set', null, { url: stored.url ?? null, keys: keys.length });
  return updateStatus(ctx, actor);
}

export interface UpdateCheck {
  version: string;
  releasedAt: string | null;
  notes: string | null;
  notesUrl: string | null;
  size: number;
  newer: boolean;
  /** The package carries a signature from a key this installation trusts. An unverified update is never applied. */
  verified: boolean;
  checkedAt: number;
}

export async function checkForUpdate(ctx: Ctx, actor: User): Promise<UpdateCheck> {
  requireAdmin(actor);
  const { manifest, verified } = await fetchManifest(ctx);
  const cur = currentVersion(updateEnv(ctx)).version;
  return {
    version: manifest.version,
    releasedAt: manifest.releasedAt ?? null,
    notes: manifest.notes ?? null,
    notesUrl: manifest.notesUrl ?? null,
    size: manifest.package.size,
    newer: compareVersions(manifest.version, cur) > 0,
    verified,
    checkedAt: Date.now(),
  };
}

// ---------------------------------------------------------------- applying

let busy = false;

async function sh(cmd: string, args: string[], opts: { cwd?: string; timeoutMs?: number } = {}): Promise<string> {
  try {
    const { stdout } = await execFileP(cmd, args, { cwd: opts.cwd, timeout: opts.timeoutMs ?? 120_000, maxBuffer: 64 * 1024 * 1024, env: process.env });
    return stdout;
  } catch (e) {
    const err = e as { stderr?: string; message: string };
    throw new Error(`${cmd} ${args[0] ?? ''} failed: ${(err.stderr || err.message).toString().trim().split('\n').slice(-6).join(' | ')}`);
  }
}

async function download(url: URL, to: string, expected: { sha256: string; size: number }, max: number): Promise<void> {
  const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(30 * 60_000) }).catch(() => null);
  if (!res?.ok || !res.body) throw new AppError(502, 'update_unreachable', 'The update package could not be downloaded');
  const hash = createHash('sha256');
  let bytes = 0;
  const gate = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      bytes += chunk.length;
      if (bytes > Math.min(expected.size, max)) return cb(new AppError(400, 'update_bad_package', 'The package is larger than announced'));
      hash.update(chunk);
      cb(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(res.body as never), gate, createWriteStream(to, { mode: 0o600 }));
  if (bytes !== expected.size || hash.digest('hex') !== expected.sha256) throw new AppError(400, 'update_bad_package', 'The package does not match its checksum');
}

/** Only plain files and directories, only inside the target: no absolute paths, no "..", no links or devices. */
async function assertSafeArchive(file: string): Promise<void> {
  const names = (await sh('tar', ['-tzf', file])).split('\n').filter(Boolean);
  const verbose = (await sh('tar', ['-tzvf', file])).split('\n').filter(Boolean);
  if (!names.length) throw new AppError(400, 'update_bad_package', 'The package is empty');
  for (const n of names) {
    const parts = n.replace(/^\.\//, '').split('/');
    if (n.startsWith('/') || parts.includes('..')) throw new AppError(400, 'update_bad_package', 'The package contains an unsafe path');
  }
  for (const line of verbose) if (!/^[-d]/.test(line)) throw new AppError(400, 'update_bad_package', 'The package contains links or special files');
}

async function sha256File(path: string): Promise<string | null> {
  if (!existsSync(path)) return null;
  const h = createHash('sha256');
  await pipeline(createReadStream(path), h);
  return h.digest('hex');
}

export async function applyUpdate(ctx: Ctx, actor: User, expectedVersion: string): Promise<{ from: string; to: string }> {
  requireAdmin(actor);
  const status = await updateStatus(ctx, actor);
  if (!status.canApply) throw new AppError(409, 'update_unavailable', `This installation cannot update itself (${status.reason})`);
  if (busy) throw new AppError(409, 'update_busy', 'An update is already running');
  busy = true;
  const env = updateEnv(ctx);
  const app = resolve(env.appDir);
  const fresh = `${app}.new`;
  const scratch = join(resolve(ctx.config.dataDir), 'updates');
  try {
    const { manifest, url, verified } = await fetchManifest(ctx);
    if (!verified) throw new AppError(400, 'update_unsigned', 'The update is not signed by a publisher this installation trusts');
    if (manifest.version !== expectedVersion) throw new AppError(409, 'update_changed', 'The newest version changed since you checked; check again');
    const from = status.current.version;
    if (compareVersions(manifest.version, from) <= 0) throw new AppError(409, 'update_not_newer', 'This is not newer than the installed version');
    if (manifest.package.size > env.maxPackageBytes) throw new AppError(400, 'update_bad_package', 'The package is too large');

    await mkdir(scratch, { recursive: true, mode: 0o700 });
    const file = join(scratch, `fs-${manifest.version}.tar.gz`);
    await download(httpUrl(manifest.package.url, url.href), file, manifest.package, env.maxPackageBytes);
    await assertSafeArchive(file);

    await rm(fresh, { recursive: true, force: true });
    await mkdir(fresh, { recursive: true });
    await sh('tar', ['-xzf', file, '-C', fresh, '--no-same-owner']);
    for (const must of ['package.json', 'apps/server/src/main.ts', 'apps/web/dist/index.html']) {
      if (!existsSync(join(fresh, must))) throw new AppError(400, 'update_bad_package', `The package has no ${must}`);
    }
    const inside = (JSON.parse(await readFile(join(fresh, 'apps/server/package.json'), 'utf8')) as { version: string }).version;
    if (inside !== manifest.version) throw new AppError(400, 'update_bad_package', 'The package holds a different version than announced');

    // A backup first: the new version may change the database, and then the old one cannot simply be started again.
    const backup = join(app, 'deploy/backup.sh');
    if (existsSync(backup)) {
      try {
        await sh('bash', [backup], { timeoutMs: 15 * 60_000 });
      } catch (e) {
        throw new AppError(500, 'update_backup_failed', (e as Error).message);
      }
    }

    // Reuse node_modules when the dependencies did not change, otherwise install them for the new version.
    const sameLock = (await sha256File(join(app, 'package-lock.json'))) === (await sha256File(join(fresh, 'package-lock.json')));
    let movedModules = false;
    if (!sameLock) {
      try {
        await sh('npm', ['ci', '--no-audit', '--no-fund', '--ignore-scripts'], { cwd: fresh, timeoutMs: 15 * 60_000 });
      } catch (e) {
        throw new AppError(500, 'update_install_failed', (e as Error).message);
      }
    }
    await rm(`${app}.prev`, { recursive: true, force: true });
    await rename(app, `${app}.prev`);
    try {
      await rename(fresh, app);
      if (sameLock && existsSync(join(`${app}.prev`, 'node_modules'))) {
        await rename(join(`${app}.prev`, 'node_modules'), join(app, 'node_modules'));
        movedModules = true;
      }
    } catch (e) {
      await rename(`${app}.prev`, app).catch(() => {});
      throw e;
    }
    await recordAudit(ctx, actor, 'update.apply', null, { from, to: manifest.version, modules: movedModules ? 'reused' : 'installed' });
    await rm(file, { force: true });
    env.restart();
    return { from, to: manifest.version };
  } catch (e) {
    await rm(fresh, { recursive: true, force: true }).catch(() => {});
    throw e;
  } finally {
    busy = false;
  }
}

/** Put the previous version back (the folder kept by the last update) and restart. */
export async function rollbackUpdate(ctx: Ctx, actor: User): Promise<{ to: string }> {
  requireAdmin(actor);
  const status = await updateStatus(ctx, actor);
  if (!status.canApply) throw new AppError(409, 'update_unavailable', `This installation cannot update itself (${status.reason})`);
  const env = updateEnv(ctx);
  const app = resolve(env.appDir);
  const prev = `${app}.prev`;
  if (!existsSync(prev)) throw new AppError(404, 'no_previous_version', 'There is no previous version to go back to');
  if (busy) throw new AppError(409, 'update_busy', 'An update is already running');
  busy = true;
  try {
    const to = (JSON.parse(await readFile(join(prev, 'apps/server/package.json'), 'utf8')) as { version: string }).version;
    // node_modules moves back with the code when the previous one has none of its own
    const moveBack = !existsSync(join(prev, 'node_modules')) && existsSync(join(app, 'node_modules')) && (await stat(join(app, 'node_modules'))).isDirectory();
    await rm(`${app}.bad`, { recursive: true, force: true });
    await rename(app, `${app}.bad`);
    await rename(prev, app);
    if (moveBack) await rename(join(`${app}.bad`, 'node_modules'), join(app, 'node_modules'));
    await recordAudit(ctx, actor, 'update.rollback', null, { to });
    env.restart();
    return { to };
  } finally {
    busy = false;
  }
}
