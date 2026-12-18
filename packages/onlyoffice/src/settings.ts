import { readFileSync } from 'node:fs';
import { AppError, admin, one, run, totp, type Ctx, type User } from '@fs/core';
import type { OfficeConfig, OfficeEngine } from './config';

export type OfficeEditorMode = 'proxy' | 'external';

export const OFFICEEDITOR_PROXY_PATH = '/_officeeditor';

const KEY = 'office';

export interface ResolvedEngineTarget {
  url: string;
  internalUrl: string;
  fsUrl: string;
  jwtSecret: string;
  jwtHeader: string;
  configured: boolean;
}

export interface ResolvedOfficeConfig {
  engine: OfficeEngine;
  source: 'ui' | 'env';
  hasSaved: boolean;
  onlyoffice: ResolvedEngineTarget;
  officeeditor: ResolvedEngineTarget & {
    mode: OfficeEditorMode;
    rawUrl: string;
    hasCustomSecret: boolean;
  };
  onlyofficeHasCustomSecret: boolean;
}

export interface OfficeAdminDto {
  engine: OfficeEngine;
  source: 'ui' | 'env';
  hasSaved: boolean;
  onlyoffice: {
    configured: boolean;
    url: string;
    internalUrl: string;
    fsUrl: string;
    hasCustomSecret: boolean;
  };
  officeeditor: {
    configured: boolean;
    mode: OfficeEditorMode;
    url: string;
    effectiveUrl: string;
    internalUrl: string;
    fsUrl: string;
    hasCustomSecret: boolean;
    proxyPath: string;
  };
}

export interface OfficeAdminInput {
  engine: OfficeEngine;
  onlyofficeUrl?: string;
  onlyofficeInternalUrl?: string;
  onlyofficeFsUrl?: string;
  onlyofficeJwtSecret?: string;
  officeeditorMode?: OfficeEditorMode;
  officeeditorUrl?: string;
  officeeditorInternalUrl?: string;
  officeeditorFsUrl?: string;
  officeeditorJwtSecret?: string;
}

interface StoredOfficeSettings {
  engine?: OfficeEngine;
  onlyofficeUrl?: string;
  onlyofficeInternalUrl?: string;
  onlyofficeFsUrl?: string;
  onlyofficeJwtSecretEnc?: string;
  officeeditorMode?: OfficeEditorMode;
  officeeditorUrl?: string;
  officeeditorInternalUrl?: string;
  officeeditorFsUrl?: string;
  officeeditorJwtSecretEnc?: string;
}

function requireAdmin(actor: User): void {
  if (!actor.isAdmin) throw new AppError(403, 'forbidden', 'Admin only');
}

const noCtl = (s: string) => !/[\u0000-\u001f\u007f]/.test(s);

function cleanUrl(raw: string | undefined, field: string, { allowHttp }: { allowHttp: boolean }): string {
  const s = (raw ?? '').trim().replace(/\/+$/, '');
  if (!s) return '';
  if (!noCtl(s) || s.length > 500) throw new AppError(400, 'invalid_office_settings', `Invalid ${field}`);
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new AppError(400, 'invalid_office_settings', `Invalid ${field}`);
  }
  if (u.username || u.password) throw new AppError(400, 'invalid_office_settings', `Credentials are not allowed in ${field}`);
  if (u.protocol === 'https:') return u.origin + (u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, ''));
  if (u.protocol === 'http:' && (allowHttp || isLoopbackHost(u.hostname))) {
    return u.origin + (u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, ''));
  }
  throw new AppError(400, 'invalid_office_settings', `${field} must use https:// (or loopback http://)`);
}

export function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
}

function readSecretEnv(env: Record<string, string | undefined>, valKey: string, fileKey: string): string {
  const direct = env[valKey]?.trim();
  if (direct) return direct;
  const path = env[fileKey]?.trim();
  if (!path) return '';
  try {
    return readFileSync(path, 'utf8').trim();
  } catch {
    return '';
  }
}

async function loadStored(ctx: Ctx): Promise<StoredOfficeSettings | null> {
  const row = await one<{ value: string }>(ctx.db, 'SELECT value FROM settings WHERE key = ?', KEY);
  if (!row) return null;
  try {
    return JSON.parse(row.value) as StoredOfficeSettings;
  } catch {
    return null;
  }
}

function decryptOpt(ctx: Ctx, enc: string | undefined): string {
  if (!enc) return '';
  try {
    return totp.decryptSecret(ctx, enc);
  } catch {
    return '';
  }
}

export async function resolveOfficeConfig(
  ctx: Ctx,
  cfg: OfficeConfig,
  env: Record<string, string | undefined> = process.env,
  publicOriginHint?: string,
): Promise<ResolvedOfficeConfig> {
  const stored = await loadStored(ctx);
  const publicBase = (env.FS_PUBLIC_URL || publicOriginHint || cfg.fsUrl || '').trim().replace(/\/+$/, '');
  const proxyOrigin = (publicOriginHint || env.FS_PUBLIC_URL || cfg.fsUrl || '').trim().replace(/\/+$/, '');

  // OnlyOffice defaults from cfg + overrides from UI
  const ooUrl = stored?.onlyofficeUrl !== undefined ? stored.onlyofficeUrl : cfg.url;
  const ooInternal = stored?.onlyofficeInternalUrl || (ooUrl && ooUrl !== cfg.url ? ooUrl : cfg.internalUrl);
  const ooFs = stored?.onlyofficeFsUrl || cfg.fsUrl;
  const ooStoredSecret = decryptOpt(ctx, stored?.onlyofficeJwtSecretEnc);
  const ooSecret = ooStoredSecret || cfg.jwtSecret;

  // OfficeEditor defaults from cfg / env + overrides from UI
  const envOeUrl = (cfg.officeEditorUrl ?? env.FS_OFFICEEDITOR_URL ?? '').trim().replace(/\/+$/, '');
  const envOeInternal = (cfg.officeEditorInternalUrl ?? env.FS_OFFICEEDITOR_INTERNAL_URL ?? envOeUrl).trim().replace(/\/+$/, '');
  const envOeFs = (cfg.officeEditorFsUrl ?? env.FS_OFFICEEDITOR_FS_URL ?? '').trim().replace(/\/+$/, '');
  const envOeSecret = (cfg.officeEditorJwtSecret ?? readSecretEnv(env, 'FS_OFFICEEDITOR_JWT_SECRET', 'FS_OFFICEEDITOR_JWT_SECRET_FILE')).trim();
  const oeStoredSecret = decryptOpt(ctx, stored?.officeeditorJwtSecretEnc);

  const oeMode: OfficeEditorMode = stored?.officeeditorMode ?? (envOeUrl && !envOeUrl.endsWith(OFFICEEDITOR_PROXY_PATH) ? 'external' : 'proxy');
  const oeInternal = stored?.officeeditorInternalUrl || envOeInternal || (oeMode === 'proxy' ? 'http://127.0.0.1:8080' : '');
  const oeRawUrl = stored?.officeeditorUrl ?? envOeUrl;
  const oeEffectiveUrl =
    oeMode === 'external'
      ? (oeRawUrl || oeInternal)
      : (proxyOrigin ? `${proxyOrigin}${OFFICEEDITOR_PROXY_PATH}` : OFFICEEDITOR_PROXY_PATH);

  let oeFs = stored?.officeeditorFsUrl || envOeFs;
  if (!oeFs) {
    let internalIsLoopback = false;
    try {
      if (oeInternal) internalIsLoopback = isLoopbackHost(new URL(oeInternal).hostname);
    } catch {
      internalIsLoopback = false;
    }
    oeFs = internalIsLoopback ? `http://127.0.0.1:${env.PORT ?? '3000'}` : (publicBase || cfg.fsUrl);
  }
  const oeSecret = oeStoredSecret || envOeSecret || ooSecret;

  const envEngine: OfficeEngine = cfg.engine
    ?? (env.FS_OFFICE_ENGINE === 'officeeditor' ? 'officeeditor' : undefined)
    ?? (!ooUrl && (envOeUrl || envOeInternal) ? 'officeeditor' : 'onlyoffice');
  const engine: OfficeEngine = stored?.engine ?? envEngine;

  return {
    engine,
    source: stored ? 'ui' : 'env',
    hasSaved: !!stored,
    onlyofficeHasCustomSecret: !!ooStoredSecret,
    onlyoffice: {
      url: ooUrl,
      internalUrl: ooInternal || ooUrl,
      fsUrl: ooFs,
      jwtSecret: ooSecret,
      jwtHeader: cfg.jwtHeader,
      configured: !!ooUrl,
    },
    officeeditor: {
      mode: oeMode,
      rawUrl: oeRawUrl,
      url: oeEffectiveUrl,
      internalUrl: oeInternal,
      fsUrl: oeFs,
      jwtSecret: oeSecret,
      jwtHeader: cfg.jwtHeader,
      configured: oeMode === 'proxy' ? !!oeInternal : !!oeEffectiveUrl,
      hasCustomSecret: !!oeStoredSecret,
    },
  };
}

function toDto(r: ResolvedOfficeConfig): OfficeAdminDto {
  return {
    engine: r.engine,
    source: r.source,
    hasSaved: r.hasSaved,
    onlyoffice: {
      configured: r.onlyoffice.configured,
      url: r.onlyoffice.url,
      internalUrl: r.onlyoffice.internalUrl,
      fsUrl: r.onlyoffice.fsUrl,
      hasCustomSecret: r.onlyofficeHasCustomSecret,
    },
    officeeditor: {
      configured: r.officeeditor.configured,
      mode: r.officeeditor.mode,
      url: r.officeeditor.rawUrl,
      effectiveUrl: r.officeeditor.url,
      internalUrl: r.officeeditor.internalUrl,
      fsUrl: r.officeeditor.fsUrl,
      hasCustomSecret: r.officeeditor.hasCustomSecret,
      proxyPath: OFFICEEDITOR_PROXY_PATH,
    },
  };
}

export async function getOfficeAdminStatus(
  ctx: Ctx,
  actor: User,
  cfg: OfficeConfig,
  env: Record<string, string | undefined> = process.env,
  publicOriginHint?: string,
): Promise<OfficeAdminDto> {
  requireAdmin(actor);
  return toDto(await resolveOfficeConfig(ctx, cfg, env, publicOriginHint));
}

export async function saveOfficeSettings(
  ctx: Ctx,
  actor: User,
  input: OfficeAdminInput,
  cfg: OfficeConfig,
  env: Record<string, string | undefined> = process.env,
  publicOriginHint?: string,
): Promise<OfficeAdminDto> {
  requireAdmin(actor);
  if (input.engine !== 'onlyoffice' && input.engine !== 'officeeditor') {
    throw new AppError(400, 'invalid_office_settings', 'Engine must be onlyoffice or officeeditor');
  }
  const allowInsecurePublic = env.FS_ONLYOFFICE_ALLOW_INSECURE_HTTP === 'true';
  const prev = await loadStored(ctx);

  const onlyofficeUrl = cleanUrl(input.onlyofficeUrl, 'onlyofficeUrl', { allowHttp: allowInsecurePublic });
  const onlyofficeInternalUrl = cleanUrl(input.onlyofficeInternalUrl, 'onlyofficeInternalUrl', { allowHttp: true });
  const onlyofficeFsUrl = cleanUrl(input.onlyofficeFsUrl, 'onlyofficeFsUrl', { allowHttp: true });

  const officeeditorMode: OfficeEditorMode = input.officeeditorMode === 'external' ? 'external' : 'proxy';
  const officeeditorUrl = cleanUrl(input.officeeditorUrl, 'officeeditorUrl', { allowHttp: allowInsecurePublic });
  const officeeditorInternalUrl = cleanUrl(input.officeeditorInternalUrl, 'officeeditorInternalUrl', { allowHttp: true });
  const officeeditorFsUrl = cleanUrl(input.officeeditorFsUrl, 'officeeditorFsUrl', { allowHttp: true });

  if (input.engine === 'onlyoffice' && !onlyofficeUrl && !cfg.url) {
    throw new AppError(400, 'invalid_office_settings', 'OnlyOffice Document Server URL is required');
  }
  if (input.engine === 'officeeditor' && officeeditorMode === 'external' && !officeeditorUrl) {
    throw new AppError(400, 'invalid_office_settings', 'OfficeEditor URL is required in external mode');
  }
  if (input.engine === 'officeeditor' && officeeditorMode === 'proxy' && !officeeditorInternalUrl && !(cfg.officeEditorInternalUrl ?? env.FS_OFFICEEDITOR_INTERNAL_URL)) {
    // Allow default 127.0.0.1:8080 seamlessly
  }

  const checkSecret = (s: string | undefined, prevEnc: string | undefined): string | undefined => {
    const t = s?.trim();
    if (!t) return prevEnc;
    if (!noCtl(t) || t.length < 8 || t.length > 500) {
      throw new AppError(400, 'invalid_office_settings', 'JWT secret must be 8–500 printable characters');
    }
    return totp.encryptSecret(ctx, t);
  };

  const next: StoredOfficeSettings = {
    engine: input.engine,
    ...(onlyofficeUrl ? { onlyofficeUrl } : {}),
    ...(onlyofficeInternalUrl ? { onlyofficeInternalUrl } : {}),
    ...(onlyofficeFsUrl ? { onlyofficeFsUrl } : {}),
    ...(checkSecret(input.onlyofficeJwtSecret, prev?.onlyofficeJwtSecretEnc)
      ? { onlyofficeJwtSecretEnc: checkSecret(input.onlyofficeJwtSecret, prev?.onlyofficeJwtSecretEnc) }
      : {}),
    officeeditorMode,
    ...(officeeditorUrl ? { officeeditorUrl } : {}),
    ...(officeeditorInternalUrl ? { officeeditorInternalUrl } : {}),
    ...(officeeditorFsUrl ? { officeeditorFsUrl } : {}),
    ...(checkSecret(input.officeeditorJwtSecret, prev?.officeeditorJwtSecretEnc)
      ? { officeeditorJwtSecretEnc: checkSecret(input.officeeditorJwtSecret, prev?.officeeditorJwtSecretEnc) }
      : {}),
  };

  await run(
    ctx.db,
    'INSERT INTO settings(key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    KEY,
    JSON.stringify(next),
    Date.now(),
  );
  await admin.recordAudit(ctx, actor, 'office.settings_update', null, {
    engine: next.engine,
    officeeditorMode: next.officeeditorMode,
    onlyofficeUrl: onlyofficeUrl || undefined,
    officeeditorUrl: officeeditorUrl || undefined,
  });
  return toDto(await resolveOfficeConfig(ctx, cfg, env, publicOriginHint));
}

export async function resetOfficeSettings(
  ctx: Ctx,
  actor: User,
  cfg: OfficeConfig,
  env: Record<string, string | undefined> = process.env,
  publicOriginHint?: string,
): Promise<OfficeAdminDto> {
  requireAdmin(actor);
  await run(ctx.db, 'DELETE FROM settings WHERE key = ?', KEY);
  await admin.recordAudit(ctx, actor, 'office.settings_reset');
  return toDto(await resolveOfficeConfig(ctx, cfg, env, publicOriginHint));
}

export async function testOfficeConnection(
  ctx: Ctx,
  actor: User,
  engine: OfficeEngine,
  cfg: OfficeConfig,
  env: Record<string, string | undefined> = process.env,
  publicOriginHint?: string,
): Promise<{ ok: true; engine: OfficeEngine; detail: string }> {
  requireAdmin(actor);
  const resolved = await resolveOfficeConfig(ctx, cfg, env, publicOriginHint);
  const target = engine === 'officeeditor' ? resolved.officeeditor : resolved.onlyoffice;
  if (!target.internalUrl) throw new AppError(400, 'office_not_configured', `${engine} URL is not configured`);

  const probePath = engine === 'officeeditor' ? '/healthz' : '/healthcheck';
  let res: Response;
  try {
    res = await fetch(new URL(probePath, target.internalUrl), { signal: AbortSignal.timeout(5000) });
  } catch (e) {
    throw new AppError(502, 'office_unreachable', `Could not reach ${engine}: ${(e as Error).message}`);
  }
  const text = await res.text().catch(() => '');
  if (!res.ok) throw new AppError(502, 'office_unreachable', `${engine} answered HTTP ${res.status}`);
  if (engine === 'onlyoffice' && text.trim() !== 'true') {
    throw new AppError(502, 'office_unreachable', `OnlyOffice healthcheck returned "${text.trim().slice(0, 60)}"`);
  }
  return { ok: true, engine, detail: engine === 'officeeditor' ? text.trim().slice(0, 120) : 'OnlyOffice healthy' };
}
