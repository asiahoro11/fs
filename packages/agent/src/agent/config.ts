import { readFileSync } from 'node:fs';
import { AI_PROVIDERS, PROVIDER_BASE_URL, type AiProvider, type AiSettings } from './providers';

/** A secret from `NAME` or, preferably, from the file named by `NAME_FILE` (so it never sits in `docker inspect` or `ps`). */
export function readSecret(env: Record<string, string | undefined>, name: string): string | undefined {
  const file = env[`${name}_FILE`];
  if (file) {
    const v = readFileSync(file, 'utf8').trim();
    if (!v) throw new Error(`${name}_FILE (${file}) is empty`);
    return v;
  }
  return env[name]?.trim() || undefined;
}

export interface AgentConfig {
  /** Telegram bot (long polling, no public address needed). */
  telegram: { token: string } | undefined;
  /** Discord bot (gateway WebSocket, direct messages only; no public address needed). */
  discord: { token: string } | undefined;
  /** LINE Messaging API channel (needs a public HTTPS webhook at /agent/line/webhook). */
  line: { channelSecret: string; accessToken: string } | undefined;
  /**
   * Which AI answers: Claude (Anthropic) by default, or anything with an OpenAI-compatible API (OpenAI, Gemini, OpenRouter, a local model).
   * Anthropic without a key: the SDK looks for ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN / an `ant auth login` profile itself.
   */
  ai: AiSettings;
  /** Weighted tokens one chat may use per day (UTC): input + cache writes + cache reads/10 + output*5. */
  dailyUnits: number;
  /** Voice messages are transcribed only when a key is set. */
  stt: { apiKey: string; baseUrl: string | undefined; model: string | undefined; language: string | undefined; maxSeconds: number } | undefined;
}

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/** The agent's settings, or undefined when no chat app is configured (the agent is then off). Throws on a bad value. */
export function agentConfigFromEnv(env: Record<string, string | undefined>): AgentConfig | undefined {
  const telegramToken = readSecret(env, 'FS_AGENT_TELEGRAM_TOKEN');
  const lineSecret = readSecret(env, 'FS_AGENT_LINE_CHANNEL_SECRET');
  const lineToken = readSecret(env, 'FS_AGENT_LINE_ACCESS_TOKEN');
  if (!!lineSecret !== !!lineToken) throw new Error('LINE needs both FS_AGENT_LINE_CHANNEL_SECRET and FS_AGENT_LINE_ACCESS_TOKEN');
  const discordToken = readSecret(env, 'FS_AGENT_DISCORD_TOKEN');
  if (!telegramToken && !lineSecret && !discordToken) return undefined;
  const effort = (env.FS_AGENT_EFFORT || 'medium') as AiSettings['effort'];
  if (!EFFORTS.includes(effort)) throw new Error(`FS_AGENT_EFFORT must be one of ${EFFORTS.join(', ')}`);
  const dailyUnits = Number(env.FS_AGENT_DAILY_UNITS ?? 1_000_000);
  if (!Number.isFinite(dailyUnits) || dailyUnits <= 0) throw new Error('FS_AGENT_DAILY_UNITS must be a positive number');
  const provider = (env.FS_AGENT_AI_PROVIDER || 'anthropic') as AiProvider;
  if (!AI_PROVIDERS.includes(provider)) throw new Error(`FS_AGENT_AI_PROVIDER must be one of ${AI_PROVIDERS.join(', ')}`);
  let ai: AiSettings;
  if (provider === 'anthropic') {
    ai = { provider, baseUrl: undefined, apiKey: readSecret(env, 'ANTHROPIC_API_KEY'), model: env.FS_AGENT_MODEL || 'claude-opus-5-5', effort };
  } else {
    const baseUrl = provider === 'custom' ? env.FS_AGENT_AI_BASE_URL?.trim() : PROVIDER_BASE_URL[provider];
    if (!baseUrl) throw new Error('FS_AGENT_AI_BASE_URL is required for FS_AGENT_AI_PROVIDER=custom (e.g. http://localhost:11434/v1)');
    if (!/^https?:\/\/[^/\s]+/i.test(baseUrl)) throw new Error('FS_AGENT_AI_BASE_URL must be an http(s) address');
    if (!env.FS_AGENT_MODEL) throw new Error(`FS_AGENT_MODEL is required for FS_AGENT_AI_PROVIDER=${provider}`);
    const apiKey = readSecret(env, 'FS_AGENT_AI_KEY');
    if (!apiKey && provider !== 'custom') throw new Error(`FS_AGENT_AI_KEY is required for FS_AGENT_AI_PROVIDER=${provider}`);
    ai = { provider, baseUrl, apiKey, model: env.FS_AGENT_MODEL, effort };
  }
  const sttKey = readSecret(env, 'FS_AGENT_STT_API_KEY');
  const maxSeconds = Number(env.FS_AGENT_VOICE_MAX_SECONDS ?? 120);
  if (!Number.isFinite(maxSeconds) || maxSeconds <= 0) throw new Error('FS_AGENT_VOICE_MAX_SECONDS must be a positive number');
  return {
    telegram: telegramToken ? { token: telegramToken } : undefined,
    discord: discordToken ? { token: discordToken } : undefined,
    line: lineSecret && lineToken ? { channelSecret: lineSecret, accessToken: lineToken } : undefined,
    ai,
    dailyUnits,
    stt: sttKey ? { apiKey: sttKey, baseUrl: env.FS_AGENT_STT_URL || undefined, model: env.FS_AGENT_STT_MODEL || undefined, language: env.FS_AGENT_STT_LANGUAGE || undefined, maxSeconds } : undefined,
  };
}
