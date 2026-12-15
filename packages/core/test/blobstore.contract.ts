import { createHash, randomBytes } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BlobStore } from '../src';

export interface StoreEnv {
  store: BlobStore;
  /** Directory where in-flight uploads are staged (to assert nothing is leaked). */
  tmpDir: string;
  cleanup(): Promise<void>;
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

async function readAll(r: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of r) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

/** Behaviour every BlobStore implementation must provide. */
export function blobStoreContract(name: string, make: () => Promise<StoreEnv>, opts: { skip?: boolean } = {}) {
  describe.skipIf(opts.skip)(`BlobStore contract: ${name}`, () => {
    let env: StoreEnv;
    const created: string[] = [];

    beforeEach(async () => {
      env = await make();
    });
    afterEach(async () => {
      for (const h of created.splice(0)) await env.store.remove(h);
      await env.cleanup();
    });

    const put = async (data: Buffer) => {
      const st = await env.store.stage(Readable.from([data]), { maxBytes: 1e12 });
      created.push(st.hash);
      await st.prepare?.();
      await st.commit();
      return st;
    };
    const tmpCount = async () => (await readdir(env.tmpDir).catch(() => [])).length;

    it('stores content under its SHA-256 and reads it back', async () => {
      const data = Buffer.from('hello blob store');
      const st = await put(data);
      expect(st.hash).toBe(sha(data));
      expect(st.size).toBe(data.length);
      expect(await env.store.exists(st.hash)).toBe(true);
      expect((await readAll(env.store.open(st.hash))).equals(data)).toBe(true);
      expect(await tmpCount()).toBe(0);
    });

    it('reads an inclusive byte range', async () => {
      const data = Buffer.from('0123456789');
      const st = await put(data);
      expect((await readAll(env.store.open(st.hash, { start: 2, end: 5 }))).toString()).toBe('2345');
      expect((await readAll(env.store.open(st.hash, { start: 9, end: 9 }))).toString()).toBe('9');
      expect((await readAll(env.store.open(st.hash, { start: 0, end: 9 }))).equals(data)).toBe(true);
    });

    it('handles empty content', async () => {
      const st = await put(Buffer.alloc(0));
      expect(await env.store.exists(st.hash)).toBe(true);
      expect((await readAll(env.store.open(st.hash))).length).toBe(0);
    });

    it('committing identical content twice is fine', async () => {
      const data = Buffer.from('twice');
      const a = await put(data);
      const b = await put(data);
      expect(a.hash).toBe(b.hash);
      expect((await readAll(env.store.open(a.hash))).equals(data)).toBe(true);
      expect(await tmpCount()).toBe(0);
    });

    it('large content (multipart on S3) round-trips intact', async () => {
      const data = randomBytes(12 * 1024 * 1024 + 123);
      const st = await put(data);
      expect(sha(await readAll(env.store.open(st.hash)))).toBe(st.hash);
      expect(st.size).toBe(data.length);
    });

    it('exists() is false for unknown content and remove() is idempotent', async () => {
      const unknown = sha(Buffer.from('never stored'));
      expect(await env.store.exists(unknown)).toBe(false);
      await env.store.remove(unknown);
      const st = await put(Buffer.from('to remove'));
      await env.store.remove(st.hash);
      expect(await env.store.exists(st.hash)).toBe(false);
      await env.store.remove(st.hash);
    });

    it('enforces maxBytes with a 413 and leaves nothing behind', async () => {
      await expect(
        env.store.stage(Readable.from([Buffer.alloc(100)]), { maxBytes: 10 }),
      ).rejects.toMatchObject({ status: 413 });
      expect(await tmpCount()).toBe(0);
    });

    it('abort() before commit leaves no object and no temp file', async () => {
      const data = Buffer.from('aborted');
      const st = await env.store.stage(Readable.from([data]), { maxBytes: 1e9 });
      await st.abort();
      expect(await env.store.exists(st.hash)).toBe(false);
      expect(await tmpCount()).toBe(0);
    });

    it('commit() recovers when GC removed the object after prepare()', async () => {
      const data = Buffer.from('gc raced with upload');
      const st = await env.store.stage(Readable.from([data]), { maxBytes: 1e9 });
      created.push(st.hash);
      await st.prepare?.();
      await env.store.remove(st.hash); // garbage collector wins the race
      await st.commit();
      expect(await env.store.exists(st.hash)).toBe(true);
      expect((await readAll(env.store.open(st.hash))).equals(data)).toBe(true);
    });

    it('rejects malformed hashes (no path / key injection)', async () => {
      expect(() => env.store.open('../../etc/passwd')).toThrow();
      await expect(env.store.exists('../x')).rejects.toThrow();
    });

    it('reading a missing blob fails instead of yielding empty data', async () => {
      const missing = sha(Buffer.from('missing'));
      await expect(readAll(env.store.open(missing))).rejects.toThrow();
    });

    it('destroying the stream early does not hang or leak', async () => {
      const st = await put(randomBytes(2 * 1024 * 1024));
      const s = env.store.open(st.hash);
      for await (const _ of s) break; // consumer stops after the first chunk
      expect(s.destroyed).toBe(true);
    });
  });
}
