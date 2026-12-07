import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { AppError, admin, auth, files, groups, requireRole, totp, type Ctx, type Plugin, type User } from '@fs/core';
import { createPair, syncPair, type SyncReport } from './engine';
import { GoogleDriveProvider, exchangeGoogleCode, googleAuthUrl } from './google';
import { M365Provider, exchangeM365Code, m365AuthUrl } from './m365';
import type { CloudProvider } from './provider';
import { PROVIDER_IDS, clearClient, getPairRow, listAllPairs, listPairRows, loadAccessGroups, loadClient, mayUseSync, parseDriveFolder, saveAccessGroups, saveClient, type OAuthClient, type PairRow, type ProviderId } from './store';

interface Creds {
  refreshToken: string;
}
/** Everything that differs between clouds; the routes, the pending-consent bookkeeping and the schedule are shared. */
interface ProviderDef {
  authUrl(c: OAuthClient, redirectUri: string, state: string): string;
  exchange(c: OAuthClient, redirectUri: string, code: string, f: typeof fetch): Promise<Creds>;
  make(c: OAuthClient, creds: Creds, f: typeof fetch, onCreds: (c: Creds) => Promise<void>): CloudProvider & { resolveFolder?(path: string): Promise<string> };
  /** Validate what the person typed for the remote folder, early (before the consent trip). */
  parseRemote(input: string): string;
  /** Name for the folder made when none was given. */
  newFolderName(localName: string): string;
}
const DEFS: Record<ProviderId, ProviderDef> = {
  google: {
    authUrl: googleAuthUrl,
    exchange: exchangeGoogleCode,
    make: (c, creds, f) => new GoogleDriveProvider(c, creds, f),
    parseRemote: parseDriveFolder,
    newFolderName: (n) => `fs - ${n}`,
  },
  m365: {
    authUrl: m365AuthUrl,
    exchange: exchangeM365Code,
    make: (c, creds, f, onCreds) => new M365Provider(c, creds, f, onCreds),
    // A path under the OneDrive root, e.g. "Documents/Work"; looked up after sign-in.
    parseRemote: (v) => {
      const p = v.trim().replace(/^\/+|\/+$/g, '');
      if (/[\u0000-\u001f"*:<>?\\|]/.test(p)) throw new AppError(400, 'invalid_remote_folder', 'Not a OneDrive folder path');
      return p;
    },
    newFolderName: (n) => `fs - ${n}`,
  },
};
const parseProvider = (v: string): ProviderId => {
  if (!(PROVIDER_IDS as readonly string[]).includes(v)) throw new AppError(404, 'not_found', 'Unknown provider');
  return v as ProviderId;
};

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
  const pending = new Map<string, { provider: ProviderId; userId: string; localNodeId: string; remote: string; share?: { groupId: string; role: 'viewer' | 'editor' }; expires: number }>();
  const running = new Set<string>();

  const redirectUri = (ctx: Ctx, p: ProviderId) => (ctx.config.publicUrl ? `${ctx.config.publicUrl.replace(/\/$/, '')}/api/sync/${p}/callback` : null);

  async function providerFor(ctx: Ctx, row: PairRow): Promise<CloudProvider> {
    const id = parseProvider(row.provider);
    const g = await loadClient(ctx, id, env);
    if (!g) throw new AppError(409, 'sync_not_configured', 'This cloud is not configured');
    if (!row.credentials) throw new AppError(409, 'not_connected', 'This connection has no credentials');
    return DEFS[id].make(g.client, JSON.parse(totp.decryptSecret(ctx, row.credentials)) as Creds, f, async (c) => {
      await ctx.db.query('UPDATE sync_pairs SET credentials = ? WHERE id = ?', [totp.encryptSecret(ctx, JSON.stringify(c)), row.id]);
    });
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
        if (!(await mayUseSync(ctx, user))) throw new Error('Cloud sync is not allowed for this account');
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
      // Where the cloud sends the person back. No session header on a browser redirect: the one-time `state` says who this is.
      app.get('/api/sync/:provider/callback', async (c) => {
        const pid = parseProvider(c.req.param('provider'));
        const def = DEFS[pid];
        const base = (ctx.config.publicUrl ?? '').replace(/\/$/, '');
        const back = (status: string) => c.redirect(`${base}/?sync=${status}`, 302);
        const key = c.req.query('state') ?? '';
        const st = pending.get(key);
        pending.delete(key);
        if (!st || st.expires < Date.now() || st.provider !== pid) return back('expired');
        const code = c.req.query('code');
        if (!code) return back('denied');
        try {
          const g = await loadClient(ctx, pid, env);
          const uri = redirectUri(ctx, pid);
          const user = await auth.userById(ctx, st.userId);
          if (!g || !uri || !user) return back('error');
          if (!(await mayUseSync(ctx, user))) return back('error');
          let creds = await def.exchange(g.client, uri, code, f);
          // Some clouds roll the refresh token on every refresh: what gets saved must be the newest one.
          const cloud = def.make(g.client, creds, f, async (c) => void (creds = c));
          const local = await files.getNode(ctx, user, st.localNodeId);
          let remoteRoot = st.remote;
          if (remoteRoot && cloud.resolveFolder) remoteRoot = await cloud.resolveFolder(remoteRoot);
          // No folder given: make a fresh one, so nothing existing in the cloud is touched by the first sync.
          if (!remoteRoot) remoteRoot = (await cloud.mkdir('root', def.newFolderName(local.name))).id;
          else await cloud.list(remoteRoot); // fails here, not at the first run, if the folder is wrong
          const pair = await createPair(ctx, user, { provider: pid, localNodeId: st.localNodeId, remoteRoot, credentials: totp.encryptSecret(ctx, JSON.stringify(creds)) });
          if (st.share) await groups.grantToGroup(ctx, user, st.localNodeId, st.share.groupId, st.share.role);
          void runPair(ctx, pair.id).catch(() => undefined); // first sync in the background; errors are kept on the pair
          return back('connected');
        } catch (e) {
          console.error(`[sync] ${pid} connect failed:`, (e as Error).message);
          return back('error');
        }
      });
    },

    setup(ctx: Ctx, app: App) {
      ctx.features.sync = true;
      const adminOnly = (c: { get(k: 'user'): User }) => {
        const u = c.get('user');
        if (!u.isAdmin) throw new AppError(403, 'forbidden', 'Admin only');
        return u;
      };

      // ---- admin: the OAuth client of each cloud
      const clientStatus = async (p: ProviderId) => {
        const g = await loadClient(ctx, p, env);
        return { configured: !!g, source: g?.source ?? 'none', redirectUri: redirectUri(ctx, p) };
      };
      app.get('/api/admin/sync/:provider', async (c) => (adminOnly(c), c.json(await clientStatus(parseProvider(c.req.param('provider'))))));
      app.put('/api/admin/sync/:provider', async (c) => {
        const u = adminOnly(c);
        const p = parseProvider(c.req.param('provider'));
        await saveClient(ctx, u, p, await readJson(c, z.object({ clientId: z.string(), clientSecret: z.string(), tenant: z.string().max(100).optional() })));
        return c.json(await clientStatus(p));
      });
      app.delete('/api/admin/sync/:provider', async (c) => {
        const p = parseProvider(c.req.param('provider'));
        await clearClient(ctx, adminOnly(c), p);
        return c.json(await clientStatus(p));
      });

      // ---- admin: who may use cloud sync, and everybody's connections
      const accessView = async (u: User) => ({ groupIds: await loadAccessGroups(ctx), groups: (await admin.listGroups(ctx, u)).map((g) => ({ id: g.id, name: g.name })) });
      app.get('/api/admin/sync-access', async (c) => c.json(await accessView(adminOnly(c))));
      app.put('/api/admin/sync-access', async (c) => {
        const u = adminOnly(c);
        await saveAccessGroups(ctx, u, (await readJson(c, z.object({ groupIds: z.array(z.string().max(100)).max(100) }))).groupIds);
        return c.json(await accessView(u));
      });
      app.get('/api/admin/sync-pairs', async (c) => {
        adminOnly(c);
        const rows = await listAllPairs(ctx);
        return c.json({
          pairs: rows.map((r) => ({ id: r.id, provider: r.provider, user: r.user_name || r.user_email, email: r.user_email, folder: r.local_name, enabled: !!r.enabled, lastRunAt: r.last_run_at, lastError: r.last_error, items: r.items, running: running.has(r.id) })),
        });
      });

      // ---- people: their connections
      app.get('/api/sync', async (c) => {
        const user = c.get('user');
        const rows = await listPairRows(ctx, user.id);
        const restricted = await loadAccessGroups(ctx);
        const allowed = await mayUseSync(ctx, user, restricted);
        // The groups a connected folder can be shared with: the person's own, and only the permitted ones when sync is limited to groups.
        const shareGroups = allowed ? (await groups.listGroups(ctx, user)).filter((g) => restricted.length === 0 || restricted.includes(g.id)).map((g) => ({ id: g.id, name: g.name })) : [];
        return c.json({
          allowed,
          restricted: restricted.length > 0,
          shareGroups,
          google: { available: !!(await loadClient(ctx, 'google', env)) && !!redirectUri(ctx, 'google') },
          m365: { available: !!(await loadClient(ctx, 'm365', env)) && !!redirectUri(ctx, 'm365') },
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

      app.post('/api/sync/:provider/connect', async (c) => {
        const user = c.get('user');
        const pid = parseProvider(c.req.param('provider'));
        const def = DEFS[pid];
        const { localNodeId, remote, shareGroupId, shareRole } = await readJson(c, z.object({ localNodeId: z.string(), remote: z.string().max(500).optional(), shareGroupId: z.string().max(100).optional(), shareRole: z.enum(['viewer', 'editor']).optional() }));
        const restricted = await loadAccessGroups(ctx);
        if (!(await mayUseSync(ctx, user, restricted))) throw new AppError(403, 'sync_not_allowed', 'Cloud sync is not available for your account');
        const g = await loadClient(ctx, pid, env);
        const uri = redirectUri(ctx, pid);
        if (!g) throw new AppError(409, 'sync_not_configured', 'Ask an administrator to set up this cloud first');
        if (!uri) throw new AppError(409, 'public_url_missing', 'The server needs FS_PUBLIC_URL to connect a cloud');
        const node = await files.getNode(ctx, user, localNodeId);
        if (node.type !== 'folder') throw new AppError(400, 'not_a_folder');
        // Sharing the synced folder with a group (only its owner can share it). When sync is limited to groups, the folder must go to one of them.
        let share: { groupId: string; role: 'viewer' | 'editor' } | undefined;
        if (shareGroupId) {
          await requireRole(ctx, user.id, localNodeId, 'owner');
          const mine = (await groups.listGroups(ctx, user)).filter((x) => restricted.length === 0 || restricted.includes(x.id));
          if (!mine.some((x) => x.id === shareGroupId)) throw new AppError(400, 'invalid_group', 'Choose one of your groups that may use cloud sync');
          share = { groupId: shareGroupId, role: shareRole ?? 'viewer' };
        } else if (restricted.length > 0 && !user.isAdmin && (await requireRole(ctx, user.id, localNodeId, 'owner').then(() => true, () => false))) {
          throw new AppError(400, 'share_group_required', 'Choose the group this folder is shared with');
        }
        for (const [k, v] of pending) if (v.expires < Date.now()) pending.delete(k);
        const state = randomBytes(24).toString('base64url');
        pending.set(state, { provider: pid, userId: user.id, localNodeId, remote: def.parseRemote(remote ?? ''), ...(share ? { share } : {}), expires: Date.now() + STATE_TTL });
        return c.json({ url: def.authUrl(g.client, uri, state) });
      });

      const needAllowed = async (u: User) => {
        if (!(await mayUseSync(ctx, u))) throw new AppError(403, 'sync_not_allowed', 'Cloud sync is not available for your account');
      };
      app.patch('/api/sync/pairs/:id', async (c) => {
        await needAllowed(c.get('user'));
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
        await needAllowed(c.get('user'));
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
