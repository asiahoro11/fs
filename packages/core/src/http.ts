import { Readable } from 'node:stream';
import { BLANK_KINDS, createBlankFile } from './blank';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { routePath } from 'hono/route';
import { z, ZodError } from 'zod';
import { requireRole } from './acl';
import * as admin from './admin';
import * as mailsettings from './mailsettings';
import * as branding from './branding';
import * as update from './update';
import { hostStatus } from './hoststatus';
import { authenticate, login, logout, register, setUsername } from './auth';
import { beginTwoFactorSetup, beginTwoFactorSetupByChallenge, completeTwoFactorLogin, completeTwoFactorSetup, disableTwoFactor, enableTwoFactor, recoveryCodesLeft } from './twofactor';
import type { Ctx } from './context';
import { AppError } from './errors';
import * as files from './files';
import { randomToken } from './security';
import { completePasswordReset, passwordResetAvailable, requestPasswordReset } from './passwordreset';
import * as groups from './groups';
import * as quota from './quota';
import * as sharing from './sharing';
import type { ByteRange } from './storage';
import * as uploads from './uploads';
import type { User } from './types';

export type Env = { Variables: { user: User; token: string } };

/** Extension point: the closed-source edition is just core + plugins. */
export interface Plugin {
  name: string;
  setup(ctx: Ctx, app: Hono<Env>): void;
  /** Routes that must work WITHOUT a session (login flows). Called before the auth middleware is installed. */
  setupPublic?(ctx: Ctx, app: Hono<Env>): void;
}

const bearer = (c: Context): string | null => {
  const h = c.req.header('authorization');
  return h?.startsWith('Bearer ') ? h.slice(7).trim() || null : null;
};

async function body<S extends z.ZodType>(c: Context, schema: S): Promise<z.infer<S>> {
  let json: unknown;
  try {
    json = await c.req.json();
  } catch {
    throw new AppError(400, 'invalid_json', 'Body must be valid JSON');
  }
  return schema.parse(json);
}

function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\%]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase())}`;
}

/** Parse a single-range `Range: bytes=…` header. null = ignore it (serve everything); 'unsatisfiable' = 416. */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? '');
  if (!m) return null; // absent, other unit, or multi-range: allowed to fall back to 200
  const [, a, b] = m;
  if (!a && !b) return null;
  if (!a) {
    const n = Number(b); // suffix: last n bytes
    if (n === 0 || size === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(a);
  if (start >= size) return 'unsatisfiable';
  const end = b ? Math.min(Number(b), size - 1) : size - 1;
  if (end < start) return null; // syntactically invalid: ignore
  return { start, end };
}

function fileResponse(
  c: Context,
  open: (range?: ByteRange) => Readable,
  meta: { name: string; size: number; mime: string; hash: string },
): Response {
  const headers: Record<string, string> = {
    'Content-Type': meta.mime,
    'Accept-Ranges': 'bytes',
    'Content-Disposition': contentDisposition(meta.name),
    // Never let a browser render user content inline from our origin.
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    ETag: `"${meta.hash}"`,
    'Cache-Control': 'private, no-store',
  };
  // If-Range: only honour the range when the validator still matches this exact content.
  const ifRange = c.req.header('if-range');
  const range = !ifRange || ifRange === headers.ETag ? parseRange(c.req.header('range'), meta.size) : null;
  if (range === 'unsatisfiable') {
    return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${meta.size}` } });
  }
  const body = (r?: ByteRange) => Readable.toWeb(open(r)) as ReadableStream;
  if (!range) return new Response(body(), { headers: { ...headers, 'Content-Length': String(meta.size) } });
  return new Response(body(range), {
    status: 206,
    headers: {
      ...headers,
      'Content-Length': String(range.end - range.start + 1),
      'Content-Range': `bytes ${range.start}-${range.end}/${meta.size}`,
    },
  });
}

/**
 * Client address for rate limiting. Behind a reverse proxy (`trustProxy`) this is the LAST
 * X-Forwarded-For entry, i.e. the one our own proxy appended; earlier entries are client-controlled.
 */
export function clientIp(ctx: Ctx, c: Context): string {
  if (ctx.config.trustProxy) {
    const xff = c.req.header('x-forwarded-for')?.split(',').at(-1)?.trim();
    if (xff) return xff;
  }
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  return env?.incoming?.socket?.remoteAddress ?? 'unknown';
}

/**
 * URL prefix the API is mounted under (so links we hand out stay valid when this app is mounted
 * inside another one, e.g. at /files): everything before the first "/api/" of the request path.
 */
const mountPrefix = (c: Context): string => {
  const i = c.req.path.indexOf('/api/');
  return i > 0 ? c.req.path.slice(0, i) : '';
};

// ---- tus 1.0 (https://tus.io/protocols/resumable-upload) -------------------------------
const TUS_VERSION = '1.0.0';
const tusHeaders = (extra: Record<string, string> = {}): Record<string, string> => ({
  'Tus-Resumable': TUS_VERSION,
  'Cache-Control': 'no-store',
  ...extra,
});

function parseTusMetadata(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of (header ?? '').split(',')) {
    const [k, v] = pair.trim().split(/\s+/);
    if (!k) continue;
    try {
      out[k] = v ? Buffer.from(v, 'base64').toString('utf8') : '';
    } catch {
      throw new AppError(400, 'invalid_metadata');
    }
  }
  return out;
}

function uploadHeaders(u: uploads.UploadRow): Record<string, string> {
  return tusHeaders({
    'Upload-Offset': String(u.received),
    'Upload-Length': String(u.length),
    'Upload-Expires': new Date(u.expires_at).toUTCString(),
    // Non-standard but handy: what happened after the last byte arrived.
    'Upload-Status': u.status,
    ...(u.result_node_id ? { 'Upload-Node-Id': u.result_node_id } : {}),
    ...(u.error_code ? { 'Upload-Error': u.error_code } : {}),
  });
}

const intHeader = (c: Context, name: string): number | undefined => {
  const raw = c.req.header(name);
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) throw new AppError(400, 'invalid_header', `Invalid ${name}`);
  return Number(raw);
};

const versionParam = (c: Context): number | undefined => {
  const raw = c.req.query('version');
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new AppError(400, 'invalid_version');
  return n;
};

/** Error code of the response, remembered by onError so the access log can show why a request failed. */
const errorCodes = new WeakMap<Request, string>();

/**
 * One access-log line. The ROUTE PATTERN is logged (`/api/s/:token/nodes/:id/content`), never the real URL: share links,
 * download links and upload ids are credentials, and query strings can hold names. Nothing from headers or bodies.
 */
export function accessLogLine(f: { time: Date; ip: string; method: string; route: string; status: number; ms: number; user?: string; err?: string }): string {
  return [
    f.time.toISOString(),
    f.ip,
    f.method,
    f.route,
    f.status,
    `${f.ms}ms`,
    f.user ? `user=${f.user.slice(0, 8)}` : '',
    f.err ? `err=${f.err}` : '',
  ]
    .filter((x) => x !== '')
    .join(' ');
}

export function createApp(ctx: Ctx, plugins: Plugin[] = []): Hono<Env> {
  const app = new Hono<Env>();

  // Access log (opt-in via config.accessLog). API calls are always logged; anything else (static files) only when it failed.
  if (ctx.config.accessLog) {
    const write = ctx.config.accessLog;
    app.use('*', async (c, next) => {
      const t0 = Date.now();
      try {
        await next();
      } finally {
        const path = c.req.path;
        const status = c.res.status;
        if (path !== '/healthz' && (path.startsWith('/api/') || status >= 400)) {
          const pattern = routePath(c);
          const route = pattern && !pattern.endsWith('*') ? pattern : path.startsWith('/api/') ? '/api/*' : '(static)';
          write(
            accessLogLine({
              time: new Date(),
              ip: clientIp(ctx, c),
              method: c.req.method,
              route,
              status,
              ms: Date.now() - t0,
              user: c.get('user')?.id,
              err: errorCodes.get(c.req.raw),
            }),
          );
        }
      }
    });
  }

  // Cheap request/error counters for the admin host-status page.
  app.use('*', async (c, next) => {
    await next();
    ctx.stats.requests++;
    const s = c.res.status;
    if (s >= 500) ctx.stats.serverErrors++;
    else if (s >= 400) ctx.stats.clientErrors++;
  });

  const requireTus: MiddlewareHandler = async (c, next) => {
    if (c.req.method !== 'OPTIONS' && c.req.header('tus-resumable') !== TUS_VERSION) {
      return c.body(null, 412, { 'Tus-Version': TUS_VERSION, 'Tus-Resumable': TUS_VERSION });
    }
    await next();
  };

  app.onError((err, c) => {
    if (err instanceof AppError) {
      errorCodes.set(c.req.raw, err.code);
      return c.json({ error: { code: err.code, message: err.message } }, err.status as 400, {
        ...(err.retryAfterSec ? { 'Retry-After': String(err.retryAfterSec) } : {}),
      });
    }
    if (err instanceof ZodError) {
      errorCodes.set(c.req.raw, 'invalid_request');
      return c.json({ error: { code: 'invalid_request', message: z.prettifyError(err) } }, 400);
    }
    console.error(err);
    errorCodes.set(c.req.raw, 'internal');
    return c.json({ error: { code: 'internal', message: 'Internal error' } }, 500);
  });

  app.get('/healthz', (c) => c.json({ ok: true }));

  // ------------------------------------------------ public: auth
  // What the login page may offer. Never exposes secrets, only labels.
  app.get('/api/auth/providers', (c) =>
    c.json({
      local: ctx.config.localLogin,
      registration: ctx.config.localLogin && ctx.config.allowRegistration,
      passwordReset: passwordResetAvailable(ctx),
      providers: ctx.authProviders,
      features: ctx.features,
    }),
  );
  // Name and logo for the login page and the menu. Public: they are shown before anyone signs in.
  app.get('/api/branding', async (c) => c.json(await branding.getBranding(ctx)));
  app.get('/api/branding/logo/:variant', async (c) => {
    const v = c.req.param('variant');
    if (v !== 'light' && v !== 'dark') throw new AppError(404, 'not_found', 'No such logo');
    const logo = await branding.getLogo(ctx, v);
    if (!logo) throw new AppError(404, 'not_found', 'No logo set');
    return new Response(new Uint8Array(logo.bytes), {
      headers: {
        'Content-Type': logo.mime,
        // Opened on its own, an SVG must not run anything.
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        'X-Content-Type-Options': 'nosniff',
        // The page asks with ?v=<rev>, so a changed logo is a new URL.
        'Cache-Control': 'public, max-age=3600',
      },
    });
  });
  const requireLocal = () => {
    if (!ctx.config.localLogin) throw new AppError(403, 'local_login_disabled', 'Use the configured single sign-on instead');
  };
  app.post('/api/auth/register', async (c) => {
    requireLocal();
    const input = await body(
      c,
      z.object({
        email: z.string().max(254),
        username: z.string().max(40).optional(),
        name: z.string().trim().min(1).max(100),
        password: z.string().min(8).max(200),
      }),
    );
    ctx.limits.registerIp.consume(clientIp(ctx, c));
    return c.json(await register(ctx, input), 201);
  });

  app.post('/api/auth/login', async (c) => {
    requireLocal();
    const { email, password } = await body(c, z.object({ email: z.string(), password: z.string() }));
    const ip = clientIp(ctx, c);
    ctx.limits.loginFailIp.assert(ip);
    try {
      return c.json(await login(ctx, email, password));
    } catch (e) {
      if (e instanceof AppError && e.status === 401) ctx.limits.loginFailIp.record(ip);
      throw e;
    }
  });
  // Second step for accounts with two-step sign-in: the challenge from the password step plus an app / recovery code.
  app.post('/api/auth/login/2fa', async (c) => {
    requireLocal();
    const { challenge, code } = await body(c, z.object({ challenge: z.string().max(200), code: z.string().max(64) }));
    const ip = clientIp(ctx, c);
    ctx.limits.loginFailIp.assert(ip);
    try {
      return c.json(await completeTwoFactorLogin(ctx, challenge, code));
    } catch (e) {
      if (e instanceof AppError && e.status === 401) ctx.limits.loginFailIp.record(ip);
      throw e;
    }
  });

  // Forgot password. The answer is the same whether or not the address has an account, and does not wait for the mail.
  app.post('/api/auth/password-reset/request', async (c) => {
    requireLocal();
    const { email } = await body(c, z.object({ email: z.string().max(254) }));
    ctx.limits.resetIp.consume(clientIp(ctx, c));
    const key = email.trim().toLowerCase();
    try {
      ctx.limits.resetEmail.consume(key); // over budget for this address: quietly send nothing (still the same answer)
      void requestPasswordReset(ctx, email).catch((err) => console.error('[mail] password reset failed:', (err as Error).message));
    } catch {
      /* limited */
    }
    return c.json({ ok: true }, 202);
  });
  app.post('/api/auth/password-reset/complete', async (c) => {
    requireLocal();
    const { token, password } = await body(c, z.object({ token: z.string().max(200), password: z.string().min(8).max(200) }));
    const ip = clientIp(ctx, c);
    ctx.limits.loginFailIp.assert(ip);
    try {
      await completePasswordReset(ctx, token, password);
    } catch (e) {
      if (e instanceof AppError && e.status === 400) ctx.limits.loginFailIp.record(ip);
      throw e;
    }
    return c.body(null, 204);
  });

  // Approved sign-ups bind their authenticator app here, before they have a session. The challenge comes from the password step.
  app.post('/api/auth/setup-2fa/begin', async (c) => {
    requireLocal();
    const { challenge } = await body(c, z.object({ challenge: z.string().max(200) }));
    const ip = clientIp(ctx, c);
    ctx.limits.loginFailIp.assert(ip);
    return c.json(await beginTwoFactorSetupByChallenge(ctx, challenge));
  });
  app.post('/api/auth/setup-2fa/complete', async (c) => {
    requireLocal();
    const { challenge, code, newPassword } = await body(c, z.object({ challenge: z.string().max(200), code: z.string().max(64), newPassword: z.string().max(200).optional() }));
    const ip = clientIp(ctx, c);
    ctx.limits.loginFailIp.assert(ip);
    try {
      return c.json(await completeTwoFactorSetup(ctx, challenge, code, newPassword));
    } catch (e) {
      if (e instanceof AppError && e.status === 401) ctx.limits.loginFailIp.record(ip);
      throw e;
    }
  });

  // ------------------------------------------------ public: share links
  /** Open a share link, throttling password guesses per client IP and per link. */
  const openShareLimited = async (c: Context, token: string) => {
    const ip = clientIp(ctx, c);
    const link = `link:${token.slice(0, 16)}`;
    ctx.limits.shareFailIp.assert(ip);
    ctx.limits.shareFailLink.assert(link);
    try {
      return await sharing.openShare(ctx, token, c.req.header('x-share-password'));
    } catch (e) {
      if (e instanceof AppError && e.code === 'wrong_password') {
        ctx.limits.shareFailIp.record(ip);
        ctx.limits.shareFailLink.record(link);
      }
      throw e;
    }
  };

  app.get('/api/s/:token', async (c) => {
    const shared = await openShareLimited(c, c.req.param('token'));
    const node = await files.nodeDtoById(ctx, shared.id);
    return c.json({
      node,
      children: shared.type === 'folder' ? await files.childrenDtos(ctx, shared.id, () => null) : undefined,
    });
  });

  app.get('/api/s/:token/nodes/:id/children', async (c) => {
    const shared = await openShareLimited(c, c.req.param('token'));
    const folder = await sharing.resolveSharedDescendant(ctx, shared, c.req.param('id'));
    if (folder.type !== 'folder') throw new AppError(400, 'not_a_folder');
    return c.json({ children: await files.childrenDtos(ctx, folder.id, () => null) });
  });

  app.get('/api/s/:token/nodes/:id/content', async (c) => {
    const shared = await openShareLimited(c, c.req.param('token'));
    const { node, version, open } = await sharing.sharedFileForDownload(ctx, shared, c.req.param('id'));
    return fileResponse(c, open, { name: node.name, size: version.size, mime: version.mime, hash: version.blob_hash });
  });

  app.options('/api/uploads', (c) =>
    c.body(null, 204, {
      'Tus-Version': TUS_VERSION,
      'Tus-Extension': 'creation,termination,expiration',
      'Tus-Max-Size': String(ctx.config.maxUploadBytes),
      'Tus-Resumable': TUS_VERSION,
    }),
  );

  // Short-lived download links let the browser stream a file natively (progress, no memory
  // blow-up) without putting the long-lived session token in a URL.
  const downloadLinks = new Map<string, { user: User; nodeId: string; version?: number; expires: number }>();
  const DOWNLOAD_LINK_TTL_MS = 60_000;

  app.get('/api/dl/:token', async (c) => {
    const link = downloadLinks.get(c.req.param('token'));
    if (!link || link.expires <= Date.now()) throw new AppError(404, 'not_found', 'Link expired');
    const { node, version, open } = await files.openDownload(ctx, link.user, link.nodeId, link.version);
    return fileResponse(c, open, { name: node.name, size: version.size, mime: version.mime, hash: version.blob_hash });
  });

  for (const plugin of plugins) plugin.setupPublic?.(ctx, app);

  // ------------------------------------------------ authenticated
  app.use('/api/*', async (c, next) => {
    const token = bearer(c);
    const ip = clientIp(ctx, c);
    ctx.limits.authFailIp.assert(ip);
    const user = token ? await authenticate(ctx, token) : null;
    if (!user || !token) {
      ctx.limits.authFailIp.record(ip);
      throw new AppError(401, 'unauthorized', 'Authentication required');
    }
    c.set('user', user);
    c.set('token', token);
    await next();
  });

  app.get('/api/me', async (c) => c.json({ user: c.get('user'), storage: await quota.storageInfo(ctx, c.get('user').id), features: ctx.features }));
  // Two-step sign-in for the signed-in account: set up (shows the secret once), confirm with a code, turn off.
  app.post('/api/me/2fa/setup', async (c) => c.json(await beginTwoFactorSetup(ctx, c.get('user'))));
  app.post('/api/me/2fa/enable', async (c) => {
    const { code } = await body(c, z.object({ code: z.string().max(16) }));
    return c.json({ recoveryCodes: await enableTwoFactor(ctx, c.get('user'), code) });
  });
  app.post('/api/me/2fa/disable', async (c) => {
    const { password, code } = await body(c, z.object({ password: z.string().max(1024), code: z.string().max(64) }));
    await disableTwoFactor(ctx, c.get('user'), password, code);
    return c.body(null, 204);
  });
  // Set or clear (null / empty) the signed-in account's own sign-in ID.
  app.put('/api/me/username', async (c) => {
    const { username } = await body(c, z.object({ username: z.string().max(40).nullable() }));
    return c.json({ username: await setUsername(ctx, c.get('user').id, username) });
  });
  app.get('/api/me/2fa', async (c) => c.json({ enabled: c.get('user').twoFactor, recoveryCodesLeft: await recoveryCodesLeft(ctx, c.get('user').id) }));
  app.post('/api/auth/logout', async (c) => {
    await logout(ctx, c.get('token'));
    return c.body(null, 204);
  });

  app.get('/api/shared-with-me', async (c) => c.json({ items: await files.sharedWithMe(ctx, c.get('user')) }));
  app.get('/api/trash', async (c) => c.json({ items: await files.listTrash(ctx, c.get('user')) }));

  app.get('/api/nodes/:id', async (c) => c.json({ node: await files.getNode(ctx, c.get('user'), c.req.param('id')) }));
  app.get('/api/nodes/:id/path', async (c) => c.json({ path: await files.getPath(ctx, c.get('user'), c.req.param('id')) }));
  app.get('/api/nodes/:id/children', async (c) => c.json(await files.listChildren(ctx, c.get('user'), c.req.param('id'))));

  app.post('/api/nodes/:id/folders', async (c) => {
    const { name } = await body(c, z.object({ name: z.string() }));
    return c.json({ node: await files.createFolder(ctx, c.get('user'), c.req.param('id'), name) }, 201);
  });

  // New empty document: { name, kind: docx | xlsx | pptx | txt }; the extension is added when missing.
  app.post('/api/nodes/:id/new-file', async (c) => {
    const { name, kind } = await body(c, z.object({ name: z.string(), kind: z.enum(BLANK_KINDS) }));
    return c.json({ node: await createBlankFile(ctx, c.get('user'), c.req.param('id'), name, kind) }, 201);
  });

  // Upload: PUT /api/nodes/<folderId>/files?name=<file name>[&comment=...]  (raw body = file content)
  app.put('/api/nodes/:id/files', async (c) => {
    const name = c.req.query('name');
    if (!name) throw new AppError(400, 'invalid_request', 'Missing ?name=');
    const len = Number(c.req.header('content-length') ?? 0);
    if (len > ctx.config.maxUploadBytes) throw new AppError(413, 'too_large', 'File too large');
    const raw = c.req.raw.body;
    const stream = raw ? Readable.fromWeb(raw as never) : Readable.from([]);
    const { node, unchanged } = await files.uploadFile(ctx, c.get('user'), c.req.param('id'), name, stream, {
      mime: c.req.header('content-type'),
      comment: c.req.query('comment'),
    });
    return c.json({ node, unchanged }, unchanged ? 200 : 201);
  });

  app.get('/api/nodes/:id/content', async (c) => {
    const { node, version, open } = await files.openDownload(ctx, c.get('user'), c.req.param('id'), versionParam(c));
    return fileResponse(c, open, { name: node.name, size: version.size, mime: version.mime, hash: version.blob_hash });
  });

  // Save from the online editor: the body is the new full content; ?baseVersion is the version the
  // user started from. 409 version_conflict if the file moved on (nothing is overwritten).
  app.put('/api/nodes/:id/content', async (c) => {
    const user = c.get('user');
    const baseVersion = Number(c.req.query('baseVersion'));
    if (!Number.isInteger(baseVersion) || baseVersion < 1) throw new AppError(400, 'invalid_request', 'Missing ?baseVersion=');
    const len = Number(c.req.header('content-length') ?? 0);
    if (len > ctx.config.maxUploadBytes) throw new AppError(413, 'too_large', 'File too large');
    const { node, version } = await files.openDownload(ctx, user, c.req.param('id'));
    if (node.parent_id === null) throw new AppError(400, 'not_a_file');
    const raw = c.req.raw.body;
    const stream = raw ? Readable.fromWeb(raw as never) : Readable.from([]);
    const saved = await files.uploadFile(ctx, user, node.parent_id, node.name, stream, {
      mime: version.mime, // editing never changes the type
      comment: c.req.query('comment'),
      expect: { nodeId: node.id, version: baseVersion },
    });
    return c.json(saved, saved.unchanged ? 200 : 201);
  });

  app.post('/api/nodes/:id/download-link', async (c) => {
    const user = c.get('user');
    const nodeId = c.req.param('id');
    const version = versionParam(c);
    await files.openDownload(ctx, user, nodeId, version); // authorise + validate only (nothing is opened yet)
    const now = Date.now();
    for (const [t, l] of downloadLinks) if (l.expires <= now) downloadLinks.delete(t);
    const token = randomToken(18);
    downloadLinks.set(token, { user, nodeId, version, expires: now + DOWNLOAD_LINK_TTL_MS });
    return c.json({ url: `${mountPrefix(c)}/api/dl/${token}` });
  });

  app.get('/api/nodes/:id/versions', async (c) =>
    c.json({ versions: await files.listVersions(ctx, c.get('user'), c.req.param('id')) }),
  );

  app.post('/api/nodes/:id/rollback', async (c) => {
    const { version, comment } = await body(
      c,
      z.object({ version: z.number().int().min(1), comment: z.string().max(500).optional() }),
    );
    return c.json({ node: await files.rollback(ctx, c.get('user'), c.req.param('id'), version, comment) });
  });

  app.patch('/api/nodes/:id', async (c) => {
    const changes = await body(
      c,
      z
        .object({ name: z.string().optional(), parentId: z.string().optional() })
        .refine((v) => v.name !== undefined || v.parentId !== undefined, 'Nothing to change'),
    );
    return c.json({ node: await files.moveNode(ctx, c.get('user'), c.req.param('id'), changes) });
  });

  app.delete('/api/nodes/:id', async (c) => {
    await files.trashNode(ctx, c.get('user'), c.req.param('id'));
    return c.body(null, 204);
  });
  // Empty the trash ({"all": true}) or delete the chosen items forever ({"ids": [...]}). Anything else is refused, so a stray request cannot wipe it.
  app.post('/api/trash/purge', async (c) => {
    const b = await body(c, z.union([z.object({ all: z.literal(true) }), z.object({ ids: z.array(z.string().max(100)).min(1).max(5000) })]));
    const purged = await files.purgeTrash(ctx, c.get('user'), 'ids' in b ? b.ids : undefined);
    return c.json({ purged });
  });
  app.post('/api/nodes/:id/restore', async (c) => c.json({ node: await files.restoreNode(ctx, c.get('user'), c.req.param('id')) }));
  app.delete('/api/nodes/:id/purge', async (c) => {
    await files.purgeNode(ctx, c.get('user'), c.req.param('id'));
    return c.body(null, 204);
  });

  app.post('/api/nodes/:id/folders/ensure', async (c) => {
    const { path } = await body(c, z.object({ path: z.array(z.string()).min(1).max(64) }));
    return c.json({ node: await files.ensureFolderPath(ctx, c.get('user'), c.req.param('id'), path) });
  });

  // ------------------------------------------------ resumable uploads (tus)
  app.use('/api/uploads/*', requireTus);
  app.use('/api/uploads', requireTus);

  app.post('/api/uploads', async (c) => {
    const length = intHeader(c, 'upload-length');
    if (length === undefined) throw new AppError(400, 'invalid_header', 'Upload-Length is required');
    const meta = parseTusMetadata(c.req.header('upload-metadata'));
    if (!meta.filename || !meta.parent) throw new AppError(400, 'invalid_metadata', 'filename and parent metadata are required');
    const u = await uploads.createUpload(ctx, c.get('user'), {
      parentId: meta.parent,
      name: meta.filename,
      length,
      mime: meta.filetype,
      comment: meta.comment,
    });
    return c.body(null, 201, { ...uploadHeaders(u), Location: `${mountPrefix(c)}/api/uploads/${u.id}` });
  });

  // HEAD is answered by this handler too (headers only): tus clients use it to learn the offset.
  app.get('/api/uploads/:id', async (c) => {
    const u = await uploads.getOwnUpload(ctx, c.get('user'), c.req.param('id'));
    return c.json(
      {
        status: u.status,
        offset: u.received,
        length: u.length,
        nodeId: u.result_node_id,
        error: u.error_code ? { code: u.error_code, message: u.error_message } : null,
      },
      200,
      uploadHeaders(u),
    );
  });

  app.patch('/api/uploads/:id', async (c) => {
    if (c.req.header('content-type')?.split(';')[0]?.trim() !== 'application/offset+octet-stream') {
      throw new AppError(415, 'unsupported_media_type', 'Content-Type must be application/offset+octet-stream');
    }
    const offset = intHeader(c, 'upload-offset');
    if (offset === undefined) throw new AppError(400, 'invalid_header', 'Upload-Offset is required');
    const raw = c.req.raw.body;
    const u = await uploads.appendChunk(
      ctx,
      c.get('user'),
      c.req.param('id'),
      offset,
      raw ? Readable.fromWeb(raw as never) : Readable.from([]),
      intHeader(c, 'content-length'),
    );
    return c.body(null, 204, uploadHeaders(u));
  });

  app.delete('/api/uploads/:id', async (c) => {
    await uploads.terminateUpload(ctx, c.get('user'), c.req.param('id'));
    return c.body(null, 204, tusHeaders());
  });

  // ------------------------------------------------ permissions
  app.get('/api/nodes/:id/permissions', async (c) =>
    c.json({
      grants: await sharing.listGrants(ctx, c.get('user'), c.req.param('id')),
      groupGrants: await groups.listGroupGrants(ctx, c.req.param('id')), // listGrants has already required 'owner'
    }),
  );
  app.put('/api/nodes/:id/group-permissions', async (c) => {
    const { groupId, role } = await body(c, z.object({ groupId: z.string(), role: z.enum(['viewer', 'editor']) }));
    const node = await requireRole(ctx, c.get('user').id, c.req.param('id'), 'owner');
    if (node.parent_id === null) throw new AppError(400, 'cannot_share_root', 'Share a folder inside your drive instead');
    return c.json({ grant: await groups.grantToGroup(ctx, c.get('user'), node.id, groupId, role) });
  });
  app.delete('/api/nodes/:id/group-permissions/:groupId', async (c) => {
    const node = await requireRole(ctx, c.get('user').id, c.req.param('id'), 'owner');
    await groups.revokeFromGroup(ctx, node.id, c.req.param('groupId'));
    return c.body(null, 204);
  });

  // ------------------------------------------------ groups
  app.get('/api/groups', async (c) => c.json({ groups: await groups.listGroups(ctx, c.get('user')) }));
  app.post('/api/groups', async (c) => {
    const { name } = await body(c, z.object({ name: z.string() }));
    return c.json({ group: await groups.createGroup(ctx, c.get('user'), name) }, 201);
  });
  app.get('/api/groups/:id', async (c) => c.json({ group: await groups.getGroup(ctx, c.get('user'), c.req.param('id')) }));
  app.patch('/api/groups/:id', async (c) => {
    const { name } = await body(c, z.object({ name: z.string() }));
    return c.json({ group: await groups.renameGroup(ctx, c.get('user'), c.req.param('id'), name) });
  });
  app.delete('/api/groups/:id', async (c) => {
    await groups.deleteGroup(ctx, c.get('user'), c.req.param('id'));
    return c.body(null, 204);
  });
  app.put('/api/groups/:id/members', async (c) => {
    const { email } = await body(c, z.object({ email: z.string() }));
    return c.json({ member: await groups.addMember(ctx, c.get('user'), c.req.param('id'), email) });
  });
  app.post('/api/groups/:id/subgroups', async (c) => {
    const { groupId } = await body(c, z.object({ groupId: z.string() }));
    return c.json({ subgroup: await groups.addSubgroup(ctx, c.get('user'), c.req.param('id'), groupId) }, 201);
  });
  app.delete('/api/groups/:id/subgroups/:childId', async (c) => {
    await groups.removeSubgroup(ctx, c.get('user'), c.req.param('id'), c.req.param('childId'));
    return c.body(null, 204);
  });
  app.delete('/api/groups/:id/members/:userId', async (c) => {
    await groups.removeMember(ctx, c.get('user'), c.req.param('id'), c.req.param('userId'));
    return c.body(null, 204);
  });
  app.put('/api/nodes/:id/permissions', async (c) => {
    const { email, role } = await body(c, z.object({ email: z.string(), role: z.enum(['viewer', 'editor']) }));
    return c.json({ grant: await sharing.grant(ctx, c.get('user'), c.req.param('id'), email, role) });
  });
  app.delete('/api/nodes/:id/permissions/:userId', async (c) => {
    await sharing.revoke(ctx, c.get('user'), c.req.param('id'), c.req.param('userId'));
    return c.body(null, 204);
  });

  // ------------------------------------------------ share links (management)
  app.get('/api/nodes/:id/shares', async (c) =>
    c.json({ shares: await sharing.listShares(ctx, c.get('user'), c.req.param('id')) }),
  );
  app.post('/api/nodes/:id/shares', async (c) => {
    const opts = await body(
      c,
      z.object({ password: z.string().min(4).max(200).optional(), expiresAt: z.number().int().optional() }),
    );
    const { share, token } = await sharing.createShare(ctx, c.get('user'), c.req.param('id'), opts);
    return c.json({ share, token }, 201);
  });
  app.delete('/api/shares/:id', async (c) => {
    await sharing.revokeShare(ctx, c.get('user'), c.req.param('id'));
    return c.body(null, 204);
  });

  // ------------------------------------------------ admin (every handler below re-checks isAdmin inside admin.ts)
  const adminOnly = (c: Context): User => {
    const u = c.get('user');
    if (!u.isAdmin) throw new AppError(403, 'forbidden', 'Admin only');
    if (ctx.config.require2faAdmin && !u.twoFactor) throw new AppError(403, 'two_factor_required', 'Turn on two-step sign-in to use the admin console');
    return u;
  };
  app.get('/api/admin/overview', async (c) => c.json(await admin.overview(ctx, adminOnly(c))));
  app.get('/api/admin/groups', async (c) => c.json({ groups: await admin.listGroups(ctx, adminOnly(c)) }));
  // quotaBytes: a storage tier for everyone in the group (bytes, 0 = unlimited) or null for none.
  app.patch('/api/admin/groups/:id', async (c) => {
    const { quotaBytes } = await body(c, z.object({ quotaBytes: z.number().int().min(0).nullable() }));
    return c.json({ group: await admin.setGroupQuota(ctx, adminOnly(c), c.req.param('id'), quotaBytes) });
  });
  app.get('/api/admin/host', async (c) => c.json(await hostStatus(ctx, adminOnly(c))));
  // Mail (SMTP) settings. GET returns only WHERE the settings in force come from, never a saved value; the password is write-only.
  app.get('/api/admin/mail', async (c) => c.json(await mailsettings.mailStatus(ctx, adminOnly(c))));
  app.put('/api/admin/mail', async (c) => {
    const input = await body(
      c,
      z.object({ host: z.string().max(253), port: z.number().int().min(1).max(65535), user: z.string().max(254), password: z.string().min(1).max(500), from: z.string().max(320) }),
    );
    return c.json(await mailsettings.saveMailSettings(ctx, adminOnly(c), input));
  });
  app.delete('/api/admin/mail', async (c) => c.json(await mailsettings.resetMailSettings(ctx, adminOnly(c))));
  app.post('/api/admin/mail/test', async (c) => {
    const { to } = await body(c, z.object({ to: z.string().max(254).optional() }));
    await mailsettings.sendTestMail(ctx, adminOnly(c), to);
    return c.body(null, 204);
  });
  app.get('/api/admin/branding', async (c) => {
    adminOnly(c);
    return c.json(await branding.getBranding(ctx));
  });
  app.put('/api/admin/branding', async (c) => {
    const input = await body(c, z.object({ name: z.string().max(200).nullable(), footer: z.string().max(500).nullable() }));
    return c.json(await branding.setBranding(ctx, adminOnly(c), input));
  });
  app.put('/api/admin/branding/logo/:variant', async (c) => {
    const actor = adminOnly(c);
    const v = c.req.param('variant');
    if (v !== 'light' && v !== 'dark') throw new AppError(404, 'not_found', 'No such logo');
    const declared = Number(c.req.header('content-length') ?? 0);
    if (declared > branding.MAX_LOGO_BYTES) throw new AppError(413, 'logo_too_large', 'The logo must be at most 512 KB');
    const bytes = Buffer.from(await c.req.arrayBuffer());
    return c.json(await branding.setLogo(ctx, actor, v, c.req.header('content-type') ?? '', bytes));
  });
  app.delete('/api/admin/branding/logo/:variant', async (c) => {
    const actor = adminOnly(c);
    const v = c.req.param('variant');
    if (v !== 'light' && v !== 'dark') throw new AppError(404, 'not_found', 'No such logo');
    return c.json(await branding.removeLogo(ctx, actor, v));
  });
  // Updates: look at a signed manifest on the configured server, then download, verify and put the new version in place.
  app.get('/api/admin/update', async (c) => c.json(await update.updateStatus(ctx, adminOnly(c))));
  app.put('/api/admin/update', async (c) => {
    const input = await body(c, z.object({ url: z.string().max(1000).nullable(), keys: z.array(z.string().max(100)).max(10) }));
    return c.json(await update.saveUpdateSource(ctx, adminOnly(c), input));
  });
  app.post('/api/admin/update/check', async (c) => c.json(await update.checkForUpdate(ctx, adminOnly(c))));
  app.post('/api/admin/update/apply', async (c) => {
    const { version } = await body(c, z.object({ version: z.string().max(60) }));
    return c.json(await update.applyUpdate(ctx, adminOnly(c), version), 202);
  });
  app.post('/api/admin/update/rollback', async (c) => c.json(await update.rollbackUpdate(ctx, adminOnly(c)), 202));
  app.get('/api/admin/users', async (c) => c.json({ users: await admin.listUsers(ctx, adminOnly(c)) }));
  app.post('/api/admin/users', async (c) => {
    const input = await body(
      c,
      z.object({
        email: z.string().max(254),
        username: z.string().max(40).optional(),
        name: z.string().max(100),
        password: z.string().min(8).max(200),
        isAdmin: z.boolean().optional(),
        quotaBytes: z.number().int().min(0).nullable().optional(),
        requireSetup: z.boolean().optional(),
      }),
    );
    return c.json({ user: await admin.createUser(ctx, adminOnly(c), input) }, 201);
  });
  // quotaBytes: bytes (0 = unlimited) or null for the instance default. Only the fields you send change.
  app.patch('/api/admin/users/:id', async (c) => {
    const changes = await body(
      c,
      z.object({
        name: z.string().max(100).optional(),
        username: z.string().max(40).nullable().optional(),
        isAdmin: z.boolean().optional(),
        disabled: z.boolean().optional(),
        quotaBytes: z.number().int().min(0).nullable().optional(),
      }),
    );
    return c.json({ user: await admin.updateUser(ctx, adminOnly(c), c.req.param('id'), changes) });
  });
  // Kept for compatibility with earlier clients; same as PATCH {quotaBytes}.
  app.put('/api/admin/users/:id/quota', async (c) => {
    const { quotaBytes } = await body(c, z.object({ quotaBytes: z.number().int().min(0).nullable() }));
    await admin.updateUser(ctx, adminOnly(c), c.req.param('id'), { quotaBytes });
    return c.json({ storage: await quota.storageInfo(ctx, c.req.param('id')) });
  });
  app.post('/api/admin/users/:id/reset-password', async (c) => {
    const { password } = await body(c, z.object({ password: z.string().min(8).max(200) }));
    await admin.resetPassword(ctx, adminOnly(c), c.req.param('id'), password);
    return c.body(null, 204);
  });
  // Permanent: the body must repeat the account's email.
  app.post('/api/admin/users/:id/delete', async (c) => {
    const { confirmEmail } = await body(c, z.object({ confirmEmail: z.string().max(254) }));
    return c.json(await admin.deleteUser(ctx, adminOnly(c), c.req.param('id'), confirmEmail));
  });
  app.post('/api/admin/users/:id/approve', async (c) => c.json({ user: await admin.approveUser(ctx, adminOnly(c), c.req.param('id')) }));
  app.post('/api/admin/users/:id/reject', async (c) => {
    await admin.rejectUser(ctx, adminOnly(c), c.req.param('id'));
    return c.body(null, 204);
  });
  app.post('/api/admin/users/:id/reset-2fa', async (c) => {
    await admin.resetTwoFactor(ctx, adminOnly(c), c.req.param('id'));
    return c.body(null, 204);
  });
  app.post('/api/admin/users/:id/revoke-sessions', async (c) =>
    c.json({ revoked: await admin.revokeSessions(ctx, adminOnly(c), c.req.param('id')) }),
  );
  app.get('/api/admin/audit', async (c) =>
    c.json({ entries: await admin.auditLog(ctx, adminOnly(c), Number(c.req.query('limit') ?? 100)) }),
  );
  app.post('/api/admin/gc', async (c) => {
    const actor = adminOnly(c);
    const removed = await files.gcBlobs(ctx);
    await admin.recordAudit(ctx, actor, 'maintenance.gc', null, { removed });
    return c.json({ removed });
  });
  // Apply the retention policy to existing history (it already runs on every new version), then GC.
  app.post('/api/admin/prune-versions', async (c) => {
    const actor = adminOnly(c);
    const versions = await files.pruneAllVersions(ctx);
    const blobs = await files.gcBlobs(ctx);
    await admin.recordAudit(ctx, actor, 'maintenance.prune_versions', null, { versions, blobs });
    return c.json({ versions, blobs });
  });

  // Pick up resumable uploads that were still arriving when the server last stopped (in the background).
  void uploads.resumePendingUploads(ctx).catch((e) => console.error('[uploads] resume failed', e));
  for (const plugin of plugins) plugin.setup(ctx, app);
  return app;
}
