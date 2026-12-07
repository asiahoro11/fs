import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { agentConfigFromEnv, readSecret } from '../src/agent/config';
import { anthropicLlm } from '../src/agent/llm';

describe('settings', () => {
  it('is off without a Telegram token, and reads secrets from files first', () => {
    expect(agentConfigFromEnv({})).toBeUndefined();
    const dir = mkdtempSync(join(tmpdir(), 'fs-pro-cfg-'));
    try {
      const f = join(dir, 'tg');
      writeFileSync(f, ' 123:abc\n');
      const cfg = agentConfigFromEnv({ FS_AGENT_TELEGRAM_TOKEN_FILE: f, FS_AGENT_TELEGRAM_TOKEN: 'ignored', ANTHROPIC_API_KEY: 'sk-x' })!;
      expect(cfg).toMatchObject({ telegram: { token: '123:abc' }, line: undefined, ai: { provider: 'anthropic', apiKey: 'sk-x', model: 'claude-opus-5-5', effort: 'medium' }, dailyUnits: 1_000_000 });
      writeFileSync(f, '\n');
      expect(() => readSecret({ X_FILE: f }, 'X')).toThrow(/empty/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('rejects bad values with a message', () => {
    expect(() => agentConfigFromEnv({ FS_AGENT_TELEGRAM_TOKEN: 't', FS_AGENT_EFFORT: 'turbo' })).toThrow(/FS_AGENT_EFFORT/);
    expect(() => agentConfigFromEnv({ FS_AGENT_TELEGRAM_TOKEN: 't', FS_AGENT_DAILY_UNITS: '-5' })).toThrow(/FS_AGENT_DAILY_UNITS/);
  });
});

describe('the request sent to Claude', () => {
  it('has the shape the model needs: effort, fallbacks, caching; no thinking switch, no forced tool, no sampling knobs', async () => {
    let body: Record<string, unknown> = {};
    let headers: Headers = new Headers();
    const llm = anthropicLlm({
      apiKey: 'sk-test',
      model: 'claude-opus-5-5',
      effort: 'medium',
      fetch: (async (_url: string, init: RequestInit) => {
        body = JSON.parse(init.body as string);
        headers = new Headers(init.headers);
        return new Response(
          JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'thinking', thinking: '', signature: 's' }, { type: 'text', text: 'hi' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 2, cache_read_input_tokens: 3 } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as unknown as typeof fetch,
    });
    const tools = [{ name: 't', description: 'd', input_schema: { type: 'object' as const, properties: {}, required: [], additionalProperties: false as const } }];
    const r = await llm.complete({ system: 'sys', tools, messages: [{ role: 'user', content: 'yo' }] });
    expect(body).toMatchObject({ model: 'claude-opus-5-5', system: 'sys', fallbacks: 'default', cache_control: { type: 'ephemeral' }, output_config: { effort: 'medium' } });
    expect(body).not.toHaveProperty('thinking');
    expect(body).not.toHaveProperty('tool_choice');
    expect(body).not.toHaveProperty('temperature');
    expect(headers.get('anthropic-beta')).toContain('server-side-fallback-2026-07-01');
    expect(r).toMatchObject({ stopReason: 'end_turn', usage: { input: 10, output: 5, cacheWrite: 2, cacheRead: 3 } });
    expect(r.content[0]).toMatchObject({ type: 'thinking', signature: 's' }); // handed back untouched
  });
});
