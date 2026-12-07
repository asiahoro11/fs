import { readFileSync } from 'node:fs';
import { AppError, type Plugin } from '@fs/core';
import { z } from 'zod';
import { audit } from '../agent/grants';
import { pageHeaders } from '../agent/page';
import { CHANNEL_NAMES, channelStates, saveChannel, verify, type ChannelName } from './channels';
import { isLineSafe } from './privatefile';

const asset = (name: string): string => readFileSync(new URL(`./ui/${name}`, import.meta.url), 'utf8');

const line = (max: number) => z.string().min(1).max(max).refine(isLineSafe, 'no control characters');
const token = line(300).refine((v) => !/\s/.test(v), 'no spaces');
const Channel = {
  telegram: z.object({ token }),
  discord: z.object({ token }),
  line: z.object({ channelSecret: token, accessToken: token }),
  ai: z.object({
    apiKey: token.optional(),
    model: z.string().regex(/^[A-Za-z0-9._-]{3,80}$/).optional(),
    effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
  }),
} as const;

export interface AdminOptions {
  env: Record<string, string | undefined>;
  /** Called after the chat-app or AI settings file changed: restart the bots from the new settings. */
  onChannelsChanged: () => void;
  /** Why the agent could not start, if it could not (never a secret). */
  agentError: () => string | null;
  /** Network check for a token before it is kept (tests replace it). */
  fetchImpl?: typeof fetch;
}

/**
 * The administrator's connection settings (/agent/admin): the chat apps (Telegram, Discord, LINE) and the AI. Outgoing mail is core's own page (Admin > Advanced). Every route needs an administrator.
 *
 * Nothing stored is ever sent back. The page learns only "set / not set" and where it comes from, so it cannot show (or leak) a password
 * or token, and every save replaces the whole group with what was just typed.
 */
export function adminPlugin(options: AdminOptions): Plugin {
  const { env } = options;
  const html = asset('index.html');
  const js = asset('admin.js');

  return {
    name: 'pro-admin',
    setupPublic(_ctx, app) {
      app.get('/agent/admin', (c) => c.body(html, 200, pageHeaders('text/html; charset=utf-8')));
      app.get('/agent/admin/admin.js', (c) => c.body(js, 200, pageHeaders('text/javascript; charset=utf-8')));
    },
    setup(ctx, app) {
      ctx.features.agentAdmin = true;
      const adminOnly = (c: { get(k: 'user'): import('@fs/core').User }) => {
        const u = c.get('user');
        if (!u.isAdmin) throw new AppError(403, 'forbidden', 'Admin only');
        if (ctx.config.require2faAdmin && !u.twoFactor) throw new AppError(403, 'two_factor_required', 'Turn on two-step sign-in to use the admin settings');
        return u;
      };
      const json = async <S extends z.ZodType>(c: { req: { json(): Promise<unknown> } }, schema: S): Promise<z.infer<S>> =>
        schema.parse(await c.req.json().catch(() => { throw new AppError(400, 'invalid_json', 'Body must be valid JSON'); }));
      const note = (u: { id: string }, action: string, detail: string | null = null) => audit(ctx, { id: null, userId: u.id }, action, null, detail, 'ok');
      const overview = () => ({
        channels: channelStates(env),
        agentError: options.agentError(),
        defaults: { model: 'claude-opus-5-5', effort: 'medium' },
      });

      app.get('/api/agent/admin/settings', (c) => {
        adminOnly(c);
        return c.json(overview());
      });

      // ---- chat apps and AI
      app.put('/api/agent/admin/channels/:name', async (c) => {
        const u = adminOnly(c);
        const name = c.req.param('name') as ChannelName;
        if (!CHANNEL_NAMES.includes(name)) throw new AppError(404, 'not_found', 'Not found');
        const f = options.fetchImpl ?? fetch;
        let bot: string | undefined;
        try {
          if (name === 'telegram') {
            const b = await json(c, Channel.telegram);
            bot = await verify.telegram(b.token, f);
            saveChannel(env, name, { FS_AGENT_TELEGRAM_TOKEN: b.token });
          } else if (name === 'discord') {
            const b = await json(c, Channel.discord);
            bot = await verify.discord(b.token, f);
            saveChannel(env, name, { FS_AGENT_DISCORD_TOKEN: b.token });
          } else if (name === 'line') {
            const b = await json(c, Channel.line);
            bot = await verify.line(b.accessToken, f);
            saveChannel(env, name, { FS_AGENT_LINE_CHANNEL_SECRET: b.channelSecret, FS_AGENT_LINE_ACCESS_TOKEN: b.accessToken });
          } else {
            const b = await json(c, Channel.ai);
            saveChannel(env, name, {
              ...(b.apiKey ? { ANTHROPIC_API_KEY: b.apiKey } : {}),
              ...(b.model ? { FS_AGENT_MODEL: b.model } : {}),
              ...(b.effort ? { FS_AGENT_EFFORT: b.effort } : {}),
            });
          }
        } catch (err) {
          if (err instanceof AppError || err instanceof z.ZodError) throw err;
          throw new AppError(400, 'channel_refused', (err as Error).message.slice(0, 200)); // from verify(): names the service, never the token
        }
        options.onChannelsChanged();
        await note(u, `admin.channel.save`, name);
        return c.json({ ...overview(), bot });
      });
      app.delete('/api/agent/admin/channels/:name', async (c) => {
        const u = adminOnly(c);
        const name = c.req.param('name') as ChannelName;
        if (!CHANNEL_NAMES.includes(name)) throw new AppError(404, 'not_found', 'Not found');
        saveChannel(env, name, null);
        options.onChannelsChanged();
        await note(u, 'admin.channel.clear', name);
        return c.json(overview());
      });
    },
  };
}
