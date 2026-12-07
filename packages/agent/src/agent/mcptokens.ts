import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { AppError, all, one, run, type Ctx, type User } from '@fs/core';
import { audit, getGrant, loadActive } from './grants';

/** What an outside AI (an MCP client) presents. It acts under ONE grant, so it can never reach further than that grant does. */
export const TOKEN_PREFIX = 'fsmcp_';
export const MAX_TOKENS_PER_GRANT = 5;
const hashOf = (token: string): string => createHash('sha256').update('pro-mcp-token:' + token).digest('hex');
const TOUCH_EVERY_MS = 60_000;

export interface McpTokenInfo {
  id: string;
  grantId: string;
  label: string;
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
}
interface Row {
  id: string;
  grant_id: string;
  label: string;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}
const toInfo = (r: Row): McpTokenInfo => ({
  id: r.id,
  grantId: r.grant_id,
  label: r.label,
  createdAt: Number(r.created_at),
  lastUsedAt: r.last_used_at === null ? null : Number(r.last_used_at),
  revokedAt: r.revoked_at === null ? null : Number(r.revoked_at),
});

/** A new key for one of the person's live grants. The key itself is returned ONCE; only its hash is kept. */
export async function createMcpToken(ctx: Ctx, user: User, grantId: string, rawLabel: string): Promise<{ token: string; info: McpTokenInfo }> {
  const grant = await getGrant(ctx, grantId);
  if (!grant || grant.userId !== user.id) throw new AppError(404, 'not_found', 'Not found');
  await loadActive(ctx, grantId); // a revoked or expired grant cannot get new keys
  const label = rawLabel.trim();
  if (!label || label.length > 60) throw new AppError(400, 'invalid_label', 'Label must be 1-60 characters');
  const live = (await one<{ n: number }>(ctx.db, 'SELECT COUNT(*) AS n FROM mcp_tokens WHERE grant_id = ? AND revoked_at IS NULL', grantId))!.n;
  if (Number(live) >= MAX_TOKENS_PER_GRANT) throw new AppError(400, 'too_many_tokens', `At most ${MAX_TOKENS_PER_GRANT} active keys per grant`);
  const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
  const id = randomUUID();
  await run(ctx.db, 'INSERT INTO mcp_tokens(id,grant_id,label,token_hash,created_at) VALUES (?,?,?,?,?)', id, grantId, label, hashOf(token), Date.now());
  await audit(ctx, grant, 'mcp.token.create', grant.rootNodeId, `"${label}"`, 'ok');
  return { token, info: (await getToken(ctx, id))! };
}

const getToken = async (ctx: Ctx, id: string): Promise<McpTokenInfo | null> => {
  const r = await one<Row>(ctx.db, 'SELECT id, grant_id, label, created_at, last_used_at, revoked_at FROM mcp_tokens WHERE id = ?', id);
  return r ? toInfo(r) : null;
};

export async function listMcpTokens(ctx: Ctx, user: User, grantId: string): Promise<McpTokenInfo[]> {
  const grant = await getGrant(ctx, grantId);
  if (!grant || grant.userId !== user.id) throw new AppError(404, 'not_found', 'Not found');
  return (await all<Row>(ctx.db, 'SELECT id, grant_id, label, created_at, last_used_at, revoked_at FROM mcp_tokens WHERE grant_id = ? ORDER BY created_at DESC', grantId)).map(toInfo);
}

export async function revokeMcpToken(ctx: Ctx, user: User, tokenId: string): Promise<void> {
  const t = await getToken(ctx, tokenId);
  const grant = t ? await getGrant(ctx, t.grantId) : null;
  if (!t || !grant || grant.userId !== user.id) throw new AppError(404, 'not_found', 'Not found');
  await run(ctx.db, 'UPDATE mcp_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', Date.now(), tokenId);
  await audit(ctx, grant, 'mcp.token.revoke', grant.rootNodeId, `"${t.label}"`, 'ok');
}

/**
 * The grant a presented key belongs to, or null for anything wrong (unknown, revoked, grant gone). The grant's own validity
 * (revoked, expired, account disabled) is checked by the tools on every call, so one revoke stops every key under it at once.
 */
export async function authenticateMcpToken(ctx: Ctx, presented: string): Promise<{ grantId: string; tokenId: string; label: string } | null> {
  if (!presented.startsWith(TOKEN_PREFIX) || presented.length > 200) return null;
  const r = await one<{ id: string; grant_id: string; label: string; last_used_at: number | null }>(
    ctx.db,
    'SELECT id, grant_id, label, last_used_at FROM mcp_tokens WHERE token_hash = ? AND revoked_at IS NULL',
    hashOf(presented),
  );
  if (!r) return null;
  const now = Date.now();
  if (r.last_used_at === null || now - Number(r.last_used_at) > TOUCH_EVERY_MS) {
    await run(ctx.db, 'UPDATE mcp_tokens SET last_used_at = ? WHERE id = ?', now, r.id).catch(() => undefined);
  }
  return { grantId: r.grant_id, tokenId: r.id, label: r.label };
}
