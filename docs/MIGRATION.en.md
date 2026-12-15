# Moving to a new host (English)

**English** · [繁體中文](MIGRATION.md)

This guide explains how to move `fs` from an old host to a new one. For the details of backup and restore see [INSTALL.en.md section 8](INSTALL.en.md) and [deploy/README.md](../deploy/README.md).

> **Rehearse first, then switch.** Restore everything on the new host once, check that you can sign in and open files, and only then switch the address over.

## 1. What to move

| Item | Where | Notes |
|---|---|---|
| Database | PostgreSQL, or SQLite (`FS_DATA_DIR/fs.db`) | The backup script exports a snapshot |
| Stored files | `FS_DATA_DIR/blobs/` | Named by hash, never modified |
| `totp.key` | `FS_DATA_DIR/totp.key` | **Always take it with you.** If it is lost, nobody with two-step verification can pass the second step (recovery codes still work, or an administrator can reset) |
| Settings and keys | `~/fs.env`, `~/.fs-pg.env`, `~/.fs-onlyoffice-secret` | The backup script includes them |
| Mail settings file | `~/.fs-smtp` (must be mode 600) | **Not in the backup** (so the password does not end up in backups and on the remote); copy it by hand, or create a new app password on the new host |
| Chinese PDF font | `FS_DATA_DIR/fonts/` | **Not in the backup**; it can be downloaded again on the new host (INSTALL 4.1) |
| SMTP saved on the web page | In the database | Restored with the database; nothing else to do |

With `FS_STORAGE=s3` the files are in the bucket and outside the backup: connect the new host to the same bucket and restore only the database.

## 2. systemd install

### 2.1 Old host

1. Make a complete backup (before writes stop, as a first copy):

   ```bash
   bash ~/fs-app/deploy/backup.sh
   bash ~/fs-app/deploy/backup.sh --check   # make sure the backup is fresh and readable
   ```

2. Copy by hand what the backup does not include: `~/.fs-smtp` and, if you need it, `FS_DATA_DIR/fonts/`.
3. Copy the whole backup directory (default `~/fs-backup`) and the files above to the new host, for example:

   ```bash
   rsync -a ~/fs-backup/ user@new-host:~/fs-backup/
   scp ~/.fs-smtp user@new-host:~/
   ```

   The backup directory holds keys: use an encrypted channel and check the permissions on the new host.

### 2.2 New host

1. Prepare the environment (Node.js 22.13 or later; with PostgreSQL, install it first and create the database and user), get **the same or a newer** version of the code, deploy as in [INSTALL.en.md section 4](INSTALL.en.md) and run `install-service.sh`. Database migrations only go forward: older code must not connect to a newer database.
2. Stop the service and restore (the same steps as the "Restore" section of [deploy/README.md](../deploy/README.md)):

   ```bash
   systemctl --user stop fs
   B=~/fs-backup; D=$(ls -1t $B/db/fs-*.dump | head -1)
   set -a; . ~/.fs-pg.env; set +a
   pg_restore --clean --if-exists --no-owner --dbname "$FS_DATABASE_URL" "$D"
   rsync -a $B/blobs/ ~/fs-data/blobs/
   C=$(ls -1dt $B/config/* | head -1)
   cp -p $C/totp.key ~/fs-data/totp.key
   cp -p $C/fs.env $C/.fs-pg.env $C/.fs-onlyoffice-secret ~/ 2>/dev/null
   ```

   With SQLite, skip `pg_restore` and copy the `.sqlite` snapshot to `~/fs-data/fs.db` instead.

3. Edit `~/fs.env`:
   - Set `FS_DATA_DIR` to the real path on the new host (the example file says `/home/ubuntu/fs-data`; change it if the user differs).
   - If the address changes, set `FS_PUBLIC_URL` to the new one.
   - With OnlyOffice, check the paths in `FS_ONLYOFFICE_URL` and `FS_ONLYOFFICE_JWT_SECRET_FILE` too.
4. Start and check:

   ```bash
   systemctl --user start fs
   curl http://127.0.0.1:3000/healthz     # should return {"ok":true}
   journalctl --user -u fs -f
   ```

5. Set up the backup remote (`FS_BACKUP_REMOTE`) again and make sure the daily backup timer is enabled: `systemctl --user list-timers fs-backup`.

## 3. Address, HTTPS and the switch

- **Same domain**: after restoring and checking, point DNS at the new host. Lower the DNS TTL beforehand.
- **New domain**: besides `FS_PUBLIC_URL`, also update:
  - The share links people already have (old links stop working).
- Set up the reverse proxy on the new host again: do not limit large uploads, `HOST=127.0.0.1`, and `FS_TRUST_PROXY` as in [INSTALL.en.md section 5](INSTALL.en.md).

### Avoid a split in your data

For the real switch:

1. Tell the users, then stop the service on the old host (`systemctl --user stop fs`).
2. Make one last backup and restore it on the new host.
3. Switch DNS only after checking the new host.

Keep the old host for a while (for example two weeks) before shutting it down, to be sure nothing was missed.

## 4. Checklist after the restore

- [ ] The administrator can sign in, and the number of files and the used space look right
- [ ] Open a few files at random (including old versions) and check that the content is complete
- [ ] An account with two-step verification can sign in (this tests `totp.key`)
- [ ] Mail works (`~/.fs-smtp`); the link in a password-reset mail points at the new address
- [ ] Test Office editing (if you use it)
- [ ] The daily backup timer is enabled, `backup.sh --check` passes and the remote mirror is set up
