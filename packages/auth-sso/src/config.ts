import { readFileSync } from 'node:fs';

export interface LdapConfig {
  id: 'ldap';
  label: string;
  url: string;
  startTls: boolean;
  /** PEM CA bundle for private / internal CAs (typical for Active Directory). */
  caPem?: string;
  rejectUnauthorized: boolean;
  bindDn?: string;
  bindPassword?: string;
  baseDn: string;
  /** RFC 4515 filter with a `{{username}}` placeholder. The value is escaped before substitution. */
  userFilter: string;
  emailAttrs: string[];
  nameAttrs: string[];
  /** Immutable per-user id (AD: objectGUID, OpenLDAP: entryUUID). Never the DN, which changes on rename/move. */
  idAttr: string;
  /** The id attribute holds raw bytes (AD objectGUID) and is stored hex-encoded; false for text ids such as entryUUID. */
  idBinary: boolean;
  /** AD only: accept `DOMAIN\user` and use the part after the backslash. */
  stripDomainPrefix: boolean;
  requiredGroupDn?: string;
  adminGroupDn?: string;
  /** Resolve nested group membership with the AD LDAP_MATCHING_RULE_IN_CHAIN rule. */
  nestedGroups: boolean;
  timeoutMs: number;
  autoProvision: boolean;
  linkByEmail: boolean;
}

export interface OidcConfig {
  id: 'oidc';
  label: string;
  issuer: string;
  clientId: string;
  clientSecret?: string;
  scopes: string;
  emailClaim: string;
  nameClaim: string;
  requireVerifiedEmail: boolean;
  allowedDomains: string[];
  adminClaim?: string;
  adminValue?: string;
  autoProvision: boolean;
  linkByEmail: boolean;
  /** Development only: allow an http:// issuer. */
  allowInsecureHttp: boolean;
}

export interface SsoConfig {
  /** Externally visible base URL of this app, e.g. https://files.example.com (no trailing slash). */
  publicUrl: string;
  sessionTtlMs: number;
  adminEmails: string[];
  ldap?: LdapConfig;
  oidc?: OidcConfig;
}

export type Env = Record<string, string | undefined>;

const bool = (v: string | undefined, def: boolean, name: string): boolean => {
  if (v === undefined || v === '') return def;
  if (v === 'true') return true;
  if (v === 'false') return false;
  throw new Error(`${name} must be "true" or "false"`);
};
export const list = (v: string | undefined): string[] =>
  (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
export const num = (v: string | undefined, def: number, name: string): number => {
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number`);
  return n;
};
/** Secrets may come from a file (Docker/Kubernetes secrets) so they stay out of the environment. */
const secret = (env: Env, name: string): string | undefined => {
  const file = env[`${name}_FILE`];
  if (file) return readFileSync(file, 'utf8').replace(/\r?\n$/, '');
  return env[name] || undefined;
};

const PRESETS = {
  openldap: {
    userFilter: '(&(objectClass=inetOrgPerson)(uid={{username}}))',
    emailAttrs: ['mail'],
    nameAttrs: ['displayName', 'cn'],
    idAttr: 'entryUUID',
    idBinary: false,
    nestedGroups: false,
    stripDomainPrefix: false,
  },
  ad: {
    // Enabled accounts only: bit 2 of userAccountControl is ACCOUNTDISABLE.
    userFilter:
      '(&(objectCategory=person)(objectClass=user)(!(userAccountControl:1.2.840.113556.1.4.803:=2))(|(sAMAccountName={{username}})(userPrincipalName={{username}})))',
    emailAttrs: ['mail', 'userPrincipalName'],
    nameAttrs: ['displayName', 'cn'],
    idAttr: 'objectGUID',
    idBinary: true,
    nestedGroups: true,
    stripDomainPrefix: true,
  },
} as const;

export function ldapFromEnv(env: Env): LdapConfig | undefined {
  const url = env.FS_LDAP_URL;
  if (!url) return undefined;
  const presetName = env.FS_LDAP_PRESET ?? 'openldap';
  if (presetName !== 'openldap' && presetName !== 'ad' && presetName !== 'custom') {
    throw new Error('FS_LDAP_PRESET must be "ad", "openldap" or "custom"');
  }
  const preset = PRESETS[presetName === 'custom' ? 'openldap' : presetName];
  if (!/^ldaps?:\/\//i.test(url)) throw new Error('FS_LDAP_URL must start with ldap:// or ldaps://');
  const startTls = bool(env.FS_LDAP_STARTTLS, false, 'FS_LDAP_STARTTLS');
  // A password sent over plain ldap:// can be read by anyone on the path. Refuse unless explicitly accepted.
  if (/^ldap:\/\//i.test(url) && !startTls && !bool(env.FS_LDAP_ALLOW_INSECURE, false, 'FS_LDAP_ALLOW_INSECURE')) {
    throw new Error('FS_LDAP_URL is plain ldap:// without STARTTLS, which would send passwords unencrypted. Use ldaps:// or FS_LDAP_STARTTLS=true (or FS_LDAP_ALLOW_INSECURE=true for a lab).');
  }
  const baseDn = env.FS_LDAP_BASE_DN;
  if (!baseDn) throw new Error('FS_LDAP_BASE_DN is required');
  const userFilter = env.FS_LDAP_USER_FILTER ?? (presetName === 'custom' ? undefined : preset.userFilter);
  if (!userFilter) throw new Error('FS_LDAP_USER_FILTER is required with FS_LDAP_PRESET=custom');
  if (!userFilter.includes('{{username}}')) throw new Error('FS_LDAP_USER_FILTER must contain {{username}}');
  const bindDn = env.FS_LDAP_BIND_DN || undefined;
  const bindPassword = secret(env, 'FS_LDAP_BIND_PASSWORD');
  if (bindDn && !bindPassword) throw new Error('FS_LDAP_BIND_DN is set but FS_LDAP_BIND_PASSWORD(_FILE) is not');
  const ca = env.FS_LDAP_CA_FILE;
  return {
    id: 'ldap',
    label: env.FS_LDAP_LABEL || (presetName === 'ad' ? 'Windows account' : 'Directory account'),
    url,
    startTls,
    caPem: ca ? readFileSync(ca, 'utf8') : env.FS_LDAP_CA_PEM?.trim() || undefined, // a file, or the certificate typed into the admin page
    rejectUnauthorized: bool(env.FS_LDAP_TLS_REJECT_UNAUTHORIZED, true, 'FS_LDAP_TLS_REJECT_UNAUTHORIZED'),
    bindDn,
    bindPassword,
    baseDn,
    userFilter,
    emailAttrs: env.FS_LDAP_ATTR_EMAIL ? list(env.FS_LDAP_ATTR_EMAIL) : [...preset.emailAttrs],
    nameAttrs: env.FS_LDAP_ATTR_NAME ? list(env.FS_LDAP_ATTR_NAME) : [...preset.nameAttrs],
    idAttr: env.FS_LDAP_ATTR_ID || preset.idAttr,
    idBinary: bool(env.FS_LDAP_ID_BINARY, env.FS_LDAP_ATTR_ID ? false : preset.idBinary, 'FS_LDAP_ID_BINARY'),
    stripDomainPrefix: bool(env.FS_LDAP_STRIP_DOMAIN, preset.stripDomainPrefix, 'FS_LDAP_STRIP_DOMAIN'),
    requiredGroupDn: env.FS_LDAP_REQUIRED_GROUP_DN || undefined,
    adminGroupDn: env.FS_LDAP_ADMIN_GROUP_DN || undefined,
    nestedGroups: bool(env.FS_LDAP_NESTED_GROUPS, preset.nestedGroups, 'FS_LDAP_NESTED_GROUPS'),
    timeoutMs: num(env.FS_LDAP_TIMEOUT_MS, 8000, 'FS_LDAP_TIMEOUT_MS'),
    autoProvision: bool(env.FS_LDAP_AUTO_PROVISION, true, 'FS_LDAP_AUTO_PROVISION'),
    linkByEmail: bool(env.FS_LDAP_LINK_BY_EMAIL, false, 'FS_LDAP_LINK_BY_EMAIL'),
  };
}

export function oidcFromEnv(env: Env): OidcConfig | undefined {
  const issuer = env.FS_OIDC_ISSUER;
  if (!issuer) return undefined;
  const allowInsecureHttp = bool(env.FS_OIDC_ALLOW_INSECURE_HTTP, false, 'FS_OIDC_ALLOW_INSECURE_HTTP');
  if (!/^https:\/\//i.test(issuer) && !(allowInsecureHttp && /^http:\/\//i.test(issuer))) {
    throw new Error('FS_OIDC_ISSUER must be an https:// URL (FS_OIDC_ALLOW_INSECURE_HTTP=true allows http for local development only)');
  }
  if (!env.FS_OIDC_CLIENT_ID) throw new Error('FS_OIDC_CLIENT_ID is required');
  if (!!env.FS_OIDC_ADMIN_CLAIM !== !!env.FS_OIDC_ADMIN_VALUE) {
    throw new Error('FS_OIDC_ADMIN_CLAIM and FS_OIDC_ADMIN_VALUE must be set together');
  }
  const scopes = env.FS_OIDC_SCOPES || 'openid email profile';
  if (!scopes.split(/\s+/).includes('openid')) throw new Error('FS_OIDC_SCOPES must include "openid"');
  return {
    id: 'oidc',
    label: env.FS_OIDC_LABEL || 'Single sign-on',
    issuer,
    clientId: env.FS_OIDC_CLIENT_ID,
    clientSecret: secret(env, 'FS_OIDC_CLIENT_SECRET'),
    scopes,
    emailClaim: env.FS_OIDC_EMAIL_CLAIM || 'email',
    nameClaim: env.FS_OIDC_NAME_CLAIM || 'name',
    requireVerifiedEmail: bool(env.FS_OIDC_REQUIRE_VERIFIED_EMAIL, true, 'FS_OIDC_REQUIRE_VERIFIED_EMAIL'),
    allowedDomains: list(env.FS_OIDC_ALLOWED_DOMAINS).map((d) => d.toLowerCase().replace(/^@/, '')),
    adminClaim: env.FS_OIDC_ADMIN_CLAIM || undefined,
    adminValue: env.FS_OIDC_ADMIN_VALUE || undefined,
    autoProvision: bool(env.FS_OIDC_AUTO_PROVISION, true, 'FS_OIDC_AUTO_PROVISION'),
    linkByEmail: bool(env.FS_OIDC_LINK_BY_EMAIL, false, 'FS_OIDC_LINK_BY_EMAIL'),
    allowInsecureHttp,
  };
}

/** Parse the SSO environment. Returns undefined when neither LDAP nor OIDC is configured. Throws on misconfiguration. */
export function ssoConfigFromEnv(env: Env): SsoConfig | undefined {
  const ldap = ldapFromEnv(env);
  const oidc = oidcFromEnv(env);
  if (!ldap && !oidc) return undefined;
  const publicUrl = (env.FS_PUBLIC_URL ?? '').replace(/\/+$/, '');
  if (oidc && !/^https?:\/\/[^/]+/i.test(publicUrl)) {
    throw new Error('FS_PUBLIC_URL (e.g. https://files.example.com) is required for OIDC: it is used to build the redirect URI');
  }
  return {
    publicUrl,
    sessionTtlMs: Math.round(num(env.FS_SSO_SESSION_HOURS, 12, 'FS_SSO_SESSION_HOURS') * 3600_000),
    adminEmails: list(env.FS_SSO_ADMIN_EMAILS).map((e) => e.toLowerCase()),
    ldap,
    oidc,
  };
}
