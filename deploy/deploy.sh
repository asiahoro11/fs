#!/usr/bin/env bash
# Deploy the current git commit to the server:  deploy/deploy.sh [user@host]      (run from your machine, anywhere in the repo)
#   1. refuses to run with uncommitted changes (so what runs on the server is exactly a commit)   [--force to override]
#   2. typecheck + tests + web build
#   3. rsync tracked sources + the built web UI (never data, node_modules or secrets)
#   4. `npm ci` on the server only when package-lock.json changed
#   5. restart the systemd user service and wait for it to answer; prints how to roll back if it does not
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

TARGET="${1:-${FS_DEPLOY_TARGET:-}}"
[ -n "$TARGET" ] || { echo "usage: deploy.sh user@host [--force]   (or set FS_DEPLOY_TARGET=user@host)" >&2; exit 2; }
[ "$TARGET" = --force ] && { echo "give the target first: deploy.sh user@host --force" >&2; exit 2; }
FORCE=0; [ "${2:-}" = --force ] && FORCE=1
APP_DIR="${FS_DEPLOY_DIR:-fs-app}"          # relative to the remote home
PORT="${FS_DEPLOY_PORT:-3000}"
HOST_ONLY="${TARGET#*@}"

if [ "$FORCE" = 0 ] && [ -n "$(git status --porcelain)" ]; then
  echo "Uncommitted changes; commit first (or pass --force):" >&2; git status --short >&2; exit 1
fi
REV="$(git rev-parse --short HEAD)"
if [ -n "$(git status --porcelain)" ]; then REV="$REV-dirty"; fi

echo "==> checks ($REV)"
quiet() { local out; out="$("$@" 2>&1)" || { echo "$out" >&2; echo "FAILED: $*" >&2; exit 1; }; }
quiet npm run typecheck
quiet npm test
quiet npm run build

echo "==> upload to $TARGET:~/$APP_DIR"
LOCK_BEFORE="$(ssh "$TARGET" "cd $APP_DIR 2>/dev/null && sha256sum package-lock.json | cut -d' ' -f1 || true")"
git ls-files -z | rsync -az --from0 --files-from=- ./ "$TARGET:$APP_DIR/"
rsync -az --delete apps/web/dist/ "$TARGET:$APP_DIR/apps/web/dist/"
echo "$REV" | ssh "$TARGET" "cat > $APP_DIR/REVISION"
LOCK_AFTER="$(shasum -a 256 package-lock.json | cut -d' ' -f1)"
if [ "$LOCK_BEFORE" != "$LOCK_AFTER" ]; then
  echo "==> package-lock.json changed: npm ci"
  ssh "$TARGET" "export PATH=\$HOME/node/bin:\$PATH; cd $APP_DIR && npm ci --no-audit --no-fund >/dev/null"
fi

echo "==> restart"
if ! ssh "$TARGET" 'systemctl --user cat fs.service >/dev/null 2>&1'; then
  echo "The fs systemd service is not installed. On the server run: bash ~/$APP_DIR/deploy/install-service.sh" >&2
  echo "(files were uploaded, nothing was restarted)" >&2; exit 1
fi
ssh "$TARGET" 'systemctl --user restart fs.service'
for _ in $(seq 1 30); do
  if curl -fsS -o /dev/null "http://$HOST_ONLY:$PORT/api/auth/providers" 2>/dev/null; then
    echo "OK: $REV is live at http://$HOST_ONLY:$PORT/"; exit 0
  fi
  sleep 1
done
echo "FAILED: the server did not answer within 30 s." >&2
ssh "$TARGET" 'journalctl --user -u fs.service -n 25 --no-pager' >&2 || true
echo "Roll back: git checkout <previous commit>; deploy/deploy.sh $TARGET" >&2
exit 1
