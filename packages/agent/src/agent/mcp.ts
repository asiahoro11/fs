import { AppError, type Ctx } from '@fs/core';
import { loadActive, levelAtLeast, type Level } from './grants';
import { createAgentTools, type AgentTools } from './tools';

/** Protocol versions this server speaks, newest first. It is a plain request/response server: no streaming, no sessions. */
export const SUPPORTED_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;

interface ToolDef {
  name: string;
  description: string;
  need: Level;
  inputSchema: Record<string, unknown>;
  run(tools: AgentTools, grantId: string, a: Record<string, unknown>): Promise<unknown>;
}

const str = (a: Record<string, unknown>, k: string, required = true): string | undefined => {
  const v = a[k];
  if (v === undefined || v === null || v === '') {
    if (required) throw new AppError(400, 'invalid_arguments', `"${k}" is required`);
    return undefined;
  }
  if (typeof v !== 'string' || v.length > 1_100_000) throw new AppError(400, 'invalid_arguments', `"${k}" must be a string`);
  return v;
};
const obj = (props: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties: props, required, additionalProperties: false });
const S = (description: string) => ({ type: 'string', description });

const TOOLS: ToolDef[] = [
  {
    name: 'fs_list',
    description: 'List the files and folders inside a folder. Without folderId it lists the top of the folder you were given access to, and returns its id.',
    need: 'read',
    inputSchema: obj({ folderId: S('Folder id from an earlier result (optional).') }),
    run: (t, g, a) => t.list(g, str(a, 'folderId', false)),
  },
  {
    name: 'fs_search',
    description: 'Find files and folders by part of their name, anywhere inside the folder you were given access to.',
    need: 'read',
    inputSchema: obj({ query: S('Part of a name.'), limit: { type: 'integer', minimum: 1, maximum: 100, description: 'At most this many results (default 20).' } }, ['query']),
    run: (t, g, a) => t.search(g, str(a, 'query')!, typeof a.limit === 'number' ? a.limit : 20),
  },
  {
    name: 'fs_read_text',
    description: 'Read the beginning of a text file (up to about 200 KB). Binary files are refused.',
    need: 'read',
    inputSchema: obj({ nodeId: S('File id.') }, ['nodeId']),
    run: (t, g, a) => t.readText(g, str(a, 'nodeId')!),
  },
  {
    name: 'fs_mkdir',
    description: 'Create a folder inside a folder.',
    need: 'write',
    inputSchema: obj({ parentId: S('Id of the folder to create it in.'), name: S('Folder name.') }, ['parentId', 'name']),
    run: (t, g, a) => t.mkdir(g, str(a, 'parentId')!, str(a, 'name')!),
  },
  {
    name: 'fs_write_text',
    description: 'Save text as a file. If the name already exists in that folder, a NEW VERSION is added and the old one stays in the history.',
    need: 'write',
    inputSchema: obj({ parentId: S('Id of the folder to save it in.'), name: S('File name, e.g. notes.md.'), text: S('The whole text of the file (at most 1 MB).') }, ['parentId', 'name', 'text']),
    run: (t, g, a) => t.writeText(g, str(a, 'parentId')!, str(a, 'name')!, str(a, 'text')!),
  },
  {
    name: 'fs_move',
    description: 'Rename and/or move a file or folder. Give name, parentId, or both.',
    need: 'write',
    inputSchema: obj({ nodeId: S('Id of the item.'), name: S('New name (optional).'), parentId: S('Id of the destination folder (optional).') }, ['nodeId']),
    run: (t, g, a) => {
      const name = str(a, 'name', false);
      const parentId = str(a, 'parentId', false);
      if (!name && !parentId) throw new AppError(400, 'invalid_arguments', 'Give a new name, a destination folder, or both');
      return t.move(g, str(a, 'nodeId')!, { ...(name ? { name } : {}), ...(parentId ? { parentId } : {}) });
    },
  },
  {
    name: 'fs_request_trash',
    description: 'Ask to move a file or folder to the trash. NOTHING is deleted yet: the owner has to confirm it in their fs account (Admin > AI assistant), and it can be restored from the trash.',
    need: 'delete',
    inputSchema: obj({ nodeId: S('Id of the item.') }, ['nodeId']),
    run: async (t, g, a) => {
      const p = await t.requestTrash(g, str(a, 'nodeId')!);
      return { ...p, status: 'waiting_for_owner', note: 'Not deleted. The owner must confirm this in fs before it happens.' };
    },
  },
];

export interface McpPrincipal {
  grantId: string;
}
const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0' as const, id: id ?? null, error: { code, message } });
const rpcResult = (id: unknown, result: unknown) => ({ jsonrpc: '2.0' as const, id, result });

/** The text an AI is told when a tool fails: what went wrong, never a stack or a path on the server. */
function toolError(err: unknown) {
  const msg = err instanceof AppError ? `${err.code}: ${err.message}` : 'error: the request could not be completed';
  return { isError: true, content: [{ type: 'text', text: msg }] };
}

/**
 * One MCP JSON-RPC message in, the reply out (null for a notification, which gets none). Every tool goes through the same
 * guarded layer as the chat bots, so grant level, folder scope, expiry, revocation and the audit log all apply unchanged.
 */
export async function handleMcp(ctx: Ctx, who: McpPrincipal, message: unknown, tools: AgentTools = createAgentTools(ctx)): Promise<object | null> {
  if (typeof message !== 'object' || message === null || Array.isArray(message)) return rpcError(null, -32600, 'Send one JSON-RPC message per request');
  const m = message as { id?: unknown; method?: unknown; params?: unknown };
  const isNotification = m.id === undefined;
  if (typeof m.method !== 'string') return isNotification ? null : rpcError(m.id, -32600, 'Invalid request'); // a response from the client: nothing to answer
  const params = (typeof m.params === 'object' && m.params !== null ? m.params : {}) as Record<string, unknown>;
  if (isNotification) return null; // notifications/initialized, notifications/cancelled, ...

  switch (m.method) {
    case 'initialize': {
      const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      const version = (SUPPORTED_VERSIONS as readonly string[]).includes(asked) ? asked : SUPPORTED_VERSIONS[0];
      let scope = '';
      try {
        const { grant } = await loadActive(ctx, who.grantId);
        scope = ` You may ${grant.level === 'read' ? 'only read' : grant.level === 'write' ? 'read and write' : 'read, write and ask to delete'} inside one folder (grant "${grant.label}"). Anything outside it is refused.`;
      } catch {
        scope = ' This access has been revoked or has expired; every call will be refused.';
      }
      return rpcResult(m.id, {
        protocolVersion: version,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'fs', version: '1.0.0' },
        instructions: 'Your access to the files is limited and every action is logged for the owner.' + scope + ' Deleting needs the owner to confirm.',
      });
    }
    case 'ping':
      return rpcResult(m.id, {});
    case 'tools/list': {
      let level: Level = 'read';
      try {
        level = (await loadActive(ctx, who.grantId)).grant.level;
      } catch {
        return rpcResult(m.id, { tools: [] });
      }
      return rpcResult(m.id, { tools: TOOLS.filter((t) => levelAtLeast(level, t.need)).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    }
    case 'tools/call': {
      const def = TOOLS.find((t) => t.name === params.name);
      if (!def) return rpcError(m.id, -32602, `Unknown tool: ${String(params.name).slice(0, 60)}`);
      const args = (typeof params.arguments === 'object' && params.arguments !== null && !Array.isArray(params.arguments) ? params.arguments : {}) as Record<string, unknown>;
      try {
        const out = await def.run(tools, who.grantId, args);
        return rpcResult(m.id, { content: [{ type: 'text', text: JSON.stringify(out) }] });
      } catch (err) {
        return rpcResult(m.id, toolError(err));
      }
    }
    default:
      return rpcError(m.id, -32601, 'Method not found');
  }
}
