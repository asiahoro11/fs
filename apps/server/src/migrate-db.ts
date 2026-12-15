// Move an existing SQLite installation into PostgreSQL:
//   FS_DATA_DIR=./data FS_DATABASE_URL=postgres://user:pass@host/db npm run migrate-db -w @fs/server
// Stop the server first. The PostgreSQL database must be empty. The SQLite file is only read, never changed or deleted.
import { copyDatabase, defaultConfig, openDb } from '@fs/core';

const url = process.env.FS_DATABASE_URL;
if (!url || !/^postgres(ql)?:\/\//i.test(url)) {
  console.error('Set FS_DATABASE_URL to the PostgreSQL database to copy INTO (postgres://user:password@host/dbname).');
  process.exit(2);
}
const config = defaultConfig({ dataDir: process.env.FS_DATA_DIR ?? './data' });
console.log(`copying ${config.dbPath} (SQLite) -> PostgreSQL`);
const src = await openDb(config.dbPath);
const dst = await openDb(url);
try {
  const result = await copyDatabase(src, dst, (table, rows) => console.log(`  ${table.padEnd(18)} ${rows}`));
  console.log(`done: ${result.total} rows. Start the server with FS_DATABASE_URL set. Blob files are not touched.`);
} catch (err) {
  console.error('FAILED, nothing was written to PostgreSQL:', (err as Error).message);
  process.exitCode = 1;
} finally {
  await src.close();
  await dst.close();
}
