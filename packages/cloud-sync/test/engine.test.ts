import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { auth, createApp, files, type Ctx, type User } from '@fs/core';
import { testContext } from '../../core/test/testdb';
import { createPair, syncPair, type CloudProvider, type RemoteItem, type SyncPair } from '../src';

/** An in-memory cloud drive. `rev` is an MD5 of the content, like Drive's md5Checksum. */
class FakeCloud implements CloudProvider {
  items = new Map<string, RemoteItem & { parent: string; data?: Buffer; trashed?: boolean }>();
  constructor(readonly root = 'root') {}
  put(parent: string, name: string, text: string): string {
    const id = randomUUID();
    const data = Buffer.from(text);
    this.items.set(id, { id, name, type: 'file', rev: createHash('md5').update(data).digest('hex'), parent, data });
    return id;
  }
  edit(id: string, text: string) {
    const it = this.items.get(id)!;
    it.data = Buffer.from(text);
    it.rev = createHash('md5').update(it.data).digest('hex');
  }
  text(parent: string, name: string): string | undefined {
    return [...this.items.values()].find((i) => i.parent === parent && i.name === name && !i.trashed)?.data?.toString();
  }
  async list(folderId: string) {
    return [...this.items.values()].filter((i) => i.parent === folderId && !i.trashed).map(({ id, name, type, rev }) => ({ id, name, type, rev }));
  }
  async download(id: string) {
    return Readable.from([this.items.get(id)!.data!]);
  }
  async upload(parentId: string, name: string, body: Readable, _mime: string, existingId?: string) {
    const chunks: Buffer[] = [];
    for await (const c of body) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString();
    if (existingId) {
      this.edit(existingId, text);
      const { id, name: n, type, rev } = this.items.get(existingId)!;
      return { id, name: n, type, rev };
    }
    const id = this.put(parentId, name, text);
    const { type, rev } = this.items.get(id)!;
    return { id, name, type, rev };
  }
  async mkdir(parentId: string, name: string) {
    const id = randomUUID();
    this.items.set(id, { id, name, type: 'folder', rev: null, parent: parentId });
    return { id, name, type: 'folder' as const, rev: null };
  }
  async trash(id: string) {
    this.items.get(id)!.trashed = true;
  }
}

let dir: string;
let ctx: Ctx;
let user: User;
let pair: SyncPair;
let cloud: FakeCloud;
let rootId: string;

const readLocal = async (name: string, parent = rootId) => {
  const kids = (await files.listChildren(ctx, user, parent)).children;
  const n = kids.find((k) => k.name === name);
  if (!n) return undefined;
  const chunks: Buffer[] = [];
  for await (const c of (await files.openDownload(ctx, user, n.id)).open()) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString();
};
const putLocal = (name: string, text: string, parent = rootId) => files.uploadFile(ctx, user, parent, name, Readable.from([Buffer.from(text)]));
const names = async (parent = rootId) => (await files.listChildren(ctx, user, parent)).children.map((c) => c.name).sort();
const run = () => syncPair(ctx, user, pair, cloud, new Date('2026-12-07'));

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'fs-sync-'));
  ctx = await testContext({ dataDir: dir });
  const app = createApp(ctx);
  await app.request('/api/auth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 's@example.com', name: 's', password: 'password123' }) });
  const login = await (await app.request('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 's@example.com', password: 'password123' }) })).json();
  user = (await auth.authenticate(ctx, login.token))!;
  rootId = (await files.createFolder(ctx, user, user.rootId, 'Sync')).id;
  cloud = new FakeCloud();
  pair = await createPair(ctx, user, { provider: 'fake', localNodeId: rootId, remoteRoot: cloud.root });
});
afterEach(async () => {
  await ctx.db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('two-way sync', () => {
  it('merges both sides on the first run, including sub-folders', async () => {
    await putLocal('local.txt', 'L');
    cloud.put('root', 'remote.txt', 'R');
    const sub = await cloud.mkdir('root', 'docs');
    cloud.put(sub.id, 'deep.txt', 'D');
    const r = await run();
    expect(r.errors).toEqual([]);
    expect(await names()).toEqual(['docs', 'local.txt', 'remote.txt']);
    expect(cloud.text('root', 'local.txt')).toBe('L');
    const docs = (await files.listChildren(ctx, user, rootId)).children.find((c) => c.name === 'docs')!;
    expect(await readLocal('deep.txt', docs.id)).toBe('D');
    expect((await run()).uploaded + (await run()).downloaded).toBe(0); // steady state
  });

  it('copies an edit in either direction', async () => {
    await putLocal('a.txt', 'v1');
    const rid = cloud.put('root', 'b.txt', 'w1');
    await run();
    await putLocal('a.txt', 'v2');
    cloud.edit(rid, 'w2');
    await run();
    expect(cloud.text('root', 'a.txt')).toBe('v2');
    expect(await readLocal('b.txt')).toBe('w2');
  });

  it('keeps both versions when both sides changed', async () => {
    await putLocal('a.txt', 'v1');
    await run();
    const rid = [...cloud.items.values()].find((i) => i.name === 'a.txt')!.id;
    await putLocal('a.txt', 'local edit');
    cloud.edit(rid, 'remote edit');
    const r = await run();
    expect(r.conflicts).toBe(1);
    expect(await readLocal('a.txt')).toBe('local edit');
    expect(cloud.text('root', 'a.txt')).toBe('local edit');
    expect(await readLocal('a (sync conflict 2026-12-07).txt')).toBe('remote edit');
    await run();
    expect(cloud.text('root', 'a (sync conflict 2026-12-07).txt')).toBe('remote edit'); // the copy reaches the cloud too
  });

  it('propagates deletions, but a changed file survives the other side deleting it', async () => {
    await putLocal('gone.txt', '1');
    await putLocal('kept.txt', '1');
    await run();
    const ids = new Map([...cloud.items.values()].map((i) => [i.name, i.id]));
    // gone.txt deleted locally (remote untouched) -> trashed remotely
    const gone = (await files.listChildren(ctx, user, rootId)).children.find((c) => c.name === 'gone.txt')!;
    await files.trashNode(ctx, user, gone.id);
    // kept.txt deleted remotely while edited locally -> uploaded again
    cloud.items.get(ids.get('kept.txt')!)!.trashed = true;
    await putLocal('kept.txt', '2');
    const r = await run();
    expect(r.trashedRemote).toBe(1);
    expect(cloud.text('root', 'gone.txt')).toBeUndefined();
    expect(cloud.text('root', 'kept.txt')).toBe('2');
  });

  it('holds back mass deletions caused by an empty remote listing', async () => {
    for (let i = 0; i < 14; i++) await putLocal(`f${i}.txt`, String(i));
    await run();
    for (const it of cloud.items.values()) it.trashed = true; // the provider suddenly "loses" everything
    const r = await run();
    expect(r.deletionsHeld).toBe(true);
    expect((await names()).length).toBe(14);
  });
});
