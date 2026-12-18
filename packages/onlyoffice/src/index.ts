import { createHmac } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Context, Hono } from 'hono';
import { AppError, atLeast, auth, clientIp, effectiveRole, files, sharing, type Ctx, type Env, type Plugin, type User } from '@fs/core';
import { officeConfigFromEnv, type OfficeConfig, type OfficeEngine } from './config';
import { OFFICE_EDIT_EXTENSIONS, OFFICE_VIEW_EXTENSIONS, extensionOf, officeFormat } from './formats';
import { signJwt, verifyJwt } from './jwt';
import { attachOfficeProxyUpgrade, proxyOfficeHttp } from './proxy';
import { HOLDABLE_STATUSES, getFor, holdFile, listFor, recoveryFile, removeEntry, sweep } from './recovery';
import {
  OFFICEEDITOR_PROXY_PATH,
  getOfficeAdminStatus,
  resetOfficeSettings,
  resolveOfficeConfig,
  saveOfficeSettings,
  testOfficeConnection,
  type OfficeAdminInput,
} from './settings';

export { officeConfigFromEnv, type OfficeConfig, type OfficeEngine } from './config';
export { signJwt, verifyJwt } from './jwt';
export { officeFormat } from './formats';
export { attachOfficeProxyUpgrade } from './proxy';
export {
  OFFICEEDITOR_PROXY_PATH,
  getOfficeAdminStatus,
  resetOfficeSettings,
  resolveOfficeConfig,
  saveOfficeSettings,
  testOfficeConnection,
  type OfficeAdminDto,
  type OfficeAdminInput,
  type OfficeEditorMode,
} from './settings';

const FILE_TOKEN_TTL_S = 10 * 60;
/** A callback URL is fixed for the whole editing session, which can last hours. */
const CALLBACK_TOKEN_TTL_S = 24 * 3600;
/** Where Document Server keeps files it hands back; nothing else is ever fetched. */
const CACHE_PATH = '/cache/files/';

// Document Server callback statuses we act on (https://api.onlyoffice.com/docs/docs-api/usage-api/callback-handler/)
const STATUS_READY_TO_SAVE = 2;

const ok = (c: Context) => c.json({ error: 0 });
const refuse = (c: Context, status: 400 | 403 = 403) => c.json({ error: 1 }, status);

/**
 * OnlyOffice Docs integration: opens .docx/.xlsx/.pptx/.odt/.ods/.odp (and views legacy formats / PDF)
 * in the browser and saves edits back as ONE new version per editing session.
 *
 * Two independent credentials protect the two server-to-server calls Document Server makes:
 *  - our own short-lived signed token in the URL (scoped to one file, one user, one purpose), and
 *  - Document Server's JWT (signed with the shared secret) on the request itself.
 */
export function officePlugin(cfg: OfficeConfig, env: Record<string, string | undefined> = process.env): Plugin {
  // Our access tokens use a key derived from the shared secret, so a JWT issued for the editor config or
  // by Document Server can never be replayed as one of ours (and vice versa).
  const tokenSecret = createHmac('sha256', cfg.jwtSecret).update('fs-onlyoffice-access-token-v1').digest('hex');
  const mint = (claims: Record<string, unknown>, ttlS: number) =>
    signJwt({ ...claims, exp: Math.floor(Date.now() / 1000) + ttlS }, tokenSecret);
  const readToken = (c: Context, kind: 'file' | 'cb' | 'sfile') => {
    const claims = verifyJwt(c.req.query('t') ?? '', tokenSecret);
    return claims && claims.k === kind && typeof claims.n === 'string' && typeof claims.u === 'string' ? claims : null;
  };
  const originHint = (c: Context): string | undefined => {
    const host = c.req.header('x-forwarded-host') || c.req.header('host');
    if (!host) return undefined;
    const proto = (c.req.header('x-forwarded-proto') || new URL(c.req.url).protocol.replace(':', '')).split(',')[0]!.trim();
    return `${proto}://${host.split(',')[0]!.trim()}`;
  };

  /** Document Server's JWT: in the configured header, or in the body's `token` field. Returns the signed data. */
  const readDocumentServerData = (c: Context, body: Record<string, unknown>, secrets: string[]): Record<string, unknown> | null => {
    const header = c.req.header(cfg.jwtHeader);
    const raw = header ? header.replace(/^Bearer\s+/i, '') : typeof body.token === 'string' ? body.token : '';
    if (!raw) return null;
    let claims: Record<string, unknown> | null = null;
    for (const secret of new Set(secrets.filter(Boolean))) {
      claims = verifyJwt(raw, secret);
      if (claims) break;
    }
    if (!claims) return null;
    // Header mode wraps the body as {payload: …}; body mode signs the body itself. Trust ONLY signed fields.
    const data = claims.payload && typeof claims.payload === 'object' ? (claims.payload as Record<string, unknown>) : claims;
    return typeof data.key === 'string' && typeof data.status === 'number' ? data : null;
  };

  return {
    name: 'onlyoffice',
    setup(ctx: Ctx, app: Hono<Env>) {
      // Admin Office engine switch (OnlyOffice vs OfficeEditor) and URL settings.
      app.get('/api/admin/office', async (c) =>
        c.json(await getOfficeAdminStatus(ctx, c.get('user'), cfg, env, originHint(c))),
      );
      app.put('/api/admin/office', async (c) => {
        const input = (await c.req.json().catch(() => null)) as OfficeAdminInput | null;
        if (!input || typeof input !== 'object') throw new AppError(400, 'invalid_json', 'Body must be valid JSON');
        return c.json(await saveOfficeSettings(ctx, c.get('user'), input, cfg, env, originHint(c)));
      });
      app.delete('/api/admin/office', async (c) =>
        c.json(await resetOfficeSettings(ctx, c.get('user'), cfg, env, originHint(c))),
      );
      app.post('/api/admin/office/test', async (c) => {
        const body = (await c.req.json().catch(() => ({}))) as { engine?: OfficeEngine };
        const resolved = await resolveOfficeConfig(ctx, cfg, env, originHint(c));
        const engine: OfficeEngine = body.engine === 'officeeditor' || body.engine === 'onlyoffice' ? body.engine : resolved.engine;
        return c.json(await testOfficeConnection(ctx, c.get('user'), engine, cfg, env, originHint(c)));
      });
      // Held edits that could not be saved yet (see recovery.ts). Visible to the editor, the drive owner and admins.
      app.get('/api/office/recovery', async (c) => c.json({ entries: await listFor(ctx, c.get('user')) }));
      app.get('/api/office/recovery/:id/file', async (c) => {
        const r = await getFor(ctx, c.get('user'), c.req.param('id'));
        return new Response(Readable.toWeb(createReadStream(recoveryFile(ctx, r.id))) as ReadableStream, {
          headers: {
            'Content-Type': r.mime,
            'Content-Length': String(r.size),
            'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(r.node_name)}`,
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'private, no-store',
          },
        });
      });
      app.post('/api/office/recovery/:id/retry', async (c) => {
        const user = c.get('user');
        const r = await getFor(ctx, user, c.req.param('id'));
        const meta = await files.nodeMeta(ctx, r.node_id);
        if (!meta || meta.deleted || meta.parent_id === null) throw new AppError(404, 'not_found', 'The file no longer exists. Restore it from the trash first, or download the held copy');
        const { version } = await files.openDownload(ctx, user, r.node_id);
        await store(ctx, user, { id: meta.id, parent_id: meta.parent_id, name: meta.name }, r.mime, r.base_version, version.version_no, recoveryFile(ctx, r.id), 'Recovered edit (OnlyOffice)');
        await removeEntry(ctx, r.id);
        return c.body(null, 204);
      });
      app.delete('/api/office/recovery/:id', async (c) => {
        await removeEntry(ctx, (await getFor(ctx, c.get('user'), c.req.param('id'))).id);
        return c.body(null, 204);
      });
      // Expire old held edits (now, then hourly).
      const expire = () => sweep(ctx, cfg.recoveryDays).catch((e) => console.error('[onlyoffice] recovery sweep failed', e));
      void expire();
      setInterval(expire, 3600_000).unref();

      // GET /api/nodes/:id/office-config — the signed editor configuration for the signed-in user.
      app.get('/api/nodes/:id/office-config', async (c) => {
        const user = c.get('user');
        const { node, version } = await files.openDownload(ctx, user, c.req.param('id')); // 404 unless at least viewer
        const fmt = officeFormat(node.name);
        if (!fmt) throw new AppError(400, 'unsupported_type', 'This file type cannot be opened in the office editor');
        if (version.size > cfg.maxBytes) throw new AppError(413, 'too_large', 'File too large for the office editor');

        const resolved = await resolveOfficeConfig(ctx, cfg, env, originHint(c));
        const engine = resolved.engine;
        const target = engine === 'officeeditor' ? resolved.officeeditor : resolved.onlyoffice;
        if (!target.url) throw new AppError(503, 'office_not_configured', 'Office editor URL is not configured');

        const canEdit = fmt.edit && c.req.query('mode') !== 'view' && atLeast(await effectiveRole(ctx, user.id, node.id), 'editor');
        const lang = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(c.req.query('lang') ?? '') ? c.req.query('lang')! : 'en';

        const config: Record<string, unknown> = {
          // Same key => same editing session: people opening the same version co-edit. A save creates the
          // next version, which changes the key, so Document Server never serves a stale cached copy.
          // Read-only sessions get a key of their own (-ro), so viewers never see an editor's unsaved changes.
          document: {
            fileType: fmt.ext,
            key: canEdit ? `${node.id}.${version.version_no}` : `${node.id}.${version.version_no}-ro`,
            title: node.name,
            url: `${target.fsUrl}/api/onlyoffice/file?t=${mint({ k: 'file', n: node.id, v: version.version_no, u: user.id, e: engine }, FILE_TOKEN_TTL_S)}`,
            permissions: { edit: canEdit, comment: canEdit, review: canEdit, download: true, print: true, copy: true },
          },
          documentType: fmt.kind,
          editorConfig: {
            mode: canEdit ? 'edit' : 'view',
            lang,
            ...(canEdit ? { callbackUrl: `${target.fsUrl}/api/onlyoffice/callback?t=${mint({ k: 'cb', n: node.id, u: user.id, e: engine }, CALLBACK_TOKEN_TTL_S)}` } : {}),
            user: { id: user.id, name: user.name },
            // Saving only when the session ends keeps history to one version per editing session.
            customization: { forcesave: false },
          },
          width: '100%',
          height: '100%',
        };
        config.token = signJwt(config, target.jwtSecret);
        return c.json({ engine, documentServerUrl: target.url, canEdit, config });
      });
    },

    setupPublic(ctx: Ctx, app: Hono<Env>) {
      ctx.features.office = { edit: OFFICE_EDIT_EXTENSIONS, view: OFFICE_VIEW_EXTENSIONS };

      // Same-origin HTTP proxy for built-in OfficeEditor (/ _officeeditor/*), authenticated inside OfficeEditor by signed JWT.
      const forwardOfficeEditor = async (c: Context) => {
        const resolved = await resolveOfficeConfig(ctx, cfg, env, originHint(c));
        return proxyOfficeHttp(c, resolved.officeeditor.internalUrl, OFFICEEDITOR_PROXY_PATH);
      };
      app.all(OFFICEEDITOR_PROXY_PATH, forwardOfficeEditor);
      app.all(`${OFFICEEDITOR_PROXY_PATH}/*`, forwardOfficeEditor);

      // GET /api/s/:token/nodes/:id/office-config — view-only configuration for someone holding a public link
      // (no account). Password-protected links need X-Share-Password, exactly like the other public endpoints.
      app.get('/api/s/:token/nodes/:id/office-config', async (c) => {
        const ip = clientIp(ctx, c);
        ctx.limits.shareFailIp.assert(ip);
        let opened;
        try {
          opened = await sharing.openShareDetailed(ctx, c.req.param('token'), c.req.header('x-share-password'));
        } catch (e) {
          if (e instanceof AppError && e.code === 'wrong_password') ctx.limits.shareFailIp.record(ip);
          throw e;
        }
        const targetNode = await sharing.resolveSharedDescendant(ctx, opened.node, c.req.param('id')); // must lie inside the shared item
        const { node, version } = await sharing.shareFileById(ctx, opened.shareId, targetNode.id, await files.currentVersionNo(ctx, targetNode));
        const fmt = officeFormat(node.name);
        if (!fmt) throw new AppError(400, 'unsupported_type', 'This file type cannot be opened in the office viewer');
        if (version.size > cfg.maxBytes) throw new AppError(413, 'too_large', 'File too large for the office viewer');

        const resolved = await resolveOfficeConfig(ctx, cfg, env, originHint(c));
        const engine = resolved.engine;
        const target = engine === 'officeeditor' ? resolved.officeeditor : resolved.onlyoffice;
        if (!target.url) throw new AppError(503, 'office_not_configured', 'Office editor URL is not configured');

        const lang = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(c.req.query('lang') ?? '') ? c.req.query('lang')! : 'en';
        const config: Record<string, unknown> = {
          document: {
            fileType: fmt.ext,
            key: `${node.id}.${version.version_no}-ro`,
            title: node.name,
            url: `${target.fsUrl}/api/onlyoffice/file?t=${mint({ k: 'sfile', s: opened.shareId, n: node.id, v: version.version_no, u: 'public', e: engine }, FILE_TOKEN_TTL_S)}`,
            permissions: { edit: false, comment: false, review: false, download: true, print: true, copy: true },
          },
          documentType: fmt.kind,
          editorConfig: { mode: 'view', lang, user: { id: 'public', name: 'Guest' }, customization: { forcesave: false } },
          width: '100%',
          height: '100%',
        };
        config.token = signJwt(config, target.jwtSecret);
        return c.json({ engine, documentServerUrl: target.url, canEdit: false, config });
      });

      // GET /api/onlyoffice/file?t= — Document Server downloads the exact version the session was opened on.
      app.get('/api/onlyoffice/file', async (c) => {
        const ip = clientIp(ctx, c);
        ctx.limits.authFailIp.assert(ip);
        // A public-link session: authorised by the share (re-checked now), not by a user.
        const shared = readToken(c, 'sfile');
        if (shared) {
          if (typeof shared.v !== 'number' || typeof shared.s !== 'string') {
            ctx.limits.authFailIp.record(ip);
            throw new AppError(403, 'forbidden', 'Invalid or expired link');
          }
          const { node, version, open } = await sharing.shareFileById(ctx, shared.s, String(shared.n), shared.v);
          return new Response(Readable.toWeb(open()) as ReadableStream, {
            headers: {
              'Content-Type': version.mime,
              'Content-Length': String(version.size),
              'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(node.name)}`,
              'X-Content-Type-Options': 'nosniff',
              'Cache-Control': 'private, no-store',
            },
          });
        }
        const claims = readToken(c, 'file');
        const user = claims ? await auth.userById(ctx, String(claims.u)) : null;
        if (!claims || !user || typeof claims.v !== 'number') {
          ctx.limits.authFailIp.record(ip);
          throw new AppError(403, 'forbidden', 'Invalid or expired link');
        }
        const { node, version, open } = await files.openDownload(ctx, user, String(claims.n), claims.v);
        return new Response(Readable.toWeb(open()) as ReadableStream, {
          headers: {
            'Content-Type': version.mime,
            'Content-Length': String(version.size),
            'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(node.name)}`,
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'private, no-store',
          },
        });
      });

      // POST /api/onlyoffice/callback?t= — Document Server reports session status and hands back the edited file.
      app.post('/api/onlyoffice/callback', async (c) => {
        const ip = clientIp(ctx, c);
        ctx.limits.authFailIp.assert(ip);
        const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
        const claims = readToken(c, 'cb');
        const resolved = await resolveOfficeConfig(ctx, cfg, env, originHint(c));
        const engine: OfficeEngine = claims?.e === 'officeeditor' ? 'officeeditor' : 'onlyoffice';
        const target = engine === 'officeeditor' ? resolved.officeeditor : resolved.onlyoffice;
        const data = body && typeof body === 'object' ? readDocumentServerData(c, body, [target.jwtSecret, cfg.jwtSecret]) : null;
        if (!claims || !data) {
          ctx.limits.authFailIp.record(ip);
          return refuse(c, 403);
        }
        const dot = String(data.key).lastIndexOf('.');
        const keyNode = String(data.key).slice(0, dot);
        const keyVersion = Number(String(data.key).slice(dot + 1));
        if (dot < 0 || keyNode !== claims.n || !Number.isInteger(keyVersion) || keyVersion < 1) return refuse(c, 400);

        if (data.status !== STATUS_READY_TO_SAVE) {
          // 1 editing / 4 closed unchanged / 6 force-save (we do not ask for those) are acknowledged;
          // 3 and 7 mean Document Server itself failed to produce the file.
          if (data.status === 3 || data.status === 7) console.error(`[onlyoffice] Document Server reported save error (status ${data.status}) for ${keyNode}`);
          return ok(c);
        }
        try {
          await saveEdited(ctx, cfg, { nodeId: keyNode, baseVersion: keyVersion, tokenUserId: String(claims.u), data, engine, internalUrl: target.internalUrl });
          return ok(c);
        } catch (e) {
          // A non-zero error makes Document Server retry and flag the failure instead of discarding the edits silently.
          console.error('[onlyoffice] could not save edited document:', e instanceof AppError ? `${e.status} ${e.code}` : e);
          return c.json({ error: 1 });
        }
      });
    },
  };
}

/**
 * Store a file as the next version of `node`, or as a conflict copy if the file moved on since `baseVersion`.
 * Used for fresh edits from Document Server and for retrying held ones.
 */
async function store(
  ctx: Ctx,
  actor: User,
  node: { id: string; parent_id: string; name: string },
  mime: string,
  baseVersion: number,
  currentVersion: number,
  path: string,
  comment = 'Edited online (OnlyOffice)',
): Promise<void> {
  try {
    await files.uploadFile(ctx, actor, node.parent_id, node.name, createReadStream(path), {
      mime,
      comment,
      expect: { nodeId: node.id, version: baseVersion },
    });
  } catch (e) {
    if (!(e instanceof AppError) || e.code !== 'version_conflict') throw e;
    // Someone saved another version while this session was open. Do not overwrite theirs: keep the edits as a copy.
    await files.uploadFile(ctx, actor, node.parent_id, conflictName(node.name), createReadStream(path), {
      mime,
      comment: `Conflict copy: edited online from version ${baseVersion} while version ${currentVersion} existed`,
    });
  }
}

/** Download the edited file from Document Server / OfficeEditor and store it as a new version (or a conflict copy, or hold it). */
async function saveEdited(
  ctx: Ctx,
  cfg: OfficeConfig,
  a: { nodeId: string; baseVersion: number; tokenUserId: string; data: Record<string, unknown>; engine: OfficeEngine; internalUrl: string },
): Promise<void> {
  // Never fetch an arbitrary address: keep only the validated PATH from the callback and use OUR configured host.
  let target: URL;
  try {
    const given = new URL(String(a.data.url));
    if (a.engine === 'officeeditor') {
      const stripped = given.pathname.startsWith(`${OFFICEEDITOR_PROXY_PATH}/`)
        ? given.pathname.slice(OFFICEEDITOR_PROXY_PATH.length)
        : given.pathname;
      if (!stripped.startsWith('/api/v1/documents/') || !stripped.endsWith('/raw')) throw new Error('unexpected path');
      target = new URL(stripped + given.search, a.internalUrl);
    } else {
      if (!given.pathname.startsWith(CACHE_PATH)) throw new Error('unexpected path');
      target = new URL(given.pathname + given.search, a.internalUrl);
    }
  } catch {
    throw new AppError(400, 'invalid_url', 'Unusable download URL in callback');
  }

  const dir = await mkdtemp(join(tmpdir(), 'fs-office-'));
  const tmp = join(dir, 'edited');
  try {
    const res = await fetch(target, { redirect: 'error', signal: AbortSignal.timeout(120_000) });
    if (!res.ok || !res.body) throw new AppError(502, 'download_failed', `Document Server answered ${res.status}`);
    if (Number(res.headers.get('content-length') ?? 0) > cfg.maxBytes) throw new AppError(413, 'too_large', 'Edited file too large');
    let size = 0;
    const cap = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        size += chunk.length;
        cb(size > cfg.maxBytes ? new AppError(413, 'too_large', 'Edited file too large') : null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body as never), cap, createWriteStream(tmp, { mode: 0o600 }));

    // From here on we HAVE the bytes. If the destination refuses them for a reason that is not Document Server's
    // fault, keep them for recovery instead of making Document Server hold them indefinitely.
    const meta = await files.nodeMeta(ctx, a.nodeId);
    try {
      // The last editor is credited when they still may edit; otherwise the person whose session this is.
      const editors = Array.isArray(a.data.users) ? a.data.users.map(String) : [];
      let actor: User | null = null;
      for (const id of [editors.at(-1), a.tokenUserId].filter((x): x is string => !!x)) {
        const u = await auth.userById(ctx, id);
        if (u && atLeast(await effectiveRole(ctx, u.id, a.nodeId), 'editor')) {
          actor = u;
          break;
        }
      }
      if (!meta || meta.deleted || meta.parent_id === null) throw new AppError(404, 'not_found', 'The file no longer exists');
      if (!actor) throw new AppError(403, 'forbidden', 'Nobody in this session may still edit the file');
      const { version } = await files.openDownload(ctx, actor, a.nodeId); // current state
      await store(ctx, actor, { id: meta.id, parent_id: meta.parent_id, name: meta.name }, version.mime, a.baseVersion, version.version_no, tmp);
    } catch (e) {
      if (!(e instanceof AppError) || !HOLDABLE_STATUSES.has(e.status)) throw e;
      await holdFile(
        ctx,
        { maxBytes: cfg.recoveryMaxBytes },
        {
          nodeId: a.nodeId,
          name: meta?.name ?? `recovered-${a.nodeId.slice(0, 8)}`,
          ownerId: meta?.owner_id ?? a.tokenUserId,
          userId: a.tokenUserId,
          baseVersion: a.baseVersion,
          mime: meta?.mime ?? 'application/octet-stream',
          reason: e.code,
          size,
        },
        tmp,
      );
      console.error(`[onlyoffice] edits for ${a.nodeId} could not be saved (${e.code}); kept in the recovery area`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** "Report.docx" -> "Report (conflict 2026-11-30 22.15).docx" */
export function conflictName(name: string): string {
  const ext = extensionOf(name);
  const stem = ext ? name.slice(0, -(ext.length + 1)) : name;
  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ').replace(':', '.');
  return `${stem} (conflict ${stamp})${ext ? '.' + ext : ''}`;
}

/** Build the plugin from environment variables, or return undefined when OnlyOffice / OfficeEditor is not configured. */
export function officePluginFromEnv(env: Record<string, string | undefined>): Plugin | undefined {
  const cfg = officeConfigFromEnv(env);
  if (cfg?.weakSecret) {
    console.warn(
      '[onlyoffice] WARNING: the JWT secret is shorter than 32 characters (allowed by FS_ONLYOFFICE_ALLOW_SHORT_SECRET). ' +
        'Anyone who has seen a signed editor configuration could guess it offline and forge saves. Use this only for a lab, and replace it with `openssl rand -hex 32` on both sides as soon as you can.',
    );
  }
  return cfg ? officePlugin(cfg, env) : undefined;
}
