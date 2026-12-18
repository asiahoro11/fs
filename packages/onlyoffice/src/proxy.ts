import { request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Duplex } from 'node:stream';
import type { Context } from 'hono';

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
  'content-encoding',
]);

function stripPrefix(path: string, prefix: string): string {
  if (path === prefix || path === `${prefix}/`) return '/';
  return path.startsWith(`${prefix}/`) ? path.slice(prefix.length) : path;
}

/**
 * Forward an HTTP request for `<prefix>/*` to the local/internal OfficeEditor upstream,
 * preserving X-Forwarded-* headers so OfficeEditor builds subpath-aware session URLs.
 */
export async function proxyOfficeHttp(c: Context, targetBase: string, prefix: string): Promise<Response> {
  if (!targetBase) return c.json({ error: { code: 'office_unavailable', message: 'OfficeEditor upstream is not configured' } }, 502);
  const incomingUrl = new URL(c.req.url);
  const upstreamPath = stripPrefix(incomingUrl.pathname, prefix) + incomingUrl.search;
  const targetUrl = new URL(upstreamPath, targetBase.endsWith('/') ? targetBase : `${targetBase}/`);

  const headers = new Headers();
  c.req.raw.headers.forEach((v, k) => {
    if (!HOP_BY_HOP.has(k.toLowerCase())) headers.set(k, v);
  });
  const proto = c.req.header('x-forwarded-proto') || incomingUrl.protocol.replace(':', '');
  const host = c.req.header('x-forwarded-host') || c.req.header('host') || incomingUrl.host;
  headers.set('x-forwarded-proto', proto);
  headers.set('x-forwarded-host', host);
  headers.set('x-forwarded-prefix', prefix);

  const hasBody = c.req.method !== 'GET' && c.req.method !== 'HEAD';
  let res: Response;
  try {
    res = await fetch(targetUrl, {
      method: c.req.method,
      headers,
      body: hasBody ? c.req.raw.body : undefined,
      // @ts-expect-error Node fetch requires duplex for streamed request bodies
      duplex: hasBody ? 'half' : undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout(60_000),
    });
  } catch (e) {
    return c.json({ error: { code: 'office_unreachable', message: `OfficeEditor unreachable: ${(e as Error).message}` } }, 502);
  }

  const outHeaders = new Headers();
  res.headers.forEach((v, k) => {
    if (!HOP_BY_HOP.has(k.toLowerCase())) outHeaders.set(k, v);
  });
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: outHeaders });
}

/**
 * Tunnel WebSocket upgrade requests under `<prefix>/*` (e.g. `/_officeeditor/collab/...`)
 * to the configured OfficeEditor upstream server.
 */
export function attachOfficeProxyUpgrade(
  server: Server,
  getTargetBase: () => Promise<string | null> | string | null,
  prefix = '/_officeeditor',
): void {
  server.on('upgrade', async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const rawUrl = req.url ?? '';
    if (!rawUrl.startsWith(`${prefix}/`) && rawUrl !== prefix) return;
    let targetBase: string | null = null;
    try {
      targetBase = await getTargetBase();
    } catch {
      targetBase = null;
    }
    if (!targetBase) {
      socket.destroy();
      return;
    }
    const target = new URL(stripPrefix(rawUrl, prefix), targetBase.endsWith('/') ? targetBase : `${targetBase}/`);
    const isTls = target.protocol === 'https:';
    const requestFn = isTls ? httpsRequest : httpRequest;

    const fwdHeaders: Record<string, string | string[] | undefined> = { ...req.headers };
    fwdHeaders.host = target.host;
    fwdHeaders['x-forwarded-prefix'] = prefix;

    const proxyReq = requestFn(target, {
      method: 'GET',
      headers: fwdHeaders,
    });
    proxyReq.on('upgrade', (proxyRes, proxySocket, proxyHead) => {
      const lines = [`HTTP/1.1 ${proxyRes.statusCode ?? 101} ${proxyRes.statusMessage ?? 'Switching Protocols'}`];
      for (const [k, v] of Object.entries(proxyRes.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) for (const item of v) lines.push(`${k}: ${item}`);
        else lines.push(`${k}: ${v}`);
      }
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head.length > 0) proxySocket.write(head);
      if (proxyHead.length > 0) socket.write(proxyHead);
      proxySocket.pipe(socket);
      socket.pipe(proxySocket);
      const cleanup = () => {
        proxySocket.destroy();
        socket.destroy();
      };
      proxySocket.on('error', cleanup);
      socket.on('error', cleanup);
    });
    proxyReq.on('response', (res) => {
      socket.write(`HTTP/1.1 ${res.statusCode ?? 502} ${res.statusMessage ?? 'Bad Gateway'}\r\n\r\n`);
      res.pipe(socket);
    });
    proxyReq.on('error', () => socket.destroy());
    proxyReq.end();
  });
}
