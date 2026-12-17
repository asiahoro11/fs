import type { Ctx } from './context';
import { one, run } from './db';
import { AppError } from './errors';
import { recordAudit } from './admin';
import type { User } from './types';

/** Logo and system name an administrator set in the web UI. Public on purpose: the login page shows it before anyone signs in. */
export type LogoVariant = 'light' | 'dark';

interface Logo {
  mime: string;
  /** base64 */
  data: string;
}
interface Stored {
  name?: string;
  footer?: string;
  light?: Logo;
  dark?: Logo;
  /** Bumped on every change, so browsers refetch the image. */
  rev: number;
}

export interface BrandingDto {
  name: string | null;
  footer: string | null;
  light: boolean;
  dark: boolean;
  rev: number;
}

export const MAX_LOGO_BYTES = 512 * 1024;
export const MAX_NAME_LENGTH = 40;
export const MAX_FOOTER_LENGTH = 120;
const KEY = 'branding';
const MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml']);

function requireAdmin(actor: User): void {
  if (!actor.isAdmin) throw new AppError(403, 'forbidden', 'Admin only');
}

async function load(ctx: Ctx): Promise<Stored> {
  const row = await one<{ value: string }>(ctx.db, 'SELECT value FROM settings WHERE key = ?', KEY);
  if (!row) return { rev: 0 };
  try {
    return JSON.parse(row.value) as Stored;
  } catch {
    return { rev: 0 };
  }
}

async function save(ctx: Ctx, s: Stored): Promise<void> {
  // Kept even when empty: the revision must never start over, or a browser could keep showing an old logo.
  await run(
    ctx.db,
    'INSERT INTO settings(key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    KEY,
    JSON.stringify(s),
    Date.now(),
  );
}

const dto = (s: Stored): BrandingDto => ({ name: s.name ?? null, footer: s.footer ?? null, light: !!s.light, dark: !!s.dark, rev: s.rev });

export async function getBranding(ctx: Ctx): Promise<BrandingDto> {
  return dto(await load(ctx));
}

export async function getLogo(ctx: Ctx, variant: LogoVariant): Promise<{ mime: string; bytes: Buffer } | null> {
  const s = await load(ctx);
  // The dark picture falls back to the light one, so a single upload covers both.
  const logo = s[variant] ?? (variant === 'dark' ? s.light : undefined);
  return logo ? { mime: logo.mime, bytes: Buffer.from(logo.data, 'base64') } : null;
}

/** Check that the bytes really are the image type claimed, so a renamed file cannot slip in. */
function sniff(mime: string, b: Buffer): boolean {
  switch (mime) {
    case 'image/png':
      return b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    case 'image/jpeg':
      return b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
    case 'image/webp':
      return b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP';
    case 'image/svg+xml': {
      const text = b.toString('utf8');
      // Shown only through <img> (scripts never run there) and served sandboxed; still refuse the obvious active content.
      return /<svg[\s>]/i.test(text) && !/<script|<foreignObject|\son[a-z]+\s*=|javascript:/i.test(text);
    }
    default:
      return false;
  }
}

export async function setLogo(ctx: Ctx, actor: User, variant: LogoVariant, mimeType: string, bytes: Buffer): Promise<BrandingDto> {
  requireAdmin(actor);
  const mime = mimeType.split(';')[0]!.trim().toLowerCase();
  if (!MIMES.has(mime)) throw new AppError(400, 'invalid_logo', 'Use a PNG, JPEG, WebP or SVG image');
  if (bytes.length === 0 || bytes.length > MAX_LOGO_BYTES) throw new AppError(413, 'logo_too_large', 'The logo must be at most 512 KB');
  if (!sniff(mime, bytes)) throw new AppError(400, 'invalid_logo', 'The file is not a valid image of that type');
  const s = await load(ctx);
  s[variant] = { mime, data: bytes.toString('base64') };
  s.rev += 1;
  await save(ctx, s);
  await recordAudit(ctx, actor, 'branding.logo_set', null, { variant, mime, size: bytes.length });
  return dto(s);
}

export async function removeLogo(ctx: Ctx, actor: User, variant: LogoVariant): Promise<BrandingDto> {
  requireAdmin(actor);
  const s = await load(ctx);
  delete s[variant];
  s.rev += 1;
  await save(ctx, s);
  await recordAudit(ctx, actor, 'branding.logo_remove', null, { variant });
  return dto(s);
}

/** Empty or `null` goes back to the built-in name, and no footer. */
export async function setBranding(ctx: Ctx, actor: User, input: { name: string | null; footer: string | null }): Promise<BrandingDto> {
  requireAdmin(actor);
  const name = (input.name ?? '').trim();
  const footer = (input.footer ?? '').trim();
  if (name.length > MAX_NAME_LENGTH) throw new AppError(400, 'invalid_name', `The name can have at most ${MAX_NAME_LENGTH} characters`);
  if (footer.length > MAX_FOOTER_LENGTH) throw new AppError(400, 'invalid_footer', `The footer can have at most ${MAX_FOOTER_LENGTH} characters`);
  const s = await load(ctx);
  if (name) s.name = name;
  else delete s.name;
  if (footer) s.footer = footer;
  else delete s.footer;
  s.rev += 1;
  await save(ctx, s);
  await recordAudit(ctx, actor, 'branding.text_set', null, { name: name || null, footer: footer || null });
  return dto(s);
}
