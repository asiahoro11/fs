import { DatabaseSync } from 'node:sqlite';

export type DB = DatabaseSync;
type Param = string | number | bigint | null;

export function one<T>(db: DB, sql: string, ...p: Param[]): T | undefined {
  return db.prepare(sql).get(...p) as T | undefined;
}
export function all<T>(db: DB, sql: string, ...p: Param[]): T[] {
  return db.prepare(sql).all(...p) as T[];
}
export function run(db: DB, sql: string, ...p: Param[]) {
  return db.prepare(sql).run(...p);
}

/** Run `fn` inside a single immediate transaction (no nesting). */
export function tx<T>(db: DB, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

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
];

export function openDb(path: string): DB {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const current = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[v]!);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  return db;
}

export function isUniqueViolation(err: unknown): boolean {
  return err instanceof Error && /UNIQUE constraint failed/.test(err.message);
}
