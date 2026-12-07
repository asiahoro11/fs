import { createHash, randomUUID } from 'node:crypto';

const md5 = (b: Buffer | string) => createHash('md5').update(b).digest('hex');

export interface F { id: string; name: string; mimeType: string; parents: string[]; data?: Buffer; trashed?: boolean }

/** Just enough of the Drive v3 API to exercise the provider. */
export function fakeDrive(opts: { failFirstWith?: number } = {}) {
  const files = new Map<string, F>();
  const log: string[] = [];
  const pieces: Buffer[] = [];
  let tokens = 0;
  let injected = false;
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
  const view = (f: F) => ({ id: f.id, name: f.name, mimeType: f.mimeType, ...(f.data ? { md5Checksum: md5(f.data) } : {}) });
  const fetchFn = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    log.push(`${method} ${url.pathname}`);
    if (url.hostname === 'oauth2.googleapis.com') {
      const p = new URLSearchParams(String(init.body));
      if (p.get('grant_type') === 'authorization_code') return json(p.get('code') === 'good' ? { access_token: 'a0', refresh_token: 'r0', expires_in: 3600 } : { error: 'invalid_grant', error_description: 'bad code' }, p.get('code') === 'good' ? 200 : 400);
      if (p.get('refresh_token') !== 'r0') return json({ error: 'invalid_grant' }, 400);
      return json({ access_token: `a${++tokens}`, expires_in: 3600 });
    }
    const auth = (init.headers as Record<string, string>).authorization;
    if (!auth || auth === 'Bearer a0') return json({ error: 'unauthorized' }, 401);
    if (opts.failFirstWith && !injected) {
      injected = true;
      return json({ error: 'busy' }, opts.failFirstWith);
    }
    if (url.pathname === '/drive/v3/files' && method === 'GET') {
      const m = /'([^']+)' in parents/.exec(url.searchParams.get('q') ?? '')!;
      const all = [...files.values()].filter((f) => f.parents.includes(m[1]!) && !f.trashed);
      const page = Number(url.searchParams.get('pageToken') ?? 0);
      const size = 2;
      return json({ files: all.slice(page, page + size).map(view), nextPageToken: page + size < all.length ? String(page + size) : undefined });
    }
    if (url.pathname === '/drive/v3/files' && method === 'POST') {
      const b = JSON.parse(String(init.body));
      const f: F = { id: randomUUID(), name: b.name, mimeType: b.mimeType, parents: b.parents };
      files.set(f.id, f);
      return json(view(f));
    }
    const media = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
    if (media && method === 'GET') return new Response(new Uint8Array(files.get(media[1]!)!.data!), { status: 200 });
    if (media && method === 'PATCH') {
      Object.assign(files.get(media[1]!)!, JSON.parse(String(init.body)));
      return json({});
    }
    if (url.pathname.startsWith('/upload/drive/v3/files')) {
      const existing = /files\/([^/]+)$/.exec(url.pathname)?.[1];
      let meta: { name: string; parents?: string[] };
      let data: Buffer;
      if (url.searchParams.get('uploadType') === 'multipart') {
        const boundary = /boundary=(.+)$/.exec((init.headers as Record<string, string>)['content-type'] ?? '')![1]!;
        const parts = Buffer.from(init.body as Uint8Array).toString('latin1').split(`--${boundary}`);
        meta = JSON.parse(parts[1]!.split('\r\n\r\n')[1]!.trim());
        data = Buffer.from(parts[2]!.split('\r\n\r\n')[1]!.replace(/\r\n$/, ''), 'latin1');
      } else if (url.pathname.includes('upload') && !url.searchParams.has('upload_id')) {
        return new Response(null, { status: 200, headers: { location: `https://www.googleapis.com/upload/drive/v3/files/session?upload_id=1&meta=${encodeURIComponent(String(init.body))}&e=${existing ?? ''}` } });
      } else {
        meta = JSON.parse(url.searchParams.get('meta')!);
        data = Buffer.from(init.body as Uint8Array);
        // Piece by piece: Drive answers 308 until the last piece, then returns the file.
        const range = /bytes (\d+)-(\d+)\/(\d+)/.exec((init.headers as Record<string, string>)['content-range'] ?? '');
        if (range) {
          pieces.push(data);
          if (Number(range[2]) + 1 < Number(range[3])) return new Response(null, { status: 308 });
          data = Buffer.concat(pieces.splice(0));
        }
        const e = url.searchParams.get('e');
        if (e) {
          Object.assign(files.get(e)!, { name: meta.name, data });
          return json(view(files.get(e)!));
        }
      }
      if (existing && existing !== 'session') {
        Object.assign(files.get(existing)!, { name: meta.name, data });
        return json(view(files.get(existing)!));
      }
      const f: F = { id: randomUUID(), name: meta.name, mimeType: 'text/plain', parents: meta.parents!, data };
      files.set(f.id, f);
      return json(view(f));
    }
    return json({ error: 'not found' }, 404);
  }) as typeof fetch;
  return { files, log, fetchFn, chunkCalls: () => log.filter((l) => l.startsWith('PUT')).length };
}

