import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ssoConfigFromEnv, type LdapConfig } from '../src/config';
import { buildUserFilter, escapeFilterValue, LdapAuthenticator } from '../src/ldap';
import { BASE, SVC, startFakeLdap, type FakeLdap } from './fake-ldap';

let dir: FakeLdap;
beforeAll(async () => {
  dir = await startFakeLdap();
});
afterAll(() => dir.close());

const cfg = (over: Partial<LdapConfig> = {}): LdapConfig => ({
  id: 'ldap',
  label: 'Directory',
  url: dir.url,
  startTls: false,
  rejectUnauthorized: true,
  bindDn: SVC.dn,
  bindPassword: SVC.pw,
  baseDn: BASE,
  userFilter: '(&(objectClass=inetOrgPerson)(uid={{username}}))',
  emailAttrs: ['mail', 'userPrincipalName'],
  nameAttrs: ['displayName', 'cn'],
  idAttr: 'entryUUID',
  idBinary: false,
  stripDomainPrefix: false,
  nestedGroups: false,
  timeoutMs: 3000,
  autoProvision: true,
  linkByEmail: false,
  ...over,
});
const auth = (over: Partial<LdapConfig> = {}) => new LdapAuthenticator(cfg(over));

describe('filter escaping', () => {
  it('escapes RFC 4515 specials so input can never change the filter', () => {
    expect(escapeFilterValue('a*b(c)d\\e\u0000')).toBe('a\\2ab\\28c\\29d\\5ce\\00');
    expect(buildUserFilter('(uid={{username}})', 'x)(uid=*')).toBe('(uid=x\\29\\28uid=\\2a)');
    expect(buildUserFilter('(uid={{username}})', '$&')).toBe('(uid=$&)'); // no replace() special patterns
  });
});

describe('LdapAuthenticator', () => {
  it('authenticates a directory user and returns a stable subject, email and name', async () => {
    const u = await auth().authenticate('alice', 'alice-pw');
    expect(u).toMatchObject({ subject: 'uuid-alice', email: 'alice@corp.example', name: 'Alice', isAdmin: undefined });
    expect(u.dn).toBe(`uid=alice,ou=people,${BASE}`);
  });

  it('rejects a wrong password and an unknown user with the same error', async () => {
    await expect(auth().authenticate('alice', 'nope')).rejects.toMatchObject({ status: 401, code: 'invalid_credentials' });
    await expect(auth().authenticate('ghost', 'whatever')).rejects.toMatchObject({ status: 401, code: 'invalid_credentials' });
  });

  it('never attempts a bind with an empty password (servers treat it as anonymous success)', async () => {
    const before = dir.binds.length;
    await expect(auth().authenticate('alice', '')).rejects.toMatchObject({ status: 401 });
    expect(dir.binds.slice(before).some((b) => b.empty)).toBe(false);
    // sanity check that the fake really would have accepted it
    expect(dir.binds.slice(before).filter((b) => b.dn.startsWith('uid=alice'))).toHaveLength(0);
  });

  it('is not injectable through the username', async () => {
    for (const evil of ['*', 'alice)(uid=*', '*)(objectClass=*', 'ali*', '\\2a']) {
      await expect(auth().authenticate(evil, 'alice-pw')).rejects.toMatchObject({ code: 'invalid_credentials' });
    }
    await expect(auth().authenticate('  ', 'x')).rejects.toMatchObject({ code: 'invalid_credentials' });
    await expect(auth().authenticate('a\nb', 'x')).rejects.toMatchObject({ code: 'invalid_credentials' });
    await expect(auth().authenticate('a'.repeat(300), 'x')).rejects.toMatchObject({ code: 'invalid_credentials' });
  });

  it('refuses to guess when the filter matches several entries', async () => {
    await expect(auth().authenticate('dup', 'dup1-pw')).rejects.toMatchObject({ status: 403, code: 'ambiguous_account' });
  });

  it('enforces the required group only after the password is proven; maps the admin group', async () => {
    const g = { requiredGroupDn: `cn=staff,ou=groups,${BASE}`, adminGroupDn: `cn=admins,ou=groups,${BASE}` };
    expect(await auth(g).authenticate('alice', 'alice-pw')).toMatchObject({ isAdmin: false });
    expect(await auth(g).authenticate('bob', 'bob-pw')).toMatchObject({ isAdmin: true });
    await expect(auth(g).authenticate('eve', 'eve-pw')).rejects.toMatchObject({ status: 403, code: 'not_allowed' });
    // someone without the password learns nothing about group membership
    await expect(auth(g).authenticate('eve', 'wrong')).rejects.toMatchObject({ status: 401 });
  });

  it('resolves nested groups with the AD matching rule when enabled', async () => {
    const g = { requiredGroupDn: `cn=everyone,ou=groups,${BASE}` };
    await expect(auth({ ...g, nestedGroups: false }).authenticate('nested', 'nested-pw')).rejects.toMatchObject({ code: 'not_allowed' });
    expect(await auth({ ...g, nestedGroups: true }).authenticate('nested', 'nested-pw')).toMatchObject({ subject: 'uuid-nested' });
    await expect(auth({ ...g, nestedGroups: true }).authenticate('eve', 'eve-pw')).rejects.toMatchObject({ code: 'not_allowed' });
  });

  it('falls back through the email attribute list', async () => {
    expect((await auth().authenticate('upnonly', 'upnonly-pw')).email).toBe('upnonly@corp.example');
  });

  it('fails closed when a user has no immutable id attribute', async () => {
    await expect(auth().authenticate('noid', 'noid-pw')).rejects.toMatchObject({ status: 502, code: 'directory_misconfigured' });
  });

  it('reports an unavailable directory without leaking details (bad service password, server down)', async () => {
    await expect(auth({ bindPassword: 'wrong' }).authenticate('alice', 'alice-pw')).rejects.toMatchObject({ status: 502, code: 'directory_unavailable' });
    await expect(auth({ url: 'ldap://127.0.0.1:1' }).authenticate('alice', 'alice-pw')).rejects.toMatchObject({ status: 502, code: 'directory_unavailable' });
  });

  it('accepts DOMAIN\\user only when stripping is enabled (Active Directory)', async () => {
    await expect(auth().authenticate('CORP\\alice', 'alice-pw')).rejects.toMatchObject({ status: 401 });
    expect((await auth({ stripDomainPrefix: true }).authenticate('CORP\\alice', 'alice-pw')).subject).toBe('uuid-alice');
  });
});

describe('LDAP environment parsing', () => {
  const env = { FS_LDAP_URL: 'ldaps://dc.corp.example', FS_LDAP_BASE_DN: BASE };
  it('applies the Active Directory preset (enabled accounts only, objectGUID, nested groups)', () => {
    const c = ssoConfigFromEnv({ ...env, FS_LDAP_PRESET: 'ad' })!.ldap!;
    expect(c.idAttr).toBe('objectGUID');
    expect(c.nestedGroups).toBe(true);
    expect(c.stripDomainPrefix).toBe(true);
    expect(c.userFilter).toContain('(!(userAccountControl:1.2.840.113556.1.4.803:=2))');
    expect(buildUserFilter(c.userFilter, 'jsmith')).toContain('(sAMAccountName=jsmith)');
  });
  it('refuses unsafe or incomplete configuration', () => {
    expect(() => ssoConfigFromEnv({ ...env, FS_LDAP_URL: 'ldap://dc' })).toThrow(/unencrypted/);
    expect(() => ssoConfigFromEnv({ ...env, FS_LDAP_URL: 'ldap://dc', FS_LDAP_STARTTLS: 'true' })).not.toThrow();
    expect(() => ssoConfigFromEnv({ FS_LDAP_URL: 'ldaps://dc' })).toThrow(/BASE_DN/);
    expect(() => ssoConfigFromEnv({ ...env, FS_LDAP_BIND_DN: 'cn=x' })).toThrow(/BIND_PASSWORD/);
    expect(() => ssoConfigFromEnv({ ...env, FS_LDAP_PRESET: 'custom' })).toThrow(/USER_FILTER/);
    expect(() => ssoConfigFromEnv({ ...env, FS_LDAP_USER_FILTER: '(uid=x)' })).toThrow(/\{\{username\}\}/);
    expect(() => ssoConfigFromEnv({ ...env, FS_LDAP_PRESET: 'nope' })).toThrow(/PRESET/);
    expect(ssoConfigFromEnv({})).toBeUndefined();
  });
});
