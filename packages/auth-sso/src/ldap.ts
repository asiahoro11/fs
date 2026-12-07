import { Client, InvalidCredentialsError } from 'ldapts';
import { AppError } from '@fs/core';
import type { LdapConfig } from './config';

export interface DirectoryUser {
  dn: string;
  subject: string;
  email: string;
  name: string;
  /** Defined only when an admin group is configured. */
  isAdmin?: boolean;
}

/** RFC 4515 §3: escape the characters that are special inside a filter value. */
export function escapeFilterValue(v: string): string {
  return v.replace(/[\\*()\u0000]/g, (ch) => '\\' + ch.charCodeAt(0).toString(16).padStart(2, '0'));
}

export function buildUserFilter(template: string, username: string): string {
  // split/join, not replace(): a username containing "$&" must not be interpreted.
  return template.split('{{username}}').join(escapeFilterValue(username));
}

const MATCHING_RULE_IN_CHAIN = '1.2.840.113556.1.4.1941';

/** Printable ASCII/Unicode only; keeps control characters and absurd lengths out of filters and logs. */
function cleanUsername(raw: string, cfg: LdapConfig): string {
  let u = raw.trim();
  if (cfg.stripDomainPrefix) {
    const i = u.indexOf('\\');
    if (i > 0) u = u.slice(i + 1);
  }
  if (!u || u.length > 256 || /[\u0000-\u001f\u007f]/.test(u)) throw invalid();
  return u;
}
const invalid = () => new AppError(401, 'invalid_credentials', 'Invalid username or password');

const first = (v: unknown, binary: boolean): string => {
  const x = Array.isArray(v) ? v[0] : v;
  if (x === undefined || x === null) return '';
  if (Buffer.isBuffer(x)) return binary ? x.toString('hex') : x.toString('utf8').trim();
  return String(x).trim();
};
const pick = (attrs: Record<string, unknown>, names: string[], binary = false): string => {
  for (const n of names) {
    const key = Object.keys(attrs).find((k) => k.toLowerCase() === n.toLowerCase());
    const v = key ? first(attrs[key], binary) : '';
    if (v) return v;
  }
  return '';
};

export class LdapAuthenticator {
  constructor(private readonly cfg: LdapConfig) {}

  private client(): Client {
    const c = this.cfg;
    return new Client({
      url: c.url,
      timeout: c.timeoutMs,
      connectTimeout: c.timeoutMs,
      // Only for ldaps://. Passing tlsOptions for a plain ldap:// URL makes the client start a TLS
      // handshake against a non-TLS port (STARTTLS options are given to startTLS() instead).
      ...(/^ldaps:/i.test(c.url) ? { tlsOptions: { ca: c.caPem, rejectUnauthorized: c.rejectUnauthorized } } : {}),
    });
  }

  private async open(): Promise<Client> {
    const c = this.client();
    if (this.cfg.startTls) await c.startTLS({ ca: this.cfg.caPem, rejectUnauthorized: this.cfg.rejectUnauthorized });
    return c;
  }

  /** Can the service account sign in? Used by the admin page's "test" button. Throws a message that never holds the password. */
  async check(): Promise<void> {
    const svc = await this.open().catch((e) => this.unavailable(e));
    try {
      if (this.cfg.bindDn) await svc.bind(this.cfg.bindDn, this.cfg.bindPassword!).catch((e) => this.unavailable(e));
    } finally {
      await svc.unbind().catch(() => {});
    }
  }

  /**
   * Verify a directory username + password. Steps: bind as the service account, find exactly one
   * user entry, then bind AS THAT USER with the supplied password (the only proof of the password).
   * Throws AppError 401 for bad credentials, 403 when not allowed, 502 when the directory is unreachable.
   */
  async authenticate(rawUsername: string, password: string): Promise<DirectoryUser> {
    const cfg = this.cfg;
    const username = cleanUsername(rawUsername, cfg);
    // An empty password makes many servers treat the bind as ANONYMOUS and report success. Never allow it.
    if (!password || password.length > 1024 || password.includes('\u0000')) throw invalid();

    const svc = await this.open().catch((e) => this.unavailable(e));
    try {
      if (cfg.bindDn) await svc.bind(cfg.bindDn, cfg.bindPassword!).catch((e) => this.unavailable(e));

      // Attribute names are case-insensitive in LDAP; ask in lower case and read the reply case-insensitively.
      const attributes = [...new Set([cfg.idAttr, ...cfg.emailAttrs, ...cfg.nameAttrs].map((a) => a.toLowerCase()))];
      // ldapts only keeps binary values intact (objectGUID!) for attributes it is told about, matching the
      // name the SERVER returns, whose case we do not control. Cover the usual spellings.
      const binaryAttrs = cfg.idBinary ? [...new Set([cfg.idAttr, cfg.idAttr.toLowerCase(), 'objectGUID'])] : [];
      let entries;
      try {
        ({ searchEntries: entries } = await svc.search(cfg.baseDn, {
          scope: 'sub',
          filter: buildUserFilter(cfg.userFilter, username),
          attributes,
          sizeLimit: 2,
          timeLimit: Math.ceil(cfg.timeoutMs / 1000),
          explicitBufferAttributes: binaryAttrs,
        }));
      } catch (e) {
        if ((e as Error).name === 'SizeLimitExceededError') throw this.ambiguous(username);
        return this.unavailable(e);
      }
      if (entries.length === 0) throw invalid();
      if (entries.length > 1) throw this.ambiguous(username);
      const entry = entries[0]!;

      // The decisive step: the directory itself checks the password.
      const userClient = await this.open().catch((e) => this.unavailable(e));
      try {
        await userClient.bind(entry.dn, password);
      } catch (e) {
        if (e instanceof InvalidCredentialsError) throw invalid();
        return this.unavailable(e);
      } finally {
        await userClient.unbind().catch(() => {});
      }

      const attrs = entry as unknown as Record<string, unknown>;
      const subject = pick(attrs, [cfg.idAttr], cfg.idBinary);
      if (!subject) throw new AppError(502, 'directory_misconfigured', `The directory entry has no ${cfg.idAttr} attribute`);
      const email = pick(attrs, cfg.emailAttrs);
      const name = pick(attrs, cfg.nameAttrs);

      if (cfg.requiredGroupDn && !(await this.isMember(svc, entry.dn, cfg.requiredGroupDn))) {
        throw new AppError(403, 'not_allowed', 'This account is not allowed to use this service');
      }
      const isAdmin = cfg.adminGroupDn ? await this.isMember(svc, entry.dn, cfg.adminGroupDn) : undefined;
      return { dn: entry.dn, subject, email, name, isAdmin };
    } finally {
      await svc.unbind().catch(() => {});
    }
  }

  /** Group membership via a base-scope search on the user's own entry (works with memberOf / AD). */
  private async isMember(svc: Client, userDn: string, groupDn: string): Promise<boolean> {
    const g = escapeFilterValue(groupDn);
    const filter = this.cfg.nestedGroups ? `(memberOf:${MATCHING_RULE_IN_CHAIN}:=${g})` : `(memberOf=${g})`;
    try {
      const { searchEntries } = await svc.search(userDn, { scope: 'base', filter, attributes: ['dn'], sizeLimit: 1 });
      return searchEntries.length > 0;
    } catch (e) {
      if ((e as Error).name === 'NoSuchObjectError') return false;
      return this.unavailable(e);
    }
  }

  private ambiguous(username: string): AppError {
    console.error(`[ldap] filter matched more than one entry for a username (length ${username.length}); refusing to guess`);
    return new AppError(403, 'ambiguous_account', 'More than one directory entry matches this username');
  }

  /** Log the real cause for the operator; show the user only that the directory is unavailable. */
  private unavailable(e: unknown): never {
    console.error('[ldap] directory error:', (e as Error)?.message ?? e);
    throw new AppError(502, 'directory_unavailable', 'The directory service is unavailable');
  }
}
