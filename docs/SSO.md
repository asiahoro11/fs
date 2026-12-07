# Single sign-on: LDAP / Active Directory and OpenID Connect

`@fs/auth-sso` adds two sign-in methods next to the built-in email + password login:

| Method | For | How it works |
|---|---|---|
| **LDAP / Active Directory** | Windows domains, OpenLDAP, FreeIPA, 389-ds | The user types a directory username + password; the server finds the user with a service account and then **binds as that user** to prove the password. |
| **OpenID Connect (OAuth 2.0 code flow + PKCE)** | Microsoft Entra ID (Azure AD), Okta, Keycloak, Google, Authentik, … | The user is redirected to the provider and back; the ID token is verified (signature, issuer, audience, expiry, nonce). |

**Not included:** SAML 2.0 (most providers that offer SAML also offer OIDC — prefer that), Kerberos / Windows
integrated sign-in (no password prompt), SCIM provisioning, syncing directory groups into `fs` groups,
OIDC single logout. Logging out of `fs` ends only the `fs` session.

> **Status.** Everything here is covered by automated tests that run against an in-process fake LDAP server
> and a mock OIDC provider, and was clicked through in a browser against those fakes. It has **not** been run
> against a real Active Directory, Entra tenant, Okta or Keycloak by the authors. Use the checklist at the end
> before relying on it.

## Setting it up in the web app

As an administrator open **Admin > Advanced > Sign-in (SSO / OAuth)**. The page lists the ways people can sign in; click
**OAuth / OpenID Connect** or **LDAP / Active Directory** to open its settings page (pick Google, Microsoft or Keycloak to
fill in the issuer address, copy the redirect URI to the provider's console, press **Test**, then **Save**). Changes apply at once,
without a restart.

* What you save there **replaces** the matching `FS_OIDC_*` / `FS_LDAP_*` variables for that method; removing it brings the
  variables back. Client secrets and the LDAP service-account password are stored encrypted and are never shown again
  (leave the field empty to keep the saved one).
* The page applies the same checks as the variables below, so every rule in this document holds for both.
* `FS_PUBLIC_URL` (and, for production, `https`) must still be set on the server: it builds the redirect URI.
* If password sign-in is off (`FS_LOCAL_LOGIN=false`) the last remaining method cannot be removed from the page.
* `FS_SSO_ADMIN_EMAILS` and `FS_SSO_SESSION_HOURS` stay server settings.

The variables below remain fully supported (Docker, Kubernetes, config management).

## How people are matched to accounts (read this first)

* A person is identified by an **immutable id from the provider** — the OIDC `sub`, or the LDAP `objectGUID`
  (AD) / `entryUUID` (OpenLDAP) — **never by email**. Emails can be changed and, at some providers (notably
  Entra ID), are not verified, so matching by email would allow account takeover.
* First sign-in **creates** the local user (disable with `…_AUTO_PROVISION=false`). Later sign-ins reuse it; the
  display name follows the directory, the email (the key used when sharing by email) is left as it was.
* If a **local password account with the same email already exists**, sign-in is refused with
  "account exists" — it is never merged silently. To migrate existing local users, set
  `FS_LDAP_LINK_BY_EMAIL=true` / `FS_OIDC_LINK_BY_EMAIL=true`: the identity is then attached to the existing
  account, **only** when the provider vouches for the address (LDAP: always; OIDC: standard `email` claim with
  `email_verified: true`). Only enable it if you trust who can edit email attributes at the provider.
* **Nobody becomes an administrator by signing in first.** Admins come from a directory group
  (`FS_LDAP_ADMIN_GROUP_DN`), an OIDC claim (`FS_OIDC_ADMIN_CLAIM` + `FS_OIDC_ADMIN_VALUE`), or the e-mail
  allow-list `FS_SSO_ADMIN_EMAILS`. A group/claim mapping is re-applied at every login (so removing someone from
  the group demotes them at their next login); the e-mail list can only promote. To bootstrap an SSO-only
  instance, put the first admin in one of these.
* SSO users get a random password nobody knows, so they cannot sign in locally.

## Common settings

| env | default | |
|---|---|---|
| `FS_PUBLIC_URL` | – | **Required for OIDC.** Externally visible base URL, e.g. `https://files.example.com`. The OIDC redirect URI is `<FS_PUBLIC_URL>/api/auth/oidc/callback`. |
| `FS_LOCAL_LOGIN` | `true` | `false` turns off email + password login **and** sign-up (SSO only). The server refuses to start with `false` and no SSO configured. Existing local admins can no longer sign in then — make sure an SSO admin exists first. |
| `FS_SSO_SESSION_HOURS` | `12` | Lifetime of SSO sessions. Deliberately short: disabling a user in the directory does **not** end sessions already issued here; they simply expire. Lower it for tighter control. |
| `FS_SSO_ADMIN_EMAILS` | – | Comma-separated emails that are made administrators on sign-in. |
| `FS_TRUST_PROXY` | `false` | See the main README; needed so rate limits key on the real client address behind a proxy. |

Secrets can be given as `FS_LDAP_BIND_PASSWORD_FILE` / `FS_OIDC_CLIENT_SECRET_FILE` (path to a file, e.g. a
Docker/Kubernetes secret) instead of in the environment.

## Active Directory

```bash
FS_LDAP_URL=ldaps://dc1.corp.example.com:636
FS_LDAP_PRESET=ad
FS_LDAP_BASE_DN="DC=corp,DC=example,DC=com"
FS_LDAP_BIND_DN="CN=svc-fs,OU=Service Accounts,DC=corp,DC=example,DC=com"
FS_LDAP_BIND_PASSWORD_FILE=/run/secrets/ldap_bind
FS_LDAP_CA_FILE=/etc/ssl/corp-root-ca.pem        # your internal CA, if the DC certificate is not publicly trusted
FS_LDAP_ADMIN_GROUP_DN="CN=FS Admins,OU=Groups,DC=corp,DC=example,DC=com"      # optional
FS_LDAP_REQUIRED_GROUP_DN="CN=FS Users,OU=Groups,DC=corp,DC=example,DC=com"    # optional: who may sign in at all
```

The `ad` preset means:

* user filter: enabled person accounts whose `sAMAccountName` **or** `userPrincipalName` equals what was typed
  (disabled accounts — `userAccountControl` bit 2 — are excluded, so they cannot sign in);
* stable id: `objectGUID` (binary, stored hex-encoded);
* email: `mail`, falling back to `userPrincipalName`; name: `displayName`, falling back to `cn`;
* `CORP\jsmith` is accepted (the domain prefix is ignored — fine for a single domain);
* group checks follow **nested groups** (`LDAP_MATCHING_RULE_IN_CHAIN`).

The **service account** only needs read access to the user and group objects (a normal domain user is enough).
Use a dedicated, non-expiring, low-privilege account. Prefer `ldaps://` (636) or `FS_LDAP_STARTTLS=true`.

## OpenLDAP / FreeIPA / other

```bash
FS_LDAP_URL=ldaps://ldap.example.com
FS_LDAP_PRESET=openldap          # uid=<name>, entryUUID, mail, displayName/cn
FS_LDAP_BASE_DN="dc=example,dc=com"
FS_LDAP_BIND_DN="cn=svc-fs,dc=example,dc=com"
FS_LDAP_BIND_PASSWORD_FILE=/run/secrets/ldap_bind
```

For a different schema use `FS_LDAP_PRESET=custom` and set `FS_LDAP_USER_FILTER` (must contain `{{username}}`; the
typed value is escaped for you), `FS_LDAP_ATTR_ID`, `FS_LDAP_ATTR_EMAIL`, `FS_LDAP_ATTR_NAME`
(comma-separated fallbacks). Group checks use the `memberOf` attribute (on OpenLDAP enable the `memberof` overlay).

All LDAP settings: `FS_LDAP_URL`, `FS_LDAP_PRESET` (`ad`|`openldap`|`custom`), `FS_LDAP_BASE_DN`, `FS_LDAP_BIND_DN`,
`FS_LDAP_BIND_PASSWORD[_FILE]`, `FS_LDAP_USER_FILTER`, `FS_LDAP_ATTR_ID`, `FS_LDAP_ID_BINARY`, `FS_LDAP_ATTR_EMAIL`,
`FS_LDAP_ATTR_NAME`, `FS_LDAP_STRIP_DOMAIN`, `FS_LDAP_REQUIRED_GROUP_DN`, `FS_LDAP_ADMIN_GROUP_DN`,
`FS_LDAP_NESTED_GROUPS`, `FS_LDAP_STARTTLS`, `FS_LDAP_CA_FILE`, `FS_LDAP_TLS_REJECT_UNAUTHORIZED` (keep `true`),
`FS_LDAP_ALLOW_INSECURE` (lab only), `FS_LDAP_TIMEOUT_MS` (8000), `FS_LDAP_AUTO_PROVISION`, `FS_LDAP_LINK_BY_EMAIL`,
`FS_LDAP_LABEL` (text shown on the login page).

## OpenID Connect

Register `fs` at the provider as a **confidential web client** with the redirect URI
`<FS_PUBLIC_URL>/api/auth/oidc/callback`, then:

```bash
FS_PUBLIC_URL=https://files.example.com
FS_OIDC_ISSUER=https://…            # the provider's issuer URL (…/.well-known/openid-configuration lives under it)
FS_OIDC_CLIENT_ID=…
FS_OIDC_CLIENT_SECRET_FILE=/run/secrets/oidc_secret
FS_OIDC_LABEL="Company SSO"          # login button text
```

| Provider | `FS_OIDC_ISSUER` | Notes |
|---|---|---|
| **Microsoft Entra ID** | `https://login.microsoftonline.com/<TENANT-ID>/v2.0` | **Use your tenant id, never `common`/`organizations`** (those are multi-tenant: any tenant's users could sign in). The `email` claim in Entra is not verified and may be missing; set `FS_OIDC_EMAIL_CLAIM=preferred_username` (or `upn`), which comes from your directory. Admins: add the `groups` claim to the app and set `FS_OIDC_ADMIN_CLAIM=groups` / `FS_OIDC_ADMIN_VALUE=<group object id>` (beware the 200-group overage limit). |
| **Google** | `https://accounts.google.com` | Add `FS_OIDC_ALLOWED_DOMAINS=yourcompany.com` or any Google account can sign in. |
| **Okta** | `https://<org>.okta.com` (or a custom authorization server) | Add a `groups` claim to the ID token if you map admins. |
| **Keycloak** | `https://<host>/realms/<realm>` | Add a group-membership mapper to the ID token if you map admins. |

Other settings: `FS_OIDC_SCOPES` (default `openid email profile`), `FS_OIDC_EMAIL_CLAIM`, `FS_OIDC_NAME_CLAIM`,
`FS_OIDC_REQUIRE_VERIFIED_EMAIL` (default `true`; applies to the standard `email` claim), `FS_OIDC_ALLOWED_DOMAINS`,
`FS_OIDC_ADMIN_CLAIM` / `FS_OIDC_ADMIN_VALUE` (set together), `FS_OIDC_AUTO_PROVISION`, `FS_OIDC_LINK_BY_EMAIL`,
`FS_OIDC_ALLOW_INSECURE_HTTP` (local development only; the issuer must otherwise be `https://`).

## Security notes

* **Passwords:** LDAP sign-in rejects empty passwords before contacting the directory (many servers treat an empty
  password as an anonymous bind that "succeeds"), escapes the typed username in the search filter, refuses to
  guess when the filter matches more than one entry, and fails closed when the entry has no stable id.
  Plain `ldap://` without STARTTLS is refused at startup (`FS_LDAP_ALLOW_INSECURE=true` overrides, for labs).
  Wrong-password attempts are rate limited per username (10 / 15 min) and per client IP (the existing limit).
* **Group membership is checked only after the password is proven**, so someone without the password learns
  nothing about who is in a group.
* **OIDC:** PKCE (S256), `state`, `nonce`, a short-lived HttpOnly cookie that binds the callback to the browser
  that started the login (blocks login-CSRF), single-use pending logins (10 min), and a **one-time code** that
  hands the finished session to the web page — the session token is never placed in a URL or in history.
* Errors shown to the user are generic (the real cause is in the server log); the directory/IdP is not
  described in responses.
* Put `fs` behind HTTPS in production (set `FS_PUBLIC_URL` to the https URL so the cookie is `Secure`).
* A provider outage only blocks that provider's sign-in; local login (if enabled) keeps working. Keep at least
  one local admin as a break-glass account unless you are certain of your SSO availability.

## Verify your setup (before relying on it)

1. Start the server and read the log: a wrong setting stops it with a message; `single sign-on enabled` appears
   otherwise. `GET /api/auth/providers` lists what the login page will show.
2. **LDAP:** sign in as a normal user, as a disabled user (must fail), with a wrong password (must fail) and with an
   empty password (must fail). If you use groups: a member and a non-member of the required group, and an admin.
3. Confirm TLS: with `ldaps://`, the connection must fail if you point `FS_LDAP_CA_FILE` at the wrong CA
   (don't "fix" that with `FS_LDAP_TLS_REJECT_UNAUTHORIZED=false`).
4. **OIDC:** complete a sign-in; check the user's email/name in the app; sign in from a *second* browser using the
   same account; try a user from another tenant/domain (must fail with your tenant/domain settings).
5. Rename a user in the directory and sign in again: it must still be the same `fs` account.
6. Disable a user in the directory: they can no longer start a new session, and the existing one expires within
   `FS_SSO_SESSION_HOURS`.
