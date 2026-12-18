import { DatabaseSync } from 'node:sqlite';
import { Mutex } from './mutex';

export type Param = string | number | bigint | null;

export interface QueryResult<T> {
  rows: T[];
  /** Rows changed by INSERT / UPDATE / DELETE (0 for SELECT). */
  changes: number;
}

/**
 * The only way the rest of the code touches the database. SQL is written once, in SQLite's dialect with `?` / `?1`
 * placeholders; the PostgreSQL implementation translates it (see `toPostgres`). Everything is asynchronous.
 */
export interface Db {
  readonly dialect: 'sqlite' | 'postgres';
  query<T = Record<string, unknown>>(sql: string, params?: Param[]): Promise<QueryResult<T>>;
  /** Run several statements without parameters (DDL scripts). */
  exec(sql: string): Promise<void>;
  /**
   * Run `fn` in a transaction. `tx` is a Db whose statements all belong to it, so use `tx` (or the shadowed `ctx` of
   * `inTx`) inside the callback, never the outer handle. Writers are serialised across connections AND processes.
   */
  transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
  /** Mutual exclusion by name, across processes where the database allows it (blob commit vs. garbage collection). */
  withLock<T>(name: string, fn: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
/** Older name kept for the public exports. */
export type DB = Db;

export async function one<T>(db: Db, sql: string, ...p: Param[]): Promise<T | undefined> {
  return (await db.query<T>(sql, p)).rows[0];
}
export async function all<T>(db: Db, sql: string, ...p: Param[]): Promise<T[]> {
  return (await db.query<T>(sql, p)).rows;
}
export async function run(db: Db, sql: string, ...p: Param[]): Promise<{ changes: number }> {
  return { changes: (await db.query(sql, p)).changes };
}

// ---------------------------------------------------------------- dialect translation

/**
 * SQLite dialect -> PostgreSQL. Only what this code base actually uses:
 *  - `col COLLATE NOCASE`  ->  lower(col)  (ORDER BY and expression indexes)
 *  - `?1 ?2` / `?` placeholders -> `$1 $2` (one style per statement)
 */
export function toPostgres(sql: string): string {
  let out = sql.replace(/(\b[\w.]+)\s+COLLATE\s+NOCASE\b/gi, 'lower($1)');
  if (/\?\d/.test(out)) out = out.replace(/\?(\d+)/g, '$$$1');
  else {
    let i = 0;
    out = out.replace(/\?/g, () => `$${++i}`);
  }
  return out;
}

/** Schema DDL written for SQLite -> PostgreSQL. */
export function toPostgresDdl(sql: string): string {
  return toPostgres(
    sql
      .replace(/\bINTEGER\b/g, 'BIGINT') // SQLite integers are 64-bit; PostgreSQL's INTEGER is 32-bit
      // users.email was UNIQUE COLLATE NOCASE; PostgreSQL gets a unique index on lower(email) instead
      .replace(/email TEXT NOT NULL UNIQUE COLLATE NOCASE,/, 'email TEXT NOT NULL,'),
  );
}

/** Extra statements PostgreSQL needs after migration N (1-based). */
const PG_EXTRA: Record<number, string> = { 1: 'CREATE UNIQUE INDEX users_email_lower ON users (lower(email));' };

export function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null;
  return !!e && (e.code === '23505' || /UNIQUE constraint failed/.test(e.message ?? ''));
}

// ---------------------------------------------------------------- SQLite

const returnsRows = (sql: string) => /^\s*(SELECT|WITH|PRAGMA|VALUES)\b/i.test(sql) || /\bRETURNING\b/i.test(sql);

class SqliteDb implements Db {
  readonly dialect = 'sqlite' as const;
  /** One connection: a transaction must keep every other statement out until it ends. */
  private readonly gate = new Mutex();
  private readonly locks = new Map<string, Mutex>();
  constructor(private readonly raw: DatabaseSync) {}

  private exec1<T>(sql: string, params: Param[]): QueryResult<T> {
    const stmt = this.raw.prepare(sql);
    if (returnsRows(sql)) return { rows: stmt.all(...params) as T[], changes: 0 };
    return { rows: [], changes: Number(stmt.run(...params).changes) };
  }

  query<T>(sql: string, params: Param[] = []): Promise<QueryResult<T>> {
    return this.gate.run(async () => this.exec1<T>(sql, params));
  }
  exec(sql: string): Promise<void> {
    return this.gate.run(async () => this.raw.exec(sql));
  }
  transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
    return this.gate.run(async () => {
      this.raw.exec('BEGIN IMMEDIATE');
      const tx: Db = {
        dialect: 'sqlite',
        query: async (sql, params = []) => this.exec1(sql, params),
        exec: async (sql) => this.raw.exec(sql),
        transaction: (f) => f(tx), // already inside one: join it
        withLock: (_n, f) => f(),
        close: async () => {},
      };
      try {
        const result = await fn(tx);
        this.raw.exec('COMMIT');
        return result;
      } catch (err) {
        this.raw.exec('ROLLBACK');
        throw err;
      }
    });
  }
  withLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
    let m = this.locks.get(name);
    if (!m) this.locks.set(name, (m = new Mutex()));
    return m.run(fn);
  }
  async close(): Promise<void> {
    this.raw.close();
  }
}

// ---------------------------------------------------------------- PostgreSQL (pg Pool, or PGlite for tests)

/** What we need from `pg.Pool` / `pg.PoolClient` (and from a PGlite wrapper), so both can be used. */
export interface PgConn {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[]; rowCount: number | null }>;
}
export interface PgPool extends PgConn {
  connect(): Promise<PgConn & { release(): void }>;
  end(): Promise<void>;
}

/** `FS_DB_DEBUG=1`: print the statement behind a failed PostgreSQL query. */
function debugFailure(sql: string, params: Param[], err: unknown): void {
  if (process.env.FS_DB_DEBUG) console.error('[db] FAILED:', sql.replace(/\s+/g, ' ').trim(), JSON.stringify(params), '\n[db]  ->', (err as Error).message);
}

/** Fixed keys for the advisory locks: the single-writer lock, and one per named critical section. */
const WRITER_LOCK = 7_243_001;
const lockKey = (name: string) => {
  let h = 5381;
  for (const ch of name) h = ((h * 33) ^ ch.charCodeAt(0)) >>> 0;
  return 7_243_100 + (h % 100_000);
};

class PostgresDb implements Db {
  readonly dialect = 'postgres' as const;
  /**
   * Wait in line IN THIS PROCESS before borrowing a connection to wait for a database lock. Otherwise N callers each borrow a
   * connection and block on the lock, the pool runs dry, and the one holding the lock can never borrow the connection it needs
   * to finish (a deadlock seen under 20 parallel uploads). Now at most one connection per process waits on each lock.
   */
  private readonly writers = new Mutex();
  private readonly named = new Map<string, Mutex>();
  constructor(private readonly pool: PgPool) {}

  private static async q<T>(c: PgConn, sql: string, params: Param[]): Promise<QueryResult<T>> {
    try {
      const r = await c.query(toPostgres(sql), params as unknown[]);
      return { rows: r.rows as T[], changes: r.rowCount ?? 0 };
    } catch (err) {
      debugFailure(sql, params, err);
      throw err;
    }
  }
  private handle(c: PgConn): Db {
    const tx: Db = {
      dialect: 'postgres',
      query: (sql, params = []) => PostgresDb.q(c, sql, params),
      exec: async (sql) => void (await c.query(sql)),
      transaction: (f) => f(tx),
      withLock: (_n, f) => f(),
      close: async () => {},
    };
    return tx;
  }
  query<T>(sql: string, params: Param[] = []): Promise<QueryResult<T>> {
    return PostgresDb.q<T>(this.pool, sql, params);
  }
  async exec(sql: string): Promise<void> {
    await this.pool.query(sql);
  }
  transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
    return this.writers.run(() => this.runTransaction(fn));
  }
  private async runTransaction<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      // Same guarantee SQLite's BEGIN IMMEDIATE gives: one writer at a time, even across several app processes.
      await c.query('SELECT pg_advisory_xact_lock($1)', [WRITER_LOCK]);
      const result = await fn(this.handle(c));
      await c.query('COMMIT');
      return result;
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      c.release();
    }
  }
  withLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
    let queue = this.named.get(name);
    if (!queue) this.named.set(name, (queue = new Mutex()));
    return queue.run(() => this.runLocked(name, fn));
  }
  private async runLocked<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    const key = lockKey(name);
    try {
      await c.query('SELECT pg_advisory_lock($1)', [key]);
      return await fn();
    } finally {
      await c.query('SELECT pg_advisory_unlock($1)', [key]).catch(() => {});
      c.release();
    }
  }
  async close(): Promise<void> {
    await this.pool.end();
  }
}

/** Wrap any pg-compatible pool (the real one, or a stand-in in tests). */
export function postgresFromPool(pool: PgPool): Db {
  return new PostgresDb(pool);
}

/** Open a PostgreSQL database by URL (`postgres://user:pass@host/db`). */
async function openPostgres(url: string): Promise<Db> {
  const pg = (await import('pg')).default;
  // BIGINT and NUMERIC (COUNT, SUM, our millisecond timestamps) arrive as strings by default; every value here fits a double.
  pg.types.setTypeParser(20, (v: string) => Number(v));
  pg.types.setTypeParser(1700, (v: string) => Number(v));
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  // An idle connection dropped by the server must not crash the process; the pool replaces it.
  pool.on('error', (err: Error) => console.error('[db] idle PostgreSQL connection error:', err.message));
  return new PostgresDb(pool as unknown as PgPool);
}

/**
 * An in-process PostgreSQL (PGlite, real Postgres compiled to WebAssembly): used by the tests so the Postgres code path
 * runs without a server. `dataDir` undefined = in memory.
 */
export async function openPglite(dataDir?: string): Promise<Db> {
  const { PGlite, types } = await import('@electric-sql/pglite');
  const lite = await PGlite.create({
    dataDir,
    parsers: { [types.INT8]: (v: string) => Number(v), [types.NUMERIC]: (v: string) => Number(v) },
  });
  const gate = new Mutex(); // PGlite has a single connection
  const locks = new Map<string, Mutex>();
  const q = async <T>(sql: string, params: Param[]): Promise<QueryResult<T>> => {
    try {
      const r = await lite.query(toPostgres(sql), params as unknown[]);
      return { rows: r.rows as T[], changes: r.affectedRows ?? 0 };
    } catch (err) {
      debugFailure(sql, params, err);
      throw err;
    }
  };
  const db: Db = {
    dialect: 'postgres',
    query: (sql, params = []) => gate.run(() => q(sql, params)),
    exec: (sql) => gate.run(async () => void (await lite.exec(sql))),
    transaction: (fn) =>
      gate.run(async () => {
        await lite.exec('BEGIN');
        const tx: Db = {
          dialect: 'postgres',
          query: (sql, params = []) => q(sql, params),
          exec: async (sql) => void (await lite.exec(sql)),
          transaction: (f) => f(tx),
          withLock: (_n, f) => f(),
          close: async () => {},
        };
        try {
          const result = await fn(tx);
          await lite.exec('COMMIT');
          return result;
        } catch (err) {
          await lite.exec('ROLLBACK').catch(() => {});
          throw err;
        }
      }),
    withLock: (name, fn) => {
      let m = locks.get(name);
      if (!m) locks.set(name, (m = new Mutex()));
      return m.run(fn);
    },
    close: () => lite.close(),
  };
  return db;
}

// ---------------------------------------------------------------- migrations

const MIGRATIONS: string[] = [
  /* 1 */ `
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    is_admin INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE blobs (
    hash TEXT PRIMARY KEY,
    size INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    orphaned_at INTEGER
  );
  CREATE TABLE nodes (
    id TEXT PRIMARY KEY,
    parent_id TEXT REFERENCES nodes(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('file','folder')),
    owner_id TEXT NOT NULL REFERENCES users(id),
    current_version_id TEXT,
    deleted_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX nodes_unique_name ON nodes(parent_id, name)
    WHERE deleted_at IS NULL AND parent_id IS NOT NULL;
  CREATE INDEX nodes_parent ON nodes(parent_id);
  CREATE INDEX nodes_owner_deleted ON nodes(owner_id, deleted_at);
  CREATE TABLE versions (
    id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    version_no INTEGER NOT NULL,
    blob_hash TEXT NOT NULL REFERENCES blobs(hash),
    size INTEGER NOT NULL,
    mime TEXT NOT NULL,
    created_by TEXT NOT NULL REFERENCES users(id),
    created_at INTEGER NOT NULL,
    comment TEXT,
    restored_from INTEGER,
    UNIQUE (node_id, version_no)
  );
  CREATE INDEX versions_blob ON versions(blob_hash);
  CREATE TABLE permissions (
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('viewer','editor')),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (node_id, user_id)
  );
  CREATE INDEX permissions_user ON permissions(user_id);
  CREATE TABLE share_links (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    password_hash TEXT,
    expires_at INTEGER,
    created_by TEXT NOT NULL REFERENCES users(id),
    created_at INTEGER NOT NULL,
    revoked_at INTEGER
  );
  `,
  /* 2: resumable uploads (tus) */ `
  CREATE TABLE uploads (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    parent_id TEXT NOT NULL,
    name TEXT NOT NULL,
    mime TEXT NOT NULL,
    comment TEXT,
    length INTEGER NOT NULL,
    received INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL CHECK (status IN ('uploading','processing','done','error')),
    result_node_id TEXT,
    error_code TEXT,
    error_message TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX uploads_user ON uploads(user_id, status);
  CREATE INDEX uploads_expires ON uploads(expires_at);
  `,
  /* 3: per-user storage quota (NULL = instance default) */ `
  ALTER TABLE users ADD COLUMN quota_bytes INTEGER;
  `,
  /* 4: groups (members get the access granted to the group) */ `
  CREATE TABLE groups (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    owner_id TEXT NOT NULL REFERENCES users(id),
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX groups_owner_name ON groups(owner_id, name COLLATE NOCASE);
  CREATE TABLE group_members (
    group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (group_id, user_id)
  );
  CREATE INDEX group_members_user ON group_members(user_id);
  CREATE TABLE group_permissions (
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('viewer','editor')),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (node_id, group_id)
  );
  CREATE INDEX group_permissions_group ON group_permissions(group_id);
  `,
  /* 5: external identities (LDAP / OIDC). Users are matched by (provider, subject), never by email alone. */ `
  CREATE TABLE identities (
    provider TEXT NOT NULL,
    subject TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    last_login_at INTEGER NOT NULL,
    PRIMARY KEY (provider, subject)
  );
  CREATE INDEX identities_user ON identities(user_id);
  `,
  /* 6: account disabling + admin audit log */ `
  ALTER TABLE users ADD COLUMN disabled_at INTEGER;
  CREATE TABLE admin_audit (
    id TEXT PRIMARY KEY,
    at INTEGER NOT NULL,
    actor_id TEXT,
    actor_email TEXT NOT NULL,
    target_id TEXT,
    target_email TEXT,
    action TEXT NOT NULL,
    detail TEXT
  );
  CREATE INDEX admin_audit_at ON admin_audit(at);
  `,
  /* 7: edits Document Server delivered that could not be stored as a version yet (kept for recovery) */ `
  CREATE TABLE office_recovery (
    id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL,
    node_name TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    base_version INTEGER NOT NULL,
    reason TEXT NOT NULL,
    size INTEGER NOT NULL,
    mime TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX office_recovery_user ON office_recovery(user_id);
  CREATE INDEX office_recovery_owner ON office_recovery(owner_id);
  `,
  /* 8: nested groups and group quota tiers */ `
  CREATE TABLE group_groups (
    parent_group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    child_group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (parent_group_id, child_group_id),
    CHECK (parent_group_id <> child_group_id)
  );
  CREATE INDEX group_groups_child ON group_groups(child_group_id);
  ALTER TABLE groups ADD COLUMN quota_bytes INTEGER;
  `,
  /* 9: a portable tie-breaker for audit entries made in the same millisecond (was SQLite's rowid) */ `
  ALTER TABLE admin_audit ADD COLUMN ord INTEGER;
  `,
  /* 10: two-step sign-in (TOTP) and single-use recovery codes (stored as hashes) */ `
  ALTER TABLE users ADD COLUMN totp_secret TEXT;
  ALTER TABLE users ADD COLUMN totp_enabled INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE users ADD COLUMN totp_last_step INTEGER;
  CREATE TABLE recovery_codes (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL,
    used_at INTEGER,
    PRIMARY KEY (user_id, code_hash)
  );
  `,
  /* 11: sign-up approval. pending = waiting for an administrator; approved = may sign in but must bind TOTP first; active = normal */ `
  ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active';
  `,
  /* 12: password-reset links (only the hash of the token is stored; a link works once and expires) */ `
  CREATE TABLE password_resets (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX password_resets_user ON password_resets(user_id);
  `,
  /* 13: instance settings an administrator edits in the web UI (key -> JSON text; secrets inside are encrypted by the writer) */ `
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  `,
  /* 14: an optional sign-in ID (username), unique ignoring case; an account can sign in with it or with its email */ `
  ALTER TABLE users ADD COLUMN username TEXT;
  CREATE UNIQUE INDEX users_username_lower ON users (lower(username));
  `,
  /* 15: two-way sync between a folder and a cloud drive (Google Drive, Microsoft 365). Tokens are encrypted by the writer. */ `
  CREATE TABLE sync_pairs (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider TEXT NOT NULL,
    local_node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    remote_root TEXT NOT NULL,
    credentials TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    last_run_at INTEGER,
    last_error TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX sync_pairs_user ON sync_pairs(user_id);
  CREATE TABLE sync_items (
    pair_id TEXT NOT NULL REFERENCES sync_pairs(id) ON DELETE CASCADE,
    local_id TEXT NOT NULL,
    remote_id TEXT NOT NULL,
    type TEXT NOT NULL,
    local_hash TEXT,
    remote_rev TEXT,
    PRIMARY KEY (pair_id, local_id)
  );
  `,
  /* 16: cloud sync per connection: direction, schedule, exclude rules, alerts; and a history of runs */ `
  ALTER TABLE sync_pairs ADD COLUMN direction TEXT NOT NULL DEFAULT 'both';
  ALTER TABLE sync_pairs ADD COLUMN interval_min INTEGER;
  ALTER TABLE sync_pairs ADD COLUMN exclude TEXT;
  ALTER TABLE sync_pairs ADD COLUMN notify INTEGER NOT NULL DEFAULT 1;
  CREATE TABLE sync_runs (
    id TEXT PRIMARY KEY,
    pair_id TEXT NOT NULL REFERENCES sync_pairs(id) ON DELETE CASCADE,
    cause TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    finished_at INTEGER NOT NULL,
    uploaded INTEGER NOT NULL DEFAULT 0,
    downloaded INTEGER NOT NULL DEFAULT 0,
    conflicts INTEGER NOT NULL DEFAULT 0,
    trashed_remote INTEGER NOT NULL DEFAULT 0,
    trashed_local INTEGER NOT NULL DEFAULT 0,
    deletions_held INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    errors TEXT
  );
  CREATE INDEX sync_runs_pair ON sync_runs(pair_id, started_at);
  `,
  /* 17: WebDAV mounting: per-person passwords used only by WebDAV clients (only their hash is kept) */ `
  CREATE TABLE dav_passwords (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    label TEXT NOT NULL,
    secret_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  );
  CREATE INDEX dav_passwords_user ON dav_passwords(user_id);
  `,
  /* 18: an account created by an administrator must choose its own password (and bind an authenticator app) at first sign-in */ `
  ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0;
  `,
];


/** Apply any schema migrations this database has not seen yet. */
export async function migrate(db: Db): Promise<void> {
  if (db.dialect === 'sqlite') {
    const current = Number((await one<{ user_version: number }>(db, 'PRAGMA user_version'))!.user_version);
    for (let v = current; v < MIGRATIONS.length; v++) {
      await db.transaction(async (tx) => {
        await tx.exec(MIGRATIONS[v]!);
        await tx.exec(`PRAGMA user_version = ${v + 1}`);
      });
    }
    return;
  }
  await db.exec('CREATE TABLE IF NOT EXISTS schema_version (version BIGINT NOT NULL)');
  const row = await one<{ v: number }>(db, 'SELECT COALESCE(MAX(version), 0) AS v FROM schema_version');
  for (let v = Number(row?.v ?? 0); v < MIGRATIONS.length; v++) {
    await db.transaction(async (tx) => {
      await tx.exec(toPostgresDdl(MIGRATIONS[v]!) + (PG_EXTRA[v + 1] ?? ''));
      await tx.query('INSERT INTO schema_version(version) VALUES (?)', [v + 1]);
    });
  }
}

/**
 * Open the database named by `target`: a `postgres://` URL, or otherwise a SQLite file path.
 * Does not migrate: call `migrate(db)`.
 */
export async function openDb(target: string): Promise<Db> {
  if (/^postgres(ql)?:\/\//i.test(target)) return openPostgres(target);
  const raw = new DatabaseSync(target);
  raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  return new SqliteDb(raw);
}
