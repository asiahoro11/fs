import { readFileSync } from 'node:fs';

export type OfficeEngine = 'onlyoffice' | 'officeeditor';

export interface OfficeConfig {
  /** Public URL of Document Server as the BROWSER reaches it (loads api.js and the editor). */
  url: string;
  /** How THIS server reaches Document Server (to download saved files). Defaults to `url`. */
  internalUrl: string;
  /** How Document Server reaches this app (file download + save callback). Defaults to FS_PUBLIC_URL. */
  fsUrl: string;
  jwtSecret: string;
  jwtHeader: string;
  maxBytes: number;
  /** The shared secret is shorter than the recommended 32 characters (explicitly allowed for an existing server). */
  weakSecret: boolean;
  /** Held edits older than this are deleted. */
  recoveryDays: number;
  /** Total size of the recovery area; beyond it Document Server is told to retry instead. */
  recoveryMaxBytes: number;
  engine?: OfficeEngine;
  officeEditorUrl?: string;
  officeEditorInternalUrl?: string;
  officeEditorFsUrl?: string;
  officeEditorJwtSecret?: string;
}

type Env = Record<string, string | undefined>;

function positive(v: string | undefined, def: number, name: string): number {
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number`);
  return n;
}

const trimSlash = (u: string) => u.replace(/\/+$/, '');
const isUrl = (u: string) => /^https?:\/\/[^/\s]+/i.test(u);

/** Parse the OnlyOffice environment. Returns undefined when it is not configured; throws on a bad setup. */
export function officeConfigFromEnv(env: Env): OfficeConfig | undefined {
  const url = env.FS_ONLYOFFICE_URL;
  if (!url) return undefined;
  const allowHttp = env.FS_ONLYOFFICE_ALLOW_INSECURE_HTTP === 'true';
  const need = (name: string, v: string | undefined) => {
    if (!v || !isUrl(v)) throw new Error(`${name} must be an http(s) URL`);
    if (/^http:/i.test(v) && !allowHttp) {
      throw new Error(`${name} is plain http://. Use https://, or set FS_ONLYOFFICE_ALLOW_INSECURE_HTTP=true for a local test only.`);
    }
    return trimSlash(v);
  };
  const file = env.FS_ONLYOFFICE_JWT_SECRET_FILE;
  const jwtSecret = file ? readFileSync(file, 'utf8').replace(/\r?\n$/, '') : env.FS_ONLYOFFICE_JWT_SECRET;
  if (!jwtSecret) throw new Error('FS_ONLYOFFICE_JWT_SECRET (or _FILE) is required: JWT must be on, see docs/ONLYOFFICE.md');
  // The secret is the whole trust between fs and Document Server, and anyone who has seen one signed config (every browser that
  // opens a file) can guess it offline. 32+ random characters make that infeasible. An existing server whose secret cannot be
  // changed may be accepted, but only by saying so explicitly, and never below 8 characters.
  const allowShort = env.FS_ONLYOFFICE_ALLOW_SHORT_SECRET === 'true';
  if (jwtSecret.length < 32 && !(allowShort && jwtSecret.length >= 8)) {
    throw new Error(
      jwtSecret.length < 8
        ? 'FS_ONLYOFFICE_JWT_SECRET is far too short (minimum 8 even with FS_ONLYOFFICE_ALLOW_SHORT_SECRET, recommended 32+: openssl rand -hex 32)'
        : 'FS_ONLYOFFICE_JWT_SECRET must be at least 32 characters (try: openssl rand -hex 32). If the Document Server\'s secret cannot be changed, FS_ONLYOFFICE_ALLOW_SHORT_SECRET=true accepts a shorter one — a weaker setup, see docs/ONLYOFFICE.md.',
    );
  }
  const publicFs = env.FS_ONLYOFFICE_FS_URL ?? env.FS_PUBLIC_URL;
  if (!publicFs) throw new Error('FS_PUBLIC_URL (or FS_ONLYOFFICE_FS_URL) is required: Document Server needs to reach this app');
  const maxMb = Number(env.FS_ONLYOFFICE_MAX_MB ?? 100);
  if (!Number.isFinite(maxMb) || maxMb <= 0) throw new Error('FS_ONLYOFFICE_MAX_MB must be a positive number');
  return {
    url: need('FS_ONLYOFFICE_URL', url),
    internalUrl: need('FS_ONLYOFFICE_INTERNAL_URL', env.FS_ONLYOFFICE_INTERNAL_URL ?? url),
    fsUrl: need('FS_ONLYOFFICE_FS_URL or FS_PUBLIC_URL', publicFs),
    jwtSecret,
    jwtHeader: env.FS_ONLYOFFICE_JWT_HEADER || 'Authorization',
    maxBytes: Math.round(maxMb * 1024 * 1024),
    weakSecret: jwtSecret.length < 32,
    recoveryDays: positive(env.FS_ONLYOFFICE_RECOVERY_DAYS, 30, 'FS_ONLYOFFICE_RECOVERY_DAYS'),
    recoveryMaxBytes: Math.round(positive(env.FS_ONLYOFFICE_RECOVERY_MAX_MB, 1024, 'FS_ONLYOFFICE_RECOVERY_MAX_MB') * 1024 * 1024),
  };
}
