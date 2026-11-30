import { PGlite, types } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';
import { all, migrate, one, postgresFromPool, run, type PgPool } from '../src';

/**
 * The production PostgreSQL path (a connection pool: BEGIN/COMMIT on a checked-out connection, the single-writer advisory
 * lock, named locks) is a different piece of code from the in-process PGlite adapter. With no server available, drive it
 * through a pg-shaped pool backed by PGlite and record what it sends.
 */
async function fakePool() {
  const lite = await PGlite.create({ parsers: { [types.INT8]: (v: string) => Number(v), [types.NUMERIC]: (v: string) => Number(v) } });
  const log: string[] = [];
  let open = 0;
  let connects = 0;
  const q = async (text: string, values?: unknown[]) => {
    log.push(text.replace(/\s+/g, ' ').trim() + (values?.length && /advisory/.test(text) ? ` [${values}]` : ''));
    // like pg: without parameters the "simple query" protocol runs a whole script; with parameters it is one statement
    if (!values?.length && /;\s*\S/.test(text)) {
      await lite.exec(text);
      return { rows: [], rowCount: 0 };
    }
    const r = await lite.query(text, values);
    return { rows: r.rows, rowCount: r.affectedRows ?? 0 };
  };
  const pool: PgPool = {
    query: q,
    connect: async () => {
      open++;
      connects++;
      return { query: q, release: () => void open-- };
    },
    end: () => lite.close(),
  };
  return { pool, log, lite, stats: () => ({ open, connects }) };
}

describe('PostgresDb over a connection pool', () => {
  it('migrates, translates placeholders and returns numbers for COUNT/SUM/BIGINT', async () => {
    const { pool } = await fakePool();
    const db = postgresFromPool(pool);
    await migrate(db);
    await run(db, 'INSERT INTO users(id,email,name,password_hash,is_admin,created_at) VALUES (?,?,?,?,?,?)', 'u1', 'a@b.co', 'A', 'x', 0, 1796051549263);
    const row = (await one<{ n: number; t: number }>(db, 'SELECT COUNT(*) AS n, MAX(created_at) AS t FROM users WHERE id = ?1 OR email = ?2', 'u1', 'a@b.co'))!;
    expect(row).toEqual({ n: 1, t: 1796051549263 }); // numbers, not strings, and 64-bit values intact
    expect((await all<{ email: string }>(db, 'SELECT email FROM users ORDER BY email COLLATE NOCASE')).map((r) => r.email)).toEqual(['a@b.co']);
    expect((await one<{ n: number }>(db, 'SELECT COALESCE(SUM(created_at),0) AS n FROM users'))!.n).toBe(1796051549263);
  });

  it('takes the single-writer advisory lock in every transaction and commits or rolls back', async () => {
    const { pool, log, stats } = await fakePool();
    const db = postgresFromPool(pool);
    await migrate(db);
    log.length = 0;
    await db.transaction(async (tx) => {
      await run(tx, 'INSERT INTO blobs(hash,size,created_at) VALUES (?,?,?)', 'h1', 5, 1);
    });
    expect(log).toEqual(['BEGIN', 'SELECT pg_advisory_xact_lock($1) [7243001]', 'INSERT INTO blobs(hash,size,created_at) VALUES ($1,$2,$3)', 'COMMIT']);
    expect((await one<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM blobs'))!.n).toBe(1);

    await expect(
      db.transaction(async (tx) => {
        await run(tx, 'INSERT INTO blobs(hash,size,created_at) VALUES (?,?,?)', 'h2', 5, 1);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(log.at(-1)).toBe('ROLLBACK');
    expect((await one<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM blobs'))!.n).toBe(1); // h2 is gone
    expect(stats().open).toBe(0); // every connection was handed back, on success and on failure
  });

  it('nested transaction() joins the outer one instead of starting another', async () => {
    const { pool, log } = await fakePool();
    const db = postgresFromPool(pool);
    await migrate(db);
    log.length = 0;
    await db.transaction((tx) => tx.transaction(async (inner) => void (await run(inner, 'INSERT INTO blobs(hash,size,created_at) VALUES (?,?,?)', 'h', 1, 1))));
    expect(log.filter((l) => l === 'BEGIN')).toHaveLength(1);
  });

  it('withLock holds a named advisory lock around the callback and always releases it', async () => {
    const { pool, log, stats } = await fakePool();
    const db = postgresFromPool(pool);
    log.length = 0;
    expect(await db.withLock('blobs', async () => 42)).toBe(42);
    expect(log).toHaveLength(2);
    expect(log[0]).toMatch(/^SELECT pg_advisory_lock\(\$1\) \[\d+\]$/);
    expect(log[1]).toMatch(/^SELECT pg_advisory_unlock\(\$1\) \[\d+\]$/);
    expect(log[0]!.match(/\[(\d+)\]/)![1]).toBe(log[1]!.match(/\[(\d+)\]/)![1]); // same key both times
    await expect(db.withLock('blobs', async () => Promise.reject(new Error('inside')))).rejects.toThrow('inside');
    expect(log.at(-1)).toMatch(/pg_advisory_unlock/); // released even though the callback failed
    expect(stats().open).toBe(0);
    log.length = 0;
    await db.withLock('other', async () => {});
    expect(log[0]!.match(/\[(\d+)\]/)![1]).not.toBe(String(7_243_001)); // not the writer-lock key
  });
});
