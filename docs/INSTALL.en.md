# Installation and operations guide (English)

> **Editions:** this repository is the community edition. Single sign-on, cloud sync, WebDAV mounting, the AI assistant and the licence system belong to the Pro edition and are not part of it; parts of this document that describe them do not apply. See [EDITIONS.md](EDITIONS.md).

**English** · [繁體中文](INSTALL.md)

> For version **v0.1.0** (updated 2026-12-10). Images and packages: <https://github.com/asiahoro11/fs/releases>.

This guide covers installing `fs`, the first start and setup, letting people apply for accounts, and everyday upgrades and backups.
For every environment variable see the [README](../README.md).

## 1. Choose how to install

| Method | Suits | Notes |
|---|---|---|
| Manual systemd install | An existing Linux server you want to control yourself | Section 4; upgrades with `deploy/deploy.sh` from your own computer |
| Quick trial | A look around, development | Section 2 |

## 2. Requirements and a quick trial

For the full system and hardware requirements (suggested sizes, disk estimates) see [HARDWARE.en.md](HARDWARE.en.md).

| Item | Notes |
|---|---|
| Node.js | **22.13 or later** (uses the built-in `node:sqlite`; no native modules to compile) |
| Operating system | Linux (Ubuntu 24.04 recommended); macOS works for development |
| Database | SQLite by default (nothing to set up); for many users or a lot of data use PostgreSQL, see [POSTGRES.md](POSTGRES.md) |
| Memory | fs itself needs little; with OnlyOffice allow **4 GB or more** for the machine |
| Disk | The disk holding the data directory (database + file contents); large uploads are staged in the data directory too, so leave room |
| Network | Put it behind a reverse proxy (nginx / Caddy) with HTTPS. **Google sign-in and Google Drive sync require an HTTPS domain**; an IP address will not do |

Quick trial (development / evaluation):

```bash
git clone git@github.com:asiahoro11/fs.git
cd fs
npm install
npm run build          # builds the web interface (apps/web/dist)
npm start              # http://127.0.0.1:3000, data in ./data
```

Open http://127.0.0.1:3000 in a browser. **The first account to register becomes the administrator automatically, with no approval and no TOTP binding.** Register yourself before opening it to anyone else.

## 3. About Docker

The community edition has no Docker install or image; use the systemd install in section 4.

## 4. Production install (systemd user service)

The steps below run as an ordinary user (e.g. `ubuntu`); only one command needs root.

### 4.1 Preparing the server

1. Install Node.js 22.13+ (e.g. unpacked to `~/node`; the service file puts `~/node/bin` on `PATH` by default) and `rsync`.
2. Create a data directory, e.g. `~/fs-data`.
3. Write the settings file `~/fs.env` (plain `KEY=value`, one per line, no `export`, no quotes, no comment after a value):

```
HOST=0.0.0.0
PORT=3000
FS_DATA_DIR=/home/ubuntu/fs-data
FS_PUBLIC_URL=https://fs.example.com
```

   See [deploy/fs.env.example](../deploy/fs.env.example) for an example. `FS_PUBLIC_URL` is the public address used in mail links and for cloud sync sign-in (OAuth): **use the address people actually reach**. With PostgreSQL, the database connection string goes in `~/.fs-pg.env` (mode 600).
4. **Chinese PDF font (only needed for Chinese PDFs made by the AI assistant)**: servers usually have no fonts at all, and without one Chinese PDFs fail (Word is unaffected). Put a copy of Noto Sans TC (SIL OFL licence) in the data directory:

```bash
mkdir -p ~/fs-data/fonts && cd ~/fs-data/fonts
curl -fL -o NotoSansTC.ttf "https://github.com/google/fonts/raw/4662aa00aa3cbe69de11428b65ead922c2ab9683/ofl/notosanstc/NotoSansTC%5Bwght%5D.ttf"
echo "864727d210d54f2537bbe23b3a839436c3992af72de9322af5270897246bd44f  NotoSansTC.ttf" | sha256sum -c
```

   `<data dir>/fonts/NotoSansTC.ttf` is read by default; elsewhere use `FS_PDF_FONT=/path/to/font.ttf`.

### 4.2 Deploying from your computer

In the project directory:

```bash
deploy/deploy.sh ubuntu@<server address>
```

It checks that the git working tree is clean → type-checks, tests and builds → uploads the git-tracked files and the built web app with rsync → runs `npm ci` on the server when needed → restarts the service and waits for it to answer.
On the first deploy the service is not installed yet; the script uploads the files and tells you to continue with the next step.

### 4.3 Installing the service on the server (once)

```bash
bash ~/fs-app/deploy/install-service.sh        # installs and enables the systemd service and the daily backup timer
sudo loginctl enable-linger "$USER"            # lets the service run without a login and start at boot (needs root)
systemctl --user start fs
```

After that, every upgrade is just another `deploy/deploy.sh`.

### 4.4 Checking the service

```bash
systemctl --user status fs
journalctl --user -u fs -f          # live log (one line per API request)
curl http://127.0.0.1:3000/healthz  # returns {"ok":true}
```

## 5. HTTPS and reverse proxy

Do not expose port 3000 directly to the internet, and do not send passwords and codes over HTTP. Behind a reverse proxy:

1. Set `HOST=127.0.0.1` in `~/fs.env` so the service accepts only local connections.
2. Set `FS_TRUST_PROXY=true`. **Only when the proxy overwrites `X-Forwarded-For`**; otherwise the sign-in rate limit can be bypassed with forged IPs.
3. Let the proxy accept large uploads (turn off the body size limit and request buffering, or raise the limit, e.g. nginx `client_max_body_size 0; proxy_request_buffering off;`).
4. Change `FS_PUBLIC_URL` to `https://your-domain`.


### 5.1 WebDAV mounting (network drive, Pro)

People can mount their files as a drive in Finder, File Explorer or a WebDAV app on their phone. The address is `FS_PUBLIC_URL` plus `/dav/` (e.g. `https://fs.example.com/dav/`), the user name is the email or login ID, and the password is a WebDAV password each person creates on the web page under **Security** (not their sign-in password). How to use it: [user manual 9.6](MANUAL.en.md#96-mount-as-a-network-drive-webdav); how it works: WEBDAV.md.

On the server, make sure that:

1. **The licence covers the `sync` feature** (shared with cloud sync). The start-up log has a line `licence: … covers …`; without a licence `/dav/` answers 404 and Security shows no WebDAV section.
2. **`FS_PUBLIC_URL` is the HTTPS address people actually reach.** The mount address shown on the web page is built from it; without it the browser's current address is used.
3. **HTTPS is a must.** WebDAV uses Basic authentication, so every request carries the password; Windows also refuses to mount over HTTP by default.
4. **The reverse proxy passes WebDAV methods and headers**: `OPTIONS`, `PROPFIND`, `PROPPATCH`, `MKCOL`, `COPY`, `MOVE`, `LOCK`, `UNLOCK`, and the headers `Authorization`, `Depth`, `Destination`, `Overwrite`, `If`, `Lock-Token`. nginx `proxy_pass` and Caddy `reverse_proxy` pass them by default; **do not** use `limit_except` or WAF rules that allow only GET/POST. The host in the `Destination` header need not be rewritten; the server looks only at the path.
5. **Large files**: a WebDAV upload is one single request (unlike the web page, which uploads in resumable pieces), so besides the upload size and buffering settings in section 5 step 3, the proxy timeouts must be long enough (e.g. nginx `proxy_read_timeout 3600s; proxy_send_timeout 3600s;`). The per-file limit is still `FS_MAX_UPLOAD_BYTES`.
6. `FS_TRUST_PROXY=true` (section 5 step 2): wrong WebDAV passwords count towards the sign-in rate limit, which must use the real client IP.
7. (Optional) `FS_WEBDAV_SHARED_NAME`: name of the top-level folder holding what others shared with you, default `與我共用`.

Once set up, test from any computer (no account needed):

```bash
curl -i -X OPTIONS  https://fs.example.com/dav/   # should be 200, with header DAV: 1, 2
curl -i -X PROPFIND https://fs.example.com/dav/   # should be 401, with header WWW-Authenticate: Basic
```

If PROPFIND gives 403, 405 or 404, the proxy is usually blocking WebDAV methods.

No extra backup is needed: WebDAV passwords (hashes only) are in the database and are backed up with it. When a user resets their password, resets two-step verification or is signed out everywhere, all their WebDAV passwords are revoked; disabling an account cuts it off at once.

**Windows clients** have limits of their own (these come from Windows' built-in WebClient service, not from server settings):

- Files are limited to about 50 MB by default; for bigger ones raise `FileSizeLimitInBytes` under the client's registry key `HKLM\SYSTEM\CurrentControlSet\Services\WebClient\Parameters` (at most `4294967295`), then restart the WebClient service.
- The WebClient service must be running (on Windows Server, install the "WebDAV Redirector" / Desktop Experience feature first).

## 6. After the first sign-in: finishing setup on the web page

Once the administrator signs in, most settings **are on the web page, take effect when saved, and need no file edits or restart**; keys and passwords are stored encrypted and never shown again. Where: **Admin → Advanced**.

![Admin → Advanced: the grouped menu on the left, the chosen item on the right (here Sign-in (SSO / OAuth))](manual-images/35-admin-advanced.png)

The menu on the left is in four groups (features the licence does not cover are not shown):

| Group → item | What it sets | Details |
|---|---|---|
| General → Mail (SMTP) | Approval notices and password-reset mail | Section 7.1 of this guide |
| Mine → My cloud sync, My AI assistant | The administrator's own connections and grants (ordinary users reach them from the sidebar) | As above |

WebDAV mounting has no settings page: it is on whenever the licence covers `sync`; the server only needs the reverse proxy and `FS_PUBLIC_URL` from section 5.1.

Also in the Admin area: Users (approval, quotas, **login ID**, password / two-step resets), Groups (storage tiers), Audit log, Overview.

Worth knowing first:

- **Each person can use their own AI account**: users enter their own key under **AI assistant → AI models**, their chats then use it and they pay for it; without one the server's shared AI is used. **The server's shared AI must still be set up first** for the bots to start.
- **Login ID**: users can set it once themselves (the shield icon at the bottom left); later changes are made by an administrator in the user list. Either ID or email works for sign-in.
- **Web settings win over environment variables**: when the same item is set both on the page and in `fs.env`, the page wins; "Remove saved settings" on the page falls back to the environment.
- **The bot and AI settings file `~/.fs-agent`** (chat-app tokens and AI keys saved on the page go here, mode 600, location set by `FS_AGENT_FILE`): the backup script includes it. Because it holds keys, with `FS_BACKUP_REMOTE` set the copy also goes to that remote machine; make sure it is just as protected.
- Google sign-in and Google Drive sync need an **HTTPS domain**; with only an IP address (`http://10.x.x.x:3000`) Google refuses the redirect address.

## 7. Registration: apply → approval → activation → TOTP

By default (`FS_REGISTRATION_APPROVAL=true`) new accounts must be approved by an administrator:

| Step | User | Administrator |
|---|---|---|
| 1. Apply | On the sign-in page choose "First time? Create an account", enter name, email and password; after sending they see "Application sent, waiting for an administrator". Signing in with the password is blocked for now. | Admin → Users marks the account "Pending" and shows the number waiting at the top. |
| 2. Approval | Wait. | Press **Approve** (or Reject, which removes the application; they may apply again). After approval the status is "Two-step not set up". |
| 3. Activation and TOTP | Sign in with the password; **no session is issued**, instead the "Set up an authenticator app" page opens: scan the QR code with an authenticator app (Google / Microsoft Authenticator, 1Password…) or type the setup key, then enter the 6-digit code it shows. | Nothing to do. |
| 4. Recovery codes | Once verified the account is active and 10 one-time recovery codes are shown (**only this once**); download or write them down and press "I have saved them" to finish the first sign-in. | The account shows a "Two-step" tag. |

From then on, signing in is "password + 6-digit code (or a recovery code)".

Notes:

- The first account (the administrator), accounts created by an administrator and LDAP / OIDC accounts **skip this flow**.
- To turn approval off and allow open registration: add `FS_REGISTRATION_APPROVAL=false` to `~/fs.env` and restart.
- To turn self-registration off entirely: `FS_ALLOW_REGISTRATION=false` (administrators can still add users).
- To require administrators to use two-step verification before using the Admin area: `FS_REQUIRE_2FA_ADMIN=true`.
- A user with a new phone or lost recovery codes: Admin → that user → **Reset two-step** (they are signed out and an audit entry is left); they set it up again after signing in with the password.
- Notifications: with SMTP set up (section 7.1), every administrator is mailed when someone applies, and the applicant is mailed when approved; without it nothing is sent, so tell them yourself. To keep mass registrations from flooding inboxes, administrator notices are merged: the first is sent at once, later applications within 5 minutes become one summary.

### 7.1 Mail notices after approval (optional)

Keep every mail setting (password included) in **a hidden file only you can read**, `~/.fs-smtp`, not in `fs.env` (Zoho as the example; `smtp.zoho.com` must match your account's data centre):

```bash
umask 177     # files created from now on are owner read/write only (mode 600)
cat > ~/.fs-smtp <<'EOF2'
FS_SMTP_HOST=smtp.zoho.com
FS_SMTP_PORT=465
FS_SMTP_USER=mailbox@example.com
FS_SMTP_PASSWORD=<app-specific password>
FS_MAIL_FROM=fs <admin@example.com>
EOF2
chmod 600 ~/.fs-smtp
```

Also set the address used for links in the mail in `~/fs.env`: `FS_PUBLIC_URL=https://fs.example.com`.

- Only the server program reads this file at start-up; it **never** enters systemd's environment, the logs, the web page or the API.
- Permissions are checked: if the group or others can read the file (not 600), or its owner is not the user running the service, it is **refused and mail is turned off**, with `mail is OFF: …` in the log (the site keeps working). Fix: `chmod 600 ~/.fs-smtp`, then restart.
- It can also be set on the web page under **Admin → Advanced → General → Mail (SMTP)**: it **takes effect when saved, without a restart**, and wins over `~/.fs-smtp` and the environment (the password is stored encrypted in the database and never shown again). That tab's form always starts from the defaults and never shows what is set; "Remove saved settings" falls back to `~/.fs-smtp` / the environment. Editing `~/.fs-smtp` by hand still works (after a restart).
- The file location can be changed with `FS_SMTP_FILE=/path`. Only without the file are the `FS_SMTP_*` environment variables read (the old way, still supported).
- The backup script does **not** back this file up (so the password is not copied into backups and to the remote); create a new app password after a restore.
- `FS_SMTP_USER` is the mailbox that signs in to SMTP; `FS_MAIL_FROM` is the sender recipients see. They may differ, but the sender address must be an **alias** of that mailbox at Zoho or the mail is refused.
- If the account uses two-step verification, use a Zoho app-specific password.
- After a restart the log says `mail notifications on`. A failed send only logs `[mail] could not notify …` and does not affect the approval itself.
- Mails are in Chinese and English and contain only the sign-in link and explanations, never a password or code.

**Forgotten passwords**: with SMTP and `FS_PUBLIC_URL` set, the sign-in page shows "Forgot password?".
- After an email address is entered, the same sentence is shown whether or not an account exists; only for a real account is a one-time link sent (valid for 1 hour, single use; asking again invalidates the old link).
- After a successful reset every session of that account is signed out. **Resetting the password does not turn off two-step verification**; the authenticator code is still needed. A lost phone needs a recovery code or an administrator's **Reset two-step**.
- Only for local password accounts: pending, disabled and LDAP / OIDC accounts get no mail. At most 3 mails per address per hour and 10 requests per IP per hour.
- Without SMTP or `FS_PUBLIC_URL` the sign-in page does not show the link.

## 8. Backup and restore

`install-service.sh` has already installed a backup timer that runs daily at 03:30. Backups include the database, the stored files, and settings and keys that cannot be recreated:
`~/fs.env`, `~/.fs-pg.env`, `FS_DATA_DIR/totp.key`, and `~/.fs-agent` (chat-bot tokens and AI keys saved on the web page).

- `totp.key` encrypts the two-step secrets. **If it is lost, nobody with TOTP can pass the second step** (recovery codes still work, or an administrator can reset). Always back it up with the database.
- Backups go to `~/fs-backup` by default; set `FS_BACKUP_REMOTE=user@host:/path` to copy them to another machine.
- Check backups: `bash ~/fs-app/deploy/backup.sh --check`; run one now: `systemctl --user start fs-backup`.
- **Not in the backup**: `~/.fs-smtp` (the mail password) and `FS_DATA_DIR/fonts/` (the Chinese PDF font, which section 4.1 can download again). Keep these yourself, or set them up again after a restore. Other settings saved on the web page (SSO sign-in, cloud sync, mail…) are in the database and are backed up with it.
- How to restore: the Restore section of [deploy/README.md](../deploy/README.md). **Actually restore once on a spare machine.**
- Updating: **Admin → Advanced → Server → Updates** updates with one click, see [UPDATE.en.md](UPDATE.en.md).
- Moving to a new host: see [MIGRATION.en.md](MIGRATION.en.md).

## 9. Upgrade and roll back


**systemd**:

```bash
git pull
deploy/deploy.sh ubuntu@<server address>     # the database schema is upgraded automatically at start-up
```

Roll back: `git checkout <earlier commit>` and run `deploy.sh` again. Database migrations only go forward, so run a backup by hand before upgrading.
The deployed version is recorded on the server in `~/fs-app/REVISION`.

## 10. Troubleshooting

| Problem | What to do |
|---|---|
| Deploy says `Uncommitted changes` | Commit first; what is deployed must be a commit |
| Service does not answer after a deploy | `journalctl --user -u fs -n 50`; the script also prints the last 25 log lines and how to roll back |
| Service does not start after a reboot | `sudo loginctl enable-linger "$USER"` was not run |
| A newly registered person sees "This account is still waiting for an administrator" | Normal; approve them in the Admin area |
| Setting up TOTP keeps saying the code is wrong | Check that the phone's and the server's clocks agree (TOTP allows about 30 seconds either way); after 5 wrong codes they must start again from the password |
| A user says "sign-in step expired" | The verification step lasts only 5 minutes; go back to the password step |
| A Chinese PDF fails with `pdf_font_missing` | The server has no Chinese font: add it as in section 4.1 step 4 |
| Google sign-in / Google Drive sync refused by Google (redirect_uri error) | `FS_PUBLIC_URL` is `http://` with an IP address; Google accepts only HTTPS domains, so set up a domain and HTTPS (section 5) |
| AI is set up but the bot does not start | First fill in **the server's shared AI** and at least one chat app under **Advanced → AI → Chat apps and AI**; the log has a line starting with `agent:` explaining the state |
| A user entered their own AI key and **Test** fails | The message only gives the category (key refused, wrong model name, out of credit, service unreachable); compare with that service's console |
| A user forgot their login ID or wants to change it | It can be set only once by themselves; to change it an administrator uses **Admin → Users → Login ID** |
| A user cannot mount WebDAV or is asked for the password again and again | Check they use the WebDAV password, not the sign-in password, and the address ends in `/dav/`; use the two `curl` lines in section 5.1 to see whether the proxy passes WebDAV methods |
| Windows says the network name cannot be found or refuses to connect when mounting WebDAV | The address must be HTTPS; check that the WebClient service is running |
| Large WebDAV uploads fail | Windows limits files to 50 MB by default (section 5.1); for other clients check the proxy's upload size and timeouts |
| Trying things out without touching production | Point `FS_DATA_DIR` at a scratch directory, use another `PORT`, and start a fresh instance locally |

## 11. Related documents

- [User manual](MANUAL.en.md): how to use it, for users and administrators (with pictures)
- [README](../README.md): environment variables, storage back-ends, API, how it works
- [deploy/README.md](../deploy/README.md): deploy, backup and restore details
