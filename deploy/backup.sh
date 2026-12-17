#!/usr/bin/env bash
# Back up fs: database + stored files + the keys/settings you cannot recreate.   Run ON THE SERVER as the app user.
#   backup.sh            make a backup now (the systemd timer runs this daily)
#   backup.sh --check    verify the newest backup is fresh and readable (exit 1 if not): good for monitoring
#
# Layout under $FS_BACKUP_DIR (default ~/fs-backup):
#   db/fs-<time>.dump|.sqlite   database snapshots (newest 14 days kept, never fewer than 3)
#   blobs/                      copy of FS_DATA_DIR/blobs. Blobs are immutable and named by their hash, so this is
#                               ADDITIVE (nothing is ever removed from it): any snapshot can be restored with its files.
#   config/<time>/              fs.env, .fs-pg.env, the OnlyOffice secret, totp.key and .fs-agent (the chat-bot tokens and AI keys saved in
#                               the web app; FS_AGENT_FILE if you moved it)  (secrets: directory is mode 700)
# Order matters: the database is dumped FIRST, then the blobs are copied, so every file a dump refers to is in the copy.
# Optional: FS_BACKUP_REMOTE=user@host:/path mirrors everything there with rsync (off-site / other disk: recommended).
# Not covered: FS_STORAGE=s3 (the bucket is your storage: enable versioning/replication there).
set -euo pipefail
umask 077
export PATH="$HOME/node/bin:$PATH"

set -a
[ -f "$HOME/.fs-pg.env" ] && . "$HOME/.fs-pg.env"
[ -f "$HOME/fs.env" ] && . "$HOME/fs.env"
set +a

DATA="${FS_DATA_DIR:-$HOME/fs-data}"
AGENT_FILE="${FS_AGENT_FILE:-$HOME/.fs-agent}"   # chat-bot tokens and AI keys saved from the web app
DEST="${FS_BACKUP_DIR:-$HOME/fs-backup}"
KEEP_DAYS="${FS_BACKUP_KEEP_DAYS:-14}"
MAX_AGE_H="${FS_BACKUP_MAX_AGE_HOURS:-36}"
log() { echo "backup: $*"; }

newest() { ls -1t "$DEST"/db/fs-* 2>/dev/null | grep -v '\.partial$' | head -1 || true; }

verify_db() { # $1 = file
  case "$1" in
    *.dump) pg_restore --list "$1" >/dev/null ;;
    *.sqlite) node --input-type=module -e 'import {DatabaseSync} from "node:sqlite"; const r=new DatabaseSync(process.argv[1],{readOnly:true}).prepare("PRAGMA integrity_check").get(); if (r.integrity_check!=="ok") process.exit(1)' "$1" ;;
  esac
}

if [ "${1:-}" = "--check" ]; then
  f="$(newest)"; [ -n "$f" ] || { echo "CHECK FAILED: no database backup in $DEST/db" >&2; exit 1; }
  [ -z "$(find "$f" -mmin +$((MAX_AGE_H * 60)))" ] || { echo "CHECK FAILED: newest backup is older than ${MAX_AGE_H}h: $f" >&2; exit 1; }
  verify_db "$f" || { echo "CHECK FAILED: $f is not readable" >&2; exit 1; }
  if [ -f "$DATA/totp.key" ]; then ls "$DEST"/config/*/totp.key >/dev/null 2>&1 || { echo "CHECK FAILED: totp.key is not in the backup" >&2; exit 1; }; fi
  if [ -f "$AGENT_FILE" ]; then ls "$DEST"/config/*/.fs-agent >/dev/null 2>&1 || { echo "CHECK FAILED: $AGENT_FILE (bot tokens and AI keys) is not in the backup" >&2; exit 1; }; fi
  echo "OK: $f (newer than ${MAX_AGE_H}h), config + blobs present"; exit 0
fi

trap 'echo "backup: FAILED (line $LINENO)" >&2' ERR
STAMP="$(date +%Y%m%d-%H%M%S)"
mkdir -p "$DEST/db" "$DEST/blobs" "$DEST/config"; chmod 700 "$DEST" "$DEST/db" "$DEST/config"

# 1. database (first!)
if [ -n "${FS_DATABASE_URL:-}" ]; then
  OUT="$DEST/db/fs-$STAMP.dump"
  pg_dump --format=custom --no-owner --file "$OUT.partial" "$FS_DATABASE_URL"
  mv "$OUT.partial" "$OUT"
else
  OUT="$DEST/db/fs-$STAMP.sqlite"
  node --input-type=module -e 'import {DatabaseSync} from "node:sqlite"; new DatabaseSync(process.argv[1]).exec("VACUUM INTO \x27" + process.argv[2].replaceAll("\x27","\x27\x27") + ".partial\x27")' "$DATA/fs.db" "$OUT"
  mv "$OUT.partial" "$OUT"
fi
verify_db "$OUT"
log "database -> $OUT ($(du -h "$OUT" | cut -f1))"

# 2. stored files (additive)
if [ "${FS_STORAGE:-local}" = "local" ]; then
  mkdir -p "$DATA/blobs" "$DEST/blobs"   # a fresh install has no stored files yet; that is a valid, empty state
  if command -v rsync >/dev/null; then rsync -a "$DATA/blobs/" "$DEST/blobs/"; else cp -an "$DATA/blobs/." "$DEST/blobs/"; fi
  log "blobs -> $DEST/blobs ($(du -sh "$DEST/blobs" | cut -f1), $(find "$DEST/blobs" -type f | wc -l) files)"
else
  log "FS_STORAGE=${FS_STORAGE}: blobs live in the bucket, not copied"
fi

# 3. keys and settings
if [ "${FS_BACKUP_SECRETS:-true}" = "true" ]; then
  C="$DEST/config/$STAMP"; mkdir -p "$C"; chmod 700 "$C"
  for f in "$HOME/fs.env" "$HOME/.fs-pg.env" "$HOME/.fs-onlyoffice-secret" "$DATA/totp.key"; do
    [ -f "$f" ] && cp -p "$f" "$C/"
  done
  [ -f "$AGENT_FILE" ] && cp -p "$AGENT_FILE" "$C/.fs-agent"   # always stored under this name, wherever it lives
  chmod 600 "$C"/* "$C"/.fs-agent 2>/dev/null || true
  log "config -> $C ($(ls -A "$C" | tr '\n' ' '))"
fi

# 4. retention: drop things older than KEEP_DAYS, but always keep the newest 3 of each
prune() { # $1 = glob dir, $2 = find type
  ls -1t $1 2>/dev/null | tail -n +4 | while read -r p; do
    [ -n "$(find "$p" -maxdepth 0 -mtime +"$KEEP_DAYS" 2>/dev/null)" ] && rm -rf -- "$p"
  done || true
}
prune "$DEST/db/fs-*"
prune "$DEST/config/*"

# 5. off-site copy
if [ -n "${FS_BACKUP_REMOTE:-}" ]; then
  rsync -a --delete "$DEST/db/" "$FS_BACKUP_REMOTE/db/"
  rsync -a --delete "$DEST/config/" "$FS_BACKUP_REMOTE/config/"
  rsync -a "$DEST/blobs/" "$FS_BACKUP_REMOTE/blobs/"
  log "mirrored to $FS_BACKUP_REMOTE"
fi

date +%Y-%m-%dT%H:%M:%S%z > "$DEST/LAST_OK"
log "done"
