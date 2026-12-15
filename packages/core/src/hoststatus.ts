import { monitorEventLoopDelay } from 'node:perf_hooks';
import { execFile } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { readdir, stat, statfs } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import type { Ctx } from './context';
import { one } from './db';
import { AppError } from './errors';
import type { User } from './types';

export interface HostStatus {
  at: number;
  host: {
    hostname: string;
    platform: string;
    release: string;
    arch: string;
    uptimeSec: number;
    cpuModel: string;
    cpuCount: number;
    /** 1, 5 and 15 minute load averages (always 0 on Windows). */
    load: [number, number, number];
  };
  cpu: { usagePct: number; perCore: number[] };
  memory: { total: number; used: number; free: number };
  disk: { path: string; total: number; free: number } | null;
  process: {
    pid: number;
    node: string;
    uptimeSec: number;
    rss: number;
    heapUsed: number;
    heapTotal: number;
    eventLoopLagMs: { p50: number; p99: number; max: number };
  };
  storage: {
    databaseBytes: number;
    databaseEngine: 'sqlite' | 'postgres';
    blobBytes: number;
    blobCount: number;
    /** Resumable-upload staging, temp files, held Office edits. */
    stagingBytes: number;
  };
  activity: {
    activeSessions: number;
    openUploads: number;
    requests: number;
    clientErrors: number;
    serverErrors: number;
    sinceSec: number;
  };
  checks: Array<{ id: 'database' | 'dataDir' | 'blobStore'; ok: boolean; ms: number | null; detail?: string }>;
  warnings: string[];
}

/** One histogram for the whole process, started the first time anyone asks. */
let loop: ReturnType<typeof monitorEventLoopDelay> | undefined;
let loopEnabled = false;

/**
 * Memory that could be handed to a program right now. os.freemem() is right on Linux (it reads MemAvailable) but on macOS it
 * counts only never-used pages and ignores reclaimable cache, so a healthy Mac looks "100 % full". There, add the pages
 * the system gives back on demand (inactive, speculative, purgeable) from vm_stat.
 */
export function parseVmStat(out: string): number | null {
  const size = Number(/page size of (\d+) bytes/.exec(out)?.[1]);
  if (!size) return null;
  const pages = (label: string) => Number(new RegExp(`^Pages ${label}:\\s+(\\d+)\\.`, 'm').exec(out)?.[1] ?? 0);
  const available = pages('free') + pages('inactive') + pages('speculative') + pages('purgeable');
  return available > 0 ? available * size : null;
}

async function availableMemory(): Promise<number> {
  if (os.platform() === 'darwin') {
    const out = await new Promise<string>((resolve) => execFile('vm_stat', { timeout: 1500 }, (err, stdout) => resolve(err ? '' : stdout)));
    const bytes = parseVmStat(out);
    if (bytes !== null) return Math.min(bytes, os.totalmem());
  }
  return os.freemem();
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const clampPct = (n: number) => Math.max(0, Math.min(100, Math.round(n * 10) / 10));

const cpuTimes = () => os.cpus().map((c) => ({ idle: c.times.idle, total: Object.values(c.times).reduce((a, b) => a + b, 0) }));

/** CPU use over a short window (os.cpus() only has totals since boot, so sample twice). */
async function sampleCpu(windowMs = 250): Promise<{ usagePct: number; perCore: number[] }> {
  const a = cpuTimes();
  await sleep(windowMs);
  const b = cpuTimes();
  const perCore = b.map((t, i) => {
    const dTotal = t.total - (a[i]?.total ?? 0);
    const dIdle = t.idle - (a[i]?.idle ?? 0);
    return dTotal > 0 ? clampPct((1 - dIdle / dTotal) * 100) : 0;
  });
  const usagePct = perCore.length ? clampPct(perCore.reduce((x, y) => x + y, 0) / perCore.length) : 0;
  return { usagePct, perCore };
}

/** Sum of file sizes under `dir` (bounded, so a huge tree cannot stall the request). */
async function dirBytes(dir: string, budget = { left: 20_000 }): Promise<number> {
  let sum = 0;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    if (budget.left-- <= 0) break;
    const p = join(dir, e.name);
    try {
      sum += e.isDirectory() ? await dirBytes(p, budget) : (await stat(p)).size;
    } catch {
      /* removed while we looked */
    }
  }
  return sum;
}

/** Size of the database: the file for SQLite, pg_database_size() for PostgreSQL. */
async function databaseBytes(ctx: Ctx): Promise<number> {
  if (ctx.db.dialect === 'postgres') {
    return (await one<{ n: number }>(ctx.db, 'SELECT pg_database_size(current_database()) AS n'))?.n ?? 0;
  }
  return fileBytes(ctx.config.dbPath);
}

const fileBytes = (p: string) => stat(p).then((s) => s.size, () => 0);

/** Turn raw numbers into operator-facing warnings (codes the UI translates). Pure, so it is easy to test. */
export function warningsFor(s: Pick<HostStatus, 'host' | 'memory' | 'disk' | 'checks' | 'process'>): string[] {
  const w: string[] = [];
  if (s.disk) {
    const freePct = s.disk.total > 0 ? (s.disk.free / s.disk.total) * 100 : 100;
    if (freePct < 5 || s.disk.free < 1024 ** 3) w.push('disk_critical');
    else if (freePct < 15 || s.disk.free < 5 * 1024 ** 3) w.push('disk_low');
  }
  if (s.memory.total > 0 && s.memory.used / s.memory.total > 0.92) w.push('memory_high');
  if (s.host.cpuCount > 0 && s.host.load[0] > s.host.cpuCount * 1.5) w.push('load_high');
  if (s.process.eventLoopLagMs.p99 > 250) w.push('event_loop_lag');
  for (const c of s.checks) {
    if (!c.ok) w.push(`check_failed_${c.id}`);
    else if (c.id === 'database' && c.ms !== null && c.ms > 500) w.push('database_slow');
  }
  return w;
}

export async function hostStatus(ctx: Ctx, actor: User): Promise<HostStatus> {
  if (!actor.isAdmin) throw new AppError(403, 'forbidden', 'Admin only');
  loop ??= monitorEventLoopDelay({ resolution: 20 });
  if (!loopEnabled) {
    loop.enable();
    loopEnabled = true;
  }

  const cpuP = sampleCpu();
  const total = os.totalmem();
  const free = await availableMemory();
  const mem = process.memoryUsage();
  const dataDir = ctx.config.dataDir;

  // ---- health checks (each timed; a failure becomes a warning, never an error response)
  const checks: HostStatus['checks'] = [];
  {
    const t0 = performance.now();
    try {
      await one(ctx.db, 'SELECT 1');
      checks.push({ id: 'database', ok: true, ms: Math.round((performance.now() - t0) * 10) / 10 });
    } catch (e) {
      checks.push({ id: 'database', ok: false, ms: null, detail: (e as Error).message });
    }
  }
  try {
    accessSync(dataDir, constants.R_OK | constants.W_OK);
    checks.push({ id: 'dataDir', ok: true, ms: null });
  } catch (e) {
    checks.push({ id: 'dataDir', ok: false, ms: null, detail: (e as NodeJS.ErrnoException).code ?? 'error' });
  }
  {
    const t0 = performance.now();
    try {
      await ctx.blobs.exists('0'.repeat(64)); // a lookup that must answer "no" without side effects
      checks.push({ id: 'blobStore', ok: true, ms: Math.round(performance.now() - t0) });
    } catch (e) {
      checks.push({ id: 'blobStore', ok: false, ms: null, detail: (e as Error).message });
    }
  }

  let disk: HostStatus['disk'] = null;
  try {
    const s = await statfs(dataDir);
    disk = { path: dataDir, total: s.blocks * s.bsize, free: s.bavail * s.bsize };
  } catch {
    /* unsupported platform */
  }

  const blobs = (await one<{ n: number; c: number }>(ctx.db, 'SELECT COALESCE(SUM(size),0) AS n, COUNT(*) AS c FROM blobs'))!;
  const [dbBytes, walBytes, uploads, tmp, recovery] = await Promise.all([
    databaseBytes(ctx),
    ctx.db.dialect === 'sqlite' ? fileBytes(`${ctx.config.dbPath}-wal`) : Promise.resolve(0),
    dirBytes(join(dataDir, 'uploads')),
    dirBytes(join(dataDir, 'tmp')),
    dirBytes(join(dataDir, 'recovery')),
  ]);

  const cpu = await cpuP;
  const lag = loop.count > 0 ? { p50: loop.percentile(50) / 1e6, p99: loop.percentile(99) / 1e6, max: loop.max / 1e6 } : { p50: 0, p99: 0, max: 0 };
  loop.reset();
  const round = (n: number) => Math.round(n * 10) / 10;

  const now = Date.now();
  const status: HostStatus = {
    at: now,
    host: {
      hostname: os.hostname(),
      platform: os.platform(),
      release: os.release(),
      arch: os.arch(),
      uptimeSec: Math.round(os.uptime()),
      cpuModel: os.cpus()[0]?.model.trim() ?? 'unknown',
      cpuCount: os.cpus().length,
      load: os.loadavg().map(round) as [number, number, number],
    },
    cpu,
    memory: { total, used: total - free, free },
    disk,
    process: {
      pid: process.pid,
      node: process.version,
      uptimeSec: Math.round(process.uptime()),
      rss: mem.rss,
      heapUsed: mem.heapUsed,
      heapTotal: mem.heapTotal,
      eventLoopLagMs: { p50: round(lag.p50), p99: round(lag.p99), max: round(lag.max) },
    },
    storage: { databaseEngine: ctx.db.dialect, databaseBytes: dbBytes + walBytes, blobBytes: blobs.n, blobCount: blobs.c, stagingBytes: uploads + tmp + recovery },
    activity: {
      activeSessions: (await one<{ n: number }>(ctx.db, 'SELECT COUNT(*) AS n FROM sessions WHERE expires_at > ?', now))!.n,
      openUploads: (await one<{ n: number }>(ctx.db, "SELECT COUNT(*) AS n FROM uploads WHERE status IN ('uploading','processing')"))!.n,
      requests: ctx.stats.requests,
      clientErrors: ctx.stats.clientErrors,
      serverErrors: ctx.stats.serverErrors,
      sinceSec: Math.round((now - ctx.stats.startedAt) / 1000),
    },
    checks,
    warnings: [],
  };
  status.warnings = warningsFor(status);
  return status;
}
