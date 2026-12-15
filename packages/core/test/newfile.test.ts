import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type Ctx } from '../src';
import { testContext } from './testdb';

let dir: string;
let ctx: Ctx;
let app: ReturnType<typeof createApp>;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'fs-test-'));
  ctx = await testContext({ dataDir: dir });
  app = createApp(ctx);
});
afterEach(async () => {
  await ctx.db.close();
  rmSync(dir, { recursive: true, force: true });
});

const send = (method: string, path: string, body: unknown, token?: string) =>
  app.request(path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });

async function signUp(email: string) {
  await send('POST', '/api/auth/register', { email, name: email, password: 'password123' });
  return (await (await send('POST', '/api/auth/login', { email, password: 'password123' })).json()) as { token: string; user: { rootId: string } };
}

/** The names and contents of a zip's entries (enough of a reader to check the templates). */
function unzip(buf: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  let p = 0;
  while (buf.readUInt32LE(p) === 0x04034b50) {
    const method = buf.readUInt16LE(p + 8);
    const size = buf.readUInt32LE(p + 18);
    const nameLen = buf.readUInt16LE(p + 26);
    const extra = buf.readUInt16LE(p + 28);
    const name = buf.subarray(p + 30, p + 30 + nameLen).toString();
    const data = buf.subarray(p + 30 + nameLen + extra, p + 30 + nameLen + extra + size);
    out.set(name, (method === 8 ? inflateRawSync(data) : data).toString());
    p += 30 + nameLen + extra + size;
  }
  return out;
}

describe('new file', () => {
  it('creates empty Word, Excel, PowerPoint and text files that open as what they claim to be', async () => {
    const a = await signUp('a@example.com');
    const main: Record<string, string> = { docx: 'word/document.xml', xlsx: 'xl/workbook.xml', pptx: 'ppt/presentation.xml' };
    for (const kind of ['docx', 'xlsx', 'pptx', 'txt'] as const) {
      const r = await send('POST', `/api/nodes/${a.user.rootId}/new-file`, { name: '會議記錄', kind }, a.token);
      expect(r.status, kind).toBe(201);
      const { node } = (await r.json()) as { node: { id: string; name: string; mime: string; version: number } };
      expect(node.name).toBe(`會議記錄.${kind}`);
      expect(node.version).toBe(1);
      const got = Buffer.from(await (await app.request(`/api/nodes/${node.id}/content`, { headers: { authorization: `Bearer ${a.token}` } })).arrayBuffer());
      if (kind === 'txt') {
        expect(got.length).toBe(0);
        expect(node.mime).toMatch(/^text\/plain/);
        continue;
      }
      const entries = unzip(got);
      expect(entries.get('[Content_Types].xml')).toContain(`/${main[kind]}`);
      expect(entries.get(main[kind]!)).toBeTruthy();
      expect(node.mime).toContain('openxmlformats');
    }
    // The extension is not doubled when given
    const r = await send('POST', `/api/nodes/${a.user.rootId}/new-file`, { name: 'Notes.TXT', kind: 'txt' }, a.token);
    expect(((await r.json()) as { node: { name: string } }).node.name).toBe('Notes.TXT');
  });

  it('never overwrites, and needs write access', async () => {
    const a = await signUp('a@example.com');
    const b = await signUp('b@example.com');
    const first = await send('POST', `/api/nodes/${a.user.rootId}/new-file`, { name: 'x', kind: 'txt' }, a.token);
    expect(first.status).toBe(201);
    const again = await send('POST', `/api/nodes/${a.user.rootId}/new-file`, { name: 'x.txt', kind: 'docx' }, a.token);
    expect(again.status).toBe(201); // x.txt.docx: a different name
    const dup = await send('POST', `/api/nodes/${a.user.rootId}/new-file`, { name: 'x.txt', kind: 'txt' }, a.token);
    expect(dup.status).toBe(409);
    expect(((await dup.json()) as { error: { code: string } }).error.code).toBe('name_conflict');
    expect((await send('POST', `/api/nodes/${a.user.rootId}/new-file`, { name: 'y', kind: 'exe' }, a.token)).status).toBe(400);
    expect((await send('POST', `/api/nodes/${a.user.rootId}/new-file`, { name: 'y', kind: 'txt' }, b.token)).status).toBe(404);
  });
});
