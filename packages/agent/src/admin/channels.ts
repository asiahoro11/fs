import { homedir } from 'node:os';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { patchPrivateFile, readPrivateFile } from './privatefile';

/** The settings the admin page may change, grouped the way the page shows them. */
export const CHANNEL_KEYS = {
  telegram: ['FS_AGENT_TELEGRAM_TOKEN'],
  discord: ['FS_AGENT_DISCORD_TOKEN'],
  line: ['FS_AGENT_LINE_CHANNEL_SECRET', 'FS_AGENT_LINE_ACCESS_TOKEN'],
  ai: ['ANTHROPIC_API_KEY', 'FS_AGENT_AI_PROVIDER', 'FS_AGENT_AI_BASE_URL', 'FS_AGENT_AI_KEY', 'FS_AGENT_MODEL', 'FS_AGENT_EFFORT'],
} as const;
export type ChannelName = keyof typeof CHANNEL_KEYS;
export const CHANNEL_NAMES = Object.keys(CHANNEL_KEYS) as ChannelName[];
export const AGENT_KEYS: readonly string[] = Object.values(CHANNEL_KEYS).flat();

export const defaultAgentFile = (): string => join(homedir(), '.fs-agent');
export const agentFilePath = (env: Record<string, string | undefined>): string => env.FS_AGENT_FILE || defaultAgentFile();

const HEADER = 'Chat-app and AI settings, written by the admin page.\nOnly the owner may read this file (chmod 600). A value here replaces the same FS_AGENT_* environment variable.';

/**
 * The environment with the settings file laid over it. A key found in the file wins, and so does it over its `_FILE` twin
 * (readSecret prefers NAME_FILE, which would otherwise hide a token saved from the page).
 */
export function effectiveAgentEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const file = readPrivateFile(agentFilePath(env), AGENT_KEYS) ?? {};
  const out = { ...env };
  for (const [k, v] of Object.entries(file)) {
    out[k] = v;
    delete out[`${k}_FILE`];
  }
  return out;
}

export interface ChannelState {
  configured: boolean;
  /** file: saved from this page (or written by hand); env: environment variables; none. */
  source: 'file' | 'env' | 'none';
}

/** For each group: is it set, and where. Never a value. */
export function channelStates(env: Record<string, string | undefined>): Record<ChannelName, ChannelState> {
  const path = agentFilePath(env);
  const file = existsSync(path) ? (readPrivateFile(path, AGENT_KEYS) ?? {}) : {};
  const out = {} as Record<ChannelName, ChannelState>;
  for (const name of CHANNEL_NAMES) {
    // LINE needs both halves; the AI group counts as set once a key is present (Claude can also be reached through `ant auth login`).
    const inFile = (k: string) => !!file[k];
    const inEnv = (k: string) => !!(env[k] || env[`${k}_FILE`]);
    // The AI group counts as set once its provider has what it needs: Claude's key (it can also be reached through `ant auth login`),
    // or for the others a model and a key (a model you run yourself needs no key).
    const provider = file.FS_AGENT_AI_PROVIDER || env.FS_AGENT_AI_PROVIDER || 'anthropic';
    const required = name === 'line' ? CHANNEL_KEYS.line : name === 'ai' ? (provider === 'anthropic' ? (['ANTHROPIC_API_KEY'] as const) : provider === 'custom' ? (['FS_AGENT_MODEL', 'FS_AGENT_AI_BASE_URL'] as const) : (['FS_AGENT_MODEL', 'FS_AGENT_AI_KEY'] as const)) : CHANNEL_KEYS[name];
    const fromFile = required.every(inFile);
    const fromEnv = required.every((k) => inFile(k) || inEnv(k));
    out[name] = { configured: fromEnv, source: fromFile ? 'file' : fromEnv ? 'env' : 'none' };
  }
  return out;
}

/** What the AI group currently uses, without any secret: for the page to show and to start the form from. */
export function aiView(env: Record<string, string | undefined>): { provider: string; baseUrl: string; model: string; effort: string; hasKey: boolean } {
  const e = effectiveAgentEnv(env);
  const provider = e.FS_AGENT_AI_PROVIDER || 'anthropic';
  return {
    provider,
    baseUrl: e.FS_AGENT_AI_BASE_URL || '',
    model: e.FS_AGENT_MODEL || '',
    effort: e.FS_AGENT_EFFORT || '',
    hasKey: !!(provider === 'anthropic' ? e.ANTHROPIC_API_KEY || e.ANTHROPIC_API_KEY_FILE : e.FS_AGENT_AI_KEY || e.FS_AGENT_AI_KEY_FILE),
  };
}

/** Save (values) or remove (null) one group; other groups in the file are untouched. */
export function saveChannel(env: Record<string, string | undefined>, name: ChannelName, values: Record<string, string> | null): void {
  const changes: Record<string, string | null> = {};
  for (const k of CHANNEL_KEYS[name]) changes[k] = values ? (values[k] ?? null) : null;
  patchPrivateFile(agentFilePath(env), AGENT_KEYS, changes, HEADER);
}

// ------------------------------------------------------------------------------------------------ checking a token before keeping it

type Fetch = typeof fetch;

async function getJson(what: string, url: string, headers: Record<string, string>, f: Fetch): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await f(url, { headers, signal: AbortSignal.timeout(10_000) });
  } catch {
    throw new Error(`${what}: could not reach the service`);
  }
  if (res.status === 401 || res.status === 403 || res.status === 404) throw new Error(`${what}: the token was refused`);
  if (!res.ok) throw new Error(`${what}: HTTP ${res.status}`);
  return ((await res.json().catch(() => null)) ?? {}) as Record<string, unknown>;
}

/** Each returns the bot's public name, so the page can say who it connected to. Errors never contain the token. */
export const verify = {
  async telegram(token: string, f: Fetch = fetch): Promise<string> {
    const j = await getJson('telegram', `https://api.telegram.org/bot${encodeURIComponent(token)}/getMe`, {}, f);
    const r = j.result as { username?: string } | undefined;
    if (!j.ok || !r) throw new Error('telegram: the token was refused');
    return r.username ? `@${r.username}` : 'bot';
  },
  async discord(token: string, f: Fetch = fetch): Promise<string> {
    const j = await getJson('discord', 'https://discord.com/api/v10/users/@me', { authorization: `Bot ${token}` }, f);
    return typeof j.username === 'string' ? j.username : 'bot';
  },
  async line(accessToken: string, f: Fetch = fetch): Promise<string> {
    const j = await getJson('line', 'https://api.line.me/v2/bot/info', { authorization: `Bearer ${accessToken}` }, f);
    return typeof j.displayName === 'string' ? j.displayName : 'bot';
  },
};
