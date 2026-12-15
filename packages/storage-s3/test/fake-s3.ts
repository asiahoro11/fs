import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeS3 {
  endpoint: string;
  bucket: string;
  objects: Map<string, Buffer>;
  /** "METHOD key" log of every request, for assertions. */
  log: string[];
  close(): Promise<void>;
}

const xml = (res: ServerResponse, status: number, body: string) => {
  res.writeHead(status, { 'content-type': 'application/xml' });
  res.end(`<?xml version="1.0" encoding="UTF-8"?>${body}`);
};

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

/**
 * Minimal in-process S3 (path-style): Put/Get/Head/Delete object and multipart upload.
 * Enough to exercise the real AWS SDK client without network access or Docker.
 */
export async function startFakeS3(bucket = 'test-bucket'): Promise<FakeS3> {
  const objects = new Map<string, Buffer>();
  const uploads = new Map<string, { key: string; parts: Map<number, Buffer> }>();
  const log: string[] = [];

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url!, 'http://x');
      const [, b, ...rest] = url.pathname.split('/');
      const key = decodeURIComponent(rest.join('/'));
      if (b !== bucket) return xml(res, 404, '<Error><Code>NoSuchBucket</Code></Error>');
      const q = url.searchParams;
      const method = req.method!;
      log.push(`${method} ${key}${q.has('uploadId') || q.has('uploads') ? ' (multipart)' : ''}`);

      if (method === 'POST' && q.has('uploads')) {
        const id = randomUUID();
        uploads.set(id, { key, parts: new Map() });
        return xml(
          res,
          200,
          `<InitiateMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${key}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
        );
      }
      if (method === 'PUT' && q.has('partNumber') && q.has('uploadId')) {
        const up = uploads.get(q.get('uploadId')!);
        if (!up) return xml(res, 404, '<Error><Code>NoSuchUpload</Code></Error>');
        const n = Number(q.get('partNumber'));
        up.parts.set(n, await readBody(req));
        res.writeHead(200, { etag: `"part-${n}"` });
        return res.end();
      }
      if (method === 'POST' && q.has('uploadId')) {
        const up = uploads.get(q.get('uploadId')!);
        if (!up) return xml(res, 404, '<Error><Code>NoSuchUpload</Code></Error>');
        const body = (await readBody(req)).toString();
        const order = [...body.matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((m) => Number(m[1]));
        const parts = order.map((n) => up.parts.get(n));
        if (parts.some((p) => !p)) return xml(res, 400, '<Error><Code>InvalidPart</Code></Error>');
        objects.set(up.key, Buffer.concat(parts as Buffer[]));
        uploads.delete(q.get('uploadId')!);
        return xml(
          res,
          200,
          `<CompleteMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${key}</Key><ETag>"multipart"</ETag></CompleteMultipartUploadResult>`,
        );
      }
      if (method === 'DELETE' && q.has('uploadId')) {
        uploads.delete(q.get('uploadId')!);
        res.writeHead(204);
        return res.end();
      }
      if (method === 'PUT') {
        objects.set(key, await readBody(req));
        res.writeHead(200, { etag: '"single"' });
        return res.end();
      }
      if (method === 'HEAD' || method === 'GET') {
        const obj = objects.get(key);
        if (!obj) {
          if (method === 'HEAD') {
            res.writeHead(404);
            return res.end();
          }
          return xml(res, 404, '<Error><Code>NoSuchKey</Code><Message>not found</Message></Error>');
        }
        const m = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range ?? ''));
        if (m && method === 'GET') {
          const part = obj.subarray(Number(m[1]), Number(m[2]) + 1);
          res.writeHead(206, {
            'content-length': String(part.length),
            'content-range': `bytes ${m[1]}-${Number(m[1]) + part.length - 1}/${obj.length}`,
            etag: '"x"',
          });
          return res.end(part);
        }
        res.writeHead(200, {
          'content-length': String(obj.length),
          'content-type': 'application/octet-stream',
          etag: '"x"',
          'last-modified': new Date().toUTCString(),
        });
        return res.end(method === 'GET' ? obj : undefined);
      }
      if (method === 'DELETE') {
        objects.delete(key);
        res.writeHead(204);
        return res.end();
      }
      xml(res, 405, '<Error><Code>MethodNotAllowed</Code></Error>');
    } catch (err) {
      console.error('fake-s3 error', err);
      res.writeHead(500);
      res.end();
    }
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    endpoint: `http://127.0.0.1:${port}`,
    bucket,
    objects,
    log,
    close: () => new Promise((r) => (server.closeAllConnections(), server.close(() => r()))),
  };
}
