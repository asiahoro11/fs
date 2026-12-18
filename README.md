# fs — self-hosted file storage with version history

> **Editions:** this repository is the community edition. Single sign-on, cloud sync, WebDAV mounting, the AI assistant and the licence system belong to the Pro edition and are not part of it; parts of this document that describe them do not apply. See [docs/EDITIONS.md](docs/EDITIONS.md).

Upload / download, folders, per-user permissions, public share links, **full version history and rollback**; mount it as a network drive (WebDAV, Pro edition) and create empty Word, Excel, PowerPoint or text files in the browser.
TypeScript, SQLite (built-in `node:sqlite`, no native modules) or PostgreSQL, pluggable blob storage. Licensed AGPL-3.0.

## Documentation

Every guide comes in English and Traditional Chinese, with a link to the other language at the top. **繁體中文說明：[README.zh-TW.md](README.zh-TW.md)**

| You want to… | English | 繁體中文 |
|---|---|---|
| Learn to use it (users and administrators), with pictures | **[User manual](docs/MANUAL.en.md)** | [使用手冊](docs/MANUAL.md) |
| Install on a Linux server: systemd, HTTPS and the reverse proxy (including what WebDAV needs), first settings under Admin → Advanced, sign-up approval and mail, backup and restore, upgrade and rollback, common problems | [INSTALL.en.md](docs/INSTALL.en.md) | [INSTALL.md](docs/INSTALL.md) |
| Deploy from your computer with `deploy.sh`, daily backups and restore | [deploy/README.md](deploy/README.md) | [deploy/README.zh-TW.md](deploy/README.zh-TW.md) |
| Hardware needs (CPU, memory, disk) | [HARDWARE.en.md](docs/HARDWARE.en.md) | [HARDWARE.md](docs/HARDWARE.md) |
| Updates: check, one-click update, go back, publish releases | [UPDATE.md](docs/UPDATE.md) | [UPDATE.md](docs/UPDATE.md) |
| Move to a new host: what to copy, restore, URL changes, cut-over checklist | [MIGRATION.en.md](docs/MIGRATION.en.md) | [MIGRATION.md](docs/MIGRATION.md) |
| Edit Word / Excel / PowerPoint online (OnlyOffice) | [ONLYOFFICE.md](docs/ONLYOFFICE.md) | [ONLYOFFICE.zh-TW.md](docs/ONLYOFFICE.zh-TW.md) |
| Use PostgreSQL instead of SQLite | [POSTGRES.md](docs/POSTGRES.md) | [POSTGRES.zh-TW.md](docs/POSTGRES.zh-TW.md) |
| Every environment variable, the API, how it works | this README (below) | – |

## Quick start

```bash
npm install
npm run build               # build the web UI (apps/web/dist)
npm start                   # API + UI on http://127.0.0.1:3000 , data in ./data
npm test                    # backend + storage tests on SQLite (S3 tested against an in-process fake)
npm run test:pg             # the same suite on PostgreSQL (in-process PGlite)
npm run lint                # catches forgotten `await`s
npm run typecheck           # backend + web
```

Developing the UI with hot reload: run `npm run dev` (API on :3000) and, in another terminal, `npm run dev -w @fs/web` (Vite, proxies `/api`).

| env | default | |
|---|---|---|
| `FS_DATA_DIR` | `./data` | DB + blobs |
| `PORT` / `HOST` | `3000` / `127.0.0.1` | |
| `FS_MAX_UPLOAD_BYTES` | 5 GiB | per file |
| `FS_ALLOW_REGISTRATION` | `true` | the first account is always allowed and becomes admin |
| `FS_REGISTRATION_APPROVAL` | `true` | sign-ups wait for an administrator's approval, then must bind an authenticator app (TOTP) at first sign-in. `false` = open sign-up as before |
| `FS_SMTP_FILE` | `~/.fs-smtp` | private mail settings file (`FS_SMTP_HOST`, `FS_SMTP_PORT` (465 = TLS, 587 = STARTTLS), `FS_SMTP_USER`, `FS_SMTP_PASSWORD`, `FS_MAIL_FROM` as `KEY=value` lines). **Only its owner may read it (chmod 600)**, otherwise it is refused and mail stays off. Turns on email: people are told when their sign-up is approved. `FS_MAIL_FROM` is what recipients see and may differ from the login mailbox when the provider allows it (an alias). Without the file, the same `FS_SMTP_*` variables are read from the environment. `FS_PUBLIC_URL` is the address put in the message. Unset = no mail. With mail and `FS_PUBLIC_URL` set, the login page also offers *Forgot password* (one-time link, 1 h; two-step verification still applies after a reset) |
| `FS_DEFAULT_QUOTA_GB` | `0` | storage quota per account (0 = unlimited); admins can override per user |
| `FS_TRUST_PROXY` | `false` | set `true` only behind a reverse proxy that **overwrites** `X-Forwarded-For`; rate limits then key on its last entry |
| `FS_ONLYOFFICE_URL` / `FS_ONLYOFFICE_JWT_SECRET` | – | turn on Office editing, see docs/ONLYOFFICE.md |
| `FS_DATABASE_URL` | – | `postgres://…` to use PostgreSQL instead of SQLite, see docs/POSTGRES.md |
| `FS_LOCAL_LOGIN` | `true` | `false` disables email+password login and sign-up (use with SSO) |
| `FS_SYNC_INTERVAL_MIN` | `5` | cloud sync: the server's default minutes between automatic runs (`0` = manual only). Admins can override it in Admin → Advanced → Cloud sync → Overview and rules, and each connection can choose its own. `FS_GOOGLE_CLIENT_ID` / `FS_GOOGLE_CLIENT_SECRET` and `FS_M365_CLIENT_ID` / `FS_M365_CLIENT_SECRET` / `FS_M365_TENANT` set the OAuth clients when they are not entered in the admin console |
| `FS_WEBDAV_SHARED_NAME` | `與我共用` | WebDAV: name of the folder at the top of the drive that holds what others share with you. A person's own folder with that name takes precedence and hides it |
| `FS_ACCESS_LOG` | `true` | one line per API request on stdout (`time ip METHOD /route status ms user=… err=…`); logs the route pattern, never real URLs, tokens or query strings. `false` turns it off. Under systemd: `journalctl --user -u fs -f` |
| `FS_REQUIRE_2FA_ADMIN` | `false` | `true`: administrators must turn on two-step verification before they can use the admin console |
| `FS_TOTP_KEY` | – | 64 hex chars (`openssl rand -hex 32`) protecting two-step secrets in the database; default: a key file `FS_DATA_DIR/totp.key` created on first use — **back it up with the database** |
| `FS_RATE_LIMIT` | `true` | `false` turns all rate limits off |
| `FS_WEB_DIR` | `apps/web/dist` | built web UI served by the API process |

## Storage backends

`FS_STORAGE=local` (default) keeps blobs under `FS_DATA_DIR/blobs`. `FS_STORAGE=s3` stores them in any S3-compatible bucket
(AWS S3, MinIO, Cloudflare R2, Backblaze B2…); the database always stays local (SQLite).

| env | |
|---|---|
| `FS_S3_BUCKET` | **required** |
| `FS_S3_REGION` | default `us-east-1` |
| `FS_S3_ENDPOINT` | for non-AWS services, e.g. `http://localhost:9000` (turns on path-style addressing) |
| `FS_S3_FORCE_PATH_STYLE` | `true` / `false` override |
| `FS_S3_PREFIX` | key prefix, e.g. `prod/` |
| `FS_S3_SSE` | `AES256` or `aws:kms` |
| `FS_S3_PART_SIZE_MB` | multipart part size, default 16, minimum 5 |

Credentials are **not** app config: they come from the standard AWS chain (`AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`,
`~/.aws`, or an IAM role). Give the identity `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` and `s3:ListBucket` (HEAD needs it
to distinguish "missing" from "forbidden") on the bucket/prefix.

Notes: uploads are first received in `FS_DATA_DIR/tmp` (the SHA-256 is the object key, so it must be known first), so
keep free disk space for your largest concurrent uploads. Downloads stream from S3 through the server. Objects are never
overwritten: same content, same key.

**Switching an existing install from local to S3:** stop the server, run
`FS_S3_BUCKET=… npm run migrate-blobs -w @fs/server` (idempotent, verifies each hash, does not delete local files), then start with `FS_STORAGE=s3`.

## Large files and folders

Files over 8 MB are uploaded in 8 MB chunks with the tus protocol, so any tus client (Uppy, tus-js-client, mobile SDKs) works too:

- **Dropped connection:** the web UI retries with backoff, first asking the server for its offset. Bytes that reached the server before the drop are kept.
- **Pause / resume:** the upload panel has a pause button for large (resumable) uploads. Pausing stops the current chunk, keeps what the server already has, and frees the upload slot; resuming asks the server for its offset and continues from there. Small files (single request) can only be cancelled.
- **Page reload / closed tab:** re-select the same file and it continues where it stopped (the upload URL is remembered per folder + name + size + modified time).
- **After the last byte** the server hashes and stores the file in the background (this can take minutes for multi-GB files, or while uploading to S3). The final `PATCH` returns immediately; clients poll `HEAD` (`Upload-Status: processing | done | error`, `Upload-Node-Id`). Uploads whose bytes all arrived survive a server restart.
- Unfinished uploads expire after 24 h of inactivity (`uploadTtlMs`), max 100 open per user (`maxOpenUploads`). Staging data lives in `FS_DATA_DIR/uploads`.
- **Folder upload:** drag folders into the window or use "Upload folder". The folder tree is recreated (including empty folders), `.DS_Store`/`Thumbs.db` are skipped, and existing folders are merged into. Uploading a file that already exists adds a new version.

## How it works

- **Content-addressed storage.** Bytes are stored once under their SHA-256; identical files and identical versions are deduplicated.
- **Versions.** Every upload to an existing name appends a version. Re-uploading identical content is a no-op.
- **New file.** "New file" next to "New folder" creates an empty Word, Excel or PowerPoint document or text file in a folder (`POST /api/nodes/:id/new-file {name, kind: docx|xlsx|pptx|txt}`, extension added when missing, 409 `name_conflict` instead of overwriting) and opens it in the editor when there is one for it: text always, Office files when OnlyOffice is set up. The templates are built in (an A4 page with a Traditional Chinese font for East Asian text, one empty sheet, one 16:9 title slide) and open in Word, Excel, PowerPoint and OnlyOffice. Needs edit rights on the folder; available in both editions. User guide: [manual 3.7](docs/MANUAL.en.md#37-create-an-empty-file-word-excel-powerpoint-text).
- **Rollback is non-destructive.** `POST /nodes/:id/rollback {version: 3}` appends a *new* version pointing at v3's content, so history is never rewritten and a rollback can itself be rolled back.
- **Permissions.** Each user owns a drive. Folders/files can be granted to other users as `viewer` or `editor`; grants inherit down the tree. Only the drive owner manages grants and share links. No-access and nonexistent are both `404`.
- **Groups.** Anyone can create a group and becomes its manager; the manager adds/removes members by email, members can leave, deleting the group ends all access it gave. Share a file or folder with a group (viewer/editor) from the share dialog; only groups you own or belong to can be chosen. Group grants inherit down the tree like user grants, and a user's effective role is the highest of their direct and group grants. **Nested groups:** a group can contain other groups (everyone in the child also gets the parent's access, at any depth). Only the parent's manager can nest, only with a group they own or belong to, and cycles are refused; the member count shown when sharing is the number of distinct people actually reached. **Storage tiers:** an administrator can give a group a storage limit (Admin → Groups); a person's limit is their personal setting if any, otherwise the most generous tier among their groups (nesting included; 0 = unlimited), otherwise the server default. **Trust note:** the manager of a group — and of every group nested inside it — controls who gets the access you grant to it, so check the member count shown in the share dialog before sharing sensitive data with a group.
- **Two-step verification (TOTP).** Each person can turn it on under *Security* (sidebar): add the key to an authenticator app (Google/Microsoft Authenticator, 1Password…), confirm with a code, and save the 10 one-time recovery codes (shown once). After that, password sign-in asks for a 6-digit code (or a recovery code). A code works once; 5 wrong tries end the attempt; turning it off needs the password *and* a code. Secrets are stored AES-256-GCM encrypted, recovery codes only as hashes. An administrator can reset someone who lost their phone (Admin → Users → *Reset 2FA*, audited, signs them out). Applies to local email+password sign-in only; LDAP / OIDC sign-in is protected by its own provider. Use it over HTTPS.
- **Share links.** Random token (only its hash is stored), optional password and expiry, revocable. A folder link only reaches its own descendants.
- **Retention (optional).** `FS_VERSION_KEEP_LAST=N` keeps each file's newest N versions, `FS_VERSION_KEEP_DAYS=D` keeps versions younger than D days (a version survives if any enabled rule keeps it; the current version always survives; both default to 0 = keep everything). Pruning runs on each upload and every 6 h; admins can apply a tightened policy at once with `POST /api/admin/prune-versions`. Version numbers are never reused, so history may have gaps. Blob data is reclaimed by GC.
- **Quotas.** A drive owner is charged for every distinct blob referenced by any version of their files, including old versions and trash until purged; identical content counts once. Uploads (and tus uploads, up front using the declared length) that would exceed it fail with `507 quota_exceeded`. Files others upload into your shared folders count against *your* quota. `GET /api/me` returns `storage: {used, quota}`; admins: `GET /api/admin/users`, `PUT /api/admin/users/:id/quota {quotaBytes}` (`0` = unlimited, `null` = instance default). Pair with version retention to keep usage bounded.
- **Rate limits** (in memory, per process; `429` + `Retry-After`). Per client IP: 30 failed logins / 15 min (plus 10 per email), 20 registrations / h, 20 wrong share-link passwords / 15 min (and 100 per link), 100 invalid bearer tokens / 15 min. Without `FS_TRUST_PROXY` the socket address is used, so behind a proxy everyone shares one bucket. Multi-node deployments need a shared store (swap `ctx.limits` from a plugin).
- **Online editing.** Text-like files (txt, md, json, csv, source code, … up to 1 MiB, valid UTF-8) open in a built-in editor (the *Edit* button; viewers get it read-only). *Save* (Ctrl/Cmd+S) appends a version via `PUT /api/nodes/:id/content?baseVersion=N`; if someone saved in between you get `409 version_conflict` and nothing is overwritten (reload, or overwrite — the other version stays in history). Unsaved changes are guarded on in-app navigation and reload. With an OnlyOffice Document Server configured, Word/Excel/PowerPoint files open in the browser too (co-editing, one new version per editing session, conflict copies instead of overwrites) — see [docs/ONLYOFFICE.md](docs/ONLYOFFICE.md); public share links can view Office files (read-only); edits that cannot be saved (e.g. quota full) are kept in a recovery area you can retry, download or discard; tested against a simulated Document Server only, verify on your own deployment.
- **Moving.** Select items and use *Move*, or drag rows (or the whole selection) onto a folder row or a breadcrumb. Drag-and-drop is mouse-only; the checkbox + *Move* dialog is the keyboard path.
- **Admin console** (`/admin`, administrators only). *Users*: usage and storage limit per person (custom amount, unlimited, or the default), role (user / administrator), disable / re-enable an account, sign a user out everywhere, reset a local password, add a local user. *Audit log*: who changed what, for every admin action. *System* (two sub-tabs, *System status* and *Overview*): totals, the server settings in effect, and the maintenance tools (clean unused data, apply version retention); live host status: live CPU (per core), memory, disk of the data volume, load, uptime, event-loop delay, database/staging sizes, active sign-ins and uploads, request and error counts, health checks (database, data directory, storage backend) and warnings when disk space, memory or load look dangerous; refreshes every 5 seconds with a 5-minute trend. *Advanced*: server settings that take effect on save, no restart (keys and passwords stored encrypted, never shown again), in a menu grouped by subject: **General** (appearance / logo, sign-in / SSO, email / SMTP), **Server** (updates, licence), **Cloud sync** (overview and rules, Google Drive, OneDrive), **AI assistant** (chat apps and the shared AI) and **My own** (the administrator's own cloud sync and AI assistant, which other people reach from the sidebar); items the licence does not cover are hidden, and WebDAV needs no settings there. A setting saved on this page wins over the same environment variable; removing it falls back to the variable (user guide: [manual 12.6](docs/MANUAL.en.md#126-advanced); first-time setup: [INSTALL 6](docs/INSTALL.en.md#6-after-the-first-sign-in-finishing-setup-on-the-web-page)). Safeguards, enforced on the server: you cannot disable or demote yourself, the last active administrator cannot be removed, a disabled account loses its sessions immediately and cannot sign in by any method (password, LDAP, OIDC), and its files and shares stay as they were. With SSO, a role set here is re-applied from the directory group / claim at the person's next sign-in if a mapping is configured.
- **PostgreSQL (optional). Set `FS_DATABASE_URL=postgres://…` to keep metadata in PostgreSQL; `npm run migrate-db -w @fs/server` copies an existing SQLite installation over (all-or-nothing, refuses a non-empty destination). The whole test suite passes on both databases, and was also run once against a real PostgreSQL 16 server (including a SQLite→PostgreSQL move and concurrent uploads); TLS and other server versions are untested. **One `fs` process per database** — rate limits, download links, SSO login state and upload staging are still per-process. See [docs/POSTGRES.md](docs/POSTGRES.md).
- **Trash.** Delete = trash (hides the whole subtree). Purge deletes metadata; `gcBlobs` reclaims unreferenced blob files (admin: `POST /api/admin/gc`).

## API (all JSON, `Authorization: Bearer <token>` unless noted)

| | |
|---|---|
| `POST /api/auth/register` `login` `logout`, `GET /api/me` | accounts (register/login are public) |
| `GET /api/nodes/:id`, `/children`, `/path` | browse (`rootId` comes from `/api/me`) |
| `POST /api/nodes/:id/folders {name}` | create folder |
| `PUT /api/nodes/:id/files?name=…&comment=…` | upload (raw body, streamed) into folder `:id` |
| `POST /api/uploads` `HEAD/PATCH/DELETE /api/uploads/:id` | **resumable upload**, [tus 1.0](https://tus.io/protocols/resumable-upload) (`creation`, `termination`, `expiration`). Metadata: `filename`, `parent` (folder id), `filetype`, `comment` |
| `POST /api/nodes/:id/folders/ensure {path: [...]}` | `mkdir -p`: create nested folders, reusing existing ones (used by folder upload) |
| `PUT /api/nodes/:id/content?baseVersion=N` | save edited content as a new version (raw body); `409 version_conflict` if the file moved on |
| `GET /api/nodes/:id/content[?version=N]` | download (needs the Authorization header); supports single `Range: bytes=…` (206/416) and `If-Range`, also on share and download links |
| `POST /api/nodes/:id/download-link[?version=N]` | 60 s link `/api/dl/:token` for native browser downloads |
| `GET /api/nodes/:id/versions`, `POST …/rollback {version}` | history / rollback |
| `PATCH /api/nodes/:id {name?, parentId?}` | rename / move |
| `DELETE /api/nodes/:id`, `POST …/restore`, `DELETE …/purge`, `GET /api/trash` | trash |
| `GET/PUT /api/nodes/:id/permissions`, `DELETE …/permissions/:userId` | grants |
| `GET/POST /api/groups`, `GET/PATCH/DELETE /api/groups/:id`, `PUT /api/groups/:id/members {email}`, `DELETE …/members/:userId` | groups (manager manages; a member may remove themself) |
| `POST /api/groups/:id/subgroups {groupId}`, `DELETE …/subgroups/:childId` | nest a group inside another |
| `GET /api/admin/groups`, `PATCH /api/admin/groups/:id {quotaBytes}` | group storage tiers (administrators only) |
| `PUT /api/nodes/:id/group-permissions {groupId, role}`, `DELETE …/group-permissions/:groupId` | share with a group (`GET …/permissions` also returns `groupGrants`) |
| `GET /api/admin/host` | live host status (administrators only) |
| `GET /api/admin/overview`, `GET/POST /api/admin/users`, `PATCH /api/admin/users/:id {name?, isAdmin?, disabled?, quotaBytes?}`, `POST …/reset-password`, `POST …/revoke-sessions`, `GET /api/admin/audit` | admin console (administrators only) |
| `GET/POST /api/nodes/:id/shares`, `DELETE /api/shares/:id` | share links |
| `GET /api/s/:token[/nodes/:id/children\|content]` | **public** share access (`X-Share-Password` header) |
| `GET /api/shared-with-me` | items granted to me |

## Extending (how the closed edition is built)

`@fs/core` exposes `createContext`, `createApp(ctx, plugins)`, a typed event bus (`ctx.events`) and a `BlobStore` interface.
A private repo depends on `@fs/core`, registers `Plugin`s (extra routes, SSO, audit log, quotas, search…) and swaps in other
`BlobStore`s (local and S3 ship in this repo) — without modifying core. The web UI has a matching hook: `registerAdvancedSection({ id, label, Component, group })` (`apps/web/src/advancedSections.ts`) adds an item to Admin → Advanced, in the `server`, `sync`, `ai` or `mine` group (default `server`).

## Not done yet

Running several `fs` processes against one database (shared rate limits / SSO state / upload staging), OnlyOffice *editing* through public share links (viewing works).

## Testing against a real bucket

The S3 contract tests also run against a real endpoint when you opt in (objects are created under a throwaway prefix and removed):

```bash
FS_TEST_S3_BUCKET=my-bucket [FS_TEST_S3_ENDPOINT=http://localhost:9000] [FS_TEST_S3_REGION=…] \
AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… npm test
```
