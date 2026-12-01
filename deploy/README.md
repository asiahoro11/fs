# Deploying fs on a server (systemd user service)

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
deploy/deploy.sh ubuntu@10.100.100.77              # needs a clean git tree; runs typecheck + tests + build, uploads, restarts
```

It uploads exactly the files git tracks plus the built web UI (never data, `node_modules` or secrets), runs `npm ci` only when
`package-lock.json` changed, restarts the service and waits for it to answer. The deployed commit is in `~/fs-app/REVISION`.
Roll back by checking out the previous commit and deploying again.

Handy: `systemctl --user status fs`, `journalctl --user -u fs -f` (logs), `systemctl --user restart fs`.
Settings live in `~/fs.env` (see `fs.env.example`); the database URL stays in `~/.fs-pg.env`.
Note: files deleted from git are not deleted on the server by `deploy.sh`.
