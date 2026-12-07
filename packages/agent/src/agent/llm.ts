import Anthropic from '@anthropic-ai/sdk';

/** What the assistant needs from a model, with no SDK types in it, so tests can script it and the SDK can change underneath. */
export type Block = { type: string; [k: string]: unknown };
export interface Msg {
  role: 'user' | 'assistant';
  content: string | Block[];
}
export interface ToolDef {
  name: string;
  description: string;
  input_schema: { type: 'object'; properties: Record<string, unknown>; required: string[]; additionalProperties: false };
}
export interface LlmResult {
  /** The assistant's content blocks exactly as returned (thinking and fallback blocks included): they go back unchanged. */
  content: Block[];
  stopReason: string;
  usage: { input: number; output: number; cacheWrite: number; cacheRead: number };
}
export interface Llm {
  complete(req: { system: string; tools: ToolDef[]; messages: Msg[] }): Promise<LlmResult>;
}

export interface AnthropicLlmOptions {
  apiKey?: string | undefined;
  model: string;
  effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  maxTokens?: number;
  /** For tests. */
  fetch?: typeof fetch;
}

/**
 * Claude through the official SDK. Choices worth knowing:
 *  - thinking is not configured (always on for the Opus 5.5 default; effort is the knob), forced tool use is never asked for;
 *  - `fallbacks: "default"`: if a safety classifier declines, the API retries on its fallback model inside the same call;
 *  - top-level cache_control: the conversation prefix is cached between the steps of a tool loop and between messages.
 */
export function anthropicLlm(opts: AnthropicLlmOptions): Llm {
  const client = new Anthropic({ ...(opts.apiKey ? { apiKey: opts.apiKey } : {}), ...(opts.fetch ? { fetch: opts.fetch } : {}) });
  return {
    async complete({ system, tools, messages }) {
      const res = await client.beta.messages.create({
        model: opts.model,
        max_tokens: opts.maxTokens ?? 16000,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        cache_control: { type: 'ephemeral' },
        output_config: { effort: opts.effort },
        system,
        tools: tools as Anthropic.Beta.BetaToolUnion[],
        messages: messages as Anthropic.Beta.BetaMessageParam[],
      });
      return {
        content: res.content as unknown as Block[],
        stopReason: res.stop_reason ?? 'end_turn',
        usage: {
          input: res.usage.input_tokens,
          output: res.usage.output_tokens,
          cacheWrite: res.usage.cache_creation_input_tokens ?? 0,
          cacheRead: res.usage.cache_read_input_tokens ?? 0,
        },
      };
    },
  };
}
