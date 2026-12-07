import type { Block, Llm, LlmResult, Msg, ToolDef } from './llm';

/**
 * Any model that speaks the OpenAI "chat completions" API with tool calling: OpenAI itself, Google Gemini (its OpenAI-compatible
 * address), OpenRouter, and anything you run yourself (Ollama, LM Studio, vLLM, LiteLLM, Azure OpenAI…). The conversation is kept in the
 * assistant's own neutral shape (text / tool_use / tool_result / image / document blocks) and translated here, so a provider is a
 * small adapter and nothing else in the agent knows which one is in use.
 */
export interface OpenAiLlmOptions {
  /** e.g. https://api.openai.com/v1 (no trailing slash needed). */
  baseUrl: string;
  /** Sent as a Bearer token. Optional for a model you run yourself. */
  apiKey?: string | undefined;
  model: string;
  /** For tests. */
  fetch?: typeof fetch;
  timeoutMs?: number;
}

type Part = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } } | { type: 'file'; file: { filename: string; file_data: string } };
type OaMsg =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | Part[] }
  | { role: 'assistant'; content: string | null; tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> }
  | { role: 'tool'; tool_call_id: string; content: string };

const asBlocks = (c: Msg['content']): Block[] => (typeof c === 'string' ? [{ type: 'text', text: c }] : c);
const text = (b: Block): string => (typeof b.text === 'string' ? b.text : '');

function media(b: Block): Part | null {
  const src = b.source as { media_type?: string; data?: string } | undefined;
  if (!src?.data || !src.media_type) return null;
  const url = `data:${src.media_type};base64,${src.data}`;
  if (b.type === 'image') return { type: 'image_url', image_url: { url } };
  if (b.type === 'document') return { type: 'file', file: { filename: 'document.pdf', file_data: url } };
  return null;
}

export function toOpenAiMessages(system: string, messages: Msg[]): OaMsg[] {
  const out: OaMsg[] = [{ role: 'system', content: system }];
  for (const m of messages) {
    const blocks = asBlocks(m.content);
    if (m.role === 'assistant') {
      const calls = blocks.filter((b) => b.type === 'tool_use').map((b) => ({ id: String(b.id), type: 'function' as const, function: { name: String(b.name), arguments: JSON.stringify(b.input ?? {}) } }));
      const said = blocks.filter((b) => b.type === 'text').map(text).join('\n');
      out.push({ role: 'assistant', content: said || (calls.length ? null : ''), ...(calls.length ? { tool_calls: calls } : {}) });
      continue;
    }
    // Tool results first (they must directly follow the assistant's calls); a picture or PDF a tool returned cannot ride inside a
    // tool message, so it follows as a user message.
    const attached: Part[] = [];
    const rest: Part[] = [];
    for (const b of blocks) {
      if (b.type === 'tool_result') {
        const inner = typeof b.content === 'string' ? [{ type: 'text', text: b.content } as Block] : ((b.content as Block[] | undefined) ?? []);
        out.push({ role: 'tool', tool_call_id: String(b.tool_use_id), content: inner.filter((x) => x.type === 'text').map(text).join('\n') || '(see attached)' });
        for (const x of inner) {
          const p = media(x);
          if (p) attached.push(p);
        }
      } else if (b.type === 'text') rest.push({ type: 'text', text: text(b) });
      else {
        const p = media(b);
        if (p) rest.push(p);
      }
    }
    if (attached.length) out.push({ role: 'user', content: [{ type: 'text', text: 'The file the tool returned:' }, ...attached] });
    if (rest.length) out.push({ role: 'user', content: rest.length === 1 && rest[0]!.type === 'text' ? rest[0]!.text : rest });
  }
  return out;
}

const toolDefs = (tools: ToolDef[]) => tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } }));

export function openAiCompatibleLlm(opts: OpenAiLlmOptions): Llm {
  const f = opts.fetch ?? fetch;
  const url = `${opts.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  return {
    async complete({ system, tools, messages }): Promise<LlmResult> {
      let res: Response;
      try {
        res = await f(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}) },
          body: JSON.stringify({ model: opts.model, messages: toOpenAiMessages(system, messages), ...(tools.length ? { tools: toolDefs(tools) } : {}) }),
          signal: AbortSignal.timeout(opts.timeoutMs ?? 180_000),
        });
      } catch {
        throw new Error('AI provider: could not reach the service');
      }
      if (!res.ok) throw new Error(`AI provider HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`); // the key only travels in a header
      const j = (await res.json().catch(() => null)) as {
        choices?: Array<{ finish_reason?: string; message?: { content?: string | null; refusal?: string | null; tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }> } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
      } | null;
      const choice = j?.choices?.[0];
      if (!choice?.message) throw new Error('AI provider: empty answer');
      const m = choice.message;
      const content: Block[] = [];
      if (m.content) content.push({ type: 'text', text: m.content });
      (m.tool_calls ?? []).forEach((c, i) => {
        let input: unknown = {};
        try {
          input = JSON.parse(c.function?.arguments || '{}');
        } catch {
          /* the schema check on our side reports bad arguments back to the model */
        }
        content.push({ type: 'tool_use', id: c.id || `call_${Date.now()}_${i}`, name: c.function?.name ?? '', input });
      });
      const cached = j?.usage?.prompt_tokens_details?.cached_tokens ?? 0;
      const stopReason = m.refusal || choice.finish_reason === 'content_filter' ? 'refusal' : content.some((b) => b.type === 'tool_use') ? 'tool_use' : choice.finish_reason === 'length' ? 'max_tokens' : 'end_turn';
      return { content, stopReason, usage: { input: Math.max(0, (j?.usage?.prompt_tokens ?? 0) - cached), output: j?.usage?.completion_tokens ?? 0, cacheWrite: 0, cacheRead: cached } };
    },
  };
}
