import type { Ctx } from './context';
import { one } from './db';
import { forbidden, notFound } from './errors';
import type { NodeRow } from './types';

export type Role = 'viewer' | 'editor' | 'owner';
const RANK: Record<Role, number> = { viewer: 1, editor: 2, owner: 3 };

/**
 * Every group the user belongs to: those they are a member of, plus every group that (directly or indirectly) contains one of
 * them as a nested group. Parameter ?2 is the user id. UNION (not UNION ALL) also makes diamonds and any stray cycle terminate.
 */
export const USER_GROUPS_CTE = `WITH RECURSIVE g(id) AS (
    SELECT group_id FROM group_members WHERE user_id = ?2
    UNION
    SELECT gg.parent_group_id FROM group_groups gg JOIN g ON gg.child_group_id = g.id
  ) SELECT id FROM g`;

export const atLeast = (have: Role | null, need: Role): boolean =>
  have !== null && RANK[have] >= RANK[need];

/**
 * Effective role of `userId` on `nodeId`:
 *  - the drive owner (node.owner_id) is always `owner`
 *  - otherwise the highest direct grant on the node or any ancestor (inheritance)
 *  - null if there is no access, or the node / an ancestor is in the trash
 * With `allowTrashed`, the starting node itself may be trashed (restore / purge).
 */
export function effectiveRole(
  ctx: Ctx,
  userId: string,
  nodeId: string,
  opts: { allowTrashed?: boolean } = {},
): Role | null {
  let best: Role | null = null;
  let cur: string | null = nodeId;
  // Always walk to the root: a trashed ancestor hides everything below it,
  // even from the drive owner, so we must not return early on ownership.
  for (let depth = 0; cur && depth < 10_000; depth++) {
    const n: Pick<NodeRow, 'parent_id' | 'owner_id' | 'deleted_at'> | undefined = one(
      ctx.db,
      'SELECT parent_id, owner_id, deleted_at FROM nodes WHERE id = ?',
      cur,
    );
    if (!n) return null;
    if (n.deleted_at !== null && !(opts.allowTrashed && cur === nodeId)) return null;
    if (n.owner_id === userId) best = 'owner';
    else if (best !== 'owner') {
      // Direct grant and grants to any group the user belongs to: the highest role wins.
      const p = one<{ role: Role }>(
        ctx.db,
        `SELECT role FROM (
           SELECT role FROM permissions WHERE node_id = ?1 AND user_id = ?2
           UNION ALL
           SELECT gp.role FROM group_permissions gp
             WHERE gp.node_id = ?1 AND gp.group_id IN (SELECT id FROM (${USER_GROUPS_CTE}))
         ) ORDER BY CASE role WHEN 'editor' THEN 2 ELSE 1 END DESC LIMIT 1`,
        cur,
        userId,
      );
      if (p && (best === null || RANK[p.role] > RANK[best])) best = p.role;
    }
    cur = n.parent_id;
  }
  return best;
}

/** Load a node, enforcing a minimum role. 404 hides existence from users with no access at all. */
export function requireRole(
  ctx: Ctx,
  userId: string,
  nodeId: string,
  need: Role,
  opts: { allowTrashed?: boolean } = {},
): NodeRow {
  const role = effectiveRole(ctx, userId, nodeId, opts);
  if (role === null) throw notFound();
  if (!atLeast(role, need)) throw forbidden();
  const node = one<NodeRow>(ctx.db, 'SELECT * FROM nodes WHERE id = ?', nodeId);
  if (!node) throw notFound();
  return node;
}
