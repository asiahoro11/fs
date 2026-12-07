import { join } from 'node:path';
import type { Ctx } from '@fs/core';
import { effectiveAgentEnv } from '../admin/channels';
import { chatsOf } from './notices';
import { createAssistant } from './assistant';
import { agentConfigFromEnv, type AgentConfig } from './config';
import { createDiscordGateway, discordBotApi } from './discord';
import { createLineGateway, lineBotApi } from './line';
import { makeLlm } from './providers';
import { userLlm } from './userai';
import { openAiCompatibleStt } from './stt';
import { createGateway, telegramBotApi } from './telegram';
import { createAgentTools } from './tools';
import type { AgentStatus, LineWebhook } from './plugin';

/**
 * The phone agent as something that can be started again. Settings come from the environment with the admin page's settings file
 * laid over it (see effectiveAgentEnv); `reload()` stops the running chat apps and starts them from the current settings, so a
 * token saved on the page takes effect at once. The LINE webhook route is registered once and asks this for the live gateway.
 */
export function createAgentRuntime(opts: { ctx: Ctx; env: Record<string, string | undefined> }) {
  type Running = { cfg: AgentConfig; line: ReturnType<typeof createLineGateway> | undefined; send: Record<string, (chatId: string, text: string) => Promise<void>> };
  let running: Running | undefined;
  let stops: Array<() => void> = [];
  let error: string | null = null;

  function stop(): void {
    for (const s of stops) s();
    stops = [];
    running = undefined;
  }

  function reload(): void {
    stop();
    error = null;
    let cfg: AgentConfig | undefined;
    try {
      cfg = agentConfigFromEnv(effectiveAgentEnv(opts.env));
    } catch (err) {
      error = (err as Error).message; // a bad value or an unsafe settings file: the agent stays off, the site keeps running
      console.error(`[agent] off: ${error}`);
      return;
    }
    if (!cfg) return;
    const { ctx } = opts;
    const tools = createAgentTools(ctx, { maxReadBytes: 20 * 1024, pdfFont: process.env.FS_PDF_FONT || join(ctx.config.dataDir, 'fonts', 'NotoSansTC.ttf') });
    const assistant = createAssistant({
      ctx,
      tools,
      llm: makeLlm(cfg.ai),
      llmFor: (userId) => userLlm(ctx, userId),
      dailyUnits: cfg.dailyUnits,
    });
    const stt = cfg.stt ? openAiCompatibleStt(cfg.stt) : undefined;
    const voice = cfg.stt ? { maxVoiceSeconds: cfg.stt.maxSeconds } : {};
    const send: Running['send'] = {};
    const lineApi = cfg.line ? lineBotApi(cfg.line.accessToken) : undefined;
    if (lineApi) send.line = (chatId, text) => lineApi.push(chatId, [{ type: 'text', text: text.slice(0, 5000) }]); // counts against LINE's monthly quota
    const line = cfg.line && lineApi ? createLineGateway({ ctx, api: lineApi, assistant, tools, channelSecret: cfg.line.channelSecret, stt, ...voice }) : undefined;
    const tgApi = cfg.telegram ? telegramBotApi(cfg.telegram.token) : undefined;
    if (tgApi) send.telegram = (chatId, text) => tgApi.sendMessage(chatId, text.slice(0, 4000));
    const dcApi = cfg.discord ? discordBotApi(cfg.discord.token) : undefined;
    if (dcApi) send.discord = async (userId, text) => dcApi.send(await dcApi.dm(userId), text.slice(0, 1900));
    if (tgApi) stops.push(createGateway({ ctx, api: tgApi, assistant, tools, stt, ...voice }).start().stop);
    if (dcApi && cfg.discord) stops.push(createDiscordGateway({ ctx, api: dcApi, token: cfg.discord.token, assistant, tools, stt, ...voice }).start().stop);
    running = { cfg, line, send };
    console.log(
      `agent: ${[cfg.telegram ? 'Telegram' : '', cfg.discord ? 'Discord' : '', cfg.line ? 'LINE (webhook /agent/line/webhook)' : ''].filter(Boolean).join(' + ')} on, AI ${cfg.ai.provider} ${cfg.ai.model}${cfg.ai.provider === 'anthropic' ? `, effort ${cfg.ai.effort}` : ''}, ${cfg.dailyUnits} units/day/chat, voice ${cfg.stt ? `on (${cfg.stt.model ?? 'default model'})` : 'off'}`,
    );
  }

  const lineWebhook: LineWebhook = async (body, signature) => {
    const line = running?.line;
    if (!line) return { status: 404 };
    return line.handleWebhook(body, signature);
  };

  /** Send a text to every chat this person has paired (all channels that are on). Failures are logged, never thrown. */
  async function notifyUser(userId: string, text: string): Promise<void> {
    const r = running;
    if (!r) return;
    for (const c of await chatsOf(opts.ctx, userId)) {
      await r.send[c.channel]?.(c.chatId, text).catch((err) => console.error(`[agent] ${c.channel} notice failed:`, (err as Error).message));
    }
  }

  return {
    notifyUser,
    reload,
    stop,
    lineWebhook,
    /** The last start-up problem, if the agent could not start (never contains a secret). */
    error: (): string | null => error,
    status(): AgentStatus {
      const c = running?.cfg;
      return { telegram: !!c?.telegram, discord: !!c?.discord, line: !!c?.line, voice: !!c?.stt, model: c?.ai.model ?? null, effort: c?.ai.provider === 'anthropic' ? c.ai.effort : null, provider: c?.ai.provider ?? null };
    },
  };
}
export type AgentRuntime = ReturnType<typeof createAgentRuntime>;
