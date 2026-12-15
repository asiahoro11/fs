# Deploying fs on a server (systemd user service)

**English** · [繁體中文](README.zh-TW.md)

No root is needed except one command. Replaces starting `npm start` by hand.

**One time, on the server** (after the first `deploy.sh`, which uploads these files):

```bash
bash ~/fs-app/deploy/install-service.sh            # installs + enables the unit, builds ~/fs.env from ~/run-fs.sh if present
sudo loginctl enable-linger "$USER"                # lets it run without a login and start at boot
# stop the old manually started instance, then:
systemctl --user start fs
```

**Every release, from your machine:**

```bash
deploy/deploy.sh ubuntu@your-server                 # needs a clean git tree; runs typecheck + tests + build, uploads, restarts
```

It uploads exactly the files git tracks plus the built web UI (never data, `node_modules` or secrets), runs `npm ci` only when
`package-lock.json` changed, restarts the service and waits for it to answer. The deployed commit is in `~/fs-app/REVISION`.
Roll back by checking out the previous commit and deploying again.

Handy: `systemctl --user status fs`, `journalctl --user -u fs -f` (logs), `systemctl --user restart fs`.
Settings live in `~/fs.env` (see `fs.env.example`); the database URL stays in `~/.fs-pg.env`.
Note: files deleted from git are not deleted on the server by `deploy.sh`.

## Backups

`install-service.sh` also installs `fs-backup.timer`: **every day at 03:30** it runs `deploy/backup.sh` (PostgreSQL via `pg_dump`,
or SQLite via `VACUUM INTO`), copies the stored files, and copies the things you cannot recreate: `~/fs.env`, `~/.fs-pg.env`,
`~/.fs-onlyoffice-secret` and **`FS_DATA_DIR/totp.key`** (without it, people with two-step verification cannot pass the second
step until an administrator resets them; recovery codes would still work). Output goes to `~/fs-backup` (override: `FS_BACKUP_DIR`).

- **Put a copy somewhere else.** A backup on the same disk dies with it. Set `FS_BACKUP_REMOTE=user@host:/path` in `~/fs.env` and the
  script mirrors everything there with rsync after each run (the backup directory holds secrets: use a host you trust).
- **Retention:** database snapshots and config copies older than 14 days (`FS_BACKUP_KEEP_DAYS`) are removed, never leaving fewer than 3.
  Stored files are only ever added (they are immutable and named by hash), so any snapshot can be restored with its files. This
  mirror grows; after deleting lots of data you can rebuild it: stop, `rm -rf ~/fs-backup/blobs`, run the backup again.
- **Is it working?** `bash ~/fs-app/deploy/backup.sh --check` (exit 1 if the newest snapshot is older than 36 h or unreadable);
  `systemctl --user list-timers fs-backup`, `journalctl --user -u fs-backup`. Run one now: `systemctl --user start fs-backup`.
- Not covered: `FS_STORAGE=s3` (the bucket is your storage: turn on versioning / replication there).

**Restore** (test this once on a spare machine; a backup you never restored is a hope, not a backup):

```bash
systemctl --user stop fs
B=~/fs-backup; D=$(ls -1t $B/db/fs-*.dump | head -1)         # or pick the snapshot you want
# 1. database (PostgreSQL). For SQLite: cp the .sqlite file to ~/fs-data/fs.db instead.
set -a; . ~/.fs-pg.env; set +a
pg_restore --clean --if-exists --no-owner --dbname "$FS_DATABASE_URL" "$D"
# 2. stored files
rsync -a $B/blobs/ ~/fs-data/blobs/
# 3. keys and settings from the matching config copy (same timestamp as the snapshot)
C=$(ls -1dt $B/config/* | head -1)
cp -p $C/totp.key ~/fs-data/totp.key 2>/dev/null; cp -p $C/fs.env $C/.fs-pg.env $C/.fs-onlyoffice-secret ~/ 2>/dev/null
cp -p $C/.fs-agent ~/.fs-agent 2>/dev/null   # chat-bot tokens + AI keys (put it at $FS_AGENT_FILE if you moved it)
systemctl --user start fs
```
