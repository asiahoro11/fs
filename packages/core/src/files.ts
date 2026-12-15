import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { atLeast, effectiveRole, requireRole, userGroupsSql, type Role } from './acl';
import { inTx, type Ctx } from './context';
import { all, isUniqueViolation, one, run } from './db';
import { AppError, notFound } from './errors';
import { assertBlobFits } from './quota';
import type { ByteRange } from './storage';
import type { NodeRow, User, VersionRow } from './types';

// ---------------------------------------------------------------- DTOs

export interface NodeDto {
  id: string;
  parentId: string | null;
  name: string;
  type: 'file' | 'folder';
  size: number | null;
  mime: string | null;
  version: number | null;
  createdAt: number;
  updatedAt: number;
  role: Role | null;
}

export interface VersionDto {
  version: number;
  size: number;
  mime: string;
  hash: string;
  createdBy: string;
  createdByName: string;
  createdAt: number;
  comment: string | null;
  restoredFrom: number | null;
  current: boolean;
}

type NodeJoinRow = NodeRow & { version_no: number | null; size: number | null; mime: string | null };

const NODE_SELECT = `
  SELECT n.*, v.version_no, v.size, v.mime
  FROM nodes n LEFT JOIN versions v ON v.id = n.current_version_id`;

function toDto(row: NodeJoinRow, role: Role | null): NodeDto {
  return {
    id: row.id,
    parentId: row.parent_id,
    name: row.name,
    type: row.type,
    size: row.size,
    mime: row.mime,
    version: row.version_no,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    role,
  };
}

/** Node as a DTO with no ACL lookup (callers must have authorised already). */
export async function nodeDtoById(ctx: Ctx, id: string, role: Role | null = null): Promise<NodeDto> {
  const row = await one<NodeJoinRow>(ctx.db, `${NODE_SELECT} WHERE n.id = ?`, id);
  if (!row) throw notFound();
  return toDto(row, role);
}

export async function childrenDtos(ctx: Ctx, folderId: string, roleFor: (id: string) => Role | null | Promise<Role | null>): Promise<NodeDto[]> {
  const rows = await all<NodeJoinRow>(
    ctx.db,
    `${NODE_SELECT} WHERE n.parent_id = ? AND n.deleted_at IS NULL
     ORDER BY n.type DESC, n.name COLLATE NOCASE`,
    folderId,
  );
  const out: NodeDto[] = [];
  for (const r of rows) out.push(toDto(r, await roleFor(r.id)));
  return out;
}

function versionDto(v: VersionRow & { created_by_name: string }, currentId: string | null): VersionDto {
  return {
    version: v.version_no,
    size: v.size,
    mime: v.mime,
    hash: v.blob_hash,
    createdBy: v.created_by,
    createdByName: v.created_by_name,
    createdAt: v.created_at,
    comment: v.comment,
    restoredFrom: v.restored_from,
    current: v.id === currentId,
  };
}

// ---------------------------------------------------------------- validation

export function validateName(raw: string): string {
  const name = raw.normalize('NFC').trim();
  if (
    name.length === 0 ||
    name.length > 255 ||
    name === '.' ||
    name === '..' ||
    /[/\\\0]/.test(name) ||
     
    /[\x00-\x1f\x7f]/.test(name)
  ) {
    throw new AppError(400, 'invalid_name', 'Invalid file or folder name');
  }
  return name;
}

function sanitizeMime(raw: string | undefined): string {
  const base = (raw ?? '').split(';')[0]!.trim().toLowerCase();
  return /^[a-z0-9][\w.+-]*\/[a-z0-9][\w.+-]*$/.test(base) && base.length <= 100
    ? base
    : 'application/octet-stream';
}

function conflict(err: unknown): never {
  if (isUniqueViolation(err)) throw new AppError(409, 'name_conflict', 'An item with this name already exists');
  throw err;
}

// ---------------------------------------------------------------- read

/** Number of a file's current version. No permission check: callers hold their own authorisation. */
export async function currentVersionNo(ctx: Ctx, node: NodeRow): Promise<number> {
  return (await resolveVersion(ctx, node)).version_no;
}

/** Minimal facts about a node WITHOUT any permission check, for integrations holding their own authorisation. */
export async function nodeMeta(ctx: Ctx, id: string): Promise<{ id: string; name: string; parent_id: string | null; owner_id: string; deleted: boolean; mime: string | null } | null> {
  const r = await one<NodeJoinRow>(ctx.db, `${NODE_SELECT} WHERE n.id = ?`, id);
  return r ? { id: r.id, name: r.name, parent_id: r.parent_id, owner_id: r.owner_id, deleted: r.deleted_at !== null, mime: r.mime } : null;
}

export async function getNode(ctx: Ctx, user: User, id: string): Promise<NodeDto> {
  await requireRole(ctx, user.id, id, 'viewer');
  return nodeDtoById(ctx, id, await effectiveRole(ctx, user.id, id));
}

export async function listChildren(ctx: Ctx, user: User, folderId: string): Promise<{ node: NodeDto; children: NodeDto[] }> {
  const folder = await requireRole(ctx, user.id, folderId, 'viewer');
  if (folder.type !== 'folder') throw new AppError(400, 'not_a_folder');
  return {
    node: await nodeDtoById(ctx, folderId, await effectiveRole(ctx, user.id, folderId)),
    children: await childrenDtos(ctx, folderId, async (id) => effectiveRole(ctx, user.id, id)),
  };
}

/** Breadcrumb from the drive root down to `id` (only the part the user can see is the caller's concern). */
export async function getPath(ctx: Ctx, user: User, id: string): Promise<Array<{ id: string; name: string }>> {
  await requireRole(ctx, user.id, id, 'viewer');
  const path: Array<{ id: string; name: string }> = [];
  let cur: string | null = id;
  while (cur) {
    const n: Pick<NodeRow, 'id' | 'name' | 'parent_id'> | undefined = await one(
      ctx.db,
      'SELECT id, name, parent_id FROM nodes WHERE id = ?',
      cur,
    );
    if (!n) break;
    path.unshift({ id: n.id, name: n.parent_id === null ? '' : n.name });
    cur = n.parent_id;
  }
  // Never reveal names of ancestors the user cannot access (e.g. above a shared folder).
  while (path.length > 1 && await effectiveRole(ctx, user.id, path[0]!.id) === null) path.shift();
  return path;
}

export async function sharedWithMe(ctx: Ctx, user: User): Promise<NodeDto[]> {
  const rows = await all<NodeJoinRow & { role: Role }>(
    ctx.db,
    `SELECT n.*, v.version_no, v.size, v.mime, 'viewer' AS role
     FROM nodes n
     LEFT JOIN versions v ON v.id = n.current_version_id
     WHERE n.deleted_at IS NULL AND n.owner_id != ?1 AND (
       n.id IN (SELECT node_id FROM permissions WHERE user_id = ?1)
       OR n.id IN (SELECT gp.node_id FROM group_permissions gp
                   WHERE gp.group_id IN (${userGroupsSql('?1')})))
     ORDER BY n.name COLLATE NOCASE`,
    user.id,
  );
  const out: NodeDto[] = [];
  for (const r of rows) {
    const role = await effectiveRole(ctx, user.id, r.id);
    if (role !== null) out.push(toDto(r, role));
  }
  return out;
}

// ---------------------------------------------------------------- write

export async function createFolder(ctx: Ctx, user: User, parentId: string, rawName: string): Promise<NodeDto> {
  const name = validateName(rawName);
  const parent = await requireRole(ctx, user.id, parentId, 'editor');
  if (parent.type !== 'folder') throw new AppError(400, 'not_a_folder');
  const id = randomUUID();
  const now = Date.now();
  try {
    await run(
      ctx.db,
      "INSERT INTO nodes(id,parent_id,name,type,owner_id,created_at,updated_at) VALUES (?,?,?,'folder',?,?,?)",
      id,
      parentId,
      name,
      parent.owner_id,
      now,
      now,
    );
  } catch (err) {
    conflict(err);
  }
  return nodeDtoById(ctx, id, await effectiveRole(ctx, user.id, id));
}

/**
 * `mkdir -p`: make sure the nested folder path exists under `parentId`, reusing existing
 * folders. Used by folder upload. Fails with 409 if a *file* occupies one of the names.
 */
export async function ensureFolderPath(ctx: Ctx, user: User, parentId: string, segments: string[]): Promise<NodeDto> {
  if (segments.length === 0 || segments.length > 64) throw new AppError(400, 'invalid_path', 'Invalid folder path');
  const names = segments.map(validateName);
  const leafId = await inTx(ctx, async (ctx) => {
    let cur = await requireRole(ctx, user.id, parentId, 'editor');
    if (cur.type !== 'folder') throw new AppError(400, 'not_a_folder');
    for (const name of names) {
      const existing = await one<NodeRow>(
        ctx.db,
        'SELECT * FROM nodes WHERE parent_id = ? AND name = ? AND deleted_at IS NULL',
        cur.id,
        name,
      );
      if (existing) {
        if (existing.type !== 'folder') throw new AppError(409, 'name_conflict', `"${name}" exists and is a file`);
        cur = existing;
        continue;
      }
      const id = randomUUID();
      const now = Date.now();
      await run(
        ctx.db,
        "INSERT INTO nodes(id,parent_id,name,type,owner_id,created_at,updated_at) VALUES (?,?,?,'folder',?,?,?)",
        id,
        cur.id,
        name,
        cur.owner_id,
        now,
        now,
      );
      cur = (await one<NodeRow>(ctx.db, 'SELECT * FROM nodes WHERE id = ?', id))!;
    }
    return cur.id;
  });
  return nodeDtoById(ctx, leafId, await effectiveRole(ctx, user.id, leafId));
}

async function addVersion(
  ctx: Ctx,
  node: NodeRow,
  blob: { hash: string; size: number },
  mime: string,
  userId: string,
  comment: string | null,
  restoredFrom: number | null,
): Promise<VersionRow> {
  const now = Date.now();
  await run(
    ctx.db,
    `INSERT INTO blobs(hash,size,created_at,orphaned_at) VALUES (?,?,?,NULL)
     ON CONFLICT(hash) DO UPDATE SET orphaned_at = NULL`,
    blob.hash,
    blob.size,
    now,
  );
  const last = (await one<{ n: number }>(ctx.db, 'SELECT COALESCE(MAX(version_no),0) AS n FROM versions WHERE node_id = ?', node.id))!;
  const id = randomUUID();
  await run(
    ctx.db,
    `INSERT INTO versions(id,node_id,version_no,blob_hash,size,mime,created_by,created_at,comment,restored_from)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
    id,
    node.id,
    last.n + 1,
    blob.hash,
    blob.size,
    mime,
    userId,
    now,
    comment,
    restoredFrom,
  );
  await run(ctx.db, 'UPDATE nodes SET current_version_id = ?, updated_at = ? WHERE id = ?', id, now, node.id);
  await pruneNodeVersions(ctx, node.id, now);
  return (await one<VersionRow>(ctx.db, 'SELECT * FROM versions WHERE id = ?', id))!;
}

// ---------------------------------------------------------------- version retention

/**
 * Apply the retention policy to one file. The current version is never deleted; otherwise a version
 * survives if it is among the newest `versionKeepLast` or younger than `versionKeepMs` (rules that
 * are 0 are disabled; with both disabled nothing is pruned). Version numbers are not renumbered.
 * Blob data is reclaimed later by `gcBlobs`. Returns the number of versions deleted.
 */
export async function pruneNodeVersions(ctx: Ctx, nodeId: string, now = Date.now()): Promise<number> {
  const { versionKeepLast: last, versionKeepMs: ms } = ctx.config;
  if (last <= 0 && ms <= 0) return 0;
  const cutoff = ms > 0 ? now - ms : Number.MAX_SAFE_INTEGER; // rule off => "too old" for everything
  return (await run(
    ctx.db,
    `DELETE FROM versions
     WHERE node_id = ?1
       AND id <> COALESCE((SELECT current_version_id FROM nodes WHERE id = ?1), '')
       AND created_at < ?2
       AND id NOT IN (SELECT id FROM versions WHERE node_id = ?1 ORDER BY version_no DESC LIMIT ?3)`,
    nodeId,
    cutoff,
    Math.max(last, 0),
  )).changes as number;
}

/** Apply the retention policy to every file (e.g. after tightening it). Returns versions deleted. */
export async function pruneAllVersions(ctx: Ctx): Promise<number> {
  if (ctx.config.versionKeepLast <= 0 && ctx.config.versionKeepMs <= 0) return 0;
  const ids = await all<{ node_id: string }>(ctx.db, 'SELECT DISTINCT node_id FROM versions');
  let n = 0;
  for (const { node_id } of ids) n += await inTx(ctx, async (ctx) => pruneNodeVersions(ctx, node_id));
  return n;
}

export async function uploadFile(
  ctx: Ctx,
  user: User,
  parentId: string,
  rawName: string,
  body: Readable,
  opts: {
    mime?: string;
    comment?: string;
    /**
     * Save over one specific existing file (the online editor): fails with 409 `version_conflict`
     * unless that file still sits at this name and its current version is `version`. Authorised by
     * the caller's grant on the file itself, which may have been shared on its own.
     */
    expect?: { nodeId: string; version: number };
    /** Only create: 409 `name_conflict` if anything already has this name ("New file"). */
    createOnly?: boolean;
  } = {},
): Promise<{ node: NodeDto; unchanged: boolean }> {
  const name = validateName(rawName);
  // Takes the context to use: inside a transaction that must be the transaction's, or the call would wait for it forever.
  const authz = (c: Ctx): Promise<NodeRow> => requireRole(c, user.id, opts.expect ? opts.expect.nodeId : parentId, 'editor');
  const target = await authz(ctx);
  if (opts.expect ? target.type !== 'file' : target.type !== 'folder') {
    throw new AppError(400, opts.expect ? 'not_a_file' : 'not_a_folder');
  }
  const mime = sanitizeMime(opts.mime);
  const comment = opts.comment?.slice(0, 500) ?? null;

  const staged = await ctx.blobs.stage(body, { maxBytes: ctx.config.maxUploadBytes });
  try {
    await staged.prepare?.(); // slow remote upload happens outside the commit lock
    const result = await ctx.mutex.run(async () => {
      // Under the commit lock, so concurrent uploads cannot jointly overshoot; before commit, so a
      // rejected blob leaves nothing behind.
      await assertBlobFits(ctx, (await authz(ctx)).owner_id, staged);
      await staged.commit();
      try {
        return await recordUpload(); // `await` so a rejection is caught below
      } catch (err) {
        // The bytes are already in the store but no version will reference them (e.g. 409 conflict):
        // remove them now, or nothing ever would, since garbage collection works from database rows.
        if (!await one(ctx.db, 'SELECT 1 FROM blobs WHERE hash = ?', staged.hash)) await ctx.blobs.remove(staged.hash);
        throw err;
      }
      async function recordUpload() {
        return inTx(ctx, async (ctx) => {
        // Re-check inside the transaction: permissions may have changed while streaming.
        const parentNow = await authz(ctx);
        const existing = await one<NodeRow>(
          ctx.db,
          'SELECT * FROM nodes WHERE parent_id = ? AND name = ? AND deleted_at IS NULL',
          parentId,
          name,
        );
        if (opts.expect && existing?.id !== opts.expect.nodeId) {
          throw new AppError(409, 'version_conflict', 'The file was renamed, moved or deleted while you were editing');
        }
        if (existing && opts.createOnly) throw new AppError(409, 'name_conflict', 'An item with this name already exists');
        if (existing) {
          if (existing.type !== 'file') throw new AppError(409, 'name_conflict', 'A folder with this name exists');
          const cur = existing.current_version_id
            ? await one<VersionRow>(ctx.db, 'SELECT * FROM versions WHERE id = ?', existing.current_version_id)
            : undefined;
          if (cur?.blob_hash === staged.hash) return { nodeId: existing.id, unchanged: true };
          if (opts.expect && cur?.version_no !== opts.expect.version) {
            throw new AppError(409, 'version_conflict', 'Someone else saved a newer version');
          }
          await addVersion(ctx, existing, staged, mime, user.id, comment, null);
          return { nodeId: existing.id, unchanged: false };
        }
        const id = randomUUID();
        const now = Date.now();
        await run(
          ctx.db,
          "INSERT INTO nodes(id,parent_id,name,type,owner_id,created_at,updated_at) VALUES (?,?,?,'file',?,?,?)",
          id,
          parentId,
          name,
          parentNow.owner_id,
          now,
          now,
        );
        await addVersion(ctx, (await one<NodeRow>(ctx.db, 'SELECT * FROM nodes WHERE id = ?', id))!, staged, mime, user.id, comment, null);
        return { nodeId: id, unchanged: false };
        });
      }
    });
    const node = await nodeDtoById(ctx, result.nodeId, await effectiveRole(ctx, user.id, result.nodeId));
    if (!result.unchanged) {
      ctx.events.emit('file.uploaded', { userId: user.id, nodeId: result.nodeId, versionNo: node.version! });
    }
    return { node, unchanged: result.unchanged };
  } finally {
    await staged.abort();
  }
}

export async function listVersions(ctx: Ctx, user: User, nodeId: string): Promise<VersionDto[]> {
  const node = await requireRole(ctx, user.id, nodeId, 'viewer');
  if (node.type !== 'file') throw new AppError(400, 'not_a_file');
  return (await all<VersionRow & { created_by_name: string }>(
    ctx.db,
    `SELECT v.*, u.name AS created_by_name FROM versions v
     JOIN users u ON u.id = v.created_by
     WHERE v.node_id = ? ORDER BY v.version_no DESC`,
    nodeId,
  )).map((v) => versionDto(v, node.current_version_id));
}

/** Resolve the version to serve: a specific number or the current one. */
export async function resolveVersion(ctx: Ctx, node: NodeRow, versionNo?: number): Promise<VersionRow> {
  if (node.type !== 'file') throw new AppError(400, 'not_a_file');
  const v =
    versionNo === undefined
      ? node.current_version_id
        ? await one<VersionRow>(ctx.db, 'SELECT * FROM versions WHERE id = ?', node.current_version_id)
        : undefined
      : await one<VersionRow>(ctx.db, 'SELECT * FROM versions WHERE node_id = ? AND version_no = ?', node.id, versionNo);
  if (!v) throw notFound();
  return v;
}

export async function openDownload(ctx: Ctx, user: User, nodeId: string, versionNo?: number) {
  const node = await requireRole(ctx, user.id, nodeId, 'viewer');
  const version = await resolveVersion(ctx, node, versionNo);
  return { node, version, open: (range?: ByteRange) => ctx.blobs.open(version.blob_hash, range) };
}

/** Rollback never rewrites history: it appends a new version that points at the old content. */
export async function rollback(ctx: Ctx, user: User, nodeId: string, target: number, comment?: string): Promise<NodeDto> {
  const created = await inTx(ctx, async (ctx) => {
    const node = await requireRole(ctx, user.id, nodeId, 'editor');
    if (node.type !== 'file') throw new AppError(400, 'not_a_file');
    const old = await one<VersionRow>(ctx.db, 'SELECT * FROM versions WHERE node_id = ? AND version_no = ?', nodeId, target);
    if (!old) throw new AppError(404, 'version_not_found', 'Version not found');
    if (old.id === node.current_version_id) throw new AppError(409, 'already_current', 'Already the current version');
    return addVersion(
      ctx,
      node,
      { hash: old.blob_hash, size: old.size },
      old.mime,
      user.id,
      comment?.slice(0, 500) ?? `Rollback to v${target}`,
      target,
    );
  });
  ctx.events.emit('file.rolledBack', { userId: user.id, nodeId, fromVersion: target, versionNo: created.version_no });
  return nodeDtoById(ctx, nodeId, await effectiveRole(ctx, user.id, nodeId));
}

export async function moveNode(
  ctx: Ctx,
  user: User,
  nodeId: string,
  changes: { name?: string; parentId?: string },
): Promise<NodeDto> {
  await inTx(ctx, async (ctx) => {
    const node = await requireRole(ctx, user.id, nodeId, 'editor');
    if (node.parent_id === null) throw new AppError(400, 'cannot_modify_root');
    const name = changes.name === undefined ? node.name : validateName(changes.name);
    let parentId = node.parent_id;
    if (changes.parentId !== undefined && changes.parentId !== node.parent_id) {
      const dest = await requireRole(ctx, user.id, changes.parentId, 'editor');
      if (dest.type !== 'folder') throw new AppError(400, 'not_a_folder');
      if (dest.owner_id !== node.owner_id) {
        throw new AppError(400, 'cross_drive_move', 'Cannot move between different drives');
      }
      // A folder must not become its own descendant.
      for (let cur: string | null = dest.id; cur; ) {
        if (cur === node.id) throw new AppError(400, 'invalid_move', 'Cannot move a folder into itself');
        cur = (await one<{ parent_id: string | null }>(ctx.db, 'SELECT parent_id FROM nodes WHERE id = ?', cur))?.parent_id ?? null;
      }
      parentId = dest.id;
    }
    try {
      await run(ctx.db, 'UPDATE nodes SET name = ?, parent_id = ?, updated_at = ? WHERE id = ?', name, parentId, Date.now(), nodeId);
    } catch (err) {
      conflict(err);
    }
  });
  return nodeDtoById(ctx, nodeId, await effectiveRole(ctx, user.id, nodeId));
}

// ---------------------------------------------------------------- trash

export async function trashNode(ctx: Ctx, user: User, nodeId: string): Promise<void> {
  const node = await requireRole(ctx, user.id, nodeId, 'editor');
  if (node.parent_id === null) throw new AppError(400, 'cannot_modify_root');
  await run(ctx.db, 'UPDATE nodes SET deleted_at = ? WHERE id = ?', Date.now(), nodeId);
  ctx.events.emit('node.trashed', { userId: user.id, nodeId });
}

export async function restoreNode(ctx: Ctx, user: User, nodeId: string): Promise<NodeDto> {
  const node = await requireRole(ctx, user.id, nodeId, 'editor', { allowTrashed: true });
  if (node.deleted_at === null) throw new AppError(400, 'not_trashed');
  try {
    await run(ctx.db, 'UPDATE nodes SET deleted_at = NULL, updated_at = ? WHERE id = ?', Date.now(), nodeId);
  } catch (err) {
    conflict(err);
  }
  ctx.events.emit('node.restored', { userId: user.id, nodeId });
  return nodeDtoById(ctx, nodeId, await effectiveRole(ctx, user.id, nodeId));
}

/** Top-level trashed items of the user's own drive. */
export async function listTrash(ctx: Ctx, user: User): Promise<NodeDto[]> {
  return (await all<NodeJoinRow>(
    ctx.db,
    `${NODE_SELECT}
     WHERE n.owner_id = ? AND n.deleted_at IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM nodes p WHERE p.id = n.parent_id AND p.deleted_at IS NOT NULL)
     ORDER BY n.deleted_at DESC`,
    user.id,
  )).map((r) => toDto(r, 'owner'));
}

/** Permanently delete a trashed item (drive owner only). Blob data is reclaimed by `gcBlobs`. */
export async function purgeNode(ctx: Ctx, user: User, nodeId: string): Promise<void> {
  const node = await requireRole(ctx, user.id, nodeId, 'owner', { allowTrashed: true });
  if (node.deleted_at === null) throw new AppError(400, 'not_trashed', 'Move to trash first');
  await run(ctx.db, 'DELETE FROM nodes WHERE id = ?', nodeId); // cascades to children, versions, grants, shares
  ctx.events.emit('node.purged', { userId: user.id, nodeId });
}

/**
 * Permanently delete several trashed items of the user's own drive at once: the chosen `ids`, or everything in the trash when `ids` is
 * undefined. Ids that are not in the trash are ignored (nothing else can be deleted through this). Returns how many were deleted.
 */
export async function purgeTrash(ctx: Ctx, user: User, ids?: string[]): Promise<number> {
  const chosen = ids ? new Set(ids) : null;
  let n = 0;
  for (const item of await listTrash(ctx, user)) {
    if (chosen && !chosen.has(item.id)) continue;
    await purgeNode(ctx, user, item.id);
    n++;
  }
  return n;
}

// ---------------------------------------------------------------- GC

/**
 * Delete blob files that no version references. Runs under the same mutex as
 * "commit blob + reference it", so it can never delete content a concurrent
 * upload is about to reference.
 */
export async function gcBlobs(ctx: Ctx, opts: { graceMs?: number } = {}): Promise<number> {
  const graceMs = opts.graceMs ?? 60 * 60 * 1000;
  return ctx.mutex.run(async () => {
    const now = Date.now();
    await run(
      ctx.db,
      `UPDATE blobs SET orphaned_at = ?
       WHERE orphaned_at IS NULL AND NOT EXISTS (SELECT 1 FROM versions v WHERE v.blob_hash = blobs.hash)`,
      now,
    );
    const stale = await all<{ hash: string }>(
      ctx.db,
      `SELECT hash FROM blobs
       WHERE orphaned_at IS NOT NULL AND orphaned_at <= ?
         AND NOT EXISTS (SELECT 1 FROM versions v WHERE v.blob_hash = blobs.hash)`,
      now - graceMs,
    );
    for (const { hash } of stale) {
      await ctx.blobs.remove(hash);
      await run(ctx.db, 'DELETE FROM blobs WHERE hash = ?', hash);
    }
    return stale.length;
  });
}

export { atLeast };
