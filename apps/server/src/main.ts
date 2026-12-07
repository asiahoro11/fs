import { existsSync } from 'node:fs';
import type { Server } from 'node:http';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { createApp, createContext, defaultConfig, disabledRateLimits, files, notifyAdminsOfSignup, notifyOnApproval, uploads, type MailSender } from '@fs/core';
import { createMailer } from './mail';
import { ssoPluginLive } from '@fs/auth-sso';
import { officePluginFromEnv } from '@fs/onlyoffice';
import { syncPlugin } from '@fs/cloud-sync';
import { adminPlugin, agentPlugin, createAgentRuntime, initAgentSchema, mcpPlugin, notifyAdminsInChat } from '@fs/agent';

const config = defaultConfig({
  dataDir: process.env.FS_DATA_DIR ?? './data',
  databaseUrl: process.env.FS_DATABASE_URL || undefined,
  maxUploadBytes: Number(process.env.FS_MAX_UPLOAD_BYTES ?? 5 * 1024 ** 3),
  allowRegistration: process.env.FS_ALLOW_REGISTRATION !== 'false',
  registrationApproval: process.env.FS_REGISTRATION_APPROVAL !== 'false',
  ...(process.env.FS_PUBLIC_URL ? { publicUrl: process.env.FS_PUBLIC_URL } : {}),
  defaultQuotaBytes: Math.round(Number(process.env.FS_DEFAULT_QUOTA_GB ?? 0) * 1024 ** 3),
  localLogin: process.env.FS_LOCAL_LOGIN !== 'false',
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

// LDAP / Active Directory and OIDC sign-in (see docs/SSO.md). A bad configuration stops the server at startup.
// Always installed: the methods come from these variables and from what an administrator saves in the web app (Admin > Advanced > Sign-in).
const sso = ssoPluginLive(process.env);

// OnlyOffice Docs: edit .docx/.xlsx/.pptx in the browser (see docs/ONLYOFFICE.md). Needs a Document Server you run.
const office = officePluginFromEnv(process.env);
if (office) console.log('OnlyOffice integration enabled');

let ctx;
try {
  ctx = await createContext(config, { blobs });
} catch (err) {
  // Say what failed without echoing the connection string (it contains the password).
  console.error(`Could not open the database (${config.databaseUrl ? 'PostgreSQL' : config.dbPath}): ${(err as Error).message}`);
  process.exit(1);
}
console.log(`database: ${ctx.db.dialect === 'postgres' ? 'PostgreSQL' : `SQLite (${config.dbPath})`}`);
// Load the sign-in settings now, so a bad value stops the server at startup (as before) and not at the first login.
try {
  const ssoOn = await sso.active(ctx);
  if (!ssoOn && !config.localLogin) throw new Error('FS_LOCAL_LOGIN=false but no LDAP/OIDC sign-in is configured: nobody could log in');
  if (ssoOn) console.log(`single sign-on enabled (local password login ${config.localLogin ? 'also on' : 'OFF'})`);
} catch (err) {
  console.error(`Sign-in settings: ${(err as Error).message}`);
  process.exit(1);
}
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
// AI agent: phone chat (Telegram, Discord, LINE) and outside AIs over MCP, working under per-folder grants (see docs/AGENT.md).
// It stays idle until a chat app is configured (environment, or Admin > AI assistant) or someone creates an MCP key.
await initAgentSchema(ctx);
const agent = createAgentRuntime({ ctx, env: process.env });
notifyAdminsInChat(ctx, agent.notifyUser); // new sign-up requests also reach administrators in their paired chats
// Two-way sync with Google Drive. People connect from the sidebar once an administrator has added the OAuth client
// (Admin > Advanced, or FS_GOOGLE_CLIENT_ID / FS_GOOGLE_CLIENT_SECRET). FS_SYNC_INTERVAL_MIN = minutes between runs (0 = manual only).
const cloudSync = syncPlugin({ env: process.env, intervalMs: Number(process.env.FS_SYNC_INTERVAL_MIN ?? 5) * 60_000 });
const app = createApp(ctx, [
  sso,
  office,
  cloudSync,
  agentPlugin({ status: agent.status, lineWebhook: agent.lineWebhook }),
  mcpPlugin(),
  adminPlugin({ env: process.env, onChannelsChanged: agent.reload, agentError: agent.error }),
].filter((p): p is NonNullable<typeof p> => !!p));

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
// Large uploads can legitimately take longer than Node's default 5 minute request timeout.
(server as Server).requestTimeout = 0;

// AI agent: start the chat apps (Telegram long-polls and Discord keeps a WebSocket, neither needs a public address; LINE is the webhook route).
agent.reload();
