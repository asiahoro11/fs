import { testContext } from '../../core/test/testdb';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp, files } from '@fs/core';
import { blobStoreContract } from '../../core/test/blobstore.contract';
import { createS3Client, S3BlobStore, s3BlobStoreFromEnv } from '../src';
import { startFakeS3, type FakeS3 } from './fake-s3';

process.env.AWS_ACCESS_KEY_ID ??= 'test';
process.env.AWS_SECRET_ACCESS_KEY ??= 'test';

let fake: FakeS3;
beforeAll(async () => {
  fake = await startFakeS3();
});
afterAll(async () => {
  await fake.close();
});

const makeStore = (tmpDir: string, prefix = '') =>
  new S3BlobStore({
    bucket: fake.bucket,
    client: createS3Client({ endpoint: fake.endpoint, forcePathStyle: true }),
    prefix,
    tmpDir,
    partSizeBytes: 5 * 1024 * 1024, // S3 minimum, so a 12 MB file really goes multipart
  });

// The same behaviour tests as the local store, against the real AWS SDK client + in-process S3.
blobStoreContract('S3BlobStore (fake S3)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fs-s3-'));
  return { store: makeStore(join(dir, 'tmp')), tmpDir: join(dir, 'tmp'), cleanup: async () => rmSync(dir, { recursive: true, force: true }) };
});

// Opt-in: run the identical contract against a real bucket / MinIO.
//   FS_TEST_S3_BUCKET=... [FS_TEST_S3_ENDPOINT=http://localhost:9000 FS_TEST_S3_REGION=...] + AWS credentials
blobStoreContract(
  'S3BlobStore (real endpoint)',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fs-s3real-'));
    const store = s3BlobStoreFromEnv(
      {
        FS_S3_BUCKET: process.env.FS_TEST_S3_BUCKET,
        FS_S3_ENDPOINT: process.env.FS_TEST_S3_ENDPOINT,
        FS_S3_REGION: process.env.FS_TEST_S3_REGION,
        FS_S3_PREFIX: `fs-test-${Date.now()}/`,
      },
      dir,
    );
    return { store, tmpDir: join(dir, 'tmp'), cleanup: async () => rmSync(dir, { recursive: true, force: true }) };
  },
  { skip: !process.env.FS_TEST_S3_BUCKET },
);

describe('S3BlobStore specifics', () => {
  it('really uses multipart upload for large content, and the parts reassemble byte-exact', async () => {
    const { randomBytes, createHash } = await import('node:crypto');
    const { Readable } = await import('node:stream');
    const dir = mkdtempSync(join(tmpdir(), 'fs-s3-'));
    const store = makeStore(join(dir, 'tmp'));
    const data = randomBytes(12 * 1024 * 1024 + 7);
    fake.log.length = 0;
    const st = await store.stage(Readable.from([data]), { maxBytes: 1e9 });
    await st.prepare!();
    await st.commit();
    const uploadParts = fake.log.filter((l) => l.startsWith('PUT') && l.includes('(multipart)')).length;
    expect(uploadParts).toBe(3); // 5 MiB + 5 MiB + remainder
    expect(fake.log.some((l) => l.startsWith('POST') && l.includes('(multipart)'))).toBe(true);
    const stored = fake.objects.get(`blobs/${st.hash.slice(0, 2)}/${st.hash.slice(2)}`)!;
    expect(createHash('sha256').update(stored).digest('hex')).toBe(st.hash);
    await store.remove(st.hash);
    rmSync(dir, { recursive: true, force: true });
  });

  it('uses a prefixed, sharded key layout', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fs-s3-'));
    const store = makeStore(join(dir, 'tmp'), 'prod/');
    const { Readable } = await import('node:stream');
    const st = await store.stage(Readable.from([Buffer.from('layout')]), { maxBytes: 1e6 });
    await st.prepare?.();
    await st.commit();
    expect([...fake.objects.keys()]).toContain(`prod/blobs/${st.hash.slice(0, 2)}/${st.hash.slice(2)}`);
    await store.remove(st.hash);
    rmSync(dir, { recursive: true, force: true });
  });

  it('uploads before the commit lock; commit only checks existence', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fs-s3-'));
    const store = makeStore(join(dir, 'tmp'));
    const { Readable } = await import('node:stream');
    const st = await store.stage(Readable.from([Buffer.from('slow path')]), { maxBytes: 1e6 });
    fake.log.length = 0;
    await st.prepare!();
    const afterPrepare = fake.log.filter((l) => l.startsWith('PUT')).length;
    expect(afterPrepare).toBe(1);
    await st.commit();
    expect(fake.log.filter((l) => l.startsWith('PUT')).length).toBe(1); // no second upload
    await store.remove(st.hash);
    rmSync(dir, { recursive: true, force: true });
  });

  it('does not re-upload content that already exists (dedup across uploads)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fs-s3-'));
    const store = makeStore(join(dir, 'tmp'));
    const { Readable } = await import('node:stream');
    const put = async () => {
      const st = await store.stage(Readable.from([Buffer.from('dedup me')]), { maxBytes: 1e6 });
      await st.prepare!();
      await st.commit();
      return st.hash;
    };
    const h = await put();
    fake.log.length = 0;
    await put();
    expect(fake.log.filter((l) => l.startsWith('PUT'))).toHaveLength(0);
    await store.remove(h);
    rmSync(dir, { recursive: true, force: true });
  });

  it('s3BlobStoreFromEnv requires a bucket', () => {
    expect(() => s3BlobStoreFromEnv({}, tmpdir())).toThrow(/FS_S3_BUCKET/);
  });
});

describe('full app on S3 storage', () => {
  it('upload → versions → rollback → download → purge → gc, all through S3', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fs-s3app-'));
    const ctx = await testContext({ dataDir: dir }, { blobs: makeStore(join(dir, 'tmp'), 'app/') });
    const app = createApp(ctx);
    const json = { 'content-type': 'application/json' };
    await app.request('/api/auth/register', { method: 'POST', headers: json, body: JSON.stringify({ email: 'a@x.com', name: 'A', password: 'password123' }) });
    const login = await (await app.request('/api/auth/login', { method: 'POST', headers: json, body: JSON.stringify({ email: 'a@x.com', password: 'password123' }) })).json();
    const auth = { authorization: `Bearer ${login.token}` };
    const upload = async (content: string) =>
      (await (await app.request(`/api/nodes/${login.user.rootId}/files?name=doc.txt`, { method: 'PUT', headers: auth, body: content })).json()).node;

    const before = [...fake.objects.keys()].filter((k) => k.startsWith('app/')).length;
    const node = await upload('first version');
    await upload('second version');
    expect([...fake.objects.keys()].filter((k) => k.startsWith('app/')).length - before).toBe(2);

    expect(await (await app.request(`/api/nodes/${node.id}/content`, { headers: auth })).text()).toBe('second version');
    expect(await (await app.request(`/api/nodes/${node.id}/content?version=1`, { headers: auth })).text()).toBe('first version');

    await app.request(`/api/nodes/${node.id}/rollback`, { method: 'POST', headers: { ...auth, ...json }, body: JSON.stringify({ version: 1 }) });
    expect(await (await app.request(`/api/nodes/${node.id}/content`, { headers: auth })).text()).toBe('first version');
    // rollback adds a version but no new object
    expect([...fake.objects.keys()].filter((k) => k.startsWith('app/')).length - before).toBe(2);

    // public download link streams from S3 as well
    const { url } = await (await app.request(`/api/nodes/${node.id}/download-link?version=2`, { method: 'POST', headers: auth })).json();
    expect(await (await app.request(url)).text()).toBe('second version');

    await app.request(`/api/nodes/${node.id}`, { method: 'DELETE', headers: auth });
    expect((await app.request(`/api/nodes/${node.id}/purge`, { method: 'DELETE', headers: auth })).status).toBe(204);
    expect(await files.gcBlobs(ctx, { graceMs: 0 })).toBe(2);
    expect([...fake.objects.keys()].filter((k) => k.startsWith('app/')).length).toBe(before);

    await ctx.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
