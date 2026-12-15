# OnlyOffice (Word / Excel / PowerPoint editing)

**English** · [繁體中文](ONLYOFFICE.zh-TW.md)

`@fs/onlyoffice` lets people open and edit **.docx .xlsx .pptx .odt .ods .odp** in the browser with
[OnlyOffice Docs](https://www.onlyoffice.com/docs) (several people at once), and view `.doc .xls .ppt .rtf .pdf`.
Text, Markdown, CSV and source code keep using the built-in text editor.

> **Status — read before relying on it.** The integration is covered by automated tests that run against a
> *simulated* Document Server (real HTTP, real JWT checks), and the whole chain — open, signed config, file
> download, save callback, new version — was clicked through in a browser against that simulation. It has
> **not** been run against a real OnlyOffice Document Server by the authors (none was available).
> Facts below about Document Server's own behaviour come from its public documentation and are marked
> *verify* where they matter. Use the checklist at the end on your own deployment.

## What you need

- A running **Document Server** you operate (Docker image `onlyoffice/documentserver`; a reference compose file is
  in [`docs/onlyoffice/`](onlyoffice/docker-compose.yml)).
- HTTPS for both `fs` and Document Server in production (browsers block mixed content).
- A shared **JWT secret** (at least 32 random characters) configured identically on both sides.

## Configure `fs`

| env | required | |
|---|---|---|
| `FS_ONLYOFFICE_URL` | yes | Document Server's URL **as the browser reaches it**, e.g. `https://office.example.com`. Setting it turns the integration on. |
| `FS_ONLYOFFICE_JWT_SECRET` (or `_FILE`) | yes | The shared secret, ≥ 32 characters. Never reuse another secret. |
| `FS_ONLYOFFICE_ALLOW_SHORT_SECRET` | no | `true` accepts a secret of 8–31 characters, for an **existing** Document Server whose secret you cannot change. Weaker: see the note below. |
| `FS_PUBLIC_URL` | yes | `fs`'s URL **as Document Server reaches it** (it downloads files and posts saves here), e.g. `https://files.example.com`. |
| `FS_ONLYOFFICE_FS_URL` | no | Overrides the above when Document Server must use a different address (e.g. `http://host.docker.internal:3000`). |
| `FS_ONLYOFFICE_INTERNAL_URL` | no | How **`fs` reaches Document Server** to fetch saved files, when that differs from the public URL (e.g. `http://documentserver`). Defaults to `FS_ONLYOFFICE_URL`. |
| `FS_ONLYOFFICE_MAX_MB` | no | Largest document opened or saved (default 100). |
| `FS_ONLYOFFICE_RECOVERY_DAYS` | no | How long edits held in the recovery area are kept (default 30). |
| `FS_ONLYOFFICE_RECOVERY_MAX_MB` | no | Total size of the recovery area (default 1024); beyond it Document Server is told to retry instead. |
| `FS_ONLYOFFICE_JWT_HEADER` | no | Header Document Server puts its JWT in (default `Authorization`). Must match its `JWT_HEADER`. |
| `FS_ONLYOFFICE_ALLOW_INSECURE_HTTP` | no | Allows `http://` URLs. Local testing only. |

A wrong or insecure setting stops the server at startup with a message. Without `FS_ONLYOFFICE_URL`
nothing changes (the edit button just isn't offered for Office files).

On Document Server set `JWT_ENABLED=true`, the same `JWT_SECRET`, `JWT_HEADER=Authorization` and
`JWT_IN_BODY=true` (the compose example does). **Without JWT anyone who can reach Document Server could make it
open or save arbitrary URLs.**

> **A short secret is a real weakness.** Every browser that opens a file receives a configuration signed with the shared secret,
> so anyone who can open a file can try to guess the secret offline. With 32+ random characters (`openssl rand -hex 32`) that is
> infeasible; a human-chosen 14-character one is not. If you must accept one (`FS_ONLYOFFICE_ALLOW_SHORT_SECRET=true`), `fs`
> prints a warning at every start-up; treat it as a lab setup, keep Document Server and `fs` off the internet, and replace the
> secret on both sides as soon as you can. A secret that has been pasted into a chat, ticket or log is no longer a secret.

## How it works

1. The web app asks `GET /api/nodes/:id/office-config` (needs at least *viewer* on the file). The server returns the
   editor configuration **signed with the shared secret**: `document.key = <fileId>.<versionNumber>`, a download URL
   and — only for people who may edit — a callback URL. Viewers and legacy formats get view-only.
2. The page loads Document Server's `api.js` and starts the editor. People who open the same version share
   the same key, so they co-edit.
3. Document Server downloads the file from `fs` through a **10-minute, single-file, single-user signed link**
   pinned to the version in the key (so a newer upload never changes what an open session started from).
4. When the **last person closes the document**, Document Server calls back with status 2 and the edited file.
   `fs` stores it as **one new version** ("Edited online (OnlyOffice)"), which changes the key for the next session.
   Auto-saves inside a session stay in Document Server and do not create versions; force-save (status 6) is
   ignored, so history does not fill with intermediate versions.

### Security properties (enforced in code, covered by tests)

- Two independent credentials on every server-to-server call: **our own signed link** (scoped to one file and one
  user, derived key so Document Server's JWTs can't be replayed as ours) **and Document Server's JWT**. Only HS256 is
  accepted; only the *signed* fields of a callback are trusted.
- **No SSRF:** the callback carries a download URL, but `fs` keeps only its *path* (and only under
  `/cache/files/`), and fetches it from the address *you* configured. It never contacts a host named in a
  callback. Redirects are refused, downloads are time- and size-limited.
- Saves go through the normal upload path: **permissions are re-checked at save time** (the last editor named in
  the session is credited if they may still edit, else the person who opened it), **quota and the version-retention
  policy apply**, and a disabled account cannot save.
- **No silent overwrite.** If someone else saved another version while the session was open (e.g. by uploading),
  the edits are kept as a *conflict copy* next to the file — `Report (conflict 2026-11-30 22.15).docx` — and the
  newer version is left alone. A retried callback is idempotent (identical content is a no-op).
- **Edits are never dropped.** If the edited file arrived but cannot be stored (quota exceeded, file trashed or deleted,
  edit permission removed), `fs` **keeps it in a recovery area** on local disk (`<data dir>/recovery`), tells Document
  Server the save succeeded, and shows it under *Unsaved edits* in the sidebar. The editor, the drive owner and
  administrators can **Save now** (once the cause is fixed — it still goes through quota, permission and conflict
  checks), **Download** the held file, or **Discard** it. Held edits expire after `FS_ONLYOFFICE_RECOVERY_DAYS`.
  If the failure is on Document Server's side (unreachable, error, file too large) the callback answers an error so
  Document Server keeps the edits and retries.

### Not supported / limitations

- **Public share links are view-only** (a *View* button on the shared page). Nobody can edit or save through a link. The signed
  configuration is issued only after the link (and its password, if any) is verified, and the file endpoint re-checks on every
  request that the link is still valid (not revoked or expired) and that the file lies inside the shared item.
- **Read-only sessions never join a live editing session:** viewers and link holders get their own document key (`…-ro`), so they
  only ever see saved versions, never an editor's unsaved changes.
- The recovery area only holds edits that **reached** `fs`. If Document Server itself could not deliver them, they stay
  in its own cache: ask whoever runs it to check its logs.
- Legacy formats (`.doc .xls .ppt .rtf`) and **PDF are view-only**: saving them back would need a format
  conversion. Convert them in the editor (Save as) and upload the result.
- Co-editing connections are capped by Document Server's own license (Community Edition: **20 simultaneous
  connections at the time of writing — verify**), and it needs real resources (**≥ 4 GB RAM** — verify the
  vendor's current requirements; see [HARDWARE.md 4.1–4.2](HARDWARE.md) for the specifications, the free edition's limits and the paid editions).
- Edits live in Document Server's cache until the session ends: back up and monitor its `Data` volume.
- If a session's *first* opener loses edit rights, saves for that session are credited to a remaining editor
  or refused if nobody may edit (see above).

## Network and TLS (the part that most often breaks)

```
browser ──▶ Document Server   loads the editor and talks WebSocket (FS_ONLYOFFICE_URL)
Document Server ──▶ fs        downloads the file, posts the save   (FS_PUBLIC_URL / FS_ONLYOFFICE_FS_URL)
fs ──▶ Document Server        downloads the edited file            (FS_ONLYOFFICE_INTERNAL_URL)
```

1. **Same scheme.** If `fs` is HTTPS, Document Server must be HTTPS too. Put both behind a TLS reverse proxy.
2. The proxy must pass **WebSockets** (`Upgrade`/`Connection`) and allow large bodies and long timeouts.
3. **Document Server must be able to reach `fs`'s URL from inside its container** — `localhost` there is the container
   itself. Recent Document Server versions refuse private/loopback addresses by default; if `fs` is on the same
   private network you must allow it in Document Server's configuration (its "request filtering" / private-IP setting
   — *verify* in the docs for your version). Loosen it only on a network you control.
4. The Document Server address inside the callback may be an internal hostname; that is fine — `fs` ignores the host
   and uses `FS_ONLYOFFICE_INTERNAL_URL`, so set that to what `fs` can really reach.
5. Don't publish Document Server's other ports (database, message queue).
6. If you serve `fs` with a `Content-Security-Policy`, allow the Document Server origin in `script-src`,
   `frame-src` and `connect-src`.

## Verify your deployment (before relying on it)

1. `docker compose up -d` in `docs/onlyoffice/`; `curl http://localhost:8080/healthcheck` returns `true`.
2. Start `fs` with the variables above: the log says `OnlyOffice integration enabled`.
3. Upload a `.docx`, click *Edit*: the editor appears; the browser console shows no mixed-content or WebSocket errors.
4. Type something, **close the document**, wait a few seconds: the file gains a new version
   (*Versions* → "Edited online (OnlyOffice)") with your text. Check the `fs` log for `[onlyoffice]` errors.
5. Open the same file in **two browsers** (two users): each sees the other's cursor and edits; after both close,
   there is **one** new version.
6. While a session is open, upload a new version of the same file from the file list, then close the document:
   a *conflict copy* appears and your upload is untouched.
7. As a *viewer* (and via a public share link): the file opens read-only and cannot be changed, and does not show an editor's
   unsaved changes while a session is open. Revoke the link while it is open: reloading the viewer fails.
8. Set a tiny quota for the editing user and repeat step 4: no version is created, the `fs` log says the edit was kept
   in the recovery area, and *Unsaved edits* appears in the sidebar. Restore the quota and press *Save now*.
9. Wrong `JWT_SECRET` on one side: opening or saving must fail (that's the protection working).
10. Restart Document Server mid-edit and confirm nothing is lost on reconnect; check disk use of its `Data` volume.

## Alternatives

If you only need occasional edits, download → edit locally → upload creates a new version already.
Collabora Online (WOPI) is the other self-hosted option; it is not integrated.
