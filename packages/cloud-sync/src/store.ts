import { admin, all, one, run, totp, type Ctx, type User, AppError } from '@fs/core';
import type { GoogleClient } from './google';

const KEY = 'sync.google';

/** Google OAuth client settings: saved in the admin console, else the environment. The secret is never sent back to a browser. */
export async function loadGoogleClient(ctx: Ctx, env: Record<string, string | undefined> = {}): Promise<{ client: GoogleClient; source: 'ui' | 'env' } | undefined> {
  const row = await one<{ value: string }>(ctx.db, 'SELECT value FROM settings WHERE key = ?', KEY);
  if (row) {
    const v = JSON.parse(row.value) as { clientId: string; clientSecret: string };
    return { client: { clientId: v.clientId, clientSecret: totp.decryptSecret(ctx, v.clientSecret) }, source: 'ui' };
  }
  if (env.FS_GOOGLE_CLIENT_ID && env.FS_GOOGLE_CLIENT_SECRET) {
    return { client: { clientId: env.FS_GOOGLE_CLIENT_ID, clientSecret: env.FS_GOOGLE_CLIENT_SECRET }, source: 'env' };
  }
  return undefined;
}

const clean = (s: string, what: string, max: number): string => {
  const v = s.trim();
  if (!v || v.length > max || /[\u0000-\u001f\u007f\s]/.test(v)) throw new AppError(400, 'invalid_sync_settings', `Invalid ${what}`);
  return v;
};

export async function saveGoogleClient(ctx: Ctx, actor: User, input: GoogleClient): Promise<void> {
  if (!actor.isAdmin) throw new AppError(403, 'forbidden', 'Admin only');
  const clientId = clean(input.clientId, 'client ID', 300);
  const clientSecret = clean(input.clientSecret, 'client secret', 300);
  await run(
    ctx.db,
    'INSERT INTO settings(key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    KEY,
    JSON.stringify({ clientId, clientSecret: totp.encryptSecret(ctx, clientSecret) }),
    Date.now(),
  );
  await admin.recordAudit(ctx, actor, 'sync.google_settings_update', null, { clientId });
}

export async function clearGoogleClient(ctx: Ctx, actor: User): Promise<void> {
  if (!actor.isAdmin) throw new AppError(403, 'forbidden', 'Admin only');
  await run(ctx.db, 'DELETE FROM settings WHERE key = ?', KEY);
  await admin.recordAudit(ctx, actor, 'sync.google_settings_reset');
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
