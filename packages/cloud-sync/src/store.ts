import { admin, all, one, run, totp, userGroupsSql, type Ctx, type User, AppError } from '@fs/core';

export type ProviderId = 'google' | 'm365';
export const PROVIDER_IDS: readonly ProviderId[] = ['google', 'm365'];

/** An OAuth client registered with the cloud provider. `tenant` is only used by Microsoft. */
export interface OAuthClient {
  clientId: string;
  clientSecret: string;
  tenant?: string;
}
const keyOf = (p: ProviderId) => `sync.${p}`;
const ENV: Record<ProviderId, [string, string, string?]> = {
  google: ['FS_GOOGLE_CLIENT_ID', 'FS_GOOGLE_CLIENT_SECRET'],
  m365: ['FS_M365_CLIENT_ID', 'FS_M365_CLIENT_SECRET', 'FS_M365_TENANT'],
};

/** OAuth client settings: saved in the admin console, else the environment. The secret is never sent back to a browser. */
export async function loadClient(ctx: Ctx, provider: ProviderId, env: Record<string, string | undefined> = {}): Promise<{ client: OAuthClient; source: 'ui' | 'env' } | undefined> {
  const row = await one<{ value: string }>(ctx.db, 'SELECT value FROM settings WHERE key = ?', keyOf(provider));
  if (row) {
    const v = JSON.parse(row.value) as { clientId: string; clientSecret: string; tenant?: string };
    return { client: { clientId: v.clientId, clientSecret: totp.decryptSecret(ctx, v.clientSecret), ...(v.tenant ? { tenant: v.tenant } : {}) }, source: 'ui' };
  }
  const [idKey, secretKey, tenantKey] = ENV[provider];
  if (env[idKey] && env[secretKey]) {
    const tenant = tenantKey ? env[tenantKey] : undefined;
    return { client: { clientId: env[idKey]!, clientSecret: env[secretKey]!, ...(tenant ? { tenant } : {}) }, source: 'env' };
  }
  return undefined;
}

const clean = (s: string, what: string, max: number, re = /[\u0000-\u001f\u007f\s]/): string => {
  const v = s.trim();
  if (!v || v.length > max || re.test(v)) throw new AppError(400, 'invalid_sync_settings', `Invalid ${what}`);
  return v;
};

export async function saveClient(ctx: Ctx, actor: User, provider: ProviderId, input: OAuthClient): Promise<void> {
  if (!actor.isAdmin) throw new AppError(403, 'forbidden', 'Admin only');
  const clientId = clean(input.clientId, 'client ID', 300);
  const clientSecret = clean(input.clientSecret, 'client secret', 300);
  const tenant = input.tenant?.trim() ? clean(input.tenant, 'tenant', 100, /[^\w.-]/) : undefined;
  await run(
    ctx.db,
    'INSERT INTO settings(key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    keyOf(provider),
    JSON.stringify({ clientId, clientSecret: totp.encryptSecret(ctx, clientSecret), ...(tenant ? { tenant } : {}) }),
    Date.now(),
  );
  await admin.recordAudit(ctx, actor, `sync.${provider}_settings_update`, null, { clientId });
}

export async function clearClient(ctx: Ctx, actor: User, provider: ProviderId): Promise<void> {
  if (!actor.isAdmin) throw new AppError(403, 'forbidden', 'Admin only');
  await run(ctx.db, 'DELETE FROM settings WHERE key = ?', keyOf(provider));
  await admin.recordAudit(ctx, actor, `sync.${provider}_settings_reset`);
}

export interface PairRow {
  id: string;
  user_id: string;
  provider: string;
  local_node_id: string;
  remote_root: string;
  credentials: string | null;
  enabled: number;
  last_run_at: number | null;
  last_error: string | null;
}

export const listPairRows = (ctx: Ctx, userId?: string) =>
  userId
    ? all<PairRow & { local_name: string; items: number }>(
        ctx.db,
        `SELECT p.*, n.name AS local_name, (SELECT COUNT(*) FROM sync_items i WHERE i.pair_id = p.id) AS items
         FROM sync_pairs p JOIN nodes n ON n.id = p.local_node_id WHERE p.user_id = ? ORDER BY p.created_at`,
        userId,
      )
    : all<PairRow & { local_name: string; items: number }>(ctx.db, 'SELECT p.*, n.name AS local_name, 0 AS items FROM sync_pairs p JOIN nodes n ON n.id = p.local_node_id WHERE p.enabled = 1 ORDER BY p.created_at');

export const getPairRow = (ctx: Ctx, id: string) => one<PairRow>(ctx.db, 'SELECT * FROM sync_pairs WHERE id = ?', id);

/** Accept a bare folder ID, "root", or a Drive link (…/folders/<id>, …?id=<id>). */
export function parseDriveFolder(input: string): string {
  const v = input.trim();
  if (!v) return '';
  const m = /\/folders\/([\w-]+)/.exec(v) ?? /[?&]id=([\w-]+)/.exec(v);
  const id = m ? m[1]! : v;
  if (!/^[\w-]{3,200}$/.test(id) && id !== 'root') throw new AppError(400, 'invalid_remote_folder', 'Not a Drive folder ID or link');
  return id;
}

// ------------------------------------------------------------------------------------------------ who may use cloud sync

const ACCESS_KEY = 'sync.access';

/** Groups whose members may use cloud sync. Empty = everybody (the default). Administrators always may. */
export async function loadAccessGroups(ctx: Ctx): Promise<string[]> {
  const row = await one<{ value: string }>(ctx.db, 'SELECT value FROM settings WHERE key = ?', ACCESS_KEY);
  if (!row) return [];
  try {
    const v = JSON.parse(row.value) as { groupIds?: unknown };
    return Array.isArray(v.groupIds) ? v.groupIds.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export async function saveAccessGroups(ctx: Ctx, actor: User, groupIds: string[]): Promise<string[]> {
  const unique = [...new Set(groupIds)];
  for (const id of unique) if (!(await one(ctx.db, 'SELECT 1 AS x FROM groups WHERE id = ?', id))) throw new AppError(400, 'invalid_group', 'No such group');
  if (unique.length === 0) await run(ctx.db, 'DELETE FROM settings WHERE key = ?', ACCESS_KEY);
  else
    await run(
      ctx.db,
      'INSERT INTO settings(key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      ACCESS_KEY,
      JSON.stringify({ groupIds: unique }),
      Date.now(),
    );
  await admin.recordAudit(ctx, actor, 'sync.access_update', null, { groups: unique.length });
  return unique;
}

/** May this person use cloud sync? Everybody, unless an administrator limited it to some groups (nested groups count). */
export async function mayUseSync(ctx: Ctx, user: User, restrictedTo?: string[]): Promise<boolean> {
  if (user.isAdmin) return true;
  const allowed = restrictedTo ?? (await loadAccessGroups(ctx));
  if (allowed.length === 0) return true;
  const mine = new Set((await all<{ id: string }>(ctx.db, userGroupsSql('?1'), user.id)).map((r) => r.id));
  return allowed.some((g) => mine.has(g));
}

/** Every connection of every person, for the administrator's overview. Never includes credentials. */
export const listAllPairs = (ctx: Ctx) =>
  all<{ id: string; provider: string; enabled: number; last_run_at: number | null; last_error: string | null; local_name: string; user_email: string; user_name: string; items: number }>(
    ctx.db,
    `SELECT p.id, p.provider, p.enabled, p.last_run_at, p.last_error, n.name AS local_name, u.email AS user_email, u.name AS user_name,
            (SELECT COUNT(*) FROM sync_items i WHERE i.pair_id = p.id) AS items
     FROM sync_pairs p JOIN nodes n ON n.id = p.local_node_id JOIN users u ON u.id = p.user_id ORDER BY p.created_at DESC`,
  );
