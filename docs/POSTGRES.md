# Using PostgreSQL instead of SQLite

**English** · [繁體中文](POSTGRES.zh-TW.md)

By default `fs` keeps its metadata (users, folders, versions, permissions…) in a SQLite file under `FS_DATA_DIR`. Set
`FS_DATABASE_URL` and it uses **PostgreSQL** instead. File *contents* are not affected: they stay in the blob store (local disk
or S3).

> **Status.** The whole test suite (200+ tests) runs unchanged against SQLite, against PostgreSQL through
> [PGlite](https://pglite.dev) (the real engine, in-process), and — verified once by the authors — against a **real
> PostgreSQL 16.15 server over TCP** (Ubuntu 24.04, `pg` driver). On that same server a real SQLite installation was copied
> over and used (old passwords, versions, share links, groups, quotas intact), 40 uploads at 20-way concurrency and 30
> simultaneous versions of one file produced exactly the right rows, and killing every database connection of the running
> server was survived without errors. That run found and fixed a real bug: **under parallel uploads the connection pool could
> run dry and deadlock** (each caller borrowed a connection just to wait for the blob advisory lock); callers now queue inside
> the process first. A regression test reproduces it. **Not covered by that run:** TLS (`sslmode=require`), a server on another
> machine, PostgreSQL versions other than 16, very large data sets, and a restore from `pg_dump`. Use the checklist at the end
> on your own setup.

## When to use it

| | SQLite (default) | PostgreSQL |
|---|---|---|
| Setup | nothing | a PostgreSQL server (≥ 13; 17 used for the reference compose file) |
| Backups | copy the file while stopped, or `sqlite3 .backup` | `pg_dump`, WAL archiving, managed-service snapshots |
| Large installs / many writers | one writer at a time, fine for small teams | better under heavy write load, replication available |
| Run the database on another machine | no | yes |

**It does not make `fs` horizontally scalable.** Run **one** `fs` process per database. Several things still live in that
process's memory or disk: rate-limit counters, short-lived download links, the OIDC/SSO login state, resumable-upload staging
(`FS_DATA_DIR/uploads`), held Office edits (`FS_DATA_DIR/recovery`). Two processes would not see each other's. (The database
itself is already safe for more than one process: writers are serialised with a PostgreSQL advisory lock, and blob commit vs.
garbage collection uses another.)

## Configure

```bash
FS_DATABASE_URL=postgres://fs:PASSWORD@db.example.com:5432/fs
```

- Use a dedicated database and user. The user needs to create tables (the schema is created and upgraded automatically at
  start-up) in its schema — owning the database is simplest.
- **TLS:** add `?sslmode=require` (or `verify-full` with `PGSSLROOTCERT=/path/ca.pem`) to the URL. Without it the password and all
  metadata travel unencrypted — only acceptable on a trusted private network or loopback.
- Credentials never appear in the logs; start-up prints only `database: PostgreSQL`, and a failure prints the reason without the
  URL.
- The pool holds up to 10 connections. `FS_DB_DEBUG=1` prints the statement behind any failed query (stderr).
- Without `FS_DATABASE_URL`, nothing changes: SQLite at `FS_DATA_DIR/fs.db`.

A reference `docker-compose.yml` is in [`docs/postgres/`](postgres/docker-compose.yml).

## Move an existing SQLite installation

1. **Stop** `fs` and make a backup (`FS_DATA_DIR` — the SQLite file *and* the blob files).
2. Create an **empty** PostgreSQL database (see above).
3. Copy:

   ```bash
   FS_DATA_DIR=./data FS_DATABASE_URL=postgres://fs:PASSWORD@host/fs npm run migrate-db -w @fs/server
   ```

   It creates the schema, copies every table in one transaction (all-or-nothing), checks the row counts, and prints them. It
   **refuses a destination that already has users**, never modifies the SQLite file, and never touches the blob files.
4. Start `fs` with `FS_DATABASE_URL` set. People stay signed in (sessions are copied), passwords, shares, groups, quotas and
   history carry over. Keep the SQLite file as a fallback until you are satisfied.

Going back is not automated: stop `fs`, unset `FS_DATABASE_URL`, and start it on the old SQLite file (changes made on PostgreSQL
since the move are not carried back).

## Backups and upgrades

- Back up **both** the database (`pg_dump -Fc fs > fs.dump`) **and** the blob store (`FS_DATA_DIR/blobs`, or the S3 bucket), taken
  at about the same time. A restored database that points at missing blobs shows files that cannot be downloaded.
- Schema upgrades run automatically at start-up inside transactions; take a dump before upgrading `fs`.

## Differences you may notice

- Sorting by name is case-insensitive in both (done with `lower()` on PostgreSQL), but locale-specific ordering of accented or
  non-Latin names can differ slightly from SQLite's.
- Email addresses are stored lower-case and matched case-insensitively on both.
- The host-status page shows the PostgreSQL database size (`pg_database_size`).

## Verify your deployment (before relying on it)

1. Start `fs`: the log says `database: PostgreSQL`; stop PostgreSQL and start `fs` again: it fails with a one-line error and a
   non-zero exit, without printing the URL.
2. **Register, upload, rename, delete, restore, purge, share, download** through the web UI; Admin → Host status shows the
   engine and a green *Database* check.
3. If you migrated: sign in with an old account, open an old file and its *Versions*, open an old share link, and confirm group
   access and quotas.
4. Kill the PostgreSQL connection while `fs` is idle (`pg_terminate_backend`) and keep using `fs`: it should recover (the pool
   replaces dead connections; the log may show one `idle PostgreSQL connection error`).
5. Upload several large files at once while browsing: no errors, and `SELECT * FROM pg_locks WHERE locktype = 'advisory'`
   shows the writer lock only briefly.
6. Restore your `pg_dump` into a scratch database and start a second `fs` against it (with a copy of the blobs) to prove the
   backup works.
7. **Run the project's own test suite against your server** — the most thorough check available, and the one the authors could
   not do. Create an empty database whose name contains `test` and run:

   ```bash
   FS_TEST_DATABASE_URL=postgres://fs:PASSWORD@host:5432/fs_test npm run test:pg:server
   ```

   It drops and recreates the `public` schema of that database before every test (so it refuses any database whose name does not
   contain "test"), and runs the files one after another. Everything should pass; if something does not, run it again with
   `FS_DB_DEBUG=1` and send the `[db] FAILED:` lines.

## For developers

- SQL is written once, in SQLite's dialect with `?` / `?1` placeholders; `toPostgres()` translates (`col COLLATE NOCASE` →
  `lower(col)`, placeholders → `$n`), and the schema DDL is translated too (`INTEGER` → `BIGINT`, case-insensitive unique email →
  an index on `lower(email)`). Write new SQL so it works unchanged on both (no `rowid`, no `IS NOT <subquery>`, cast bare
  parameters used as values, give subqueries in `FROM` an alias).
- Everything is asynchronous. Inside `inTx(ctx, async (ctx) => { … })` the callback's `ctx` **shadows** the outer one on purpose:
  anything that uses it takes part in the transaction. A helper defined *outside* the callback that closes over the outer `ctx`
  would run outside the transaction (and on SQLite waits for it forever), so pass the context in.
- `npm test` runs on SQLite; `npm run test:pg` runs the same suite on PostgreSQL (PGlite); `npm run test:pg:server` runs it on a real
  server you point it at. `npm run lint` fails on a forgotten
  `await` (the type checker cannot see those when a promise is used as a condition).
