import { all, migrate, one, type Db } from './db';

/** Every table, parents before children, so foreign keys hold while copying. */
export const COPY_ORDER = [
  'users',
  'recovery_codes',
  'password_resets',
  'sessions',
  'dav_passwords',
  'blobs',
  'nodes',
  'versions',
  'permissions',
  'share_links',
  'uploads',
  'groups',
  'group_members',
  'group_permissions',
  'group_groups',
  'identities',
  'admin_audit',
  'office_recovery',
] as const;

export interface CopyResult {
  tables: Array<{ table: string; rows: number }>;
  total: number;
}

type Row = Record<string, string | number | bigint | null>;

/** nodes reference themselves: insert a folder before anything inside it. */
function parentsFirst(rows: Row[]): Row[] {
  const done = new Set<unknown>();
  const out: Row[] = [];
  let pending = rows;
  while (pending.length) {
    const next: Row[] = [];
    for (const r of pending) {
      if (r.parent_id === null || done.has(r.parent_id)) {
        out.push(r);
        done.add(r.id);
      } else next.push(r);
    }
    if (next.length === pending.length) throw new Error('nodes contain a parent loop or a missing parent; cannot copy safely');
    pending = next;
  }
  return out;
}

/**
 * Copy the whole database `src` into the EMPTY database `dst` (for moving from SQLite to PostgreSQL). Both are migrated to the
 * current schema first. Everything happens in one transaction on `dst`, so a failure leaves it untouched, and the row counts
 * are checked against the source before committing.
 */
export async function copyDatabase(src: Db, dst: Db, onTable?: (table: string, rows: number) => void): Promise<CopyResult> {
  await migrate(src);
  await migrate(dst);
  const existing = (await one<{ n: number }>(dst, 'SELECT COUNT(*) AS n FROM users'))!.n;
  if (Number(existing) > 0) throw new Error('The destination database is not empty. Refusing to copy into it.');

  const result: CopyResult = { tables: [], total: 0 };
  await dst.transaction(async (tx) => {
    for (const table of COPY_ORDER) {
      let rows = await all<Row>(src, `SELECT * FROM ${table}`);
      if (table === 'nodes') rows = parentsFirst(rows);
      for (const r of rows) {
        const cols = Object.keys(r);
        await tx.query(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, cols.map((c) => r[c]!) as never);
      }
      const copied = Number((await one<{ n: number }>(tx, `SELECT COUNT(*) AS n FROM ${table}`))!.n);
      if (copied !== rows.length) throw new Error(`${table}: copied ${copied} of ${rows.length} rows`);
      result.tables.push({ table, rows: rows.length });
      result.total += rows.length;
      onTable?.(table, rows.length);
    }
  });
  return result;
}
