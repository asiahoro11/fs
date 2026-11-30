# OnlyOffice (Word / Excel / PowerPoint editing) — deployment guide

> **Status: deployment reference only. `fs` does not integrate with OnlyOffice yet.**
> What exists today is the built-in **text editor** (`/edit/:id`: txt, md, json, code, … with
> version-conflict detection). This page is for operators who want to prepare an OnlyOffice
> Document Server for the integration, and lists what to decide and verify first. Nothing here was
> tested against a live Document Server by the authors — **verify each step on your own setup**,
> and check the official docs for your version (settings and defaults change between releases).

## When to choose it

| You need | Use |
|---|---|
| Edit text, Markdown, config, code | the built-in editor (nothing to deploy) |
| Edit `.docx` `.xlsx` `.pptx` (and view PDF) in the browser, several people at once | OnlyOffice Docs |

## What you are signing up for

- **A second service.** Document Server is a heavy stack (its own web server, PostgreSQL, RabbitMQ,
  Redis). Plan for **at least 4 GB RAM and 2 CPU cores** for it alone (check the vendor's current
  system requirements) and its own backups/updates.
- **Licensing.** The Community Edition is AGPL-3.0 (compatible with this project), but it limits the
  number of simultaneous editing connections (**20 at the time of writing — confirm the current
  figure with the vendor**). More than that needs a commercial edition. Review the license before
  you offer the service to others.
- **Your data lives in two places.** Documents being edited are copied into Document Server's cache
  (the `Data` volume above). Revoking someone's access in `fs` does not instantly purge an open
  editing session there; back up and encrypt that volume like the blob store.

## Network and TLS (the part that most often breaks)

Both directions must work:

```
browser ──▶ Document Server   loads the editor (public URL, WebSocket)
Document Server ──▶ fs        downloads the file and posts save callbacks (server-to-server)
fs ──▶ (nothing)              fs only hands the browser a signed editor config
```

1. **Same scheme.** If `fs` is served over HTTPS, Document Server must be HTTPS too, or browsers
   block the editor as mixed content. Terminate TLS on a reverse proxy in front of both.
2. **Reverse proxy must pass WebSockets** (`Upgrade` / `Connection` headers) and allow large bodies
   and long timeouts for Document Server.
3. **Document Server must reach `fs` by the URL `fs` gives it** (not `localhost` from inside a
   container). Recent Document Server versions refuse to fetch from private/loopback addresses by
   default; if `fs` is on the same private network you must explicitly allow it in Document
   Server's configuration (look for the "request filtering" / private IP setting in its docs for
   your version). Only loosen this if both services are on a network you control.
4. Do not expose Document Server's other ports (e.g. its database or message queue) at all.

## Security checklist

- **JWT must be on** (`JWT_ENABLED=true`) with a long random `JWT_SECRET`, identical on both sides.
  Without it anyone who can reach Document Server can open or save arbitrary URLs.
- **Never put a login token in a URL** given to Document Server. The integration must issue
  short-lived, single-purpose tokens scoped to one file, one user and one mode (view/edit) — like
  the existing 60 s download links, not the session token.
- **Pin the image version**, read release notes, and update regularly: Document Server parses
  untrusted Office files, which is a large attack surface. Keep it off the public internet unless
  you need external users.
- Put `fs` and Document Server on separate origins (sub-domains) so the editor cannot read `fs`'s
  storage; note `fs` serves downloads with a restrictive `Content-Security-Policy`, so the editor is
  embedded via Document Server's own origin, not via file URLs.
- Store the JWT secret in a secret manager or an env file outside git (see `.env.example`).

## How the integration is intended to work (design notes)

These constrain a future implementation; they are not implemented.

- **One session → one version.** Document Server calls back with the edited file when the last
  editor closes (and on optional force-saves). Each callback must create **one** new `fs` version,
  or history explodes. The `document.key` must change whenever the stored content changes (e.g.
  `<nodeId>-<versionNo>`), or Document Server serves stale cache.
- **Conflict safety.** The callback saves with the same optimistic check the text editor uses
  (`expect: {nodeId, version}`): if someone else saved a newer version, the callback must not
  overwrite it silently.
- **Quota and retention apply.** A callback is an upload: it can fail with `507 quota_exceeded`;
  it must report the failure to Document Server (a non-zero `error` in the response) instead of
  pretending to succeed, otherwise users lose edits.
- **Permissions map to modes.** `viewer` → `view`, `editor`/`owner` → `edit`. Share-link (public)
  access would be view-only.
- Opening a file picks its editor in one place, `apps/web/src/editors.ts` (`editorFor`).

## Verify your deployment (before relying on it)

1. `docker compose up -d` in `docs/onlyoffice/`, then `curl http://localhost:8080/healthcheck`
   returns `true`; `http://localhost:8080/welcome` shows the welcome page.
2. Through your real reverse proxy/TLS: the welcome page loads over HTTPS and the browser console
   shows **no mixed-content or WebSocket errors**.
3. From the Document Server container, `fs`'s public URL is reachable
   (`docker compose exec documentserver curl -sI https://<your-fs>/healthz`).
4. A request with a **wrong JWT is rejected** and one with the right secret is accepted.
5. Open a large (tens of MB) document and edit with two browsers at once; confirm they see each
   other's changes.
6. Restart the container mid-edit; confirm nothing is lost on reconnect.
7. Check disk use of the `Data` volume after a day of use and that you have backups of it.

## Alternatives

If you only need occasional edits, download → edit locally → upload creates a new version already.
Collabora Online (WOPI) is the other self-hosted option; it needs the same two-way connectivity
and similar care.
