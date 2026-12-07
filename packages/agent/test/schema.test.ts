import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { all, createContext, defaultConfig, disabledRateLimits, openPglite, one, run, type Ctx } from '@fs/core';
import { initAgentSchema } from '../src/agent/schema';

let dir: string;
let ctx: Ctx;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'fs-agent-schema-'));
  ctx = await createContext(defaultConfig({ dataDir: dir, rateLimits: disabledRateLimits() }), process.env.FS_TEST_DB === 'pglite' ? { db: await openPglite() } : {});
});
afterEach(async () => {
  await ctx.db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('agent tables', () => {
  it('are created, and creating them twice changes nothing', async () => {
    await initAgentSchema(ctx);
    await initAgentSchema(ctx);
    expect(await all(ctx.db, 'SELECT * FROM agent_grants')).toEqual([]);
    expect(await all(ctx.db, 'SELECT * FROM mcp_tokens')).toEqual([]);
  });

  it('keep the rows of a database made while the agent lived in fs_Pro (pro_agent_* names)', async () => {
    const now = Date.now();
    await run(ctx.db, "INSERT INTO users(id,email,name,password_hash,created_at) VALUES ('u1','a@example.com','a','x',?)", now);
    await run(ctx.db, "INSERT INTO nodes(id,parent_id,name,type,owner_id,created_at,updated_at) VALUES ('n1',NULL,'','folder','u1',?,?)", now, now);
    // The old shape, as fs_Pro created it.
    await ctx.db.exec(`CREATE TABLE pro_agent_grants (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, label TEXT NOT NULL,
      level TEXT NOT NULL CHECK (level IN ('read','write','delete')), root_node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
      created_at BIGINT NOT NULL, expires_at BIGINT NOT NULL, revoked_at BIGINT)`);
    await run(ctx.db, "INSERT INTO pro_agent_grants(id,user_id,label,level,root_node_id,created_at,expires_at) VALUES ('g1','u1','phone','read','n1',?,?)", now, now + 1000);
    await initAgentSchema(ctx);
    expect((await one<{ label: string }>(ctx.db, 'SELECT label FROM agent_grants WHERE id = ?', 'g1'))?.label).toBe('phone');
    await expect(one(ctx.db, 'SELECT 1 AS x FROM pro_agent_grants')).rejects.toThrow();
    await initAgentSchema(ctx); // and again, now that the new name exists
    expect((await all(ctx.db, 'SELECT id FROM agent_grants')).length).toBe(1);
  });
});
