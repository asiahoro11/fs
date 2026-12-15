import { randomUUID } from 'node:crypto';
import { inTx, type Ctx } from './context';
import { all, isUniqueViolation, one, run } from './db';
import { AppError, forbidden, notFound } from './errors';
import type { User } from './types';

const MAX_GROUPS_PER_OWNER = 100;
const MAX_MEMBERS = 1000;

export interface GroupDto {
  id: string;
  name: string;
  ownerId: string;
  isOwner: boolean;
  /** Distinct people who get this group's access: direct members plus everyone in nested groups. */
  memberCount: number;
  directMembers: number;
  subgroupCount: number;
}
export interface SubgroupDto {
  id: string;
  name: string;
  memberCount: number;
}
export interface MemberDto {
  userId: string;
  email: string;
  name: string;
}
export interface GroupDetailDto extends GroupDto {
  members: MemberDto[];
  subgroups: SubgroupDto[];
}

interface GroupRow {
  id: string;
  name: string;
  owner_id: string;
  created_at: number;
}

export function validateGroupName(raw: string): string {
  const name = raw.trim();
  if (name.length < 1 || name.length > 100 || /[\u0000-\u001f]/.test(name)) throw new AppError(400, 'invalid_name');
  return name;
}

const isMember = async (ctx: Ctx, groupId: string, userId: string): Promise<boolean> =>
  !!await one(ctx.db, 'SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ?', groupId, userId);

/** A group is visible (and usable for sharing) to its owner and its members; others get 404. */
async function visibleGroup(ctx: Ctx, user: User, groupId: string): Promise<GroupRow> {
  const g = await one<GroupRow>(ctx.db, 'SELECT * FROM groups WHERE id = ?', groupId);
  if (!g || (g.owner_id !== user.id && !await isMember(ctx, g.id, user.id))) throw notFound();
  return g;
}
async function ownedGroup(ctx: Ctx, user: User, groupId: string): Promise<GroupRow> {
  const g = await visibleGroup(ctx, user, groupId);
  if (g.owner_id !== user.id) throw forbidden();
  return g;
}

/** This group plus every group nested (at any depth) inside it. */
const DESCENDANTS = `WITH RECURSIVE d(id) AS (
    SELECT CAST(?1 AS TEXT)
    UNION
    SELECT gg.child_group_id FROM group_groups gg JOIN d ON gg.parent_group_id = d.id
  ) SELECT id FROM d`;

/** Distinct people reached through a group, nesting included. */
export async function effectiveMemberCount(ctx: Ctx, groupId: string): Promise<number> {
  return (await one<{ n: number }>(
    ctx.db,
    `SELECT COUNT(DISTINCT user_id) AS n FROM group_members WHERE group_id IN (${DESCENDANTS})`,
    groupId,
  ))!.n;
}

const dto = async (ctx: Ctx, g: GroupRow, user: User): Promise<GroupDto> => ({
  id: g.id,
  name: g.name,
  ownerId: g.owner_id,
  isOwner: g.owner_id === user.id,
  memberCount: await effectiveMemberCount(ctx, g.id),
  directMembers: (await one<{ n: number }>(ctx.db, 'SELECT COUNT(*) AS n FROM group_members WHERE group_id = ?', g.id))!.n,
  subgroupCount: (await one<{ n: number }>(ctx.db, 'SELECT COUNT(*) AS n FROM group_groups WHERE parent_group_id = ?', g.id))!.n,
});

export async function listGroups(ctx: Ctx, user: User): Promise<GroupDto[]> {
  const rows = await all<GroupRow>(
    ctx.db,
    `SELECT g.* FROM groups g
     WHERE g.owner_id = ?1 OR EXISTS (SELECT 1 FROM group_members m WHERE m.group_id = g.id AND m.user_id = ?1)
     ORDER BY g.name COLLATE NOCASE`,
    user.id,
  );
  return Promise.all(rows.map((g) => dto(ctx, g, user)));
}

export async function getGroup(ctx: Ctx, user: User, groupId: string): Promise<GroupDetailDto> {
  const g = await visibleGroup(ctx, user, groupId);
  const members = (await all<{ user_id: string; email: string; name: string }>(
    ctx.db,
    `SELECT u.id AS user_id, u.email, u.name FROM group_members m JOIN users u ON u.id = m.user_id
     WHERE m.group_id = ? ORDER BY u.email`,
    g.id,
  )).map((m) => ({ userId: m.user_id, email: m.email, name: m.name }));
  const subRows = await all<{ id: string; name: string }>(
    ctx.db,
    `SELECT c.id, c.name FROM group_groups gg JOIN groups c ON c.id = gg.child_group_id
     WHERE gg.parent_group_id = ? ORDER BY c.name COLLATE NOCASE`,
    g.id,
  );
  const subgroups = await Promise.all(subRows.map(async (c) => ({ id: c.id, name: c.name, memberCount: await effectiveMemberCount(ctx, c.id) })));
  return { ...(await dto(ctx, g, user)), members, subgroups };
}

export async function createGroup(ctx: Ctx, user: User, rawName: string): Promise<GroupDto> {
  const name = validateGroupName(rawName);
  const id = randomUUID();
  await inTx(ctx, async (ctx) => {
    const n = (await one<{ n: number }>(ctx.db, 'SELECT COUNT(*) AS n FROM groups WHERE owner_id = ?', user.id))!.n;
    if (n >= MAX_GROUPS_PER_OWNER) throw new AppError(400, 'limit_reached', 'Too many groups');
    try {
      await run(ctx.db, 'INSERT INTO groups(id,name,owner_id,created_at) VALUES (?,?,?,?)', id, name, user.id, Date.now());
    } catch (err) {
      if (isUniqueViolation(err)) throw new AppError(409, 'name_conflict', 'You already have a group with this name');
      throw err;
    }
    await run(ctx.db, 'INSERT INTO group_members(group_id,user_id,created_at) VALUES (?,?,?)', id, user.id, Date.now());
  });
  return dto(ctx, (await one<GroupRow>(ctx.db, 'SELECT * FROM groups WHERE id = ?', id))!, user);
}

export async function renameGroup(ctx: Ctx, user: User, groupId: string, rawName: string): Promise<GroupDto> {
  const g = await ownedGroup(ctx, user, groupId);
  try {
    await run(ctx.db, 'UPDATE groups SET name = ? WHERE id = ?', validateGroupName(rawName), g.id);
  } catch (err) {
    if (isUniqueViolation(err)) throw new AppError(409, 'name_conflict', 'You already have a group with this name');
    throw err;
  }
  return dto(ctx, (await one<GroupRow>(ctx.db, 'SELECT * FROM groups WHERE id = ?', g.id))!, user);
}

/** Deleting a group removes every grant made to it (cascade), so access it gave ends immediately. */
export async function deleteGroup(ctx: Ctx, user: User, groupId: string): Promise<void> {
  const g = await ownedGroup(ctx, user, groupId);
  await run(ctx.db, 'DELETE FROM groups WHERE id = ?', g.id);
}

export async function addMember(ctx: Ctx, user: User, groupId: string, email: string): Promise<MemberDto> {
  const g = await ownedGroup(ctx, user, groupId);
  const target = await one<{ id: string; email: string; name: string }>(
    ctx.db,
    'SELECT id, email, name FROM users WHERE email = ?',
    email.trim().toLowerCase(),
  );
  if (!target) throw new AppError(404, 'user_not_found', 'No such user');
  await inTx(ctx, async (ctx) => {
    const n = (await one<{ n: number }>(ctx.db, 'SELECT COUNT(*) AS n FROM group_members WHERE group_id = ?', g.id))!.n;
    if (n >= MAX_MEMBERS && !await isMember(ctx, g.id, target.id)) throw new AppError(400, 'limit_reached', 'Too many members');
    await run(
      ctx.db,
      'INSERT INTO group_members(group_id,user_id,created_at) VALUES (?,?,?) ON CONFLICT(group_id,user_id) DO NOTHING',
      g.id,
      target.id,
      Date.now(),
    );
  });
  return { userId: target.id, email: target.email, name: target.name };
}

/** The owner removes anyone but themself; any member may leave. The owner must delete the group instead. */
export async function removeMember(ctx: Ctx, user: User, groupId: string, targetUserId: string): Promise<void> {
  const g = await visibleGroup(ctx, user, groupId);
  if (targetUserId === g.owner_id) throw new AppError(400, 'owner_cannot_leave', 'Delete the group instead');
  if (user.id !== g.owner_id && user.id !== targetUserId) throw forbidden();
  await run(ctx.db, 'DELETE FROM group_members WHERE group_id = ? AND user_id = ?', g.id, targetUserId);
}

// ---------------------------------------------------------------- nested groups

const MAX_SUBGROUPS = 100;

/**
 * Put group `childId` inside group `parentId`: everyone in the child then also gets whatever the parent is granted.
 * Only the parent's manager may do it, and only with a group they can already see (own or belong to), so nobody can pull
 * a stranger's group into theirs. Cycles are refused.
 */
export async function addSubgroup(ctx: Ctx, user: User, parentId: string, childId: string): Promise<SubgroupDto> {
  const parent = await ownedGroup(ctx, user, parentId);
  const child = await visibleGroup(ctx, user, childId);
  if (parent.id === child.id) throw new AppError(400, 'group_cycle', 'A group cannot contain itself');
  await inTx(ctx, async (ctx) => {
    // Would the child (transitively) already contain the parent? Then adding it closes a loop.
    const loops = await one(ctx.db, `SELECT 1 FROM (${DESCENDANTS}) AS descendants WHERE id = ?2`, child.id, parent.id);
    if (loops) throw new AppError(400, 'group_cycle', 'That would make the groups contain each other');
    const n = (await one<{ n: number }>(ctx.db, 'SELECT COUNT(*) AS n FROM group_groups WHERE parent_group_id = ?', parent.id))!.n;
    if (n >= MAX_SUBGROUPS) throw new AppError(400, 'limit_reached', 'Too many nested groups');
    await run(
      ctx.db,
      'INSERT INTO group_groups(parent_group_id,child_group_id,created_at) VALUES (?,?,?) ON CONFLICT DO NOTHING',
      parent.id,
      child.id,
      Date.now(),
    );
  });
  return { id: child.id, name: child.name, memberCount: await effectiveMemberCount(ctx, child.id) };
}

export async function removeSubgroup(ctx: Ctx, user: User, parentId: string, childId: string): Promise<void> {
  const parent = await ownedGroup(ctx, user, parentId);
  await run(ctx.db, 'DELETE FROM group_groups WHERE parent_group_id = ? AND child_group_id = ?', parent.id, childId);
}

// ---------------------------------------------------------------- grants of nodes to groups

export interface GroupGrantDto {
  groupId: string;
  name: string;
  role: 'viewer' | 'editor';
  memberCount: number;
}

export async function listGroupGrants(ctx: Ctx, nodeId: string): Promise<GroupGrantDto[]> {
  const rows = await all<{ group_id: string; name: string; role: 'viewer' | 'editor'; n: number }>(
    ctx.db,
    `SELECT gp.group_id, g.name, gp.role,
            0 AS n
     FROM group_permissions gp JOIN groups g ON g.id = gp.group_id
     WHERE gp.node_id = ? ORDER BY g.name COLLATE NOCASE`,
    nodeId,
  );
  return Promise.all(rows.map(async (r) => ({ groupId: r.group_id, name: r.name, role: r.role, memberCount: await effectiveMemberCount(ctx, r.group_id) })));
}

/** Caller must already be the node's owner; the group must be one they own or belong to. */
export async function grantToGroup(
  ctx: Ctx,
  user: User,
  nodeId: string,
  groupId: string,
  role: 'viewer' | 'editor',
): Promise<GroupGrantDto> {
  const g = await visibleGroup(ctx, user, groupId);
  await run(
    ctx.db,
    `INSERT INTO group_permissions(node_id,group_id,role,created_at) VALUES (?,?,?,?)
     ON CONFLICT(node_id,group_id) DO UPDATE SET role = excluded.role`,
    nodeId,
    g.id,
    role,
    Date.now(),
  );
  return (await listGroupGrants(ctx, nodeId)).find((x) => x.groupId === g.id)!;
}

export async function revokeFromGroup(ctx: Ctx, nodeId: string, groupId: string): Promise<void> {
  await run(ctx.db, 'DELETE FROM group_permissions WHERE node_id = ? AND group_id = ?', nodeId, groupId);
}
