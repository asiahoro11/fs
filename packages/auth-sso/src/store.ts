import { AppError, admin, one, run, totp, type Ctx, type User } from '@fs/core';
import { ldapFromEnv, list, num, oidcFromEnv, type Env, type LdapConfig, type OidcConfig, type SsoConfig } from './config';

export type Kind = 'oidc' | 'ldap';
export const KINDS: readonly Kind[] = ['oidc', 'ldap'];

/** What the admin page edits. Secrets are write-only: they are stored encrypted and never sent back. */
export interface OidcForm {
  label: string;
  issuer: string;
  clientId: string;
  clientSecret?: string;
  allowedDomains: string;
  requireVerifiedEmail: boolean;
  autoProvision: boolean;
  linkByEmail: boolean;
  adminClaim: string;
  adminValue: string;
}
export interface LdapForm {
  label: string;
  preset: 'ad' | 'openldap' | 'custom';
  url: string;
  startTls: boolean;
  allowInsecure: boolean;
  baseDn: string;
  bindDn: string;
  bindPassword?: string;
  userFilter: string;
  requiredGroupDn: string;
  adminGroupDn: string;
  caPem: string;
  rejectUnauthorized: boolean;
  autoProvision: boolean;
  linkByEmail: boolean;
}
export type Form = OidcForm | LdapForm;
type Stored = Record<string, unknown> & { secret?: string };

const keyOf = (k: Kind) => `sso.${k}`;
const SECRET_FIELD = { oidc: 'clientSecret', ldap: 'bindPassword' } as const;

async function readRow(ctx: Ctx, kind: Kind): Promise<Stored | undefined> {
  const row = await one<{ value: string }>(ctx.db, 'SELECT value FROM settings WHERE key = ?', keyOf(kind));
  return row ? (JSON.parse(row.value) as Stored) : undefined;
}

/** The saved form with its secret decrypted (server side only). */
async function loadForm(ctx: Ctx, kind: Kind): Promise<(Form & { secret?: string }) | undefined> {
  const s = await readRow(ctx, kind);
  if (!s) return undefined;
  const { secret, ...rest } = s;
  return { ...(rest as unknown as Form), ...(secret ? { [SECRET_FIELD[kind]]: totp.decryptSecret(ctx, secret) } : {}) } as Form;
}

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const on = (b: boolean) => (b ? 'true' : 'false');

/** The same variables the server reads from its environment, so the admin page and FS_* settings obey exactly the same rules. */
function formToEnv(kind: Kind, f: Form): Env {
  if (kind === 'oidc') {
    const o = f as OidcForm;
    return {
      FS_OIDC_ISSUER: str(o.issuer),
      FS_OIDC_CLIENT_ID: str(o.clientId),
      FS_OIDC_CLIENT_SECRET: str(o.clientSecret) || undefined,
      FS_OIDC_LABEL: str(o.label) || undefined,
      FS_OIDC_ALLOWED_DOMAINS: str(o.allowedDomains) || undefined,
      FS_OIDC_REQUIRE_VERIFIED_EMAIL: on(o.requireVerifiedEmail !== false),
      FS_OIDC_AUTO_PROVISION: on(o.autoProvision !== false),
      FS_OIDC_LINK_BY_EMAIL: on(!!o.linkByEmail),
      FS_OIDC_ADMIN_CLAIM: str(o.adminClaim) || undefined,
      FS_OIDC_ADMIN_VALUE: str(o.adminValue) || undefined,
    };
  }
  const l = f as LdapForm;
  return {
    FS_LDAP_URL: str(l.url),
    FS_LDAP_PRESET: l.preset,
    FS_LDAP_STARTTLS: on(!!l.startTls),
    FS_LDAP_ALLOW_INSECURE: on(!!l.allowInsecure),
    FS_LDAP_BASE_DN: str(l.baseDn),
    FS_LDAP_BIND_DN: str(l.bindDn) || undefined,
    FS_LDAP_BIND_PASSWORD: str(l.bindPassword) || undefined,
    FS_LDAP_USER_FILTER: str(l.userFilter) || undefined,
    FS_LDAP_REQUIRED_GROUP_DN: str(l.requiredGroupDn) || undefined,
    FS_LDAP_ADMIN_GROUP_DN: str(l.adminGroupDn) || undefined,
    FS_LDAP_CA_PEM: str(l.caPem) || undefined,
    FS_LDAP_TLS_REJECT_UNAUTHORIZED: on(l.rejectUnauthorized !== false),
    FS_LDAP_AUTO_PROVISION: on(l.autoProvision !== false),
    FS_LDAP_LINK_BY_EMAIL: on(!!l.linkByEmail),
    FS_LDAP_LABEL: str(l.label) || undefined,
  };
}

/** Validate a form with the server's own rules. Throws a 400 with the reason. */
export function configFromForm(kind: 'oidc', f: Form, server?: Env): OidcConfig;
export function configFromForm(kind: 'ldap', f: Form, server?: Env): LdapConfig;
export function configFromForm(kind: Kind, f: Form, server?: Env): OidcConfig | LdapConfig;
export function configFromForm(kind: Kind, f: Form, server: Env = {}): OidcConfig | LdapConfig {
  try {
    // Plain http:// for the issuer is a development switch that stays on the server, not on the page.
    const env = { ...formToEnv(kind, f), ...(kind === 'oidc' ? { FS_OIDC_ALLOW_INSECURE_HTTP: server.FS_OIDC_ALLOW_INSECURE_HTTP } : {}) };
    const cfg = kind === 'oidc' ? oidcFromEnv(env) : ldapFromEnv(env);
    if (!cfg) throw new Error(kind === 'oidc' ? 'The issuer address is required' : 'The server address is required');
    return cfg;
  } catch (e) {
    const plain = (e as Error).message.replace(/\s*\([^)]*FS_[^)]*\)/g, '').replace(/\bFS_(?:OIDC|LDAP)_[A-Z_]+(?:\(_FILE\))?/g, (m) => FIELD_NAMES[m] ?? m);
    throw new AppError(400, 'invalid_sso_settings', plain);
  }
}
/** Messages that name an environment variable are shown to people who never see one: say the field instead. */
const FIELD_NAMES: Record<string, string> = {
  FS_OIDC_ISSUER: 'Issuer',
  FS_OIDC_CLIENT_ID: 'Client ID',
  FS_OIDC_ADMIN_CLAIM: 'Admin claim',
  FS_OIDC_ADMIN_VALUE: 'Admin value',
  FS_LDAP_URL: 'Server address',
  FS_LDAP_BASE_DN: 'Base DN',
  FS_LDAP_BIND_DN: 'Service account',
  FS_LDAP_BIND_PASSWORD: 'Service account password',
  FS_LDAP_USER_FILTER: 'User filter',
  FS_LDAP_STARTTLS: 'STARTTLS',
  FS_LDAP_ALLOW_INSECURE: 'Allow unencrypted',
};

export function publicUrlOf(ctx: Ctx, env: Env): string {
  return (ctx.config.publicUrl ?? env.FS_PUBLIC_URL ?? '').replace(/\/+$/, '');
}

export type Source = 'ui' | 'env' | 'none';

/** The effective sign-in settings: what an administrator saved in the web app wins over the server's environment, per method. */
export async function loadSsoConfig(ctx: Ctx, env: Env): Promise<{ cfg: SsoConfig | undefined; sources: Record<Kind, Source> }> {
  const publicUrl = publicUrlOf(ctx, env);
  const sources: Record<Kind, Source> = { oidc: 'none', ldap: 'none' };
  let oidc: OidcConfig | undefined;
  let ldap: LdapConfig | undefined;
  const o = await loadForm(ctx, 'oidc');
  if (o) (oidc = configFromForm('oidc', o, env)), (sources.oidc = 'ui');
  else if ((oidc = oidcFromEnv(env))) sources.oidc = 'env';
  const l = await loadForm(ctx, 'ldap');
  if (l) (ldap = configFromForm('ldap', l, env)), (sources.ldap = 'ui');
  else if ((ldap = ldapFromEnv(env))) sources.ldap = 'env';
  if (oidc && !/^https?:\/\/[^/]+/i.test(publicUrl)) {
    console.error('[sso] OpenID Connect is off: FS_PUBLIC_URL is not set (it is needed to build the redirect address)');
    oidc = undefined;
    sources.oidc = 'none';
  }
  if (!oidc && !ldap) return { cfg: undefined, sources };
  return {
    cfg: {
      publicUrl,
      sessionTtlMs: Math.round(num(env.FS_SSO_SESSION_HOURS, 12, 'FS_SSO_SESSION_HOURS') * 3600_000),
      adminEmails: list(env.FS_SSO_ADMIN_EMAILS).map((e) => e.toLowerCase()),
      ldap,
      oidc,
    },
    sources,
  };
}

/** What the page shows for a method: the values (never a secret), whether a secret is set, and where the settings come from. */
export interface MethodView {
  source: Source;
  form: Form | null;
  hasSecret: boolean;
}
export function viewOf(kind: Kind, cfg: OidcConfig | LdapConfig | undefined, source: Source, stored: Stored | undefined): MethodView {
  if (!cfg) return { source: 'none', form: null, hasSecret: false };
  if (kind === 'oidc') {
    const c = cfg as OidcConfig;
    return {
      source,
      hasSecret: !!c.clientSecret,
      form: { label: c.label, issuer: c.issuer, clientId: c.clientId, allowedDomains: c.allowedDomains.join(', '), requireVerifiedEmail: c.requireVerifiedEmail, autoProvision: c.autoProvision, linkByEmail: c.linkByEmail, adminClaim: c.adminClaim ?? '', adminValue: c.adminValue ?? '' },
    };
  }
  const c = cfg as LdapConfig;
  const s = stored as Partial<LdapForm> | undefined;
  return {
    source,
    hasSecret: !!c.bindPassword,
    form: {
      label: c.label, preset: s?.preset ?? 'custom', url: c.url, startTls: c.startTls, allowInsecure: !!s?.allowInsecure, baseDn: c.baseDn, bindDn: c.bindDn ?? '', userFilter: c.userFilter,
      requiredGroupDn: c.requiredGroupDn ?? '', adminGroupDn: c.adminGroupDn ?? '', caPem: c.caPem ?? '', rejectUnauthorized: c.rejectUnauthorized, autoProvision: c.autoProvision, linkByEmail: c.linkByEmail,
    },
  };
}
export const storedForm = (ctx: Ctx, kind: Kind) => readRow(ctx, kind);

/** Merge a submitted form with what is saved: a blank secret keeps the saved one. */
export async function withSavedSecret(ctx: Ctx, kind: Kind, f: Form): Promise<Form> {
  const field = SECRET_FIELD[kind];
  if (str((f as unknown as Record<string, unknown>)[field])) return f;
  const saved = await loadForm(ctx, kind);
  const keep = saved ? str((saved as unknown as Record<string, unknown>)[field]) : '';
  return keep ? ({ ...f, [field]: keep } as Form) : f;
}

export async function saveForm(ctx: Ctx, actor: User, kind: Kind, f: Form, server: Env = {}): Promise<void> {
  if (!actor.isAdmin) throw new AppError(403, 'forbidden', 'Admin only');
  const field = SECRET_FIELD[kind];
  const merged = await withSavedSecret(ctx, kind, f);
  configFromForm(kind, merged, server); // refuse anything the server would refuse
  const { [field]: secret, ...rest } = merged as unknown as Record<string, unknown>;
  const row: Stored = { ...rest, ...(str(secret) ? { secret: totp.encryptSecret(ctx, str(secret)) } : {}) };
  await run(
    ctx.db,
    'INSERT INTO settings(key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    keyOf(kind),
    JSON.stringify(row),
    Date.now(),
  );
  await admin.recordAudit(ctx, actor, `sso.${kind}_settings_update`, null, { kind });
}

export async function readRaw(ctx: Ctx, kind: Kind): Promise<string | undefined> {
  return (await one<{ value: string }>(ctx.db, 'SELECT value FROM settings WHERE key = ?', keyOf(kind)))?.value;
}
export async function writeRaw(ctx: Ctx, kind: Kind, value: string): Promise<void> {
  await run(ctx.db, 'INSERT INTO settings(key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at', keyOf(kind), value, Date.now());
}
export async function clearForm(ctx: Ctx, actor: User, kind: Kind): Promise<void> {
  if (!actor.isAdmin) throw new AppError(403, 'forbidden', 'Admin only');
  await run(ctx.db, 'DELETE FROM settings WHERE key = ?', keyOf(kind));
  await admin.recordAudit(ctx, actor, `sso.${kind}_settings_reset`, null, { kind });
}
