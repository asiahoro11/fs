import { createHash, randomUUID } from 'node:crypto';

export interface GItem { id: string; name: string; parent: string; folder?: true; data?: Buffer; deleted?: boolean; extra?: Record<string, unknown> }
export const qx = (b: Buffer | string) => `qx-${createHash('md5').update(b).digest('hex')}`;

/** Just enough of Microsoft Graph's OneDrive API (and the token endpoint) to exercise the provider. */
export function fakeGraph(opts: { throttleFirst?: boolean } = {}) {
  const items = new Map<string, GItem>();
  const log: string[] = [];
  const sessions = new Map<string, { parent: string; name: string; existing?: string; got: Buffer[]; size?: number }>();
  let refreshes = 0;
  let validRefresh = 'r1';
  let throttled = false;
  const json = (o: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', ...headers } });
  const view = (i: GItem) => ({
    id: i.id,
    name: i.name,
    cTag: `c-${i.data ? qx(i.data) : i.id}`,
    ...(i.folder ? { folder: {} } : { file: { hashes: i.data ? { quickXorHash: qx(i.data) } : {} } }),
    ...(i.deleted ? { deleted: {} } : {}),
    ...(i.extra ?? {}),
  });
  const find = (parent: string, name: string) => [...items.values()].find((i) => i.parent === parent && i.name === name && !i.deleted);
  const put = (parent: string, name: string, data: Buffer, existing?: string): GItem => {
    const cur = existing ? items.get(existing) : find(parent, name);
    if (cur) {
      cur.data = data;
      return cur;
    }
    const it: GItem = { id: randomUUID(), name, parent, data };
    items.set(it.id, it);
    return it;
  };

  const fetchFn = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    const path = decodeURIComponent(url.pathname);
    log.push(`${method} ${url.hostname}${path}`);
    const headers = (init.headers ?? {}) as Record<string, string>;

    if (url.hostname === 'login.microsoftonline.com') {
      const p = new URLSearchParams(String(init.body));
      if (p.get('grant_type') === 'authorization_code') {
        return p.get('code') === 'good' ? json({ access_token: 'a0', refresh_token: 'r1', expires_in: 3600 }) : json({ error: 'invalid_grant', error_description: 'AADSTS70000: bad code\r\nTrace ID: x' }, 400);
      }
      if (p.get('refresh_token') !== validRefresh) return json({ error: 'invalid_grant' }, 400);
      refreshes++;
      validRefresh = `r${refreshes + 1}`; // Microsoft rolls the refresh token
      return json({ access_token: `tok${refreshes}`, refresh_token: validRefresh, expires_in: 3600 });
    }
    if (url.hostname === 'upload.example.com') {
      if (headers.authorization) return json({ error: 'must not send auth to the session URL' }, 400);
      const s = sessions.get(url.pathname)!;
      const m = /bytes (\d+)-(\d+)\/(\d+)/.exec(headers['content-range'] ?? '')!;
      s.got.push(Buffer.from(init.body as Uint8Array));
      s.size = Number(m[3]);
      if (Number(m[2]) + 1 < s.size) return json({ nextExpectedRanges: [`${Number(m[2]) + 1}-`] }, 202);
      return json(view(put(s.parent, s.name, Buffer.concat(s.got), s.existing)), 201);
    }
    if (!headers.authorization || headers.authorization === 'Bearer a0') return json({ error: { code: 'InvalidAuthenticationToken' } }, 401);
    if (opts.throttleFirst && !throttled) {
      throttled = true;
      return json({ error: 'throttled' }, 429, { 'retry-after': '0' });
    }
    const rel = path.replace('/v1.0/me/drive', '');

    let m = /^\/items\/([^/:]+)\/children$/.exec(rel);
    if (m && method === 'GET') {
      const all = [...items.values()].filter((i) => i.parent === m![1] && !i.deleted);
      const at = Number(url.searchParams.get('skip') ?? 0);
      const next = at + 2 < all.length ? `https://graph.microsoft.com/v1.0/me/drive/items/${m[1]}/children?skip=${at + 2}` : undefined;
      return json({ value: all.slice(at, at + 2).map(view), ...(next ? { '@odata.nextLink': next } : {}) });
    }
    if (m && method === 'POST') {
      const b = JSON.parse(String(init.body));
      if (find(m[1]!, b.name)) return json({ error: 'nameAlreadyExists' }, 409);
      const it: GItem = { id: randomUUID(), name: b.name, parent: m[1]!, folder: true };
      items.set(it.id, it);
      return json(view(it), 201);
    }
    m = /^\/root:\/(.+)$/.exec(rel);
    if (m && method === 'GET') {
      let cur = 'root';
      for (const part of m[1]!.split('/')) {
        const n = find(cur, part);
        if (!n) return json({ error: 'itemNotFound' }, 404);
        cur = n.id;
      }
      return json(view(items.get(cur)!));
    }
    m = /^\/items\/([^/:]+):\/(.+):\/content$/.exec(rel);
    if (m && method === 'PUT') return json(view(put(m[1]!, m[2]!, Buffer.from(init.body as Uint8Array))), 201);
    m = /^\/items\/([^/:]+):\/(.+):\/createUploadSession$/.exec(rel);
    if (m && method === 'POST') {
      const id = randomUUID();
      sessions.set(`/${id}`, { parent: m[1]!, name: m[2]!, got: [] });
      return json({ uploadUrl: `https://upload.example.com/${id}` });
    }
    m = /^\/items\/([^/:]+)\/createUploadSession$/.exec(rel);
    if (m && method === 'POST') {
      const id = randomUUID();
      const cur = items.get(m[1]!)!;
      sessions.set(`/${id}`, { parent: cur.parent, name: cur.name, existing: cur.id, got: [] });
      return json({ uploadUrl: `https://upload.example.com/${id}` });
    }
    m = /^\/items\/([^/:]+)\/content$/.exec(rel);
    if (m && method === 'PUT') {
      const it = items.get(m[1]!)!;
      it.data = Buffer.from(init.body as Uint8Array);
      return json(view(it));
    }
    if (m && method === 'GET') return new Response(new Uint8Array(items.get(m[1]!)!.data!), { status: 200 });
    m = /^\/items\/([^/:]+)$/.exec(rel);
    if (m && method === 'GET') return items.has(m[1]!) ? json(view(items.get(m[1]!)!)) : json({ error: 'itemNotFound' }, 404);
    if (m && method === 'DELETE') {
      items.get(m[1]!)!.deleted = true;
      return new Response(null, { status: 204 });
    }
    return json({ error: 'not found', rel, method }, 404);
  }) as typeof fetch;
  return { items, log, fetchFn, put, refreshCount: () => refreshes };
}
