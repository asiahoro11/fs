import { one, type Ctx } from '@fs/core';

/**
 * The agent's own tables, next to core's, created idempotently at start-up (they are not part of core's numbered migrations).
 * Types are the ones both SQLite and PostgreSQL accept (BIGINT for epoch milliseconds).
 *
 * agent_grants   what the agent may do, for whom: a level (read < write < delete) on one folder and everything below it
 * agent_audit    every call the agent made or was refused: who, what, which node, outcome. Never file contents.
 * agent_pending  destructive actions waiting for the person to confirm in the chat
 * agent_pairing  one-time codes that tie a chat to a grant (only the hash is stored, 10 minutes, single use)
 * agent_chats    which chat may use which grant (one chat per grant per channel)
 * agent_usage    weighted tokens spent per chat per day, for the daily limit
 * agent_user_ai  a person's own AI account (service, model, API key encrypted) used for their chats instead of the server's
 * mcp_tokens     keys an outside AI (MCP client) uses to act under one grant; only the hash is stored
 */
const DDL = `
CREATE TABLE IF NOT EXISTS agent_grants (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('read','write','delete')),
  root_node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  revoked_at BIGINT
);
CREATE INDEX IF NOT EXISTS agent_grants_user ON agent_grants(user_id);
CREATE TABLE IF NOT EXISTS agent_audit (
  id TEXT PRIMARY KEY,
  grant_id TEXT,
  user_id TEXT NOT NULL,
  action TEXT NOT NULL,
  node_id TEXT,
  detail TEXT,
  outcome TEXT NOT NULL,
  at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_audit_user_at ON agent_audit(user_id, at);
CREATE TABLE IF NOT EXISTS agent_pending (
  id TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES agent_grants(id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  node_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  done_at BIGINT
);
CREATE TABLE IF NOT EXISTS agent_pairing (
  code_hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES agent_grants(id) ON DELETE CASCADE,
  expires_at BIGINT NOT NULL,
  used_at BIGINT
);
CREATE TABLE IF NOT EXISTS agent_chats (
  channel TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  grant_id TEXT NOT NULL REFERENCES agent_grants(id) ON DELETE CASCADE,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (channel, chat_id)
);
CREATE TABLE IF NOT EXISTS mcp_tokens (
  id TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES agent_grants(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  last_used_at BIGINT,
  revoked_at BIGINT
);
CREATE UNIQUE INDEX IF NOT EXISTS mcp_tokens_hash ON mcp_tokens(token_hash);
CREATE INDEX IF NOT EXISTS mcp_tokens_grant ON mcp_tokens(grant_id);
CREATE TABLE IF NOT EXISTS agent_user_ai (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  effort TEXT NOT NULL,
  key_enc TEXT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_usage (
  chat_key TEXT NOT NULL,
  day TEXT NOT NULL,
  units BIGINT NOT NULL,
  PRIMARY KEY (chat_key, day)
);
`;

/** Before the agent lived in core its tables were called pro_agent_* / pro_mcp_tokens: keep an existing database's data by renaming them in place. */
const LEGACY: Array<[string, string]> = [
  ...['grants', 'audit', 'pending', 'pairing', 'chats', 'usage'].map((n): [string, string] => [`pro_agent_${n}`, `agent_${n}`]),
  ['pro_mcp_tokens', 'mcp_tokens'],
];

async function tableExists(ctx: Ctx, name: string): Promise<boolean> {
  const sql = ctx.db.dialect === 'sqlite' ? "SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?" : 'SELECT 1 AS x FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ?';
  return !!(await one(ctx.db, sql, name));
}

export async function initAgentSchema(ctx: Ctx): Promise<void> {
  for (const [old, now] of LEGACY) {
    if ((await tableExists(ctx, old)) && !(await tableExists(ctx, now))) await ctx.db.exec(`ALTER TABLE ${old} RENAME TO ${now}`);
  }
  await ctx.db.exec(DDL);
}
