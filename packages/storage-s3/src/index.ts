import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  S3Client,
  type ServerSideEncryption,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { HASH_RE, stageToFile, sweepTempDir, type BlobStore, type StagedBlob } from '@fs/core';

export interface S3BlobStoreOptions {
  bucket: string;
  client: S3Client;
  /** Key prefix, e.g. "prod/". Objects live at `<prefix>blobs/ab/cdef…`. */
  prefix?: string;
  /**
   * Local scratch directory. Uploads are received here first so the SHA-256 (the object key) is
   * known before anything is sent to S3. Needs free space for the largest concurrent uploads.
   */
  tmpDir: string;
  /** Multipart part size in bytes (S3 minimum is 5 MiB). Default 16 MiB. */
  partSizeBytes?: number;
  /** Server-side encryption to request, e.g. "AES256" or "aws:kms". */
  serverSideEncryption?: ServerSideEncryption;
}

const isNotFound = (err: unknown): boolean => {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === 'NotFound' || e?.name === 'NoSuchKey' || e?.$metadata?.httpStatusCode === 404;
};

export class S3BlobStore implements BlobStore {
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly prefix: string;
  private readonly tmpDir: string;
  private readonly partSize: number;
  private readonly sse: ServerSideEncryption | undefined;

  constructor(opts: S3BlobStoreOptions) {
    this.client = opts.client;
    this.bucket = opts.bucket;
    this.prefix = opts.prefix ?? '';
    this.tmpDir = opts.tmpDir;
    this.partSize = Math.max(opts.partSizeBytes ?? 16 * 1024 * 1024, 5 * 1024 * 1024);
    this.sse = opts.serverSideEncryption;
    void sweepTempDir(this.tmpDir);
  }

  private key(hash: string): string {
    if (!HASH_RE.test(hash)) throw new Error('invalid blob hash');
    return `${this.prefix}blobs/${hash.slice(0, 2)}/${hash.slice(2)}`;
  }

  async stage(src: Readable, opts: { maxBytes: number }): Promise<StagedBlob> {
    const staged = await stageToFile(src, this.tmpDir, opts.maxBytes);
    const upload = async () => {
      const u = new Upload({
        client: this.client,
        partSize: this.partSize,
        queueSize: 4,
        leavePartsOnError: false, // abort the multipart upload if a part fails
        params: {
          Bucket: this.bucket,
          Key: this.key(staged.hash),
          Body: createReadStream(staged.path),
          ContentType: 'application/octet-stream',
          ...(this.sse ? { ServerSideEncryption: this.sse } : {}),
        },
      });
      await u.done();
    };
    return {
      hash: staged.hash,
      size: staged.size,
      // Slow path, runs outside the commit lock.
      prepare: async () => {
        if (!(await this.exists(staged.hash))) await upload();
      },
      // Fast path, runs under the lock: if garbage collection removed the object after prepare(),
      // upload it again from the still-present temp file.
      commit: async () => {
        if (!(await this.exists(staged.hash))) await upload();
        await staged.discard();
      },
      abort: staged.discard,
    };
  }

  open(hash: string, range?: { start: number; end: number }): Readable {
    const key = this.key(hash);
    const { client, bucket } = this;
    // Lazy: the request is made on first read, and destroying the stream early cancels the download.
    return Readable.from(
      (async function* () {
        const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key, Range: range && `bytes=${range.start}-${range.end}` }));
        yield* res.Body as Readable;
      })(),
      { objectMode: false },
    );
  }

  async exists(hash: string): Promise<boolean> {
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: this.key(hash) }));
      return true;
    } catch (err) {
      if (isNotFound(err)) return false;
      throw err;
    }
  }

  async remove(hash: string): Promise<void> {
    // S3 DeleteObject succeeds for missing keys, so this is idempotent.
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: this.key(hash) }));
  }
}

/**
 * Build a client that also works with S3-compatible services (MinIO, Cloudflare R2, Backblaze B2…).
 * Credentials come from the standard AWS provider chain (env vars, shared config, IAM role…),
 * never from our own config.
 */
export function createS3Client(opts: { region?: string; endpoint?: string; forcePathStyle?: boolean } = {}): S3Client {
  return new S3Client({
    region: opts.region ?? 'us-east-1',
    ...(opts.endpoint ? { endpoint: opts.endpoint } : {}),
    forcePathStyle: opts.forcePathStyle ?? false,
    // Newer SDK defaults add CRC32 trailers that several S3-compatible services reject.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
}

/**
 * FS_S3_BUCKET (required), FS_S3_REGION, FS_S3_ENDPOINT, FS_S3_FORCE_PATH_STYLE=true,
 * FS_S3_PREFIX, FS_S3_SSE (AES256 | aws:kms), FS_S3_PART_SIZE_MB
 */
export function s3BlobStoreFromEnv(env: NodeJS.ProcessEnv, dataDir: string): S3BlobStore {
  const bucket = env.FS_S3_BUCKET;
  if (!bucket) throw new Error('FS_STORAGE=s3 requires FS_S3_BUCKET');
  const endpoint = env.FS_S3_ENDPOINT;
  return new S3BlobStore({
    bucket,
    client: createS3Client({
      region: env.FS_S3_REGION,
      endpoint,
      // Custom endpoints (MinIO etc.) almost always need path-style addressing.
      forcePathStyle: env.FS_S3_FORCE_PATH_STYLE ? env.FS_S3_FORCE_PATH_STYLE === 'true' : !!endpoint,
    }),
    prefix: env.FS_S3_PREFIX,
    tmpDir: join(dataDir, 'tmp'),
    partSizeBytes: env.FS_S3_PART_SIZE_MB ? Number(env.FS_S3_PART_SIZE_MB) * 1024 * 1024 : undefined,
    serverSideEncryption: env.FS_S3_SSE as ServerSideEncryption | undefined,
  });
}
