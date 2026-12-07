import { AppError, RateLimiter, files, twofactor, type Ctx, type Plugin, type User } from '@fs/core';
import { z } from 'zod';
import { createPairing, listChats, unbindForUser } from './chats';
import { deleteUserAi, getUserAi, saveUserAi, testUserAi } from './userai';
import { createGrant, listAudit, listGrants, revokeGrant, type Grant } from './grants';

const GrantBody = z.object({
  label: z.string().max(100),
  level: z.enum(['read', 'write', 'delete']),
  nodeId: z.string().min(1).max(100),
  ttlDays: z.number().min(1 / 1440).max(180).optional(),
});

export interface AgentStatus {
  /** Is the Telegram bot configured (and so polling)? */
  telegram: boolean;
  /** Is the Discord bot configured (and so connected)? */
  discord: boolean;
  /** Is the LINE webhook on? */
  line: boolean;
  voice: boolean;
  model: string | null;
  effort: string | null;
  /** anthropic, openai, gemini, openrouter or custom. */
  provider: string | null;
}

/** What the public LINE webhook route calls with the raw body and the X-Line-Signature header. */
export type LineWebhook = (body: Buffer, signature: string | undefined) => Promise<{ status: number }>;
const NO_AGENT: AgentStatus = { telegram: false, discord: false, line: false, voice: false, model: null, effort: null, provider: null };
/** LINE's webhook bodies are a few kilobytes; anything near this is not from LINE. */
const MAX_WEBHOOK_BYTES = 256 * 1024;

/** The request body as bytes, or null as soon as it passes `max` (the rest is never read). */
async function readLimited(req: Request, max: number): Promise<Buffer | null> {
  if (Number(req.headers.get('content-length') ?? 0) > max) return null;
  const chunks: Uint8Array[] = [];
  let n = 0;
  if (req.body) {
    for await (const c of req.body as unknown as AsyncIterable<Uint8Array>) {
      n += c.length;
      if (n > max) return null;
      chunks.push(c);
    }
  }
  return Buffer.concat(chunks);
}

/** A grant as the management page shows it: where its folder is, and whether that folder still exists. */
async function grantViews(ctx: Ctx, user: User): Promise<Array<Grant & { folderPath: string | null }>> {
  const grants = (await listGrants(ctx, user.id)).slice(0, 100);
  return Promise.all(
    grants.map(async (g) => {
      const path = await files.getPath(ctx, user, g.rootNodeId).catch(() => null); // trashed, deleted, or access lost
      return { ...g, folderPath: path ? '/' + path.slice(1).map((p) => p.name).join('/') : null };
    }),
  );
}

/**
 * Where a signed-in person manages their agent's grants. These routes sit behind core's normal sign-in (so behind two-step
 * verification too): the agent itself can never create or widen a grant, only a person at a logged-in browser can.
 */
export function agentPlugin(options: { status?: AgentStatus | (() => AgentStatus); lineWebhook?: LineWebhook } = {}): Plugin {
  const status = (): AgentStatus => (typeof options.status === 'function' ? options.status() : (options.status ?? NO_AGENT));
  return {
    name: 'pro-agent',
    setupPublic(_ctx, app) {
      // LINE calls this from its servers, so there is no sign-in: the signature on the body is the credential, checked before anything else.
      const hook = options.lineWebhook;
      if (hook) {
        app.post('/agent/line/webhook', async (c) => {
          const body = await readLimited(c.req.raw, MAX_WEBHOOK_BYTES);
          if (!body) return c.body(null, 413);
          const r = await hook(body, c.req.header('x-line-signature'));
          return c.body(null, r.status as 200 | 400 | 401 | 404);
        });
      }
    },
    setup(ctx, app) {
      ctx.features.agent = true;
      app.get('/api/agent/status', (c) => c.json(status()));
      app.get('/api/agent/grants', async (c) => c.json({ grants: await grantViews(ctx, c.get('user')) }));
      app.post('/api/agent/grants', async (c) => {
        const body = GrantBody.parse(await c.req.json().catch(() => { throw new AppError(400, 'invalid_json', 'Body must be valid JSON'); }));
        const grant = await createGrant(ctx, c.get('user'), {
          label: body.label,
          level: body.level,
          nodeId: body.nodeId,
          ...(body.ttlDays !== undefined ? { ttlMs: body.ttlDays * 24 * 3600 * 1000 } : {}),
        });
        return c.json({ grant }, 201);
      });
      app.delete('/api/agent/grants/:id', async (c) => {
        await revokeGrant(ctx, c.get('user'), c.req.param('id'));
        return c.body(null, 204);
      });
      // A one-time code (10 minutes) to type into the bot as `/pair CODE`. Shown once; only its hash is kept.
      app.post('/api/agent/grants/:id/pairing', async (c) => c.json(await createPairing(ctx, c.get('user'), c.req.param('id')), 201));
      app.get('/api/agent/chats', async (c) => c.json({ chats: await listChats(ctx, c.get('user').id) }));
      app.delete('/api/agent/chats/:channel/:chatId', async (c) => {
        await unbindForUser(ctx, c.get('user'), c.req.param('channel'), c.req.param('chatId'));
        return c.body(null, 204);
      });
      // The person's own AI account (their key, kept encrypted and never sent back). Used for their chats instead of the server's AI.
      const mineLimit = (max: number) => new RateLimiter({ max: ctx.config.rateLimits.loginFailIp.max <= 0 ? 0 : max, windowMs: 60 * 60_000 });
      const changes = mineLimit(20); // saving / removing: 20 an hour per person
      const tests = mineLimit(10); // each test spends the person's own money
      const noStore = (c: { header: (k: string, v: string) => void }) => c.header('Cache-Control', 'no-store');
      app.get('/api/agent/my-ai', async (c) => {
        noStore(c);
        const user = c.get('user');
        return c.json({ ai: await getUserAi(ctx, user.id), reauth: await twofactor.reauthNeeds(ctx, user) });
      });
      app.put('/api/agent/my-ai', async (c) => {
        const body = z
          .object({ provider: z.string().max(30), apiKey: z.string().max(500).optional(), model: z.string().max(100).optional(), effort: z.string().max(10).optional(), password: z.string().max(200).optional(), code: z.string().max(32).optional() })
          .parse(await c.req.json().catch(() => { throw new AppError(400, 'invalid_json', 'Body must be valid JSON'); }));
        noStore(c);
        const user = c.get('user');
        changes.consume(user.id);
        await twofactor.confirmIdentity(ctx, user, body); // a stolen session alone cannot swap the key
        return c.json({ ai: await saveUserAi(ctx, user.id, body) });
      });
      app.delete('/api/agent/my-ai', async (c) => {
        const proof = z.object({ password: z.string().max(200).optional(), code: z.string().max(32).optional() }).parse(await c.req.json().catch(() => ({})));
        const user = c.get('user');
        changes.consume(user.id);
        await twofactor.confirmIdentity(ctx, user, proof);
        await deleteUserAi(ctx, user.id);
        return c.body(null, 204);
      });
      app.post('/api/agent/my-ai/test', async (c) => {
        noStore(c);
        tests.consume(c.get('user').id);
        return c.json(await testUserAi(ctx, c.get('user').id));
      });
      app.get('/api/agent/audit', async (c) => c.json({ entries: await listAudit(ctx, c.get('user').id, Number(c.req.query('limit') ?? 50) || 50) }));
    },
  };
}
