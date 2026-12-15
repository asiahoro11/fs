import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AppError } from './errors';

/** A blob that has been fully received and hashed but is not yet referenced by the database. */
export interface StagedBlob {
  hash: string;
  size: number;
  /**
   * Optional slow step (e.g. uploading to a remote store). Runs BEFORE the commit lock is taken,
   * so a multi-GB upload never blocks other users.
   */
  prepare?(): Promise<void>;
  /**
   * Make the content durable under its hash. Runs while holding the commit lock (the same lock
   * garbage collection takes), so it must be fast in the common case. Must also succeed if the
   * object was removed after `prepare()`, and it releases any temporary resources.
   */
  commit(): Promise<void>;
  /** Discard if never committed. Safe to call after commit. */
  abort(): Promise<void>;
}

export interface ByteRange {
  start: number;
  end: number; // inclusive
}

/** Content-addressed blob storage. Implement this for S3, etc. */
export interface BlobStore {
  stage(src: Readable, opts: { maxBytes: number }): Promise<StagedBlob>;
  /** Stream the blob, or only the inclusive byte range `range` (already validated against the size). */
  open(hash: string, range?: ByteRange): Readable;
  exists(hash: string): Promise<boolean>;
  remove(hash: string): Promise<void>;
}

export const HASH_RE = /^[0-9a-f]{64}$/;

export interface StagedFile {
  path: string;
  hash: string;
  size: number;
  discard(): Promise<void>;
}

/** Stream `src` into a private temp file while computing its SHA-256 and enforcing a size limit. */
export async function stageToFile(src: Readable, tmpDir: string, maxBytes: number): Promise<StagedFile> {
  await mkdir(tmpDir, { recursive: true });
  const path = join(tmpDir, randomUUID());
  const hasher = createHash('sha256');
  let size = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      size += chunk.length;
      if (size > maxBytes) return cb(new AppError(413, 'too_large', 'File too large'));
      hasher.update(chunk);
      cb(null, chunk);
    },
  });
  try {
    await pipeline(src, counter, createWriteStream(path, { flags: 'wx', mode: 0o600 }));
  } catch (err) {
    await rm(path, { force: true });
    throw err;
  }
  return { path, hash: hasher.digest('hex'), size, discard: () => rm(path, { force: true }) };
}

/** Remove temp files left behind by crashed uploads (older than `maxAgeMs`). Best effort. */
export async function sweepTempDir(tmpDir: string, maxAgeMs = 24 * 3600 * 1000): Promise<void> {
  let names: string[];
  try {
    names = await readdir(tmpDir);
  } catch {
    return;
  }
  const cutoff = Date.now() - maxAgeMs;
  for (const name of names) {
    const p = join(tmpDir, name);
    try {
      if ((await stat(p)).mtimeMs < cutoff) await rm(p, { force: true });
    } catch {
      /* raced with another process */
    }
  }
}

export class LocalBlobStore implements BlobStore {
  private readonly tmpDir: string;

  constructor(private readonly root: string) {
    this.tmpDir = join(root, 'tmp');
    void sweepTempDir(this.tmpDir);
  }

  private pathFor(hash: string): string {
    if (!HASH_RE.test(hash)) throw new Error('invalid blob hash');
    return join(this.root, 'blobs', hash.slice(0, 2), hash.slice(2));
  }

  async stage(src: Readable, opts: { maxBytes: number }): Promise<StagedBlob> {
    const staged = await stageToFile(src, this.tmpDir, opts.maxBytes);
    const finalPath = this.pathFor(staged.hash);
    return {
      hash: staged.hash,
      size: staged.size,
      commit: async () => {
        if (await this.exists(staged.hash)) return staged.discard();
        await mkdir(dirname(finalPath), { recursive: true });
        await rename(staged.path, finalPath);
      },
      abort: staged.discard,
    };
  }

  open(hash: string, range?: ByteRange): Readable {
    return createReadStream(this.pathFor(hash), range);
  }

  async exists(hash: string): Promise<boolean> {
    const path = this.pathFor(hash); // throws on malformed hashes; must not be swallowed below
    try {
      await stat(path);
      return true;
    } catch {
      return false;
    }
  }

  async remove(hash: string): Promise<void> {
    await rm(this.pathFor(hash), { force: true });
  }
}
