import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalBlobStore } from '../src';
import { blobStoreContract } from './blobstore.contract';

blobStoreContract('LocalBlobStore', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fs-local-'));
  return {
    store: new LocalBlobStore(dir),
    tmpDir: join(dir, 'tmp'),
    cleanup: async () => rmSync(dir, { recursive: true, force: true }),
  };
});
