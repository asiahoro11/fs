import { createContext, defaultConfig, openDb, openPglite, type BlobStore, type Config, type Ctx, type Db } from '../src';

/**
 * Which database the suite runs on:
 *  - default                       SQLite
 *  - FS_TEST_DB=pglite             PostgreSQL, in-process (PGlite)         npm run test:pg
 *  - FS_TEST_DB=postgres           a REAL PostgreSQL server                npm run test:pg:server
 *      FS_TEST_DATABASE_URL=postgres://user:pass@host/fs_test   — the suite WIPES the schema `public` of that database before
 *      every test, so it only accepts a database whose name contains "test".
 */
export const backend: 'sqlite' | 'pglite' | 'postgres' = process.env.FS_TEST_DB === 'pglite' ? 'pglite' : process.env.FS_TEST_DB === 'postgres' ? 'postgres' : 'sqlite';

let shared: Db | undefined;

async function connectShared(): Promise<Db> {
  if (shared) return shared;
  if (backend === 'pglite') return (shared = await openPglite());
  const url = process.env.FS_TEST_DATABASE_URL;
  if (!url) throw new Error('FS_TEST_DB=postgres needs FS_TEST_DATABASE_URL=postgres://user:pass@host/fs_test');
  const name = decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
  if (!/test/i.test(name)) {
    throw new Error(`Refusing to run: the test suite wipes the database it connects to, and "${name}" does not look like a test database (its name must contain "test").`);
  }
  return (shared = await openDb(url));
}

/** One connection per test file (starting it is slow); every test gets the database wiped to an empty schema. */
async function freshShared(): Promise<Db> {
  const db = await connectShared();
  await db.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  // same object, but closing it is a no-op: the next test reuses the connection
  return Object.create(db, { close: { value: async () => {} } }) as Db;
}

/** A context on a fresh database of the backend under test. */
export async function testContext(over: Partial<Config> & { dataDir: string }, extra: { blobs?: BlobStore } = {}): Promise<Ctx> {
  return createContext(defaultConfig(over), { ...extra, db: backend === 'sqlite' ? undefined : await freshShared() });
}
