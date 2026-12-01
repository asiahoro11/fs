import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { requireRole } from './acl';
import { toUser } from './auth';
import type { Ctx } from './context';
import { all, one, run } from './db';
import { AppError, notFound } from './errors';
import { uploadFile, validateName } from './files';
import { assertFits } from './quota';
import type { User, UserRow } from './types';

/**
 * Resumable uploads (server side of the tus protocol, see http.ts).
 *
 * Bytes are appended to `<dataDir>/uploads/<id>`. When all bytes have arrived the upload is
 * handed to the normal `uploadFile` path (hash, dedupe, version, blob store) in the background,
 * so the final PATCH returns immediately even for multi-GB files, and clients poll for the result.
 */

export interface UploadRow {
  id: string;
  user_id: string;
  parent_id: string;
  name: string;
  mime: string;
  comment: string | null;
  length: number;
  received: number;
  status: 'uploading' | 'processing' | 'done' | 'error';
  result_node_id: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: number;
  updated_at: number;
  expires_at: number;
}

const dirOf = (ctx: Ctx) => join(ctx.config.dataDir, 'uploads');
const pathOf = (ctx: Ctx, id: string) => join(dirOf(ctx), id);

const busy = new Set<string>(); // uploads with a PATCH in flight
const finalizing = new Set<string>();

export async function getOwnUpload(ctx: Ctx, user: User, id: string): Promise<UploadRow> {
  const row = await one<UploadRow>(ctx.db, 'SELECT * FROM uploads WHERE id = ? AND user_id = ?', id, user.id);
  // Expired-but-not-yet-swept uploads are treated as gone (processing ones still report their result).
  if (!row || (row.expires_at <= Date.now() && row.status === 'uploading')) throw notFound();
  return row;
}

export async function createUpload(
  ctx: Ctx,
  user: User,
  input: { parentId: string; name: string; length: number; mime?: string; comment?: string },
): Promise<UploadRow> {
  const name = validateName(input.name);
  const parent = await requireRole(ctx, user.id, input.parentId, 'editor');
  if (parent.type !== 'folder') throw new AppError(400, 'not_a_folder');
  if (!Number.isSafeInteger(input.length) || input.length < 0) throw new AppError(400, 'invalid_length');
  if (input.length > ctx.config.maxUploadBytes) throw new AppError(413, 'too_large', 'File too large');
  await assertFits(ctx, parent.owner_id, input.length);
  const open_ = (await one<{ n: number }>(
    ctx.db,
    "SELECT COUNT(*) AS n FROM uploads WHERE user_id = ? AND status IN ('uploading','processing')",
    user.id,
  ))!.n;
  if (open_ >= ctx.config.maxOpenUploads) throw new AppError(429, 'too_many_uploads', 'Too many unfinished uploads');

  const id = randomUUID();
  const now = Date.now();
  await mkdir(dirOf(ctx), { recursive: true });
  await (await open(pathOf(ctx, id), 'wx', 0o600)).close();
  await run(
    ctx.db,
    `INSERT INTO uploads(id,user_id,parent_id,name,mime,comment,length,received,status,created_at,updated_at,expires_at)
     VALUES (?,?,?,?,?,?,?,0,'uploading',?,?,?)`,
    id,
    user.id,
    input.parentId,
    name,
    input.mime || 'application/octet-stream',
    input.comment?.slice(0, 500) ?? null,
    input.length,
    now,
    now,
    now + ctx.config.uploadTtlMs,
  );
  if (input.length === 0) await startFinalize(ctx, id);
  return (await one<UploadRow>(ctx.db, 'SELECT * FROM uploads WHERE id = ?', id))!;
}

/** Append bytes at `offset`. Returns the new offset. Bytes received before a failure are kept. */
export async function appendChunk(
  ctx: Ctx,
  user: User,
  id: string,
  offset: number,
  body: Readable,
  declaredLength?: number,
): Promise<UploadRow> {
  const row = await getOwnUpload(ctx, user, id);
  if (row.status !== 'uploading') throw new AppError(409, 'upload_not_active', `Upload is ${row.status}`);
  if (offset !== row.received) throw new AppError(409, 'offset_mismatch', 'Upload-Offset does not match the server offset');
  const remaining = row.length - row.received;
  if (declaredLength !== undefined && declaredLength > remaining) throw new AppError(413, 'too_large', 'Chunk exceeds upload length');
  if (busy.has(id)) throw new AppError(409, 'upload_busy', 'Another request is writing to this upload');

  busy.add(id);
  const ws = createWriteStream(pathOf(ctx, id), { flags: 'r+', start: offset });
  let seen = 0;
  const limiter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      seen += chunk.length;
      if (seen > remaining) return cb(new AppError(413, 'too_large', 'Chunk exceeds upload length'));
      cb(null, chunk);
    },
  });
  try {
    await pipeline(body, limiter, ws);
  } finally {
    // Whatever reached the disk is valid progress even if the connection dropped mid-chunk.
    const now = Date.now();
    await run(
      ctx.db,
      'UPDATE uploads SET received = ?, updated_at = ?, expires_at = ? WHERE id = ?',
      offset + ws.bytesWritten,
      now,
      now + ctx.config.uploadTtlMs,
      id,
    );
    busy.delete(id);
  }

  const after = (await one<UploadRow>(ctx.db, 'SELECT * FROM uploads WHERE id = ?', id))!;
  if (after.received === after.length) await startFinalize(ctx, id);
  return (await one<UploadRow>(ctx.db, 'SELECT * FROM uploads WHERE id = ?', id))!;
}

export async function terminateUpload(ctx: Ctx, user: User, id: string): Promise<void> {
  const row = await getOwnUpload(ctx, user, id);
  if (row.status === 'processing') throw new AppError(409, 'upload_busy', 'Upload is being processed');
  if (busy.has(id)) throw new AppError(409, 'upload_busy', 'Another request is writing to this upload');
  await run(ctx.db, 'DELETE FROM uploads WHERE id = ?', id);
  await rm(pathOf(ctx, id), { force: true });
}

/** Remove a user's unfinished uploads (rows and staging files), e.g. when the account is deleted. Refuses while one is being finalized. */
export async function discardUserUploads(ctx: Ctx, userId: string): Promise<number> {
  const rows = await all<{ id: string; status: string }>(ctx.db, 'SELECT id, status FROM uploads WHERE user_id = ?', userId);
  if (rows.some((r) => r.status === 'processing' || busy.has(r.id))) throw new AppError(409, 'upload_busy', 'An upload is being processed, try again in a moment');
  for (const { id } of rows) {
    await run(ctx.db, 'DELETE FROM uploads WHERE id = ?', id);
    await rm(pathOf(ctx, id), { force: true });
  }
  return rows.length;
}

async function startFinalize(ctx: Ctx, id: string): Promise<void> {
  if (finalizing.has(id)) return;
  await run(ctx.db, "UPDATE uploads SET status = 'processing', updated_at = ? WHERE id = ? AND status = 'uploading'", Date.now(), id);
  finalizing.add(id);
  void finalize(ctx, id).finally(() => finalizing.delete(id));
}

async function finalize(ctx: Ctx, id: string): Promise<void> {
  const row = await one<UploadRow>(ctx.db, "SELECT * FROM uploads WHERE id = ? AND status = 'processing'", id);
  if (!row) return;
  const file = pathOf(ctx, id);
  let body: Readable | undefined;
  let outcome: { nodeId: string } | { error: AppError };
  try {
    const userRow = await one<UserRow>(ctx.db, 'SELECT * FROM users WHERE id = ?', row.user_id);
    if (!userRow) throw new AppError(404, 'not_found');
    const user = await toUser(ctx, userRow);
    body = row.length === 0 ? Readable.from([]) : createReadStream(file, { start: 0, end: row.length - 1 });
    body.on('error', () => {}); // errors surface through uploadFile; never let one go unhandled
    const { node } = await uploadFile(ctx, user, row.parent_id, row.name, body, { mime: row.mime, comment: row.comment ?? undefined });
    outcome = { nodeId: node.id };
  } catch (err) {
    if (!(err instanceof AppError)) console.error('upload finalize failed', err);
    outcome = { error: err instanceof AppError ? err : new AppError(500, 'internal', 'Processing failed') };
  }
  // The content now lives in the blob store (or the upload failed): drop the staging file
  // *before* publishing the result, so a client that sees "done" never races a lingering file.
  body?.destroy();
  await rm(file, { force: true });
  const now = Date.now();
  if ('nodeId' in outcome) {
    await run(
      ctx.db,
      "UPDATE uploads SET status = 'done', result_node_id = ?, updated_at = ?, expires_at = ? WHERE id = ?",
      outcome.nodeId,
      now,
      now + ctx.config.uploadTtlMs, // keep the result so a slow client can still fetch it
      id,
    );
  } else {
    await run(
      ctx.db,
      "UPDATE uploads SET status = 'error', error_code = ?, error_message = ?, updated_at = ? WHERE id = ?",
      outcome.error.code,
      outcome.error.message,
      now,
      id,
    );
  }
}

/** After a restart, pick up uploads whose bytes had all arrived but were not yet processed. */
export async function resumePendingUploads(ctx: Ctx): Promise<void> {
  for (const { id } of await all<{ id: string }>(ctx.db, "SELECT id FROM uploads WHERE status = 'processing'")) {
    if (!finalizing.has(id)) {
      finalizing.add(id);
      void finalize(ctx, id).finally(() => finalizing.delete(id));
    }
  }
}

/** Delete expired uploads and stray files. Call on startup and periodically. */
export async function sweepUploads(ctx: Ctx): Promise<number> {
  const now = Date.now();
  const expired = (await all<{ id: string }>(
    ctx.db,
    "SELECT id FROM uploads WHERE expires_at <= ? AND status != 'processing'",
    now,
  )).filter((r) => !busy.has(r.id));
  for (const { id } of expired) {
    await run(ctx.db, 'DELETE FROM uploads WHERE id = ?', id);
    await rm(pathOf(ctx, id), { force: true });
  }
  // Files with no row (e.g. crash between creating the file and the row), once they are a day old.
  let names: string[] = [];
  try {
    names = await readdir(dirOf(ctx));
  } catch {
    /* no uploads dir yet */
  }
  for (const name of names) {
    if (await one(ctx.db, 'SELECT 1 FROM uploads WHERE id = ?', name)) continue;
    try {
      if ((await stat(pathOf(ctx, name))).mtimeMs < now - 24 * 3600 * 1000) await rm(pathOf(ctx, name), { force: true });
    } catch {
      /* raced */
    }
  }
  return expired.length;
}
