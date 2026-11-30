import type { AddressInfo } from 'node:net';
import ldap from 'ldapjs';

export const BASE = 'dc=corp,dc=example';
export const SVC = { dn: `cn=svc,${BASE}`, pw: 'svc-secret' };

export interface FakeUser {
  dn: string;
  password: string;
  attrs: Record<string, string | string[]>;
}

const staff = `cn=staff,ou=groups,${BASE}`;
const admins = `cn=admins,ou=groups,${BASE}`;
const nestedParent = `cn=everyone,ou=groups,${BASE}`;

const person = (uid: string, extra: Record<string, string | string[]> = {}): FakeUser => ({
  dn: `uid=${uid},ou=people,${BASE}`,
  password: `${uid}-pw`,
  attrs: {
    objectClass: 'inetOrgPerson',
    uid,
    mail: `${uid}@corp.example`,
    displayName: uid[0]!.toUpperCase() + uid.slice(1),
    entryUUID: `uuid-${uid}`,
    ...extra,
  },
});

export const USERS: FakeUser[] = [
  person('alice', { memberOf: [staff] }),
  person('bob', { memberOf: [staff, admins] }),
  person('eve'), // valid account, in no group
  { ...person('dup1'), attrs: { ...person('dup1').attrs, uid: 'dup' } },
  { ...person('dup2'), attrs: { ...person('dup2').attrs, uid: 'dup' } },
  person('noid', { entryUUID: [] as string[] }),
  { ...person('upnonly'), attrs: { ...person('upnonly').attrs, mail: [] as string[], userPrincipalName: 'upnonly@corp.example' } },
  person('nested', { memberOf: [`cn=sub,ou=groups,${BASE}`] }), // member of sub, which is inside "everyone"
];
/** group -> parent groups, for the AD "in chain" rule. */
const PARENTS: Record<string, string[]> = { [`cn=sub,ou=groups,${BASE}`]: [nestedParent] };

const norm = (dn: string) => dn.toLowerCase().replace(/\s*,\s*/g, ',');

function inChain(user: FakeUser, groupDn: string): boolean {
  const seen = new Set<string>();
  const todo = [...(([] as string[]).concat((user.attrs.memberOf as string[]) ?? []))];
  while (todo.length) {
    const g = norm(todo.pop()!);
    if (seen.has(g)) continue;
    seen.add(g);
    if (g === norm(groupDn)) return true;
    todo.push(...(PARENTS[g] ?? []));
  }
  return false;
}

export interface FakeLdap {
  url: string;
  binds: Array<{ dn: string; empty: boolean }>;
  close(): Promise<void>;
}

/** An in-process LDAP server: just enough bind + search to exercise the authenticator. */
export async function startFakeLdap(opts: { svcPassword?: string } = {}): Promise<FakeLdap> {
  const server = ldap.createServer();
  const binds: FakeLdap['binds'] = [];
  const svcPw = opts.svcPassword ?? SVC.pw;

  server.bind(BASE, (req: any, res: any, next: any) => {
    const dn = norm(req.dn.toString());
    const pw: string = req.credentials ?? '';
    binds.push({ dn, empty: pw === '' });
    // Like many real servers: a bind with a DN and an EMPTY password is an "unauthenticated bind" that succeeds.
    if (pw === '') {
      res.end();
      return next();
    }
    if (dn === norm(SVC.dn)) return pw === svcPw ? (res.end(), next()) : next(new ldap.InvalidCredentialsError());
    const u = USERS.find((x) => norm(x.dn) === dn);
    if (u && u.password === pw) {
      res.end();
      return next();
    }
    return next(new ldap.InvalidCredentialsError());
  });

  server.search(BASE, (req: any, res: any, next: any) => {
    const filterStr: string = req.filter.toString();
    const chain = /memberOf:1\.2\.840\.113556\.1\.4\.1941:=(.+)\)$/.exec(filterStr);
    for (const u of USERS) {
      const baseScope = req.scope === 'base' || req.scope === 0 || req.scope === 'baseObject';
      if (baseScope && norm(u.dn) !== norm(req.dn.toString())) continue;
      const attributes: Record<string, string | string[]> = {};
      // ldapjs lower-cases the requested attribute names and matches them case-sensitively, so emit lower-case names
      // (real servers are case-insensitive; the authenticator under test is too).
      for (const [k, v] of Object.entries(u.attrs)) if (!(Array.isArray(v) && v.length === 0)) attributes[k.toLowerCase()] = v;
      const match = chain ? inChain(u, chain[1]!.replace(/\\([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))) : req.filter.matches(attributes, false); // false = attribute names are case-insensitive, like real servers
      if (match) res.send({ dn: u.dn, attributes });
    }
    res.end();
    return next();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = ((server as any).address() as AddressInfo).port;
  return {
    url: `ldap://127.0.0.1:${port}`,
    binds,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
