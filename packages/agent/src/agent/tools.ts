import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { AppError, all, files, one, run, type Ctx, type User } from '@fs/core';
import { markdownToDocx } from './docs/word';
import { markdownToPdf } from './docs/pdf';
import { audit, getGrant, inScope, levelAtLeast, loadActive, type Grant, type Level } from './grants';

export interface AgentNode {
  id: string;
  parentId: string | null;
  name: string;
  type: 'file' | 'folder';
  size: number | null;
  mime: string | null;
  updatedAt: number;
}
export interface Pending {
  id: string;
  summary: string;
  expiresAt: number;
}

const toAgentNode = (n: files.NodeDto): AgentNode => ({ id: n.id, parentId: n.parentId, name: n.name, type: n.type, size: n.size, mime: n.mime, updatedAt: n.updatedAt });

export const PENDING_TTL_MS = 5 * 60 * 1000;
const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|ya?ml|toml|ini|log|xml|html?|css|js|mjs|ts|tsx|jsx|py|sh|sql|tex|rst)$/i;
const looksText = (n: { name: string; mime: string | null }): boolean =>
  (n.mime ?? '').startsWith('text/') || /^application\/(json|xml|x-yaml|yaml|javascript|x-sh|sql)/.test(n.mime ?? '') || TEXT_EXT.test(n.name);
const likeEscape = (s: string): string => s.replace(/[\\%_]/g, (c) => '\\' + c);

async function readAll(stream: Readable, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of stream) {
    const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
    chunks.push(b);
    n += b.length;
    if (n > max) break;
  }
  return Buffer.concat(chunks).subarray(0, max);
}

export interface AgentToolsOptions {
  /** Largest amount of a file `readText` hands to the model (bytes). */
  maxReadBytes?: number;
  /** Largest text `writeText` accepts (bytes). */
  maxWriteBytes?: number;
  /** Largest file a chat may drop into the inbox (bytes). */
  maxReceiveBytes?: number;
  /** Largest image or PDF handed to the model to look at (bytes). */
  maxViewBytes?: number;
  /** A TrueType/OpenType font with Chinese characters, for PDFs. */
  pdfFont?: string | undefined;
  /** Fonts to try when `pdfFont` is missing (default: the usual system places). Tests pass none. */
  pdfFontFallbacks?: string[];
}

export const INBOX = 'inbox';
const IMAGE_MIME = /^image\/(jpeg|png|gif|webp)$/;
const cleanName = (s: string): string => s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '').trim().slice(0, 150) || 'file';

/**
 * What the AI agent may do, and nothing else. Each call names a GRANT (not a person): the grant fixes the account, the highest
 * level (read < write < delete) and ONE folder subtree. Every call, in this order:
 *   1. the grant must be live (not revoked, not expired, account active)      -> 403 grant_invalid / account_unavailable
 *   2. its level must cover the action                                        -> 403 level_too_low
 *   3. every node named must lie inside the grant's folder, not in the trash  -> 403 out_of_scope
 *   4. only then core's own service runs, as that person: their permissions, quota and version history all still apply
 * and the outcome (success or refusal) is written to the audit log. Moving to the trash is two steps: `requestTrash` only
 * records what would happen; nothing changes until `confirm` (which the chat layer calls after the person says yes).
 */
export function createAgentTools(ctx: Ctx, options: AgentToolsOptions = {}) {
  const maxRead = options.maxReadBytes ?? 200 * 1024;
  const maxWrite = options.maxWriteBytes ?? 1024 * 1024;
  const maxReceive = options.maxReceiveBytes ?? 15 * 1024 * 1024;
  const maxView = options.maxViewBytes ?? 8 * 1024 * 1024;

  async function guarded<T>(
    grantId: string,
    action: string,
    need: Level,
    nodes: Array<string | undefined> | ((g: Grant) => Array<string | undefined>),
    detail: string | null,
    fn: (g: { grant: Grant; user: User }) => Promise<T>,
  ): Promise<T> {
    let g: { grant: Grant; user: User };
    try {
      g = await loadActive(ctx, grantId);
    } catch (err) {
      // A revoked or expired grant still being used is worth a line in its owner's log. An unknown id has no owner to tell.
      const known = await getGrant(ctx, grantId).catch(() => null);
      if (known) await audit(ctx, { id: known.id, userId: known.userId }, action, null, detail, `refused: ${err instanceof AppError ? err.code : 'error'}`).catch(() => {});
      throw err;
    }
    const nodeIds = typeof nodes === 'function' ? nodes(g.grant) : nodes;
    const who = { id: g.grant.id, userId: g.user.id };
    try {
      if (!levelAtLeast(g.grant.level, need)) throw new AppError(403, 'level_too_low', `This grant is "${g.grant.level}"; "${need}" is needed`);
      for (const id of nodeIds) {
        if (id !== undefined && !(await inScope(ctx, g.grant.rootNodeId, id))) throw new AppError(403, 'out_of_scope', 'That is outside the folder this grant covers');
      }
      const result = await fn(g);
      await audit(ctx, who, action, nodeIds.find((i) => i !== undefined) ?? null, detail, 'ok');
      return result;
    } catch (err) {
      const code = err instanceof AppError ? err.code : 'error';
      await audit(ctx, who, action, nodeIds.find((i) => i !== undefined) ?? null, detail, `refused: ${code}`).catch(() => {});
      throw err;
    }
  }

  return {
    /** The folder the grant covers, or one of its subfolders (default: the grant's own folder). */
    list: (grantId: string, folderId?: string) =>
      guarded(grantId, 'list', 'read', (g) => [folderId ?? g.rootNodeId], null, async ({ grant, user }) => {
        const r = await files.listChildren(ctx, user, folderId ?? grant.rootNodeId);
        return { folder: toAgentNode(r.node), items: r.children.map(toAgentNode) };
      }),

    /** Find files and folders by part of their name, anywhere below the grant's folder. */
    search: (grantId: string, query: string, limit = 20) =>
      guarded(grantId, 'search', 'read', [], `"${query.slice(0, 80)}"`, async ({ grant }) => {
        const q = query.trim();
        if (!q) throw new AppError(400, 'empty_query', 'Give a name to look for');
        const rows = await all<{ id: string; parent_id: string | null; name: string; type: 'file' | 'folder'; updated_at: number }>(
          ctx.db,
          `WITH RECURSIVE sub(id) AS (
             SELECT id FROM nodes WHERE id = ?1 AND deleted_at IS NULL
             UNION ALL
             SELECT n.id FROM nodes n JOIN sub ON n.parent_id = sub.id WHERE n.deleted_at IS NULL
           )
           SELECT n.id, n.parent_id, n.name, n.type, n.updated_at FROM nodes n JOIN sub ON sub.id = n.id
           WHERE n.id <> ?1 AND lower(n.name) LIKE ?2 ESCAPE '\\' ORDER BY n.name LIMIT ?3`,
          grant.rootNodeId,
          `%${likeEscape(q.toLowerCase())}%`,
          Math.min(Math.max(1, Math.floor(limit)), 100),
        );
        return rows.map((r) => ({ id: r.id, parentId: r.parent_id, name: r.name, type: r.type, updatedAt: Number(r.updated_at) }));
      }),

    /** The beginning of a text file (up to `maxReadBytes`). Binary files are refused: the model gets text, not bytes. */
    readText: (grantId: string, nodeId: string) =>
      guarded(grantId, 'read', 'read', [nodeId], null, async ({ user }) => {
        const { node, version, open } = await files.openDownload(ctx, user, nodeId);
        if (node.type !== 'file') throw new AppError(400, 'not_a_file');
        if (!looksText({ name: node.name, mime: version.mime })) throw new AppError(415, 'not_text', 'Only text files can be read');
        const size = Number(version.size);
        const buf = await readAll(open(size > 0 ? { start: 0, end: Math.min(size, maxRead + 1) - 1 } : undefined), maxRead);
        if (buf.includes(0)) throw new AppError(415, 'not_text', 'Only text files can be read');
        return { name: node.name, text: buf.toString('utf8'), truncated: size > maxRead, size };
      }),

    mkdir: (grantId: string, parentId: string, name: string) =>
      guarded(grantId, 'mkdir', 'write', [parentId], name, async ({ user }) => toAgentNode(await files.createFolder(ctx, user, parentId, name))),

    /** Save text as a file. Over an existing name it adds a NEW VERSION (history keeps the old one); it never replaces silently. */
    writeText: (grantId: string, parentId: string, name: string, text: string) =>
      guarded(grantId, 'write', 'write', [parentId], name, async ({ grant, user }) => {
        const bytes = Buffer.from(text, 'utf8');
        if (bytes.length > maxWrite) throw new AppError(413, 'too_large', `At most ${maxWrite} bytes of text at a time`);
        const r = await files.uploadFile(ctx, user, parentId, name, Readable.from([bytes]), { mime: 'text/plain', comment: `Saved by agent "${grant.label}"` });
        return { node: toAgentNode(r.node), unchanged: r.unchanged };
      }),

    /**
     * A file the person sent from a chat app: kept as-is in the folder "inbox" inside the grant's folder (made if missing), under a
     * name that does not collide with anything there, so an original is never overwritten. The model never sees it unless asked to.
     */
    receive: (grantId: string, name: string, mime: string, data: Buffer) =>
      guarded(grantId, 'receive', 'write', [], cleanName(name), async ({ grant, user }) => {
        if (data.length > maxReceive) throw new AppError(413, 'too_large', `At most ${Math.floor(maxReceive / 1048576)} MB per file`);
        const root = await files.listChildren(ctx, user, grant.rootNodeId);
        const inbox = root.children.find((n) => n.type === 'folder' && n.name === INBOX) ?? (await files.createFolder(ctx, user, grant.rootNodeId, INBOX));
        const taken = new Set((await files.listChildren(ctx, user, inbox.id)).children.map((n) => n.name.toLowerCase()));
        const base = cleanName(name);
        const dot = base.lastIndexOf('.');
        const [stem, ext] = dot > 0 ? [base.slice(0, dot), base.slice(dot)] : [base, ''];
        let final = base;
        for (let i = 2; taken.has(final.toLowerCase()); i++) final = `${stem} (${i})${ext}`;
        const r = await files.uploadFile(ctx, user, inbox.id, final, Readable.from([data]), { mime: mime || 'application/octet-stream', comment: `Received by agent "${grant.label}"` });
        return { ...toAgentNode(r.node), inboxId: inbox.id };
      }),

    /** An image or a PDF for the model to LOOK at (it reads photos, scans, handwriting). Text files go through readText instead. */
    view: (grantId: string, nodeId: string) =>
      guarded(grantId, 'view', 'read', [nodeId], null, async ({ user }) => {
        const { node, version, open } = await files.openDownload(ctx, user, nodeId);
        if (node.type !== 'file') throw new AppError(400, 'not_a_file');
        const lower = node.name.toLowerCase();
        const mime = IMAGE_MIME.test(version.mime ?? '')
          ? version.mime!
          : /\.jpe?g$/.test(lower) ? 'image/jpeg' : /\.png$/.test(lower) ? 'image/png' : /\.gif$/.test(lower) ? 'image/gif' : /\.webp$/.test(lower) ? 'image/webp'
          : version.mime === 'application/pdf' || lower.endsWith('.pdf') ? 'application/pdf' : null;
        if (!mime) throw new AppError(415, 'not_viewable', 'Only images (jpeg, png, gif, webp) and PDFs can be looked at');
        if (Number(version.size) > maxView) throw new AppError(413, 'too_large', `Too large to look at (limit ${Math.floor(maxView / 1048576)} MB)`);
        const buf = await readAll(open(), maxView + 1);
        return { name: node.name, mime, data: buf };
      }),

    /**
     * Make a Word and/or PDF document from Markdown text and save it as a NEW file next to a name that is free (an existing document
     * is never replaced). Needs write access, like any save.
     */
    writeDocument: (grantId: string, parentId: string, name: string, markdown: string, formats: Array<'docx' | 'pdf'>) =>
      guarded(grantId, 'document', 'write', [parentId], cleanName(name), async ({ grant, user }) => {
        if (Buffer.byteLength(markdown, 'utf8') > maxWrite) throw new AppError(413, 'too_large', `At most ${maxWrite} bytes of text at a time`);
        const title = cleanName(name).replace(/\.(docx|pdf)$/i, '');
        const taken = new Set((await files.listChildren(ctx, user, parentId)).children.map((n) => n.name.toLowerCase()));
        let stem = title;
        for (let i = 2; formats.some((f) => taken.has(`${stem}.${f}`.toLowerCase())); i++) stem = `${title} (${i})`;
        // Make everything first: if one format cannot be made (no Chinese font for the PDF), nothing is saved half-way.
        const made: Array<{ f: 'docx' | 'pdf'; data: Buffer }> = [];
        for (const f of formats) made.push({ f, data: f === 'docx' ? await markdownToDocx(markdown, title) : await markdownToPdf(markdown, title, options.pdfFont, options.pdfFontFallbacks) });
        const out: AgentNode[] = [];
        for (const { f, data } of made) {
          const mime = f === 'docx' ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' : 'application/pdf';
          const r = await files.uploadFile(ctx, user, parentId, `${stem}.${f}`, Readable.from([data]), { mime, comment: `Made by agent "${grant.label}"` });
          out.push(toAgentNode(r.node));
        }
        return out;
      }),

    /** Rename and/or move. Both the item and the destination folder must be inside the grant's folder. */
    move: (grantId: string, nodeId: string, changes: { name?: string; parentId?: string }) =>
      guarded(grantId, 'move', 'write', [nodeId, changes.parentId], changes.name ?? null, async ({ user }) => toAgentNode(await files.moveNode(ctx, user, nodeId, changes))),

    /** Step 1 of deleting: describe it and wait. Nothing is changed yet. */
    requestTrash: (grantId: string, nodeId: string): Promise<Pending> =>
      guarded(grantId, 'trash.request', 'delete', [nodeId], null, async ({ grant }) => {
        if (nodeId === grant.rootNodeId) throw new AppError(400, 'cannot_trash_grant_root', "The grant's own folder cannot be deleted through it");
        const n = await files.nodeDtoById(ctx, nodeId);
        const p: Pending = { id: randomUUID(), summary: `Move ${n.type} "${n.name}" to the trash`, expiresAt: Date.now() + PENDING_TTL_MS };
        await run(ctx.db, 'INSERT INTO agent_pending(id,grant_id,action,node_id,summary,expires_at) VALUES (?,?,?,?,?,?)', p.id, grant.id, 'trash', nodeId, p.summary, p.expiresAt);
        return p;
      }),

    /** Step 2: the person said yes. Works once, within five minutes, only for the grant that asked, and re-checks scope and level. */
    confirm: async (grantId: string, pendingId: string): Promise<{ summary: string }> => {
      const row = await one<{ node_id: string; summary: string; expires_at: number; done_at: number | null }>(
        ctx.db,
        'SELECT node_id, summary, expires_at, done_at FROM agent_pending WHERE id = ? AND grant_id = ?',
        pendingId,
        grantId,
      );
      if (!row || row.done_at !== null || Number(row.expires_at) <= Date.now()) throw new AppError(404, 'no_pending', 'Nothing waiting for confirmation (expired, already done, or not yours)');
      return guarded(grantId, 'trash.confirm', 'delete', [row.node_id], row.summary, async ({ user }) => {
        // Claim it first: two confirmations racing cannot both pass.
        const claimed = await run(ctx.db, 'UPDATE agent_pending SET done_at = ? WHERE id = ? AND done_at IS NULL', Date.now(), pendingId);
        if (claimed.changes !== 1) throw new AppError(404, 'no_pending', 'Already confirmed');
        await files.trashNode(ctx, user, row.node_id);
        return { summary: row.summary };
      });
    },

    cancel: async (grantId: string, pendingId: string): Promise<void> => {
      const { grant, user } = await loadActive(ctx, grantId);
      const r = await run(ctx.db, 'UPDATE agent_pending SET done_at = ? WHERE id = ? AND grant_id = ? AND done_at IS NULL', Date.now(), pendingId, grantId);
      await audit(ctx, { id: grant.id, userId: user.id }, 'trash.cancel', null, null, r.changes === 1 ? 'ok' : 'refused: no_pending');
    },
  };
}

export type AgentTools = ReturnType<typeof createAgentTools>;
