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

/**
 * A pool with a connection LIMIT and blocking advisory locks, like a real server. (The statements that matter here are not
 * forwarded to PGlite; this stand-in is only for finding deadlocks, not for data semantics.)
 */
async function boundedPool(max: number) {
  const lite = await PGlite.create({ parsers: { [types.INT8]: (v: string) => Number(v), [types.NUMERIC]: (v: string) => Number(v) } });
  let chain: Promise<unknown> = Promise.resolve();
  const data = (text: string, values?: unknown[]) => {
    const r = chain.then(() => lite.query(text, values));
    chain = r.catch(() => {});
    return r.then((x) => ({ rows: x.rows, rowCount: x.affectedRows ?? 0 }));
  };
  let inUse = 0;
  const waiters: Array<() => void> = [];
  const held = new Map<unknown, symbol>(); // advisory key -> owner
  const keyWaiters = new Map<unknown, Array<() => void>>();
  const acquireConn = async () => {
    if (inUse >= max) await new Promise<void>((r) => waiters.push(r));
    inUse++;
  };
  const releaseConn = () => {
    inUse--;
    waiters.shift()?.();
  };
  const lockKey = async (key: unknown, owner: symbol) => {
    while (held.has(key) && held.get(key) !== owner) await new Promise<void>((r) => keyWaiters.set(key, [...(keyWaiters.get(key) ?? []), r]));
    held.set(key, owner);
  };
  const unlockKey = (key: unknown, owner: symbol) => {
    if (held.get(key) === owner) {
      held.delete(key);
      for (const w of keyWaiters.get(key)?.splice(0) ?? []) w();
    }
  };
  const mk = () => {
    const owner = Symbol('conn');
    const txKeys: unknown[] = [];
    return {
      owner,
      async query(text: string, values?: unknown[]) {
        if (/pg_advisory_xact_lock/.test(text)) { await lockKey(values![0], owner); txKeys.push(values![0]); return { rows: [], rowCount: 0 }; }
        if (/pg_advisory_unlock/.test(text)) { unlockKey(values![0], owner); return { rows: [], rowCount: 0 }; }
        if (/pg_advisory_lock/.test(text)) { await lockKey(values![0], owner); return { rows: [], rowCount: 0 }; }
        if (/^\s*(COMMIT|ROLLBACK)/i.test(text)) { for (const k of txKeys.splice(0)) unlockKey(k, owner); return { rows: [], rowCount: 0 }; }
        if (/^\s*BEGIN/i.test(text)) return { rows: [], rowCount: 0 };
        return data(text, values);
      },
    };
  };
  const pool: PgPool = {
    query: async (text, values) => {
      await acquireConn(); // like pg: a pool-level query borrows a connection
      try {
        return await mk().query(text, values);
      } finally {
        releaseConn();
      }
    },
    connect: async () => {
      await acquireConn();
      const c = mk();
      return { query: c.query, release: releaseConn };
    },
    end: () => lite.close(),
  };
  return { pool, inUse: () => inUse };
}

describe('PostgresDb with a limited pool (regression: pool starvation)', () => {
  it('many concurrent callers that hold a lock and then need more connections do not deadlock', async () => {
    const { pool, inUse } = await boundedPool(3);
    const db = postgresFromPool(pool);
    await db.exec('CREATE TABLE t (n BIGINT)');
    // the shape of an upload: hold the "blobs" lock, read through the pool, then open a transaction
    const task = (i: number) =>
      db.withLock('blobs', async () => {
        await one(db, 'SELECT COUNT(*) AS c FROM t');
        await db.transaction(async (tx) => void (await run(tx, 'INSERT INTO t(n) VALUES (?)', i)));
      });
    await Promise.all(Array.from({ length: 25 }, (_, i) => task(i)));
    expect((await one<{ c: number }>(db, 'SELECT COUNT(*) AS c FROM t'))!.c).toBe(25);
    expect(inUse()).toBe(0);
  }, 10_000);

  it('many concurrent transactions plus plain reads finish, and never use more connections than the pool has', async () => {
    const { pool, inUse } = await boundedPool(2);
    const db = postgresFromPool(pool);
    await db.exec('CREATE TABLE t (n BIGINT)');
    let peak = 0;
    const work = Array.from({ length: 30 }, (_, i) =>
      i % 3 === 0
        ? one(db, 'SELECT COUNT(*) AS c FROM t').then(() => void (peak = Math.max(peak, inUse())))
        : db.transaction(async (tx) => {
            peak = Math.max(peak, inUse());
            await run(tx, 'INSERT INTO t(n) VALUES (?)', i);
          }),
    );
    await Promise.all(work);
    expect((await one<{ c: number }>(db, 'SELECT COUNT(*) AS c FROM t'))!.c).toBe(20);
    expect(peak).toBeLessThanOrEqual(2);
  }, 10_000);
});
