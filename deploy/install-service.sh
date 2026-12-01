#!/usr/bin/env bash
# Run ON THE SERVER, as the app user (not root):   bash ~/fs-app/deploy/install-service.sh [--start]
# Installs the systemd user unit and enables it. Without --start it does not touch whatever is running now.
# Creates ~/fs.env from ~/run-fs.sh (the old launcher) if it exists, else from fs.env.example. Never overwrites an existing ~/fs.env.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
[ "$(id -u)" != 0 ] || { echo "Run as the app user, not root." >&2; exit 1; }

mkdir -p ~/.config/systemd/user
install -m 644 "$here/fs.service" ~/.config/systemd/user/fs.service
install -m 644 "$here/fs-backup.service" "$here/fs-backup.timer" ~/.config/systemd/user/
chmod +x "$here/backup.sh"

if [ ! -f ~/fs.env ]; then
  if [ -f ~/run-fs.sh ]; then
    echo "==> writing ~/fs.env from ~/run-fs.sh (review it)"
    # Keep only simple `export KEY=value` lines; drop trailing comments. Secrets are referenced by *_FILE paths, not copied.
    grep -E '^export [A-Z_]+=' ~/run-fs.sh | sed -E 's/^export //; s/[[:space:]]+#.*$//' | tr ' ' '\n' | grep -E '^[A-Z_]+=' | grep -v '^PATH=' \
      | sed -E 's#\$HOME#'"$HOME"'#g' > ~/fs.env
  else
    cp "$here/fs.env.example" ~/fs.env
  fi
  chmod 600 ~/fs.env
fi
[ -f ~/.fs-pg.env ] || echo "note: ~/.fs-pg.env not found; fs will use SQLite unless FS_DATABASE_URL is set in ~/fs.env"

systemctl --user daemon-reload
systemctl --user enable fs.service
systemctl --user enable --now fs-backup.timer   # daily 03:30 (see deploy/backup.sh)

if [ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null)" != yes ]; then
  echo
  echo "!! Lingering is off: the service will stop when you log out and NOT start after a reboot."
  echo "   Run once, with root:   sudo loginctl enable-linger $USER"
fi

if [ "${1:-}" = "--start" ]; then
  if ss -ltn 2>/dev/null | grep -q ':3000 '; then
    echo "!! Something is already listening on :3000 (the old 'npm start'?). Stop it first, then: systemctl --user start fs" >&2
    exit 1
  fi
  systemctl --user start fs.service
  sleep 3
  systemctl --user --no-pager status fs.service | head -8
else
  echo "Installed. Start with: systemctl --user start fs   (after stopping any manually started instance)"
fi
