import type { Features } from './editors';
import type { PauseControl } from './pause';

export type Role = 'viewer' | 'editor' | 'owner';
export type BlankKind = 'docx' | 'xlsx' | 'pptx' | 'txt';

export interface DavPassword {
  id: string;
  label: string;
  createdAt: number;
  lastUsedAt: number | null;
}
export interface DavInfo {
  url: string;
  login: string;
  sharedName: string;
  passwords: DavPassword[];
}

export interface User {
  id: string;
  email: string;
  username?: string | null;
  name: string;
  isAdmin: boolean;
  rootId: string;
  /** Two-step sign-in is on for this account. */
  twoFactor?: boolean;
}
export type SignInStep =
  | { token: string; user: User }
  | { twoFactor: true; challenge: string }
  /** Approved sign-up that still has to bind an authenticator app. */
  | { setupRequired: true; challenge: string };
/** quota 0 = unlimited */
export interface Storage {
  used: number;
  quota: number;
}
export interface NodeDto {
  id: string;
  parentId: string | null;
  name: string;
  type: 'file' | 'folder';
  size: number | null;
  mime: string | null;
  version: number | null;
  createdAt: number;
  updatedAt: number;
  role: Role | null;
}
export interface VersionDto {
  version: number;
  size: number;
  mime: string;
  hash: string;
  createdByName: string;
  createdAt: number;
  comment: string | null;
  restoredFrom: number | null;
  current: boolean;
}
export interface GrantDto {
  userId: string;
  email: string;
  name: string;
  role: 'viewer' | 'editor';
}
export interface Branding {
  name: string | null;
  footer: string | null;
  light: boolean;
  dark: boolean;
  /** Changes with every edit; added to the image address so browsers refetch. */
  rev: number;
}
export interface AuthProviders {
  local: boolean;
  registration: boolean;
  /** Forgot-password is available (the server can send mail). */
  passwordReset?: boolean;
  providers: Array<{ id: string; type: 'oidc' | 'ldap'; label: string }>;
  features?: Features;
}
export interface RecoveryEntry {
  id: string;
  name: string;
  reason: string;
  size: number;
  createdAt: number;
  baseVersion: number;
}
export interface LicenseStatus {
  state: 'none' | 'valid' | 'expired' | 'invalid';
  source: 'saved' | 'env' | 'none';
  problem?: string;
  license?: { id: string; customer: string; features: string[]; issuedAt: string; expiresAt: string | null };
  active: string[];
  all: Array<{ id: 'sso' | 'sync' | 'agent'; name: string; on: boolean }>;
}
export interface MailAdminStatus {
  source: 'ui' | 'file' | 'env' | 'none';
  error?: string;
  active: boolean;
  hasSaved: boolean;
  defaults: { port: number };
  available: boolean;
}
export type AgentLevel = 'read' | 'write' | 'delete';
export interface AgentStatus { telegram: boolean; discord: boolean; line: boolean; voice: boolean; model: string | null; effort: string | null; provider?: string | null }
export interface AgentGrant { id: string; label: string; level: AgentLevel; rootNodeId: string; createdAt: number; expiresAt: number; revokedAt: number | null; folderPath: string | null }
export interface AgentChat { channel: string; chatId: string; grantId: string; label: string; createdAt: number }
export interface AgentAudit { id: string; grantId: string | null; action: string; detail: string | null; outcome: string; at: number }
export interface AgentPending { id: string; grantId: string; grantLabel: string; summary: string; expiresAt: number }
export type SsoKind = 'oidc' | 'ldap';
export interface OidcForm { label: string; issuer: string; clientId: string; clientSecret?: string; allowedDomains: string; requireVerifiedEmail: boolean; autoProvision: boolean; linkByEmail: boolean; adminClaim: string; adminValue: string }
export interface LdapForm { label: string; preset: 'ad' | 'openldap' | 'custom'; url: string; startTls: boolean; allowInsecure: boolean; baseDn: string; bindDn: string; bindPassword?: string; userFilter: string; requiredGroupDn: string; adminGroupDn: string; caPem: string; rejectUnauthorized: boolean; autoProvision: boolean; linkByEmail: boolean }
export interface SsoMethod { source: 'ui' | 'env' | 'none'; form: OidcForm | LdapForm | null; hasSecret: boolean }
export interface SsoOverview { publicUrl: string; redirectUri: string | null; localLogin: boolean; oidc: SsoMethod; ldap: SsoMethod }
export type AgentChannelName = 'telegram' | 'discord' | 'line' | 'ai';
export interface AgentAdminSettings {
  channels: Record<AgentChannelName, { configured: boolean; source: 'file' | 'env' | 'none' }>;
  agentError: string | null;
  defaults: { model: string; effort: string };
  /** What the AI uses now (never a secret). */
  ai: { provider: AiProvider; baseUrl: string; model: string; effort: string; hasKey: boolean };
}
/** A person's own AI account for their chats (the key is never sent back). */
export interface MyAi {
  provider: 'anthropic' | 'openai' | 'gemini' | 'openrouter';
  model: string;
  effort: string;
  hasKey: true;
}
export type AiProvider = 'anthropic' | 'openai' | 'gemini' | 'openrouter' | 'custom';
export interface McpKey { id: string; label: string; createdAt: number; lastUsedAt: number | null; revokedAt: number | null }

export interface SyncPairDto {
  id: string;
  provider: string;
  localNodeId: string;
  localName: string;
  remoteRoot: string;
  enabled: boolean;
  lastRunAt: number | null;
  lastError: string | null;
  items: number;
  running: boolean;
  direction: SyncDirection;
  /** The connection's own schedule in minutes: null = the default, 0 = manual only. */
  intervalMin: number | null;
  /** What actually applies (default and the administrator's minimum included); 0 = manual only. */
  effectiveIntervalMin: number;
  nextRunAt: number | null;
  exclude: SyncExclude;
  notify: boolean;
}
export type SyncDirection = 'both' | 'up' | 'down';
export interface SyncExclude { patterns: string[]; maxFileMb: number | null }
/** What a person chooses for one connection. */
export interface SyncOptions { direction: SyncDirection; intervalMin: number | null; exclude: SyncExclude; notify: boolean }
export interface SyncRunDto {
  id: string;
  cause: 'schedule' | 'manual' | 'connect';
  startedAt: number;
  finishedAt: number;
  uploaded: number;
  downloaded: number;
  conflicts: number;
  trashedRemote: number;
  trashedLocal: number;
  deletionsHeld: boolean;
  error: string | null;
  errors: string[];
}
export interface SyncRules { defaultIntervalMin: number | null; minIntervalMin: number; exclude: SyncExclude; notifyAdmins: boolean; serverDefaultMin: number }
export interface SyncReportDto {
  uploaded: number;
  downloaded: number;
  conflicts: number;
  trashedRemote: number;
  trashedLocal: number;
  errors: string[];
  deletionsHeld: boolean;
}
export type SyncProvider = 'google' | 'm365';
export interface SyncState {
  google: { available: boolean };
  m365: { available: boolean };
  /** May this person use cloud sync (an administrator can limit it to some groups)? */
  allowed: boolean;
  restricted: boolean;
  /** The groups a connected folder can be shared with. */
  shareGroups: Array<{ id: string; name: string }>;
  /** The schedule a connection without its own gets (0 = manual only), and the shortest one allowed. */
  schedule: { defaultIntervalMin: number; minIntervalMin: number };
  /** Left out of every connection by the administrator. */
  adminExclude: SyncExclude;
  pairs: SyncPairDto[];
}
export interface SyncAccess { groupIds: string[]; groups: Array<{ id: string; name: string }> }
export interface SyncPairAdmin { id: string; provider: SyncProvider; user: string; email: string; folder: string; enabled: boolean; lastRunAt: number | null; lastError: string | null; items: number; running: boolean; direction: SyncDirection; intervalMin: number | null; effectiveIntervalMin: number }
export interface SyncClientAdmin {
  configured: boolean;
  source: 'ui' | 'env' | 'none';
  redirectUri: string | null;
}
export interface HostStatus {
  at: number;
  host: { hostname: string; platform: string; release: string; arch: string; uptimeSec: number; cpuModel: string; cpuCount: number; load: [number, number, number] };
  cpu: { usagePct: number; perCore: number[] };
  memory: { total: number; used: number; free: number };
  disk: { path: string; total: number; free: number } | null;
  process: { pid: number; node: string; uptimeSec: number; rss: number; heapUsed: number; heapTotal: number; eventLoopLagMs: { p50: number; p99: number; max: number } };
  storage: { databaseEngine: 'sqlite' | 'postgres'; databaseBytes: number; blobBytes: number; blobCount: number; stagingBytes: number };
  activity: { activeSessions: number; openUploads: number; requests: number; clientErrors: number; serverErrors: number; sinceSec: number };
  checks: Array<{ id: 'database' | 'dataDir' | 'blobStore'; ok: boolean; ms: number | null; detail?: string }>;
  warnings: string[];
}
export interface AdminUser {
  id: string;
  email: string;
  username?: string | null;
  name: string;
  isAdmin: boolean;
  twoFactor?: boolean;
  status: 'pending' | 'approved' | 'active';
  disabled: boolean;
  createdAt: number;
  lastLoginAt: number | null;
  sources: string[];
  used: number;
  quota: number;
  customQuota: boolean;
  quotaSource: QuotaSource;
  quotaGroup?: string;
  inheritedQuota: number;
  inheritedSource: QuotaSource;
  inheritedGroup?: string;
}
export interface AdminOverview {
  users: number;
  admins: number;
  disabled: number;
  pending: number;
  storedBytes: number;
  blobs: number;
  orphanedBlobs: number;
  defaultQuotaBytes: number;
  localLogin: boolean;
  providers: Array<{ id: string; type: string; label: string }>;
  versionKeepLast: number;
  versionKeepDays: number;
}
export interface AuditEntry {
  id: string;
  at: number;
  actor: string;
  target: string | null;
  action: string;
  detail: Record<string, unknown> | null;
}
export interface GroupDto {
  id: string;
  name: string;
  ownerId: string;
  isOwner: boolean;
  /** Distinct people reached, nested groups included. */
  memberCount: number;
  directMembers: number;
  subgroupCount: number;
}
export interface SubgroupDto {
  id: string;
  name: string;
  memberCount: number;
}
export type QuotaSource = 'user' | 'group' | 'default';
export interface AdminGroup {
  id: string;
  name: string;
  manager: string;
  members: number;
  directMembers: number;
  subgroups: number;
  quotaBytes: number | null;
}
export interface MemberDto {
  userId: string;
  email: string;
  name: string;
}
export interface GroupDetailDto extends GroupDto {
  members: MemberDto[];
  subgroups: SubgroupDto[];
}
export interface GroupGrantDto {
  groupId: string;
  name: string;
  role: 'viewer' | 'editor';
  memberCount: number;
}
export interface ShareDto {
  id: string;
  nodeId: string;
  hasPassword: boolean;
  expiresAt: number | null;
  createdAt: number;
  revoked: boolean;
}
export interface Crumb {
  id: string;
  name: string;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

const TOKEN_KEY = 'fs.token';
let token: string | null = null;
try {
  token = localStorage.getItem(TOKEN_KEY);
} catch {
  /* storage unavailable: session lasts until reload */
}
let onUnauthorized: () => void = () => {};

export const hasToken = () => token !== null;
export const setUnauthorizedHandler = (fn: () => void) => (onUnauthorized = fn);
export function setToken(t: string | null): void {
  token = t;
  try {
    if (t) localStorage.setItem(TOKEN_KEY, t);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* ignore */
  }
}

async function toError(res: Response): Promise<ApiError> {
  try {
    const j = (await res.json()) as { error?: { code: string; message: string } };
    return new ApiError(res.status, j.error?.code ?? 'error', j.error?.message ?? res.statusText);
  } catch {
    return new ApiError(res.status, 'error', res.statusText);
  }
}

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  opts: { auth?: boolean; headers?: Record<string, string> } = {},
): Promise<T> {
  const auth = opts.auth ?? true;
  const headers: Record<string, string> = { ...opts.headers };
  if (auth && token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  if (!res.ok) {
    const err = await toError(res);
    if (res.status === 401 && auth && err.code === 'unauthorized') onUnauthorized();
    throw err;
  }
  return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
}

const enc = encodeURIComponent;

export const api = {
  register: (email: string, name: string, password: string, username?: string) =>
    request<{ status: 'pending' | 'active' }>('POST', '/api/auth/register', { email, name, password, ...(username ? { username } : {}) }, { auth: false }),
  /** Password step. For an account with two-step sign-in the answer is a challenge to finish with `twoFactorLogin`. */
  login: (email: string, password: string) =>
    request<SignInStep>('POST', '/api/auth/login', { email, password }, { auth: false }),
  setUsername: (username: string | null) => request<{ username: string | null }>('PUT', '/api/me/username', { username }),
  requestPasswordReset: (email: string) => request<{ ok: true }>('POST', '/api/auth/password-reset/request', { email }, { auth: false }),
  completePasswordReset: (token: string, password: string) =>
    request<void>('POST', '/api/auth/password-reset/complete', { token, password }, { auth: false }),
  /** Approved sign-up: start binding the authenticator app, then finish with the first code (which also signs in). */
  setupTwoFactorBegin: (challenge: string) => request<{ secret: string; uri: string }>('POST', '/api/auth/setup-2fa/begin', { challenge }, { auth: false }),
  setupTwoFactorComplete: (challenge: string, code: string) =>
    request<{ token: string; user: User; recoveryCodes: string[] }>('POST', '/api/auth/setup-2fa/complete', { challenge, code }, { auth: false }),
  twoFactorLogin: (challenge: string, code: string) =>
    request<{ token: string; user: User }>('POST', '/api/auth/login/2fa', { challenge, code }, { auth: false }),
  twoFactorStatus: () => request<{ enabled: boolean; recoveryCodesLeft: number }>('GET', '/api/me/2fa'),
  twoFactorSetup: () => request<{ secret: string; uri: string }>('POST', '/api/me/2fa/setup', {}),
  twoFactorEnable: (code: string) => request<{ recoveryCodes: string[] }>('POST', '/api/me/2fa/enable', { code }),
  twoFactorDisable: (password: string, code: string) => request<void>('POST', '/api/me/2fa/disable', { password, code }),
  adminDeleteUser: (id: string, confirmEmail: string) =>
    request<{ files: number; groups: number; reattributedVersions: number; blobsReclaimed: number }>('POST', `/api/admin/users/${id}/delete`, { confirmEmail }),
  adminResetTwoFactor: (id: string) => request<void>('POST', `/api/admin/users/${id}/reset-2fa`, {}),
  logout: () => request<void>('POST', '/api/auth/logout'),
  authProviders: () => request<AuthProviders>('GET', '/api/auth/providers', undefined, { auth: false }),
  ldapLogin: (username: string, password: string) =>
    request<{ token: string; user: User }>('POST', '/api/auth/ldap/login', { username, password }, { auth: false }),
  ssoExchange: (code: string) => request<{ token: string; user: User }>('POST', '/api/auth/sso/exchange', { code }, { auth: false }),
  me: () => request<{ user: User; storage: Storage; features: Features }>('GET', '/api/me'),
  davInfo: () => request<DavInfo>('GET', '/api/webdav'),
  davCreatePassword: (label: string) => request<{ password: string; info: DavPassword }>('POST', '/api/webdav/passwords', { label }),
  davRevokePassword: (id: string) => request<void>('DELETE', `/api/webdav/passwords/${enc(id)}`),
  publicOfficeConfig: (token: string, id: string, pw: string | undefined, lang: string) =>
    request<{ documentServerUrl: string; canEdit: boolean; config: Record<string, unknown> }>(
      'GET',
      `/api/s/${enc(token)}/nodes/${id}/office-config?lang=${encodeURIComponent(lang)}`,
      undefined,
      { auth: false, headers: pw ? { 'x-share-password': pw } : {} },
    ),
  officeConfig: (id: string, mode: 'edit' | 'view', lang: string) =>
    request<{ documentServerUrl: string; canEdit: boolean; config: Record<string, unknown> }>(
      'GET',
      `/api/nodes/${id}/office-config?mode=${mode}&lang=${encodeURIComponent(lang)}`,
    ),

  node: (id: string) => request<{ node: NodeDto }>('GET', `/api/nodes/${id}`),
  ensureFolder: (parentId: string, path: string[]) =>
    request<{ node: NodeDto }>('POST', `/api/nodes/${parentId}/folders/ensure`, { path }),
  children: (id: string) => request<{ node: NodeDto; children: NodeDto[] }>('GET', `/api/nodes/${id}/children`),
  path: (id: string) => request<{ path: Crumb[] }>('GET', `/api/nodes/${id}/path`),
  sharedWithMe: () => request<{ items: NodeDto[] }>('GET', '/api/shared-with-me'),
  trash: () => request<{ items: NodeDto[] }>('GET', '/api/trash'),

  createFolder: (parentId: string, name: string) =>
    request<{ node: NodeDto }>('POST', `/api/nodes/${parentId}/folders`, { name }),
  /** An empty document; the extension is added when missing. 409 name_conflict rather than overwriting. */
  createBlankFile: (parentId: string, name: string, kind: BlankKind) =>
    request<{ node: NodeDto }>('POST', `/api/nodes/${parentId}/new-file`, { name, kind }),
  rename: (id: string, name: string) => request<{ node: NodeDto }>('PATCH', `/api/nodes/${id}`, { name }),
  move: (id: string, parentId: string) => request<{ node: NodeDto }>('PATCH', `/api/nodes/${id}`, { parentId }),
  /** Raw bytes of the current version (the editor decodes them itself, strictly). */
  readBytes: async (id: string): Promise<ArrayBuffer> => {
    const res = await fetch(`/api/nodes/${id}/content`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
    if (!res.ok) {
      if (res.status === 401) onUnauthorized();
      throw await toError(res);
    }
    return res.arrayBuffer();
  },
  /** Save over the file; 409 `version_conflict` if it is no longer at `baseVersion`. */
  saveContent: async (id: string, baseVersion: number, text: string): Promise<{ node: NodeDto; unchanged: boolean }> => {
    const res = await fetch(`/api/nodes/${id}/content?baseVersion=${baseVersion}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: new TextEncoder().encode(text),
    });
    if (!res.ok) {
      if (res.status === 401) onUnauthorized();
      throw await toError(res);
    }
    return res.json();
  },
  moveToTrash: (id: string) => request<void>('DELETE', `/api/nodes/${id}`),
  restore: (id: string) => request<{ node: NodeDto }>('POST', `/api/nodes/${id}/restore`),
  purge: (id: string) => request<void>('DELETE', `/api/nodes/${id}/purge`),
  purgeTrash: (what: { all: true } | { ids: string[] }) => request<{ purged: number }>('POST', '/api/trash/purge', what),

  versions: (id: string) => request<{ versions: VersionDto[] }>('GET', `/api/nodes/${id}/versions`),
  rollback: (id: string, version: number) =>
    request<{ node: NodeDto }>('POST', `/api/nodes/${id}/rollback`, { version }),
  downloadLink: (id: string, version?: number) =>
    request<{ url: string }>('POST', `/api/nodes/${id}/download-link${version ? `?version=${version}` : ''}`),

  grants: (id: string) =>
    request<{ grants: GrantDto[]; groupGrants: GroupGrantDto[] }>('GET', `/api/nodes/${id}/permissions`),
  grantGroup: (id: string, groupId: string, role: 'viewer' | 'editor') =>
    request<{ grant: GroupGrantDto }>('PUT', `/api/nodes/${id}/group-permissions`, { groupId, role }),
  revokeGroup: (id: string, groupId: string) => request<void>('DELETE', `/api/nodes/${id}/group-permissions/${groupId}`),

  recovery: () => request<{ entries: RecoveryEntry[] }>('GET', '/api/office/recovery'),
  recoveryRetry: (id: string) => request<void>('POST', `/api/office/recovery/${id}/retry`),
  recoveryDiscard: (id: string) => request<void>('DELETE', `/api/office/recovery/${id}`),
  recoveryDownload: async (id: string, name: string) => {
    const res = await fetch(`/api/office/recovery/${id}/file`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
    if (!res.ok) throw await toError(res);
    const href = URL.createObjectURL(await res.blob());
    const link = document.createElement('a');
    link.href = href;
    link.download = name;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(href), 30_000);
  },
  adminGroups: () => request<{ groups: AdminGroup[] }>('GET', '/api/admin/groups'),
  adminSetGroupQuota: (id: string, quotaBytes: number | null) => request<{ group: AdminGroup }>('PATCH', `/api/admin/groups/${id}`, { quotaBytes }),
  addSubgroup: (id: string, groupId: string) => request<{ subgroup: SubgroupDto }>('POST', `/api/groups/${id}/subgroups`, { groupId }),
  removeSubgroup: (id: string, childId: string) => request<void>('DELETE', `/api/groups/${id}/subgroups/${childId}`),
  adminHost: () => request<HostStatus>('GET', '/api/admin/host'),
  syncState: () => request<SyncState>('GET', '/api/sync'),
  syncConnect: (provider: SyncProvider, localNodeId: string, remote: string, share: { groupId: string; role: 'viewer' | 'editor' } | undefined, options: SyncOptions) =>
    request<{ url: string }>('POST', `/api/sync/${provider}/connect`, { localNodeId, remote, ...(share ? { shareGroupId: share.groupId, shareRole: share.role } : {}), ...options }),
  syncSetOptions: (id: string, options: Partial<SyncOptions>) => request<void>('PATCH', `/api/sync/pairs/${id}`, options),
  syncRuns: (id: string) => request<{ runs: SyncRunDto[] }>('GET', `/api/sync/pairs/${id}/runs`),
  adminSyncRuns: (id: string) => request<{ runs: SyncRunDto[] }>('GET', `/api/admin/sync-pairs/${id}/runs`),
  adminSyncRules: () => request<SyncRules>('GET', '/api/admin/sync-rules'),
  adminSaveSyncRules: (r: Omit<SyncRules, 'serverDefaultMin'>) => request<SyncRules>('PUT', '/api/admin/sync-rules', r),
  adminSyncAccess: () => request<SyncAccess>('GET', '/api/admin/sync-access'),
  adminSaveSyncAccess: (groupIds: string[]) => request<SyncAccess>('PUT', '/api/admin/sync-access', { groupIds }),
  adminSyncPairs: () => request<{ pairs: SyncPairAdmin[] }>('GET', '/api/admin/sync-pairs'),
  syncRun: (id: string) => request<{ report: SyncReportDto | null }>('POST', `/api/sync/pairs/${id}/run`),
  syncSetEnabled: (id: string, enabled: boolean) => request<void>('PATCH', `/api/sync/pairs/${id}`, { enabled }),
  syncRemove: (id: string) => request<void>('DELETE', `/api/sync/pairs/${id}`),
  adminSyncClient: (p: SyncProvider) => request<SyncClientAdmin>('GET', `/api/admin/sync/${p}`),
  adminSaveSyncClient: (p: SyncProvider, clientId: string, clientSecret: string, tenant?: string) =>
    request<SyncClientAdmin>('PUT', `/api/admin/sync/${p}`, { clientId, clientSecret, ...(tenant ? { tenant } : {}) }),
  adminResetSyncClient: (p: SyncProvider) => request<SyncClientAdmin>('DELETE', `/api/admin/sync/${p}`),
  adminMail: () => request<MailAdminStatus>('GET', '/api/admin/mail'),
  adminSaveMail: (m: { host: string; port: number; user: string; password: string; from: string }) => request<MailAdminStatus>('PUT', '/api/admin/mail', m),
  branding: () => request<Branding>('GET', '/api/branding', undefined, { auth: false }),
  adminSaveBranding: (b: { name: string | null; footer: string | null }) => request<Branding>('PUT', '/api/admin/branding', b),
  adminUploadLogo: async (variant: 'light' | 'dark', file: File): Promise<Branding> => {
    const res = await fetch(`/api/admin/branding/logo/${variant}`, { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': file.type }, body: file });
    if (!res.ok) throw await toError(res);
    return (await res.json()) as Branding;
  },
  adminRemoveLogo: (variant: 'light' | 'dark') => request<Branding>('DELETE', `/api/admin/branding/logo/${variant}`),
  adminResetMail: () => request<MailAdminStatus>('DELETE', '/api/admin/mail'),
  adminLicense: () => request<LicenseStatus>('GET', '/api/admin/license'),
  adminSaveLicense: (license: string) => request<LicenseStatus>('PUT', '/api/admin/license', { license }),
  adminRemoveLicense: () => request<LicenseStatus>('DELETE', '/api/admin/license'),
  adminTestMail: (to?: string) => request<void>('POST', '/api/admin/mail/test', to ? { to } : {}),
  adminSso: () => request<SsoOverview>('GET', '/api/admin/sso'),
  adminSsoSave: (kind: SsoKind, form: OidcForm | LdapForm) => request<SsoOverview>('PUT', `/api/admin/sso/${kind}`, form),
  adminSsoClear: (kind: SsoKind) => request<SsoOverview>('DELETE', `/api/admin/sso/${kind}`),
  adminSsoTest: (kind: SsoKind, form: OidcForm | LdapForm) => request<{ ok: true }>('POST', `/api/admin/sso/${kind}/test`, form),
  agentAdminSettings: () => request<AgentAdminSettings>('GET', '/api/agent/admin/settings'),
  agentAdminSave: (name: AgentChannelName, body: Record<string, string>) => request<AgentAdminSettings & { bot?: string }>('PUT', `/api/agent/admin/channels/${name}`, body),
  agentAdminClear: (name: AgentChannelName) => request<AgentAdminSettings>('DELETE', `/api/agent/admin/channels/${name}`),
  myAi: () => request<{ ai: MyAi | null; reauth: { password: boolean; code: boolean } }>('GET', '/api/agent/my-ai'),
  saveMyAi: (b: { provider: string; apiKey?: string; model?: string; effort?: string; password?: string; code?: string }) => request<{ ai: MyAi }>('PUT', '/api/agent/my-ai', b),
  deleteMyAi: (proof: { password?: string; code?: string }) => request<void>('DELETE', '/api/agent/my-ai', proof),
  testMyAi: () => request<{ ok: boolean; error?: string }>('POST', '/api/agent/my-ai/test'),
  agentStatus: () => request<AgentStatus>('GET', '/api/agent/status'),
  agentGrants: () => request<{ grants: AgentGrant[] }>('GET', '/api/agent/grants'),
  agentCreateGrant: (b: { label: string; level: AgentLevel; nodeId: string; ttlDays: number }) => request<unknown>('POST', '/api/agent/grants', b),
  agentRevokeGrant: (id: string) => request<void>('DELETE', `/api/agent/grants/${id}`),
  agentPairing: (id: string) => request<{ code: string; expiresAt: number }>('POST', `/api/agent/grants/${id}/pairing`),
  agentChats: () => request<{ chats: AgentChat[] }>('GET', '/api/agent/chats'),
  agentUnlink: (channel: string, chatId: string) => request<void>('DELETE', `/api/agent/chats/${encodeURIComponent(channel)}/${encodeURIComponent(chatId)}`),
  agentAudit: () => request<{ entries: AgentAudit[] }>('GET', '/api/agent/audit?limit=100'),
  agentPending: () => request<{ pending: AgentPending[] }>('GET', '/api/agent/pending'),
  agentDecide: (id: string, what: 'confirm' | 'cancel') => request<unknown>('POST', `/api/agent/pending/${id}/${what}`),
  agentKeys: (grantId: string) => request<{ tokens: McpKey[] }>('GET', `/api/agent/grants/${grantId}/mcp-tokens`),
  agentCreateKey: (grantId: string, label: string) => request<{ token: string }>('POST', `/api/agent/grants/${grantId}/mcp-tokens`, { label }),
  agentRevokeKey: (id: string) => request<void>('DELETE', `/api/agent/mcp-tokens/${id}`),
  adminOverview: () => request<AdminOverview>('GET', '/api/admin/overview'),
  adminUsers: () => request<{ users: AdminUser[] }>('GET', '/api/admin/users'),
  adminCreateUser: (u: { email: string; username?: string; name: string; password: string; isAdmin?: boolean; quotaBytes?: number | null }) =>
    request<{ user: AdminUser }>('POST', '/api/admin/users', u),
  adminUpdateUser: (id: string, changes: { name?: string; username?: string | null; isAdmin?: boolean; disabled?: boolean; quotaBytes?: number | null }) =>
    request<{ user: AdminUser }>('PATCH', `/api/admin/users/${id}`, changes),
  adminApproveUser: (id: string) => request<{ user: AdminUser }>('POST', `/api/admin/users/${id}/approve`),
  adminRejectUser: (id: string) => request<void>('POST', `/api/admin/users/${id}/reject`),
  adminResetPassword: (id: string, password: string) => request<void>('POST', `/api/admin/users/${id}/reset-password`, { password }),
  adminRevokeSessions: (id: string) => request<{ revoked: number }>('POST', `/api/admin/users/${id}/revoke-sessions`),
  adminAudit: (limit = 200) => request<{ entries: AuditEntry[] }>('GET', `/api/admin/audit?limit=${limit}`),
  adminGc: () => request<{ removed: number }>('POST', '/api/admin/gc'),
  adminPrune: () => request<{ versions: number; blobs: number }>('POST', '/api/admin/prune-versions'),

  groups: () => request<{ groups: GroupDto[] }>('GET', '/api/groups'),
  group: (id: string) => request<{ group: GroupDetailDto }>('GET', `/api/groups/${id}`),
  createGroup: (name: string) => request<{ group: GroupDto }>('POST', '/api/groups', { name }),
  renameGroup: (id: string, name: string) => request<{ group: GroupDto }>('PATCH', `/api/groups/${id}`, { name }),
  deleteGroup: (id: string) => request<void>('DELETE', `/api/groups/${id}`),
  addMember: (id: string, email: string) => request<{ member: MemberDto }>('PUT', `/api/groups/${id}/members`, { email }),
  removeMember: (id: string, userId: string) => request<void>('DELETE', `/api/groups/${id}/members/${userId}`),
  grant: (id: string, email: string, role: 'viewer' | 'editor') =>
    request<{ grant: GrantDto }>('PUT', `/api/nodes/${id}/permissions`, { email, role }),
  revokeGrant: (id: string, userId: string) => request<void>('DELETE', `/api/nodes/${id}/permissions/${userId}`),

  shares: (id: string) => request<{ shares: ShareDto[] }>('GET', `/api/nodes/${id}/shares`),
  createShare: (id: string, opts: { password?: string; expiresAt?: number }) =>
    request<{ share: ShareDto; token: string }>('POST', `/api/nodes/${id}/shares`, opts),
  revokeShare: (shareId: string) => request<void>('DELETE', `/api/shares/${shareId}`),

  // public share access
  publicInfo: (t: string, pw?: string) =>
    request<{ node: NodeDto; children?: NodeDto[] }>('GET', `/api/s/${enc(t)}`, undefined, {
      auth: false,
      headers: pw ? { 'x-share-password': pw } : {},
    }),
  publicChildren: (t: string, id: string, pw?: string) =>
    request<{ children: NodeDto[] }>('GET', `/api/s/${enc(t)}/nodes/${id}/children`, undefined, {
      auth: false,
      headers: pw ? { 'x-share-password': pw } : {},
    }),
};

/** Start a native browser download (streamed, with the browser's own progress UI). */
export function startDownload(url: string): void {
  const a = document.createElement('a');
  a.href = url;
  a.rel = 'noopener';
  document.body.append(a);
  a.click();
  a.remove();
}

export async function downloadNode(id: string, version?: number): Promise<void> {
  const { url } = await api.downloadLink(id, version);
  startDownload(url);
}

/** Public download. Password-protected links need a header, so they are fetched as a blob. */
export async function downloadPublic(t: string, node: NodeDto, pw?: string): Promise<void> {
  const url = `/api/s/${enc(t)}/nodes/${node.id}/content`;
  if (!pw) return startDownload(url);
  const res = await fetch(url, { headers: { 'x-share-password': pw } });
  if (!res.ok) throw await toError(res);
  const href = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = href;
  a.download = node.name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 30_000);
}

/** Fetch a file's bytes as a blob (for in-page preview). Public links with a password need the header. */
export async function fetchBlob(url: string, headers?: Record<string, string>): Promise<Blob> {
  const res = await fetch(url, { headers });
  if (!res.ok) throw await toError(res);
  return res.blob();
}

export async function fetchNodeBlob(id: string): Promise<Blob> {
  const { url } = await api.downloadLink(id);
  return fetchBlob(url);
}

export const fetchPublicBlob = (t: string, nodeId: string, pw?: string) =>
  fetchBlob(`/api/s/${enc(t)}/nodes/${nodeId}/content`, pw ? { 'x-share-password': pw } : undefined);

/** Upload with progress (fetch cannot report upload progress). */
export function uploadFile(
  folderId: string,
  file: File,
  onProgress: (loaded: number, total: number) => void,
  signal?: AbortSignal,
): Promise<{ node: NodeDto; unchanged: boolean }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `/api/nodes/${folderId}/files?name=${enc(file.name)}`);
    if (token) xhr.setRequestHeader('authorization', `Bearer ${token}`);
    xhr.setRequestHeader('content-type', file.type || 'application/octet-stream');
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded, e.total);
    xhr.onload = () => {
      let json: any = null;
      try {
        json = JSON.parse(xhr.responseText);
      } catch {
        /* non-JSON error body */
      }
      if (xhr.status >= 200 && xhr.status < 300) return resolve(json);
      if (xhr.status === 401) onUnauthorized();
      reject(new ApiError(xhr.status, json?.error?.code ?? 'error', json?.error?.message ?? xhr.statusText));
    };
    xhr.onerror = () => reject(new ApiError(0, 'network', 'Network error'));
    xhr.onabort = () => reject(new ApiError(0, 'aborted', 'Cancelled'));
    signal?.addEventListener('abort', () => xhr.abort());
    xhr.send(file);
  });
}

// ------------------------------------------------------------------ resumable uploads (tus 1.0)

/** Files larger than this use resumable chunked upload; smaller ones a single PUT. */
export const RESUMABLE_THRESHOLD = 8 * 1024 * 1024;
const CHUNK_SIZE = 8 * 1024 * 1024;
const MAX_RETRIES = 6;

export type UploadPhase = 'uploading' | 'resumed' | 'retrying' | 'processing' | 'paused';

const aborted = () => new ApiError(0, 'aborted', 'Cancelled');

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(aborted());
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), reject(aborted())), { once: true });
  });
}

const b64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));
const tusAuth = (): Record<string, string> => ({ 'Tus-Resumable': '1.0.0', ...(token ? { authorization: `Bearer ${token}` } : {}) });

// Remember in-flight uploads so re-selecting the same file after a reload resumes it.
const store = {
  get: (k: string) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k: string, v: string) => {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* ignore */
    }
  },
  del: (k: string) => {
    try {
      localStorage.removeItem(k);
    } catch {
      /* ignore */
    }
  },
};

interface TusState {
  offset: number;
  status: 'uploading' | 'processing' | 'done' | 'error';
  nodeId: string | null;
  error: string | null;
}

/** Ask the server where an upload stands. `null` = it no longer exists (expired / deleted). */
async function tusHead(url: string, signal?: AbortSignal): Promise<TusState | null> {
  let res: Response;
  try {
    res = await fetch(url, { method: 'HEAD', headers: tusAuth(), signal });
  } catch (e) {
    if (signal?.aborted) throw aborted();
    throw new ApiError(0, 'network', 'Network error');
  }
  if (res.status === 404 || res.status === 410) return null;
  if (res.status === 401) onUnauthorized();
  if (!res.ok) throw new ApiError(res.status, 'error', res.statusText);
  return {
    offset: Number(res.headers.get('upload-offset') ?? 0),
    status: (res.headers.get('upload-status') as TusState['status']) ?? 'uploading',
    nodeId: res.headers.get('upload-node-id'),
    error: res.headers.get('upload-error'),
  };
}

function tusPatch(
  url: string,
  offset: number,
  chunk: Blob,
  onProgress: (loaded: number) => void,
  signal?: AbortSignal,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PATCH', url);
    for (const [k, v] of Object.entries(tusAuth())) xhr.setRequestHeader(k, v);
    xhr.setRequestHeader('Upload-Offset', String(offset));
    xhr.setRequestHeader('Content-Type', 'application/offset+octet-stream');
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded);
    xhr.onload = () => {
      if (xhr.status === 204) return resolve(Number(xhr.getResponseHeader('Upload-Offset')));
      if (xhr.status === 401) onUnauthorized();
      let code = 'error';
      try {
        code = JSON.parse(xhr.responseText)?.error?.code ?? code;
      } catch {
        /* not JSON */
      }
      reject(new ApiError(xhr.status, code, xhr.statusText));
    };
    xhr.onerror = () => reject(new ApiError(0, 'network', 'Network error'));
    xhr.onabort = () => reject(aborted());
    signal?.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(chunk);
  });
}

/**
 * Chunked, resumable upload. Survives dropped connections (automatic retry from the server's
 * offset) and page reloads (re-select the same file to continue).
 */
export async function uploadResumable(
  folderId: string,
  file: File,
  o: {
    onProgress: (loaded: number, total: number) => void;
    onPhase: (p: UploadPhase) => void;
    signal?: AbortSignal;
    pause?: PauseControl;
  },
): Promise<{ node: NodeDto; unchanged: boolean }> {
  const fp = `fs.tus:${folderId}:${file.name}:${file.size}:${file.lastModified}`;
  let url = store.get(fp);
  let state: TusState | null = null;

  if (url) {
    state = await tusHead(url, o.signal).catch(() => null);
    if (!state) {
      store.del(fp);
      url = null;
    } else if (state.status === 'uploading' && state.offset > 0) {
      o.onPhase('resumed');
    }
  }

  if (!url) {
    const res = await fetch('/api/uploads', {
      method: 'POST',
      signal: o.signal,
      headers: {
        ...tusAuth(),
        'Upload-Length': String(file.size),
        'Upload-Metadata': `filename ${b64(file.name)},parent ${b64(folderId)},filetype ${b64(file.type || 'application/octet-stream')}`,
      },
    }).catch(() => {
      throw o.signal?.aborted ? aborted() : new ApiError(0, 'network', 'Network error');
    });
    if (!res.ok) {
      if (res.status === 401) onUnauthorized();
      throw await toError(res);
    }
    url = res.headers.get('location')!;
    store.set(fp, url);
    state = { offset: 0, status: 'uploading', nodeId: null, error: null };
  }

  try {
    let attempts = 0;
    while (state!.status === 'uploading' && state!.offset < file.size) {
      if (o.signal?.aborted) throw aborted();
      if (o.pause?.paused) {
        // Bytes already received stay on the server; on resume continue from *its* offset.
        o.onPhase('paused');
        await o.pause.wait(o.signal, aborted);
        const s = await tusHead(url, o.signal).catch(() => undefined);
        if (s === null) throw new ApiError(404, 'not_found', 'Upload expired');
        if (s) state = s;
        o.onProgress(state!.offset, file.size);
        o.onPhase('uploading');
        continue;
      }
      const from = state!.offset;
      // Pausing aborts only this chunk's request, never the upload itself.
      const chunkCtl = new AbortController();
      const stop = () => chunkCtl.abort();
      o.signal?.addEventListener('abort', stop, { once: true });
      const offPause = o.pause?.onPause(stop);
      try {
        const next = await tusPatch(
          url,
          from,
          file.slice(from, Math.min(from + CHUNK_SIZE, file.size)),
          (loaded) => o.onProgress(from + loaded, file.size),
          chunkCtl.signal,
        );
        state = { ...state!, offset: next };
        attempts = 0;
        o.onProgress(next, file.size);
        o.onPhase('uploading');
      } catch (e) {
        if (o.pause?.paused && !o.signal?.aborted && e instanceof ApiError && e.code === 'aborted') {
          const s = await tusHead(url, o.signal).catch(() => undefined);
          if (s) state = s;
          continue; // top of the loop parks us until resume
        }
        const status = e instanceof ApiError ? e.status : 0;
        const retryable = status === 0 || status === 409 || status === 429 || status >= 500;
        if ((e instanceof ApiError && e.code === 'aborted') || !retryable || ++attempts > MAX_RETRIES) throw e;
        o.onPhase('retrying');
        await sleep(Math.min(1000 * 2 ** attempts, 15000), o.signal);
        // The server may have kept part of the failed chunk: continue from *its* offset.
        const s = await tusHead(url, o.signal).catch(() => undefined);
        if (s === null) throw new ApiError(404, 'not_found', 'Upload expired');
        if (s) state = s;
      } finally {
        o.signal?.removeEventListener('abort', stop);
        offPause?.();
      }
    }

    // All bytes are on the server; it now hashes / stores them in the background.
    o.onPhase('processing');
    o.onProgress(file.size, file.size);
    for (;;) {
      const s = await tusHead(url, o.signal);
      if (!s) throw new ApiError(404, 'not_found', 'Upload expired');
      if (s.status === 'error') throw new ApiError(422, s.error ?? 'error', 'Processing failed');
      if (s.status === 'done' && s.nodeId) {
        store.del(fp);
        return { node: (await api.node(s.nodeId)).node, unchanged: false };
      }
      await sleep(600, o.signal);
    }
  } catch (e) {
    if (e instanceof ApiError && e.code === 'aborted') {
      // User cancelled: free the server-side staging data and forget it.
      store.del(fp);
      void fetch(url, { method: 'DELETE', headers: tusAuth() }).catch(() => {});
    } else if (e instanceof ApiError && e.status !== 0) {
      store.del(fp); // permanent failure: do not try to resume a dead upload next time
    } // network failures keep the fingerprint so re-selecting the file resumes
    throw e;
  }
}
