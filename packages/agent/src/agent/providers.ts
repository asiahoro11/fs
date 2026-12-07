import { anthropicLlm, type Llm } from './llm';
import { openAiCompatibleLlm } from './openai';

/** The AI services the assistant can use. Everything except Anthropic goes through the OpenAI-compatible adapter. */
export const AI_PROVIDERS = ['anthropic', 'openai', 'gemini', 'openrouter', 'custom'] as const;
export type AiProvider = (typeof AI_PROVIDERS)[number];

export const PROVIDER_BASE_URL: Record<Exclude<AiProvider, 'anthropic' | 'custom'>, string> = {
  openai: 'https://api.openai.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
  openrouter: 'https://openrouter.ai/api/v1',
};

export interface AiSettings {
  provider: AiProvider;
  /** Not used for Anthropic. */
  baseUrl: string | undefined;
  apiKey: string | undefined;
  model: string;
  effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
}

export function makeLlm(ai: AiSettings): Llm {
  if (ai.provider === 'anthropic') return anthropicLlm({ apiKey: ai.apiKey, model: ai.model, effort: ai.effort });
  return openAiCompatibleLlm({ baseUrl: ai.baseUrl!, apiKey: ai.apiKey, model: ai.model });
}
