import { AppError, one, run, totp, type Ctx } from '@fs/core';
import { audit } from './grants';
import type { Llm } from './llm';
import { makeLlm, PROVIDER_BASE_URL, type AiProvider } from './providers';

/**
 * A person's own AI account for their chats. Only the services with a fixed address are offered: letting a person type any web
 * address would make the server call whatever they point it at (including machines on the private network).
 */
export const USER_AI_PROVIDERS = ['anthropic', 'openai', 'gemini', 'openrouter'] as const satisfies readonly AiProvider[];
export type UserAiProvider = (typeof USER_AI_PROVIDERS)[number];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
type Effort = (typeof EFFORTS)[number];

export interface UserAiView {
  provider: UserAiProvider;
  model: string;
  effort: Effort;
  /** The key itself is never sent back, only that one is saved. */
  hasKey: true;
  updatedAt: number;
}

interface Row {
  user_id: string;
  provider: string;
  model: string;
  effort: string;
  key_enc: string;
  updated_at: number;
}

/** The key is encrypted together with the owner's id, so a ciphertext copied into another person's row is refused instead of used. */
const seal = (ctx: Ctx, userId: string, key: string): string => totp.encryptSecret(ctx, `${userId}\n${key}`);
function unseal(ctx: Ctx, userId: string, stored: string): string {
  const plain = totp.decryptSecret(ctx, stored);
  const i = plain.indexOf('\n');
  if (i < 0 || plain.slice(0, i) !== userId) throw new AppError(500, 'user_ai_corrupt', 'The saved AI key does not belong to this account');
  return plain.slice(i + 1);
}

const DEFAULT_MODEL: Partial<Record<UserAiProvider, string>> = { anthropic: 'claude-opus-5-5' };

async function row(ctx: Ctx, userId: string): Promise<Row | undefined> {
  return one<Row>(ctx.db, 'SELECT * FROM agent_user_ai WHERE user_id = ?', userId);
}

const view = (r: Row): UserAiView => ({ provider: r.provider as UserAiProvider, model: r.model, effort: r.effort as Effort, hasKey: true, updatedAt: Number(r.updated_at) });

export async function getUserAi(ctx: Ctx, userId: string): Promise<UserAiView | null> {
  const r = await row(ctx, userId);
  return r ? view(r) : null;
}

/** Save the person's AI account. A blank key keeps the saved one, unless the service changes (then a key is needed). */
export async function saveUserAi(ctx: Ctx, userId: string, input: { provider: string; apiKey?: string | undefined; model?: string | undefined; effort?: string | undefined }): Promise<UserAiView> {
  if (!(USER_AI_PROVIDERS as readonly string[]).includes(input.provider)) throw new AppError(400, 'invalid_provider', 'Choose one of the listed AI services');
  const provider = input.provider as UserAiProvider;
  const old = await row(ctx, userId);
  const apiKey = input.apiKey?.trim();
  if (!apiKey && (!old || old.provider !== provider)) throw new AppError(400, 'key_required', 'Enter the API key of this AI service');
  const model = (input.model?.trim() || (old && old.provider === provider ? old.model : '') || DEFAULT_MODEL[provider]) ?? '';
  if (!model) throw new AppError(400, 'model_required', 'Enter the model name to use');
  if (model.length > 100) throw new AppError(400, 'invalid_model');
  const effort = (input.effort?.trim() || (old?.effort ?? 'medium')) as Effort;
  if (!EFFORTS.includes(effort)) throw new AppError(400, 'invalid_effort');
  const keyEnc = apiKey ? seal(ctx, userId, apiKey) : old!.key_enc;
  const now = Date.now();
  await run(
    ctx.db,
    `INSERT INTO agent_user_ai (user_id, provider, model, effort, key_enc, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET provider = excluded.provider, model = excluded.model, effort = excluded.effort, key_enc = excluded.key_enc, updated_at = excluded.updated_at`,
    userId,
    provider,
    model,
    effort,
    keyEnc,
    now,
  );
  await audit(ctx, { id: null, userId }, 'myai.save', null, `${provider} ${model}${apiKey ? ' (new key)' : ''}`, 'ok');
  return { provider, model, effort, hasKey: true, updatedAt: now };
}

export async function deleteUserAi(ctx: Ctx, userId: string): Promise<void> {
  const had = await row(ctx, userId);
  await run(ctx.db, 'DELETE FROM agent_user_ai WHERE user_id = ?', userId);
  cache.delete(userId);
  if (had) await audit(ctx, { id: null, userId }, 'myai.remove', null, had.provider, 'ok');
}

const cache = new Map<string, { stamp: number; llm: Llm }>();

/** The model client for this person's own AI account, or undefined when they have none (the server's own AI is used then). */
export async function userLlm(ctx: Ctx, userId: string): Promise<Llm | undefined> {
  const r = await row(ctx, userId);
  if (!r) {
    cache.delete(userId);
    return undefined;
  }
  const hit = cache.get(userId);
  if (hit && hit.stamp === Number(r.updated_at)) return hit.llm;
  const key = unseal(ctx, userId, r.key_enc);
  const llm = makeLlm({ provider: r.provider as UserAiProvider, baseUrl: r.provider === 'anthropic' ? undefined : PROVIDER_BASE_URL[r.provider as Exclude<UserAiProvider, 'anthropic'>], apiKey: key, model: r.model, effort: r.effort as Effort });
  cache.set(userId, { stamp: Number(r.updated_at), llm });
  return llm;
}

/** What the person is told when the test fails: a category, never the service's own text (some services echo part of the key back). */
export function explain(err: unknown): string {
  const m = /\b(?:HTTP |status )?(40[0-9]|42[0-9]|5\d\d)\b/.exec(err instanceof Error ? err.message : '');
  const code = m ? Number(m[1]) : (err as { status?: number })?.status;
  if (code === 401 || code === 403) return 'The service refused the key (wrong, expired or without permission).';
  if (code === 404 || code === 400) return 'The service did not accept the model name or the request. Check the model name.';
  if (code === 429) return 'The service says this account is out of quota or sending too fast.';
  if (code && code >= 500) return 'The service had a problem. Try again later.';
  return 'Could not reach the service.';
}

/** Ask the person's AI one tiny question, to check that the key and model work. */
export async function testUserAi(ctx: Ctx, userId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const llm = await userLlm(ctx, userId);
  if (!llm) throw new AppError(404, 'no_user_ai', 'No AI account saved');
  try {
    await llm.complete({ system: 'Reply with the single word: ok', tools: [], messages: [{ role: 'user', content: 'ok?' }] });
    await audit(ctx, { id: null, userId }, 'myai.test', null, null, 'ok');
    return { ok: true };
  } catch (err) {
    const error = explain(err);
    await audit(ctx, { id: null, userId }, 'myai.test', null, null, 'failed');
    return { ok: false, error };
  }
}
