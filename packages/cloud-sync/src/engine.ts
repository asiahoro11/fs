import { createHash, randomUUID } from 'node:crypto';
import { AppError, all, files, one, requireRole, run, type Ctx, type User } from '@fs/core';
import type { CloudProvider, RemoteItem } from './provider';

export interface SyncPair {
  id: string;
  userId: string;
  localNodeId: string;
  remoteRoot: string;
}

export interface SyncReport {
  uploaded: number;
  downloaded: number;
  conflicts: number;
  trashedRemote: number;
  trashedLocal: number;
  /** Per-item problems; the run goes on past them. */
  errors: string[];
  /** Deletions were held back because too much seemed to vanish at once (a listing glitch must not wipe a drive). */
  deletionsHeld: boolean;
}

interface State {
  local_id: string;
  remote_id: string;
  type: 'file' | 'folder';
  local_hash: string | null;
  remote_rev: string | null;
}
interface Local {
  id: string;
  name: string;
  type: 'file' | 'folder';
  hash: string | null;
  mime: string | null;
}

/** Holding back deletions: more than this share of tracked items (and more than MIN_GUARD) gone in one run. */
const GUARD_SHARE = 0.5;
const MIN_GUARD = 10;

const NAME_RE = /^(.*?)(\.[^.]*)?$/;
const conflictName = (name: string, now: Date): string => {
  const m = NAME_RE.exec(name)!;
  return `${m[1]} (sync conflict ${now.toISOString().slice(0, 10)})${m[2] ?? ''}`;
};

async function localChildren(ctx: Ctx, folderId: string): Promise<Local[]> {
  return all<Local>(
    ctx.db,
    `SELECT n.id, n.name, n.type, v.blob_hash AS hash, v.mime
     FROM nodes n LEFT JOIN versions v ON v.id = n.current_version_id
     WHERE n.parent_id = ? AND n.deleted_at IS NULL`,
    folderId,
  );
}

async function currentHash(ctx: Ctx, nodeId: string): Promise<string | null> {
  return (await one<{ h: string }>(ctx.db, 'SELECT v.blob_hash AS h FROM nodes n JOIN versions v ON v.id = n.current_version_id WHERE n.id = ?', nodeId))?.h ?? null;
}

/**
 * One two-way pass over a folder pair. State-based: `sync_items` remembers, per item, the content each side had at the
 * last sync, so a change is "differs from what we last saw" on that side alone and no clocks are compared.
 *   - changed on one side only: copied to the other;
 *   - changed on both: the local file stays, the remote content is kept next to it as a "sync conflict" copy;
 *   - deleted on one side: the other side is trashed, unless it changed meanwhile (then it is restored instead);
 *   - moved or renamed: seen as a delete plus a new item (trash is recoverable on both sides).
 */
export async function syncPair(ctx: Ctx, user: User, pair: SyncPair, remote: CloudProvider, now = new Date()): Promise<SyncReport> {
  const report: SyncReport = { uploaded: 0, downloaded: 0, conflicts: 0, trashedRemote: 0, trashedLocal: 0, errors: [], deletionsHeld: false };
  const states = new Map<string, State>(
    (await all<State>(ctx.db, 'SELECT local_id, remote_id, type, local_hash, remote_rev FROM sync_items WHERE pair_id = ?', pair.id)).map((s) => [s.local_id, s]),
  );
  const tracked = states.size;
  const deletions: Array<() => Promise<void>> = [];

  const save = async (s: State): Promise<void> => {
    await run(
      ctx.db,
      `INSERT INTO sync_items(pair_id,local_id,remote_id,type,local_hash,remote_rev) VALUES (?,?,?,?,?,?)
       ON CONFLICT(pair_id,local_id) DO UPDATE SET remote_id = excluded.remote_id, local_hash = excluded.local_hash, remote_rev = excluded.remote_rev`,
      pair.id, s.local_id, s.remote_id, s.type, s.local_hash, s.remote_rev,
    );
  };
  const forget = async (localId: string): Promise<void> => {
    await run(ctx.db, 'DELETE FROM sync_items WHERE pair_id = ? AND local_id = ?', pair.id, localId);
  };
  const guard = async (what: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (e) {
      report.errors.push(`${what}: ${(e as Error).message}`);
    }
  };

  const toRemote = async (l: Local, parentRemote: string, existingId?: string): Promise<RemoteItem> => {
    const dl = await files.openDownload(ctx, user, l.id);
    const item = await remote.upload(parentRemote, l.name, dl.open(), l.mime ?? 'application/octet-stream', existingId, Number(dl.version.size));
    await save({ local_id: l.id, remote_id: item.id, type: 'file', local_hash: l.hash, remote_rev: item.rev });
    report.uploaded++;
    return item;
  };
  const toLocal = async (r: RemoteItem, parentLocal: string, name = r.name): Promise<string> => {
    const up = await files.uploadFile(ctx, user, parentLocal, name, await remote.download(r.id), { comment: 'Cloud sync' });
    report.downloaded++;
    return up.node.id;
  };

  async function walk(localFolder: string, remoteFolder: string): Promise<void> {
    const locals = await localChildren(ctx, localFolder);
    const remotes = await remote.list(remoteFolder);
    const localById = new Map(locals.map((l) => [l.id, l]));
    const remoteById = new Map(remotes.map((r) => [r.id, r]));
    const usedRemote = new Set<string>();
    const seenLocal = new Set<string>();

    // Items we already track under this folder (their state names a remote id that lives here or used to).
    const tracked_here = [...states.values()].filter((s) => localById.has(s.local_id) || remoteById.has(s.remote_id));

    for (const s of tracked_here) {
      const l = localById.get(s.local_id);
      const r = remoteById.get(s.remote_id);
      if (l) seenLocal.add(l.id);
      if (r) usedRemote.add(r.id);
      await guard(l?.name ?? r!.name, async () => {
        if (l && r) {
          if (l.type === 'folder') return walk(l.id, r.id);
          const lChanged = l.hash !== s.local_hash;
          const rChanged = r.rev !== s.remote_rev;
          if (lChanged && rChanged) {
            if (l.hash !== null && (await sameContent(l, r))) return save({ ...s, local_hash: l.hash, remote_rev: r.rev });
            // Both sides edited: nothing may be lost. The remote content is kept as a copy beside the local file.
            await toLocal(r, localFolder, conflictName(l.name, now)); // untracked: the next pass uploads it as a new file
            await toRemote(l, remoteFolder, r.id);
            report.conflicts++;
          } else if (lChanged) await toRemote(l, remoteFolder, r.id);
          else if (rChanged) {
            const id = await toLocal(r, localFolder, l.name);
            await save({ local_id: id, remote_id: r.id, type: 'file', local_hash: await currentHash(ctx, id), remote_rev: r.rev });
          }
        } else if (!l && r) {
          // Deleted locally. Remote unchanged -> delete it there too; changed -> keep it and bring it back.
          if (s.type === 'folder' || r.rev === s.remote_rev) {
            deletions.push(async () => {
              await remote.trash(r.id);
              await forget(s.local_id);
              report.trashedRemote++;
            });
          } else {
            await forget(s.local_id);
            const id = await toLocal(r, localFolder);
            await save({ local_id: id, remote_id: r.id, type: 'file', local_hash: await currentHash(ctx, id), remote_rev: r.rev });
          }
        } else if (l && !r) {
          // Deleted remotely. Local unchanged -> trash it here too; changed -> keep it and upload it again.
          if (l.type === 'folder' || l.hash === s.local_hash) {
            deletions.push(async () => {
              await files.trashNode(ctx, user, l.id);
              await forget(l.id);
              report.trashedLocal++;
            });
          } else {
            await forget(l.id);
            await toRemote(l, remoteFolder);
          }
        } else {
          await forget(s.local_id); // gone on both sides
        }
      });
    }

    // New on the local side.
    for (const l of locals) {
      if (seenLocal.has(l.id)) continue;
      await guard(l.name, async () => {
        const same = remotes.find((r) => !usedRemote.has(r.id) && r.name === l.name && r.type === l.type);
        if (same) {
          usedRemote.add(same.id);
          if (l.type === 'folder') {
            await save({ local_id: l.id, remote_id: same.id, type: 'folder', local_hash: null, remote_rev: null });
            states.set(l.id, { local_id: l.id, remote_id: same.id, type: 'folder', local_hash: null, remote_rev: null });
            return walk(l.id, same.id);
          }
          // Same name on both sides, first sight: equal content adopts, different content is a conflict.
          if (await sameContent(l, same)) return save({ local_id: l.id, remote_id: same.id, type: 'file', local_hash: l.hash, remote_rev: same.rev });
          await toLocal(same, localFolder, conflictName(l.name, now));
          await toRemote(l, remoteFolder, same.id);
          report.conflicts++;
          return;
        }
        if (l.type === 'folder') {
          const made = await remote.mkdir(remoteFolder, l.name);
          const st: State = { local_id: l.id, remote_id: made.id, type: 'folder', local_hash: null, remote_rev: null };
          await save(st);
          states.set(l.id, st);
          return walk(l.id, made.id);
        }
        await toRemote(l, remoteFolder);
      });
    }

    // New on the remote side.
    for (const r of remotes) {
      if (usedRemote.has(r.id)) continue;
      await guard(r.name, async () => {
        if (r.type === 'folder') {
          const made = await files.createFolder(ctx, user, localFolder, r.name);
          const st: State = { local_id: made.id, remote_id: r.id, type: 'folder', local_hash: null, remote_rev: null };
          await save(st);
          states.set(made.id, st);
          return walk(made.id, r.id);
        }
        const id = await toLocal(r, localFolder);
        await save({ local_id: id, remote_id: r.id, type: 'file', local_hash: await currentHash(ctx, id), remote_rev: r.rev });
      });
    }
  }

  /** Both sides claim a change: compare the real bytes (the local hash is SHA-256; providers use their own checksums). */
  async function sameContent(l: Local, r: RemoteItem): Promise<boolean> {
    if (l.hash === null) return false;
    const h = createHash('sha256');
    for await (const chunk of await remote.download(r.id)) h.update(chunk as Buffer);
    return h.digest('hex') === l.hash;
  }

  await walk(pair.localNodeId, pair.remoteRoot);

  // Deletions run last, and only when they look deliberate.
  if (deletions.length > MIN_GUARD && deletions.length > tracked * GUARD_SHARE) {
    report.deletionsHeld = true;
  } else {
    for (const d of deletions) await guard('delete', d);
  }
  await run(ctx.db, 'UPDATE sync_pairs SET last_run_at = ?, last_error = ? WHERE id = ?', Date.now(), report.errors[0] ?? (report.deletionsHeld ? 'deletions_held' : null), pair.id);
  return report;
}

export async function createPair(ctx: Ctx, user: User, input: { provider: string; localNodeId: string; remoteRoot: string; credentials?: string }): Promise<SyncPair> {
  const node = await requireRole(ctx, user.id, input.localNodeId, 'editor'); // sync writes into it
  if (node.type !== 'folder') throw new AppError(400, 'not_a_folder');
  const id = randomUUID();
  await run(ctx.db, 'INSERT INTO sync_pairs(id,user_id,provider,local_node_id,remote_root,credentials,created_at) VALUES (?,?,?,?,?,?,?)', id, user.id, input.provider, input.localNodeId, input.remoteRoot, input.credentials ?? null, Date.now());
  return { id, userId: user.id, localNodeId: input.localNodeId, remoteRoot: input.remoteRoot };
}
