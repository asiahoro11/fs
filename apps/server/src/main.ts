// COMMUNITY EDITION of apps/server/src/main.ts, derived from the full edition's main.ts (sha256 7dc3116da2fac7902d05e6ca0ae5248435987cae986b891bcd24f32e7882b997).
// tools/make-community.mjs refuses to run when that file has changed, so this one is reviewed whenever the original changes.
import { existsSync } from 'node:fs';
import type { Server } from 'node:http';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { createApp, createContext, defaultConfig, disabledRateLimits, files, notifyAdminsOfSignup, notifyOnApproval, uploads, type MailSender } from '@fs/core';
import { createMailer } from './mail';
import { attachOfficeProxyUpgrade, officeConfigFromEnv, officePluginFromEnv, resolveOfficeConfig } from '@fs/onlyoffice';

const config = defaultConfig({
  dataDir: process.env.FS_DATA_DIR ?? './data',
  databaseUrl: process.env.FS_DATABASE_URL || undefined,
  maxUploadBytes: Number(process.env.FS_MAX_UPLOAD_BYTES ?? 5 * 1024 ** 3),
  allowRegistration: process.env.FS_ALLOW_REGISTRATION !== 'false',
  registrationApproval: process.env.FS_REGISTRATION_APPROVAL !== 'false',
  ...(process.env.FS_PUBLIC_URL ? { publicUrl: process.env.FS_PUBLIC_URL } : {}),
  defaultQuotaBytes: Math.round(Number(process.env.FS_DEFAULT_QUOTA_GB ?? 0) * 1024 ** 3),
  localLogin: true, // the password is the only way in: single sign-on is a Pro feature
  trustProxy: process.env.FS_TRUST_PROXY === 'true',
  ...(process.env.FS_TOTP_KEY ? { totpKey: process.env.FS_TOTP_KEY } : {}),
  require2faAdmin: process.env.FS_REQUIRE_2FA_ADMIN === 'true',
  // One line per API request on stdout (journald under systemd). FS_ACCESS_LOG=false turns it off.
  ...(process.env.FS_ACCESS_LOG === 'false' ? {} : { accessLog: (line: string) => console.log(line) }),
  ...(process.env.FS_RATE_LIMIT === 'false' ? { rateLimits: disabledRateLimits() } : {}),
  versionKeepLast: Number(process.env.FS_VERSION_KEEP_LAST ?? 0),
  versionKeepMs: Number(process.env.FS_VERSION_KEEP_DAYS ?? 0) * 24 * 3600 * 1000,
});

// Blob storage backend: FS_STORAGE=local (default) | s3 (see README for FS_S3_* variables).
const storage = process.env.FS_STORAGE ?? 'local';
if (storage !== 'local' && storage !== 's3') throw new Error(`Unknown FS_STORAGE "${storage}" (use "local" or "s3")`);
const blobs = storage === 's3' ? (await import('@fs/storage-s3')).s3BlobStoreFromEnv(process.env, config.dataDir) : undefined;
console.log(`blob storage: ${storage}${storage === 's3' ? ` (bucket ${process.env.FS_S3_BUCKET})` : ''}`);

// OnlyOffice Docs / OfficeEditor: edit .docx/.xlsx/.pptx in the browser (see docs/ONLYOFFICE.md).
const officeCfg = officeConfigFromEnv(process.env);
const office = officePluginFromEnv(process.env);
if (office) console.log('Office integration enabled (OnlyOffice / OfficeEditor selectable in Admin)');

let ctx;
try {
  ctx = await createContext(config, { blobs });
} catch (err) {
  // Say what failed without echoing the connection string (it contains the password).
  console.error(`Could not open the database (${config.databaseUrl ? 'PostgreSQL' : config.dbPath}): ${(err as Error).message}`);
  process.exit(1);
}
console.log(`database: ${ctx.db.dialect === 'postgres' ? 'PostgreSQL' : `SQLite (${config.dbPath})`}`);
if (process.env.FS_LOCAL_LOGIN === 'false') console.log('FS_LOCAL_LOGIN=false is ignored: single sign-on is a Pro feature, so the password is the only way in');
// Mail (optional): tell people when their sign-up is approved, and let them reset a password. Settings come from the
// admin console (saved in the database), else the private file ~/.fs-smtp, else the environment (see mail.ts), and can
// be changed while running. FS_PUBLIC_URL is the address put in the messages.
const mailer = createMailer(ctx, process.env);
ctx.mailControl = mailer;
const mail = await mailer.reload();
if (mail.error) console.error(`mail: ${mail.error}`);
console.log(mail.source === 'none' ? 'mail is OFF (not configured)' : `mail notifications on (settings from ${mail.source})`);
// Handlers are always registered and look the sender up at send time, so turning mail on or off needs no restart.
const sendMail: MailSender = async (m) => {
  if (ctx.mail) await ctx.mail(m);
};
notifyOnApproval(ctx, sendMail, { publicUrl: process.env.FS_PUBLIC_URL });
notifyAdminsOfSignup(ctx, sendMail, { publicUrl: process.env.FS_PUBLIC_URL });
const app = createApp(ctx, [office].filter((p): p is NonNullable<typeof p> => !!p));

// Discard abandoned resumable uploads (on start, then hourly).
const sweep = () => uploads.sweepUploads(ctx).catch((err) => console.error('upload sweep failed', err));
void sweep();
setInterval(sweep, 3600 * 1000).unref();

// Version retention: new versions prune their own file; this also applies a tightened policy to old history.
if (config.versionKeepLast > 0 || config.versionKeepMs > 0) {
  const prune = () =>
    files
      .gcBlobs(ctx)
      .then(() => files.pruneAllVersions(ctx))
      .catch((err) => console.error('version prune failed', err));
  void prune();
  setInterval(prune, 6 * 3600 * 1000).unref();
}

// Serve the built web UI (apps/web/dist) from the same process, with SPA fallback.
const webDir = resolve(process.env.FS_WEB_DIR ?? join(dirname(fileURLToPath(import.meta.url)), '../../web/dist'));
if (existsSync(join(webDir, 'index.html'))) {
  const rel = relative(process.cwd(), webDir) || '.'; // serveStatic roots are relative to cwd
  app.use('*', async (c, next) => (c.req.path.startsWith('/api/') ? c.notFound() : next()));
  app.use('*', serveStatic({ root: rel }));
  app.get('*', serveStatic({ root: rel, path: 'index.html' }));
  console.log(`serving web UI from ${webDir}`);
} else {
  console.log('web UI not built (run `npm run build`); API only');
}

const port = Number(process.env.PORT ?? 3000);
const server = serve({ fetch: app.fetch, port, hostname: process.env.HOST ?? '127.0.0.1' }, (info) => {
  console.log(`fs listening on http://${info.address}:${info.port} (data: ${config.dataDir})`);
});
if (officeCfg) {
  attachOfficeProxyUpgrade(server as Server, async () => {
    const resolved = await resolveOfficeConfig(ctx, officeCfg, process.env);
    return resolved.officeeditor.internalUrl || null;
  });
}
// Large uploads can legitimately take longer than Node's default 5 minute request timeout.
(server as Server).requestTimeout = 0;
