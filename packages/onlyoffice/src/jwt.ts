import { createHmac, timingSafeEqual } from 'node:crypto';

const b64u = (v: string | Buffer) => Buffer.from(v).toString('base64url');

/** HS256 JWT, which is what OnlyOffice Docs uses. Small and dependency-free on purpose. */
export function signJwt(payload: Record<string, unknown>, secret: string): string {
  const head = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64u(JSON.stringify(payload));
  const sig = createHmac('sha256', secret).update(`${head}.${body}`).digest();
  return `${head}.${body}.${b64u(sig)}`;
}

/**
 * Verify an HS256 JWT and return its claims, or null. Only HS256 is accepted (never `none`, never
 * an algorithm the token itself picks), the signature is compared in constant time, and `exp`/`nbf`
 * are honoured when present.
 */
export function verifyJwt(token: string, secret: string, now = Date.now()): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [head, body, sig] = parts as [string, string, string];
  try {
    const header = JSON.parse(Buffer.from(head, 'base64url').toString('utf8'));
    if (header?.alg !== 'HS256') return null;
    const expected = createHmac('sha256', secret).update(`${head}.${body}`).digest();
    const given = Buffer.from(sig, 'base64url');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!claims || typeof claims !== 'object' || Array.isArray(claims)) return null;
    if (typeof claims.exp === 'number' && claims.exp * 1000 <= now) return null;
    if (typeof claims.nbf === 'number' && claims.nbf * 1000 > now) return null;
    return claims as Record<string, unknown>;
  } catch {
    return null;
  }
}
