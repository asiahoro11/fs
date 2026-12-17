import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { migrate, openDb, type Db } from './db';
import { createLimiters, defaultRateLimits, type RateLimits } from './ratelimit';
import { LocalBlobStore, type BlobStore } from './storage';

export interface Config {
  dataDir: string;
  dbPath: string;
  /** `postgres://…` to use PostgreSQL instead of the SQLite file at `dbPath`. */
  databaseUrl?: string;
  maxUploadBytes: number;
  allowRegistration: boolean;
  /** true = a self-registered account waits for an administrator, then must bind an authenticator app before its first session. */
  registrationApproval: boolean;
  /** Public address of this server (https://fs.example.com), used for links in emails. */
  publicUrl?: string;
  sessionTtlMs: number;
  /** Unfinished resumable uploads are discarded after this much inactivity. */
  uploadTtlMs: number;
  /** Max simultaneously open resumable uploads per user. */
  maxOpenUploads: number;
  /** Keep at least the newest N versions of each file. 0 = no limit. */
  versionKeepLast: number;
  /** Keep versions younger than this (ms). 0 = no limit. A version is kept if ANY enabled rule keeps it. */
  versionKeepMs: number;
  /** Trust the X-Forwarded-For header (set only behind a reverse proxy that overwrites it). */
  /** Storage quota per drive owner in bytes; 0 = unlimited. Overridable per user. */
  defaultQuotaBytes: number;
  /** false = the built-in email/password login and sign-up are refused (SSO / directory only). */
  localLogin: boolean;
  trustProxy: boolean;
  /** Receives one line per API request / error (see accessLogLine). undefined = no access log. */
  accessLog?: (line: string) => void;
  /** 64 hex chars protecting TOTP secrets at rest; default: a key file created in the data dir (see totp.ts). */
  totpKey?: string;
  /** Administrators must have two-step sign-in enabled to use the admin console. */
  require2faAdmin?: boolean;
  rateLimits: RateLimits;
}

export function defaultConfig(over: Partial<Config> & { dataDir: string }): Config {
  return {
    dbPath: join(over.dataDir, 'fs.db'),
    maxUploadBytes: 5 * 1024 ** 3,
    allowRegistration: true,
    registrationApproval: false,
    sessionTtlMs: 30 * 24 * 3600 * 1000,
    uploadTtlMs: 24 * 3600 * 1000,
    maxOpenUploads: 100,
    versionKeepLast: 0,
    versionKeepMs: 0,
    defaultQuotaBytes: 0,
    localLogin: true,
    trustProxy: false,
    rateLimits: defaultRateLimits(),
    ...over,
  };
}

export type EventMap = {
  'user.registered': { userId: string };
  'user.approved': { userId: string };
  /** Someone's sign-in was reset (a new password, no second step, or every device signed out): things tied to the old sign-in, such as saved keys, should go. */
  'user.credentialsReset': { userId: string; reason: 'admin_reset_password' | 'admin_reset_2fa' | 'admin_signed_out' | 'self_password_reset' };
  'file.uploaded': { userId: string; nodeId: string; versionNo: number };
  'file.rolledBack': { userId: string; nodeId: string; fromVersion: number; versionNo: number };
  'node.trashed': { userId: string; nodeId: string };
  'node.restored': { userId: string; nodeId: string };
  'node.purged': { userId: string; nodeId: string };
  'share.created': { userId: string; nodeId: string; shareId: string };
};

/** Tiny typed event bus so plugins (audit log, search index...) can observe the core. */
export class Events {
  private handlers = new Map<string, Array<(payload: never) => void | Promise<void>>>();

  on<K extends keyof EventMap>(name: K, fn: (payload: EventMap[K]) => void | Promise<void>): void {
    const list = this.handlers.get(name) ?? [];
    list.push(fn as (payload: never) => void);
    this.handlers.set(name, list);
  }

  emit<K extends keyof EventMap>(name: K, payload: EventMap[K]): void {
    for (const fn of this.handlers.get(name) ?? []) {
      Promise.resolve()
        .then(() => (fn as (p: EventMap[K]) => void | Promise<void>)(payload))
        .catch((err) => console.error(`[event ${name}] handler failed`, err));
    }
  }
}

/** Sign-in methods a plugin offers; listed publicly so the login page can render them. */
export interface AuthProviderInfo {
  id: string;
  type: 'oidc' | 'ldap';
  label: string;
}

export interface Ctx {
  config: Config;
  db: Db;
  blobs: BlobStore;
  /** Serialises blob commit + DB reference vs. garbage collection (across processes when the database allows it). */
  mutex: { run<T>(fn: () => Promise<T>): Promise<T> };
  events: Events;
  limits: ReturnType<typeof createLimiters>;
  authProviders: AuthProviderInfo[];
  /** Optional capabilities plugins switch on (e.g. `office`); returned by GET /api/me so the web app can adapt. */
  features: Record<string, unknown>;
  /** Request counters since start, for the admin host-status page. */
  stats: { startedAt: number; requests: number; clientErrors: number; serverErrors: number };
  /** Outgoing mail, when the server is configured with SMTP. Without it, features that need email are off. */
  mail?: (message: { to: string; subject: string; text: string }) => Promise<void>;
  /** Supplied by the server: re-reads the mail settings (UI > private file > environment) and swaps `mail` without a restart. */
  mailControl?: MailControl;
  /** Overrides for the update code (tests, unusual installs): see `UpdateEnv` in update.ts. */
  updateEnv?: Partial<import('./update').UpdateEnv>;
}

/** Where the mail settings in force come from: saved in the admin UI, the private file, the environment, or nowhere (mail off). */
export type MailSource = 'ui' | 'file' | 'env' | 'none';
export interface MailStatus {
  source: MailSource;
  /** Why a configured source could not be used (never contains a secret). */
  error?: string;
}
export interface MailControl {
  status(): MailStatus;
  reload(): Promise<MailStatus>;
}

export async function createContext(config: Config, overrides: { blobs?: BlobStore; db?: Db } = {}): Promise<Ctx> {
  mkdirSync(config.dataDir, { recursive: true });
  const db = overrides.db ?? (await openDb(config.databaseUrl ?? config.dbPath));
  await migrate(db);
  return {
    config,
    db,
    blobs: overrides.blobs ?? new LocalBlobStore(config.dataDir),
    mutex: { run: (fn) => db.withLock('blobs', fn) },
    events: new Events(),
    limits: createLimiters(config.rateLimits),
    authProviders: [],
    features: {},
    stats: { startedAt: Date.now(), requests: 0, clientErrors: 0, serverErrors: 0 },
  };
}

/**
 * Run `fn` in a database transaction. The callback receives a copy of the context whose `db` IS the transaction, and it is
 * meant to be named `ctx` so it shadows the outer one: everything inside (including calls that pass `ctx` on) then takes
 * part in the transaction without further changes.
 */
export function inTx<T>(ctx: Ctx, fn: (ctx: Ctx) => Promise<T>): Promise<T> {
  return ctx.db.transaction((db) => fn({ ...ctx, db }));
}
