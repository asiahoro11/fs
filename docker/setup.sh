#!/usr/bin/env bash
# Writes .env for docker-compose.yml with fresh random secrets, and selects the optional parts.
#
#   docker/setup.sh                                   fs only (SQLite, files on a volume), http://localhost:3000
#   docker/setup.sh --postgres                        + PostgreSQL
#   docker/setup.sh --office                          + OnlyOffice, local trial (http://localhost:3000 and http://localhost:8080)
#   docker/setup.sh --domain files.example.com        + Caddy with automatic HTTPS
#   docker/setup.sh --domain files.example.com --office --office-domain office.example.com   all of it, production
#   docker/setup.sh --image ghcr.io/asiahoro11/fs-core:0.1.0 --office   use a published image (no build; works without the source)
#
# Never overwrites an existing .env. Run it from anywhere: it works on the project directory.
set -euo pipefail
cd "$(dirname "$0")/.."

postgres=0 office=0 domain="" office_domain="" image=""
usage() { sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }
while [ $# -gt 0 ]; do
  case "$1" in
    --postgres) postgres=1 ;;
    --office) office=1 ;;
    --domain) domain="${2:?--domain needs a host name}"; shift ;;
    --image) image="${2:?--image needs an image name such as ghcr.io/asiahoro11/fs-core:0.1.0}"; shift ;;
    --office-domain) office_domain="${2:?--office-domain needs a host name}"; shift ;;
    -h|--help) usage 0 ;;
    *) echo "unknown option: $1" >&2; usage 1 ;;
  esac
  shift
done

# A host name only: no scheme, path or spaces (it ends up in a URL and in the Caddyfile).
valid_host() { [[ "$1" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]]; }
[ -z "$image" ] || [[ "$image" =~ ^[A-Za-z0-9][A-Za-z0-9./_:@-]*$ ]] || { echo "--image must be an image name such as ghcr.io/asiahoro11/fs-core:0.1.0" >&2; exit 1; }
[ -z "$domain" ] || valid_host "$domain" || { echo "--domain must be a host name such as files.example.com" >&2; exit 1; }
[ -z "$office_domain" ] || valid_host "$office_domain" || { echo "--office-domain must be a host name such as office.example.com" >&2; exit 1; }
if [ -n "$office_domain" ] && [ "$office" = 0 ]; then echo "--office-domain only makes sense together with --office" >&2; exit 1; fi
if [ -n "$domain" ] && [ "$office" = 1 ] && [ -z "$office_domain" ]; then
  echo "fs will be served over https, so OnlyOffice must be too (browsers block mixed content): add --office-domain office.example.com" >&2
  exit 1
fi
if [ -z "$domain" ] && [ -n "$office_domain" ]; then echo "--office-domain needs --domain" >&2; exit 1; fi

[ ! -e .env ] || { echo ".env already exists; move it away first (it holds your secrets)." >&2; exit 1; }
[ ! -e docker/Caddyfile ] || [ -z "$domain" ] || { echo "docker/Caddyfile already exists; move it away first." >&2; exit 1; }

rand() { if command -v openssl >/dev/null; then openssl rand -hex 32; else head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; fi; }

files="docker-compose.yml"
umask 077
{
  echo "# Written by docker/setup.sh. Secrets live here: keep this file private and out of git."
  if [ -n "$image" ]; then files="$files:docker-compose.image.yml"; echo "FS_IMAGE=$image"; fi
  if [ "$postgres" = 1 ]; then files="$files:docker-compose.postgres.yml"; echo "POSTGRES_PASSWORD=$(rand)"; fi
  if [ "$office" = 1 ]; then files="$files:docker-compose.office.yml"; echo "FS_ONLYOFFICE_JWT_SECRET=$(rand)"; fi
  if [ -n "$domain" ]; then
    files="$files:docker-compose.https.yml"
    echo "FS_PUBLIC_URL=https://$domain"
    [ -z "$office_domain" ] || echo "FS_ONLYOFFICE_URL=https://$office_domain"
  fi
  echo "COMPOSE_FILE=$files"
  echo
  echo "# Anything else from the README can be added below (one KEY=value per line, no quotes), for example:"
  echo "# FS_REGISTRATION_APPROVAL=true    FS_DEFAULT_QUOTA_GB=10    FS_REQUIRE_2FA_ADMIN=true"
} > .env

if [ -n "$domain" ]; then
  {
    echo "$domain {"
    echo "	reverse_proxy fs:3000"
    echo "}"
    if [ -n "$office_domain" ]; then
      echo
      echo "$office_domain {"
      echo "	reverse_proxy documentserver:80"
      echo "}"
    fi
  } > docker/Caddyfile
fi

echo "Wrote .env (mode 600)${domain:+ and docker/Caddyfile}. Parts: $files"
if [ -n "$image" ]; then echo "Next:  docker compose up -d"; else echo "Next:  docker compose up -d --build"; fi
[ "$office" = 0 ] || echo "OnlyOffice needs ~4 GB RAM and a few minutes on its first start."
if [ -n "$domain" ]; then url="https://$domain"; else url="http://localhost:3000"; fi
echo "Then open $url and register: the FIRST account becomes the administrator."
