import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { auth, createApp, createContext, defaultConfig, disabledRateLimits, files, openPglite, type Ctx, type User } from '@fs/core';
import { agentPlugin } from '../src/agent/plugin';
import { initAgentSchema } from '../src/agent/schema';
import { createGrant, type Level } from '../src/agent/grants';
import type { Block, Llm, LlmResult, Msg } from '../src/agent/llm';

export interface World {
  ctx: Ctx;
  app: ReturnType<typeof createApp>;
  close(): Promise<void>;
}
export async function world(): Promise<World> {
  const dir = mkdtempSync(join(tmpdir(), 'fs-pro-'));
  const ctx = await createContext(defaultConfig({ dataDir: dir, rateLimits: disabledRateLimits() }), process.env.FS_TEST_DB === 'pglite' ? { db: await openPglite() } : {});
  await initAgentSchema(ctx);
  return {
    ctx,
    app: createApp(ctx, [agentPlugin()]),
    close: async () => {
      await ctx.db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function person(w: World, email: string): Promise<{ token: string; user: User }> {
  const json = { 'content-type': 'application/json' };
  await w.app.request('/api/auth/register', { method: 'POST', headers: json, body: JSON.stringify({ email, name: email.split('@')[0], password: 'password123' }) });
  const login = await (await w.app.request('/api/auth/login', { method: 'POST', headers: json, body: JSON.stringify({ email, password: 'password123' }) })).json();
  return { token: login.token, user: (await auth.userById(w.ctx, login.user.id))! };
}
export const folder = async (w: World, u: User, parentId: string, name: string) => (await files.createFolder(w.ctx, u, parentId, name)).id;
export const put = async (w: World, u: User, parentId: string, name: string, text: string) =>
  (await files.uploadFile(w.ctx, u, parentId, name, Readable.from([Buffer.from(text)]), { mime: 'text/plain' })).node;
export const names = async (w: World, u: User, folderId: string) => (await files.listChildren(w.ctx, u, folderId)).children.map((n) => n.name).sort();

/** alice: /Work { notes.txt, sub/ } (grant folder) and /Private { secret.txt } */
export async function setup(w: World, level: Level = 'delete') {
  const alice = await person(w, 'alice@example.com');
  const work = await folder(w, alice.user, alice.user.rootId, 'Work');
  const priv = await folder(w, alice.user, alice.user.rootId, 'Private');
  const sub = await folder(w, alice.user, work, 'sub');
  const notes = await put(w, alice.user, work, 'notes.txt', 'meeting notes');
  const secret = await put(w, alice.user, priv, 'secret.txt', 'do not read');
  const grant = await createGrant(w.ctx, alice.user, { label: 'phone', level, nodeId: work });
  return { alice, work, priv, sub, notes, secret, grant };
}

/** A model that follows a script: each entry is the next reply, or a function of what it was sent. */
export type Step = LlmResult | ((messages: Msg[]) => LlmResult | Promise<LlmResult>);
export class ScriptedLlm implements Llm {
  calls: Array<{ system: string; toolNames: string[]; messages: Msg[] }> = [];
  constructor(private steps: Step[]) {}
  async complete(req: Parameters<Llm['complete']>[0]): Promise<LlmResult> {
    // snapshot: the assistant keeps appending to the same array
    this.calls.push({ system: req.system, toolNames: req.tools.map((t) => t.name), messages: JSON.parse(JSON.stringify(req.messages)) });
    const step = this.steps.shift();
    if (!step) throw new Error('script exhausted');
    return typeof step === 'function' ? step(req.messages) : step;
  }
}
const usage = (input = 100, output = 20) => ({ input, output, cacheWrite: 0, cacheRead: 0 });
export const say = (text: string, over: Partial<LlmResult> = {}): LlmResult => ({ content: [{ type: 'text', text }], stopReason: 'end_turn', usage: usage(), ...over });
export const callTool = (name: string, input: unknown, id = `tu_${name}`, extra: Block[] = []): LlmResult => ({
  content: [...extra, { type: 'tool_use', id, name, input }],
  stopReason: 'tool_use',
  usage: usage(),
});
export { usage };
