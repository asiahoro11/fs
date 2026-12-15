# Editions: community and Pro

**English** · [繁體中文](EDITIONS.zh-TW.md)

This repository is the **community edition**.

| | Community (this repository) | Pro |
|---|---|---|
| Files, folders, versions, trash, sharing, groups, quotas | yes | yes |
| Two-step verification, sign-up approval, mail | yes | yes |
| OnlyOffice editing, S3 storage, PostgreSQL | yes | yes |
| Single sign-on (LDAP / Active Directory, OpenID Connect) | no | yes |
| Cloud sync (Google Drive, OneDrive) | no | yes |
| Mounting as a network drive (WebDAV) | no | yes |
| AI assistant (Telegram / Discord / LINE, outside AIs over MCP) | no | yes |

The Pro features are not in this source code at all. Some documents (the user manuals, the install guide, the READMEs, in both languages) were written for the whole product and still describe them; settings such as `FS_LDAP_*`, `FS_OIDC_*`, `FS_SSO_*`, `FS_GOOGLE_*`, `FS_M365_*`, `FS_SYNC_*`, `FS_WEBDAV_*`, `FS_AGENT_*` and `FS_PDF_FONT` have no effect here, and `FS_LOCAL_LOGIN=false` is ignored (the password is the only way in).

The web app still contains a few interface strings and the LDAP / OpenID sign-in form of the Pro features; they are never shown because the server does not offer those sign-in methods.

Made from the full edition at revision 4fad6b4 by `tools/make-community.mjs`.
