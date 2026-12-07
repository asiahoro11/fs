import { AppError, RateLimiter, all, clientIp, type Ctx, type Plugin } from '@fs/core';
import { z } from 'zod';
import { createAgentTools } from './tools';
import { handleMcp } from './mcp';
import { authenticateMcpToken, createMcpToken, listMcpTokens, revokeMcpToken } from './mcptokens';

const MAX_BODY = 2 * 1024 * 1024;

const readBody = async (req: Request): Promise<string | null> => {
  if (Number(req.headers.get('content-length') ?? 0) > MAX_BODY) return null;
  const chunks: Uint8Array[] = [];
  let n = 0;
  if (req.body) {
    for await (const c of req.body as unknown as AsyncIterable<Uint8Array>) {
      n += c.length;
      if (n > MAX_BODY) return null;
      chunks.push(c);
    }
  }
  return Buffer.concat(chunks).toString('utf8');
};

export interface McpPluginOptions {
  /** Tests give the limits their own budgets. */
  limits?: { failPerIp?: number; callsPerToken?: number };
}

/**
 * Lets an outside AI (Claude Desktop, Claude Code, any MCP client) work on files under one grant:
 *   POST /agent/mcp   MCP over HTTP ("Streamable HTTP", JSON replies), Authorization: Bearer fsmcp_...
 * and, behind the normal sign-in, where the person makes and revokes those keys and confirms deletions an AI asked for.
 * The AI never confirms its own deletion: `fs_request_trash` only records the request, and only a signed-in person can say yes.
 */
export function mcpPlugin(options: McpPluginOptions = {}): Plugin {
  const failures = new RateLimiter({ max: options.limits?.failPerIp ?? 20, windowMs: 5 * 60_000 });
  const calls = new RateLimiter({ max: options.limits?.callsPerToken ?? 120, windowMs: 60_000 });

  return {
    name: 'pro-mcp',
    setupPublic(ctx: Ctx, app) {
      const tools = createAgentTools(ctx);
      const originOk = (origin: string | undefined): boolean => {
        if (!origin) return true; // desktop and command-line clients send none; a browser page always does
        try {
          return !!ctx.config.publicUrl && new URL(origin).origin === new URL(ctx.config.publicUrl).origin;
        } catch {
          return false;
        }
      };
      const bad = (status: 401 | 403, message: string) =>
        new Response(JSON.stringify({ error: { code: status === 401 ? 'unauthorized' : 'forbidden', message } }), {
          status,
          headers: { 'content-type': 'application/json', ...(status === 401 ? { 'www-authenticate': 'Bearer realm="fs"' } : {}) },
        });

      app.post('/agent/mcp', async (c) => {
        // A web page must not be able to drive this from a visitor's browser (DNS rebinding and the like).
        if (!originOk(c.req.header('origin'))) return bad(403, 'Origin not allowed');
        const ip = clientIp(ctx, c);
        failures.assert(ip);
        const m = /^Bearer (\S+)$/.exec(c.req.header('authorization') ?? '');
        const who = m ? await authenticateMcpToken(ctx, m[1]!) : null;
        if (!who) {
          failures.record(ip);
          return bad(401, 'A valid access key is required');
        }
        calls.consume(who.tokenId);
        const raw = await readBody(c.req.raw);
        if (raw === null) return c.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request too large' } }, 413);
        let message: unknown;
        try {
          message = JSON.parse(raw);
        } catch {
          return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
        }
        const reply = await handleMcp(ctx, { grantId: who.grantId }, message, tools);
        return reply ? c.json(reply) : c.body(null, 202);
      });
      // No server-initiated stream and no sessions: say so, as the spec asks, instead of hanging.
      app.get('/agent/mcp', () => new Response(null, { status: 405, headers: { allow: 'POST' } }));
      app.delete('/agent/mcp', () => new Response(null, { status: 405, headers: { allow: 'POST' } }));
    },

    setup(ctx: Ctx, app) {
      const tools = createAgentTools(ctx);
      const json = async <S extends z.ZodType>(c: { req: { json(): Promise<unknown> } }, schema: S): Promise<z.infer<S>> =>
        schema.parse(await c.req.json().catch(() => { throw new AppError(400, 'invalid_json', 'Body must be valid JSON'); }));

      app.get('/api/agent/grants/:id/mcp-tokens', async (c) => c.json({ tokens: await listMcpTokens(ctx, c.get('user'), c.req.param('id')) }));
      app.post('/api/agent/grants/:id/mcp-tokens', async (c) => {
        const { label } = await json(c, z.object({ label: z.string().max(100) }));
        const r = await createMcpToken(ctx, c.get('user'), c.req.param('id'), label);
        return c.json({ token: r.token, info: r.info }, 201); // the only time the key is ever shown
      });
      app.delete('/api/agent/mcp-tokens/:id', async (c) => {
        await revokeMcpToken(ctx, c.get('user'), c.req.param('id'));
        return c.body(null, 204);
      });

      // Deletions an agent asked for, waiting for the person.
      app.get('/api/agent/pending', async (c) => {
        const rows = await all<{ id: string; grant_id: string; label: string; summary: string; expires_at: number }>(
          ctx.db,
          `SELECT p.id, p.grant_id, g.label, p.summary, p.expires_at FROM agent_pending p JOIN agent_grants g ON g.id = p.grant_id
           WHERE g.user_id = ? AND p.done_at IS NULL AND p.expires_at > ? ORDER BY p.expires_at`,
          c.get('user').id,
          Date.now(),
        );
        return c.json({ pending: rows.map((r) => ({ id: r.id, grantId: r.grant_id, grantLabel: r.label, summary: r.summary, expiresAt: Number(r.expires_at) })) });
      });
      const ownPending = async (userId: string, id: string): Promise<string> => {
        const rows = await all<{ grant_id: string }>(ctx.db, 'SELECT p.grant_id FROM agent_pending p JOIN agent_grants g ON g.id = p.grant_id WHERE p.id = ? AND g.user_id = ?', id, userId);
        if (!rows[0]) throw new AppError(404, 'no_pending', 'Nothing waiting for confirmation (expired, already done, or not yours)');
        return rows[0].grant_id;
      };
      app.post('/api/agent/pending/:id/confirm', async (c) => {
        const grantId = await ownPending(c.get('user').id, c.req.param('id'));
        return c.json(await tools.confirm(grantId, c.req.param('id')));
      });
      app.post('/api/agent/pending/:id/cancel', async (c) => {
        const grantId = await ownPending(c.get('user').id, c.req.param('id'));
        await tools.cancel(grantId, c.req.param('id'));
        return c.body(null, 204);
      });
    },
  };
}
