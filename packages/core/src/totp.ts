import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Ctx } from './context';

// ---------------------------------------------------------------- RFC 4648 base32 (what authenticator apps expect)
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string): Buffer {
  const clean = s.toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const i = ALPHABET.indexOf(ch);
    if (i < 0) throw new Error('invalid base32');
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

// ---------------------------------------------------------------- RFC 6238 TOTP (SHA-1, 6 digits, 30 s: the universal default)
export const TOTP_PERIOD_S = 30;

export function newSecret(): string {
  return base32Encode(randomBytes(20));
}

export function hotp(secret: Buffer, counter: number, digits = 6): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac('sha1', secret).update(msg).digest();
  const o = h[h.length - 1]! & 15;
  const bin = ((h[o]! & 0x7f) << 24) | (h[o + 1]! << 16) | (h[o + 2]! << 8) | h[o + 3]!;
  return String(bin % 10 ** digits).padStart(digits, '0');
}

export const stepAt = (timeMs: number) => Math.floor(timeMs / 1000 / TOTP_PERIOD_S);

/**
 * The time step `code` is valid for (current step +/- `window`), or null. The caller must also refuse a step that is not
 * newer than the last one accepted, so a code (e.g. one watched over a shoulder) cannot be used twice.
 */
export function verifyTotp(secretB32: string, code: string, timeMs = Date.now(), window = 1): number | null {
  const given = code.replace(/\s/g, '');
  if (!/^\d{6}$/.test(given)) return null;
  const secret = base32Decode(secretB32);
  const now = stepAt(timeMs);
  let found: number | null = null;
  // Check every step (no early exit) so timing does not reveal which one matched.
  for (let s = now - window; s <= now + window; s++) {
    const want = Buffer.from(hotp(secret, s));
    if (timingSafeEqual(want, Buffer.from(given)) && found === null) found = s;
  }
  return found;
}

export function otpauthUri(email: string, secretB32: string, issuer: string): string {
  const label = encodeURIComponent(`${issuer}:${email}`);
  return `otpauth://totp/${label}?secret=${secretB32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=${TOTP_PERIOD_S}`;
}

// ---------------------------------------------------------------- at-rest encryption of the secret (AES-256-GCM)
const keys = new WeakMap<Ctx, Buffer>();

/**
 * The key that protects TOTP secrets in the database: FS_TOTP_KEY (64 hex chars) if set, else a random key created once in
 * <data dir>/totp.key (mode 600). Back it up WITH the database: without it, enrolled people cannot pass the second step
 * (an administrator can reset them; recovery codes are unaffected).
 */
export function totpKey(ctx: Ctx): Buffer {
  const cached = keys.get(ctx);
  if (cached) return cached;
  let key: Buffer;
  const fromEnv = ctx.config.totpKey;
  if (fromEnv) {
    if (!/^[0-9a-fA-F]{64}$/.test(fromEnv)) throw new Error('FS_TOTP_KEY must be 64 hex characters (try: openssl rand -hex 32)');
    key = Buffer.from(fromEnv, 'hex');
  } else {
    const file = join(ctx.config.dataDir, 'totp.key');
    if (existsSync(file)) key = Buffer.from(readFileSync(file, 'utf8').trim(), 'hex');
    else {
      key = randomBytes(32);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, key.toString('hex') + '\n', { mode: 0o600 });
    }
    if (key.length !== 32) throw new Error(`${file} is not a 32-byte hex key`);
  }
  keys.set(ctx, key);
  return key;
}

export function encryptSecret(ctx: Ctx, secretB32: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', totpKey(ctx), iv);
  const enc = Buffer.concat([c.update(secretB32, 'utf8'), c.final()]);
  return `v1.${iv.toString('base64')}.${enc.toString('base64')}.${c.getAuthTag().toString('base64')}`;
}

export function decryptSecret(ctx: Ctx, stored: string): string {
  const [v, iv, enc, tag] = stored.split('.');
  if (v !== 'v1' || !iv || !enc || !tag) throw new Error('unknown secret format');
  const d = createDecipheriv('aes-256-gcm', totpKey(ctx), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(enc, 'base64')), d.final()]).toString('utf8');
}
