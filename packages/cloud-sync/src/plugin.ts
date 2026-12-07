import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { AppError, auth, files, totp, type Ctx, type Plugin, type User } from '@fs/core';
import { createPair, syncPair, type SyncReport } from './engine';
import { GoogleDriveProvider, exchangeGoogleCode, googleAuthUrl, type GoogleCredentials } from './google';
import type { CloudProvider } from './provider';
import { clearGoogleClient, getPairRow, listPairRows, loadGoogleClient, parseDriveFolder, saveGoogleClient, type PairRow } from './store';

type App = Parameters<Plugin['setup']>[1];

export interface SyncPluginOptions {
  /** Minutes between automatic runs; 0 turns the schedule off (manual "sync now" still works). Default 5. */
  intervalMs?: number;
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
}

const STATE_TTL = 10 * 60 * 1000;

async function readJson<S extends z.ZodType>(c: { req: { json(): Promise<unknown> } }, schema: S): Promise<z.infer<S>> {
  let j: unknown;
  try {
    j = await c.req.json();
  } catch {
    throw new AppError(400, 'invalid_json', 'Body must be valid JSON');
  }
  return schema.parse(j);
}

export function syncPlugin(opts: SyncPluginOptions = {}): Plugin {
  const env = opts.env ?? {};
  const f = opts.fetch ?? fetch;
  /** Authorisations in progress: state -> who started it and for which folder. In memory is enough: they last minutes. */
  const pending = new Map<string, { userId: string; localNodeId: string; remote: string; expires: number }>();
  const running = new Set<string>();

  const redirectUri = (ctx: Ctx) => (ctx.config.publicUrl ? `${ctx.config.publicUrl.replace(/\/$/, '')}/api/sync/google/callback` : null);

  async function providerFor(ctx: Ctx, row: PairRow): Promise<CloudProvider> {
    if (row.provider !== 'google') throw new AppError(400, 'unknown_provider');
    const g = await loadGoogleClient(ctx, env);
    if (!g) throw new AppError(409, 'sync_not_configured', 'Google sync is not configured');
    if (!row.credentials) throw new AppError(409, 'not_connected', 'This connection has no credentials');
    return new GoogleDriveProvider(g.client, JSON.parse(totp.decryptSecret(ctx, row.credentials)) as GoogleCredentials, f);
  }

  /** One pass for a pair; never runs twice at once. Problems are stored on the pair for the UI. */
  async function runPair(ctx: Ctx, id: string): Promise<SyncReport | null> {
    if (running.has(id)) return null;
    running.add(id);
    try {
      const row = await getPairRow(ctx, id);
      if (!row) return null;
      try {
        const user = await auth.userById(ctx, row.user_id);
        if (!user) throw new Error('The account is disabled');
        return await syncPair(ctx, user, { id: row.id, userId: row.user_id, localNodeId: row.local_node_id, remoteRoot: row.remote_root }, await providerFor(ctx, row));
      } catch (e) {
        await ctx.db.query('UPDATE sync_pairs SET last_run_at = ?, last_error = ? WHERE id = ?', [Date.now(), (e as Error).message.slice(0, 300), id]);
        throw e;
      }
    } finally {
      running.delete(id);
    }
  }

  const ownPair = async (ctx: Ctx, user: User, id: string): Promise<PairRow> => {
    const row = await getPairRow(ctx, id);
    if (!row || row.user_id !== user.id) throw new AppError(404, 'not_found', 'No such connection');
    return row;
  };

  return {
    name: 'cloud-sync',

    setupPublic(ctx: Ctx, app: App) {
      // Where Google sends the person back. No session header on a browser redirect: the one-time `state` says who this is.
      app.get('/api/sync/google/callback', async (c) => {
        const base = (ctx.config.publicUrl ?? '').replace(/\/$/, '');
        const back = (status: string) => c.redirect(`${base}/?sync=${status}`, 302);
        const st = pending.get(c.req.query('state') ?? '');
        if (st) pending.delete(c.req.query('state')!);
        if (!st || st.expires < Date.now()) return back('expired');
        const code = c.req.query('code');
        if (!code) return back('denied');
        try {
          const g = await loadGoogleClient(ctx, env);
          const uri = redirectUri(ctx);
          const user = await auth.userById(ctx, st.userId);
          if (!g || !uri || !user) return back('error');
          const creds = await exchangeGoogleCode(g.client, uri, code, f);
          const drive = new GoogleDriveProvider(g.client, creds, f);
          const local = await files.getNode(ctx, user, st.localNodeId);
          // No folder given: make a fresh one, so nothing existing in Drive is touched by the first sync.
          const remoteRoot = st.remote || (await drive.mkdir('root', `fs - ${local.name}`)).id;
          if (st.remote) await drive.list(remoteRoot); // fails here, not at the first run, if the folder is wrong
          const pair = await createPair(ctx, user, { provider: 'google', localNodeId: st.localNodeId, remoteRoot, credentials: totp.encryptSecret(ctx, JSON.stringify(creds)) });
          void runPair(ctx, pair.id).catch(() => undefined); // first sync in the background; errors are kept on the pair
          return back('connected');
        } catch (e) {
          console.error('[sync] google connect failed:', (e as Error).message);
          return back('error');
        }
      });
    },

    setup(ctx: Ctx, app: App) {
      const adminOnly = (c: { get(k: 'user'): User }) => {
        const u = c.get('user');
        if (!u.isAdmin) throw new AppError(403, 'forbidden', 'Admin only');
        return u;
      };

      // ---- admin: the Google OAuth client
      const googleStatus = async () => {
        const g = await loadGoogleClient(ctx, env);
        return { configured: !!g, source: g?.source ?? 'none', redirectUri: redirectUri(ctx) };
      };
      app.get('/api/admin/sync/google', async (c) => (adminOnly(c), c.json(await googleStatus())));
      app.put('/api/admin/sync/google', async (c) => {
        const u = adminOnly(c);
        await saveGoogleClient(ctx, u, await readJson(c, z.object({ clientId: z.string(), clientSecret: z.string() })));
        return c.json(await googleStatus());
      });
      app.delete('/api/admin/sync/google', async (c) => {
        await clearGoogleClient(ctx, adminOnly(c));
        return c.json(await googleStatus());
      });

      // ---- people: their connections
      app.get('/api/sync', async (c) => {
        const user = c.get('user');
        const rows = await listPairRows(ctx, user.id);
        return c.json({
          google: { available: !!(await loadGoogleClient(ctx, env)) && !!redirectUri(ctx) },
          pairs: rows.map((r) => ({
            id: r.id,
            provider: r.provider,
            localNodeId: r.local_node_id,
            localName: r.local_name,
            remoteRoot: r.remote_root,
            enabled: !!r.enabled,
            lastRunAt: r.last_run_at,
            lastError: r.last_error,
            items: r.items,
            running: running.has(r.id),
          })),
        });
      });

      app.post('/api/sync/google/connect', async (c) => {
        const user = c.get('user');
        const { localNodeId, remote } = await readJson(c, z.object({ localNodeId: z.string(), remote: z.string().max(500).optional() }));
        const g = await loadGoogleClient(ctx, env);
        const uri = redirectUri(ctx);
        if (!g) throw new AppError(409, 'sync_not_configured', 'Ask an administrator to set up Google sync first');
        if (!uri) throw new AppError(409, 'public_url_missing', 'The server needs FS_PUBLIC_URL to connect Google');
        const node = await files.getNode(ctx, user, localNodeId);
        if (node.type !== 'folder') throw new AppError(400, 'not_a_folder');
        for (const [k, v] of pending) if (v.expires < Date.now()) pending.delete(k);
        const state = randomBytes(24).toString('base64url');
        pending.set(state, { userId: user.id, localNodeId, remote: parseDriveFolder(remote ?? ''), expires: Date.now() + STATE_TTL });
        return c.json({ url: googleAuthUrl(g.client, uri, state) });
      });

      app.patch('/api/sync/pairs/:id', async (c) => {
        const row = await ownPair(ctx, c.get('user'), c.req.param('id'));
        const { enabled } = await readJson(c, z.object({ enabled: z.boolean() }));
        await ctx.db.query('UPDATE sync_pairs SET enabled = ? WHERE id = ?', [enabled ? 1 : 0, row.id]);
        return c.body(null, 204);
      });
      app.delete('/api/sync/pairs/:id', async (c) => {
        const row = await ownPair(ctx, c.get('user'), c.req.param('id'));
        await ctx.db.query('DELETE FROM sync_pairs WHERE id = ?', [row.id]); // files on both sides stay as they are
        return c.body(null, 204);
      });
      app.post('/api/sync/pairs/:id/run', async (c) => {
        const row = await ownPair(ctx, c.get('user'), c.req.param('id'));
        if (running.has(row.id)) throw new AppError(409, 'sync_running', 'A sync is already running');
        const report = await runPair(ctx, row.id).catch((e) => {
          throw new AppError(502, 'sync_failed', (e as Error).message);
        });
        return c.json({ report });
      });

      // ---- schedule
      const every = opts.intervalMs ?? 5 * 60 * 1000;
      if (every > 0) {
        const tick = async () => {
          for (const r of await listPairRows(ctx)) await runPair(ctx, r.id).catch(() => undefined);
        };
        setInterval(() => void tick().catch((e) => console.error('[sync] schedule:', (e as Error).message)), every).unref();
      }
    },
  };
}
