import { describe, expect, it } from 'vitest';
import { agentConfigFromEnv } from '../src/agent/config';
import { openAiCompatibleLlm, toOpenAiMessages } from '../src/agent/openai';
import type { Msg, ToolDef } from '../src/agent/llm';

const TOOL: ToolDef = { name: 'list_folder', description: 'List', input_schema: { type: 'object', properties: { folder_id: { type: 'string' } }, required: [], additionalProperties: false } };
const base = { FS_AGENT_TELEGRAM_TOKEN: '1:a' };

describe('choosing the AI', () => {
  it('Claude is the default; other services need a model and a key; a model you run yourself needs an address', () => {
    expect(agentConfigFromEnv({ ...base, ANTHROPIC_API_KEY: 'k' })!.ai).toMatchObject({ provider: 'anthropic', apiKey: 'k', model: 'claude-opus-5-5' });
    expect(agentConfigFromEnv({ ...base, FS_AGENT_AI_PROVIDER: 'openai', FS_AGENT_AI_KEY: 'sk', FS_AGENT_MODEL: 'gpt-x' })!.ai).toMatchObject({ provider: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk', model: 'gpt-x' });
    expect(agentConfigFromEnv({ ...base, FS_AGENT_AI_PROVIDER: 'gemini', FS_AGENT_AI_KEY: 'g', FS_AGENT_MODEL: 'gemini-x' })!.ai.baseUrl).toMatch(/generativelanguage/);
    expect(agentConfigFromEnv({ ...base, FS_AGENT_AI_PROVIDER: 'custom', FS_AGENT_AI_BASE_URL: 'http://localhost:11434/v1', FS_AGENT_MODEL: 'llama3.1:8b' })!.ai).toMatchObject({ provider: 'custom', apiKey: undefined });
    expect(() => agentConfigFromEnv({ ...base, FS_AGENT_AI_PROVIDER: 'openai', FS_AGENT_MODEL: 'm' })).toThrow(/FS_AGENT_AI_KEY/);
    expect(() => agentConfigFromEnv({ ...base, FS_AGENT_AI_PROVIDER: 'openai', FS_AGENT_AI_KEY: 'k' })).toThrow(/FS_AGENT_MODEL/);
    expect(() => agentConfigFromEnv({ ...base, FS_AGENT_AI_PROVIDER: 'custom', FS_AGENT_MODEL: 'm' })).toThrow(/BASE_URL/);
    expect(() => agentConfigFromEnv({ ...base, FS_AGENT_AI_PROVIDER: 'nope' })).toThrow(/FS_AGENT_AI_PROVIDER/);
  });
});

describe('OpenAI-compatible adapter', () => {
  const history: Msg[] = [
    { role: 'user', content: 'what is in the receipt?' },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: 'Let me look.' }, { type: 'tool_use', id: 'c1', name: 'view_file', input: { file_id: 'f1' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: [{ type: 'text', text: 'File follows' }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJD' } }] }] },
  ];

  it('translates the conversation: tool calls, results, and pictures a tool returned', () => {
    const m = toOpenAiMessages('SYS', history);
    expect(m[0]).toEqual({ role: 'system', content: 'SYS' });
    expect(m[1]).toEqual({ role: 'user', content: 'what is in the receipt?' });
    expect(m[2]).toEqual({ role: 'assistant', content: 'Let me look.', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'view_file', arguments: '{"file_id":"f1"}' } }] });
    expect(m[3]).toEqual({ role: 'tool', tool_call_id: 'c1', content: 'File follows' }); // right after the call
    expect(m[4]).toMatchObject({ role: 'user', content: [{ type: 'text' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJD' } }] });
  });

  it('calls the service, sends the key only as a header, and reads text, tool calls, usage and refusals back', async () => {
    const seen: Array<{ url: string; auth: string | null; body: { model: string; tools?: unknown[]; messages: unknown[] } }> = [];
    const answers = [
      { choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ id: 'c9', function: { name: 'list_folder', arguments: '{"folder_id":"r"}' } }] } }], usage: { prompt_tokens: 100, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 40 } } },
      { choices: [{ finish_reason: 'stop', message: { content: 'Done.' } }], usage: { prompt_tokens: 120, completion_tokens: 3 } },
      { choices: [{ finish_reason: 'length', message: { content: 'cut' } }] },
      { choices: [{ finish_reason: 'stop', message: { content: null, refusal: 'no' } }] },
    ];
    const f = (async (url: string, init: RequestInit) => {
      seen.push({ url, auth: new Headers(init.headers).get('authorization'), body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify(answers.shift()));
    }) as unknown as typeof fetch;
    const llm = openAiCompatibleLlm({ baseUrl: 'https://api.example.com/v1/', apiKey: 'sk-secret', model: 'm1', fetch: f });
    const a = await llm.complete({ system: 'S', tools: [TOOL], messages: history });
    expect(seen[0]).toMatchObject({ url: 'https://api.example.com/v1/chat/completions', auth: 'Bearer sk-secret' });
    expect(seen[0]!.body.model).toBe('m1');
    expect(seen[0]!.body.tools).toEqual([{ type: 'function', function: { name: 'list_folder', description: 'List', parameters: TOOL.input_schema } }]);
    expect(a.stopReason).toBe('tool_use');
    expect(a.content).toEqual([{ type: 'tool_use', id: 'c9', name: 'list_folder', input: { folder_id: 'r' } }]);
    expect(a.usage).toEqual({ input: 60, output: 7, cacheWrite: 0, cacheRead: 40 });
    expect(JSON.stringify(a)).not.toContain('sk-secret');
    expect((await llm.complete({ system: 'S', tools: [], messages: history })).content).toEqual([{ type: 'text', text: 'Done.' }]);
    expect(seen[1]!.body.tools).toBeUndefined();
    expect((await llm.complete({ system: 'S', tools: [], messages: history })).stopReason).toBe('max_tokens');
    expect((await llm.complete({ system: 'S', tools: [], messages: history })).stopReason).toBe('refusal');
  });

  it('errors name the status but never the key', async () => {
    const f = (async () => new Response('bad key', { status: 401 })) as unknown as typeof fetch;
    const err = await openAiCompatibleLlm({ baseUrl: 'https://x.example/v1', apiKey: 'sk-secret', model: 'm', fetch: f }).complete({ system: 'S', tools: [], messages: [{ role: 'user', content: 'hi' }] }).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/401/);
    expect((err as Error).message).not.toContain('sk-secret');
  });
});
