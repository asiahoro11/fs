/**
 * One-off: copy every blob referenced by the database from local disk to S3.
 *
 *   1. Stop the server.
 *   2. FS_S3_BUCKET=... [FS_S3_ENDPOINT=...] npm run migrate-blobs -w @fs/server
 *   3. Start the server with FS_STORAGE=s3.
 *
 * Safe to re-run (objects that already exist are skipped). Local files are NOT deleted.
 */
import { all, defaultConfig, LocalBlobStore, migrate, openDb } from '@fs/core';
import { s3BlobStoreFromEnv } from '@fs/storage-s3';

const config = defaultConfig({ dataDir: process.env.FS_DATA_DIR ?? './data' });
const db = await openDb(process.env.FS_DATABASE_URL ?? config.dbPath);
await migrate(db);
const local = new LocalBlobStore(config.dataDir);
const s3 = s3BlobStoreFromEnv(process.env, config.dataDir);

const rows = await all<{ hash: string; size: number }>(db, 'SELECT hash, size FROM blobs ORDER BY created_at');
let copied = 0;
let skipped = 0;
const failed: string[] = [];

for (const [i, { hash }] of rows.entries()) {
  try {
    if (await s3.exists(hash)) {
      skipped++;
    } else if (!(await local.exists(hash))) {
      failed.push(`${hash} (missing locally)`);
    } else {
      const staged = await s3.stage(local.open(hash), { maxBytes: Number.MAX_SAFE_INTEGER });
      if (staged.hash !== hash) {
        await staged.abort();
        failed.push(`${hash} (local file is corrupt: hashes to ${staged.hash})`);
        continue;
      }
      await staged.prepare?.();
      await staged.commit();
      copied++;
    }
  } catch (err) {
    failed.push(`${hash} (${err instanceof Error ? err.message : err})`);
  }
  if ((i + 1) % 50 === 0 || i === rows.length - 1) console.log(`${i + 1}/${rows.length} processed`);
}

console.log(`done: ${copied} copied, ${skipped} already in S3, ${failed.length} failed`);
for (const f of failed) console.error(`  FAILED ${f}`);
process.exit(failed.length ? 1 : 0);
