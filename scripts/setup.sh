#!/usr/bin/env sh
# Set up (or update) Steward with Docker. Safe to re-run: it keeps your .env and data.
#
#   ./scripts/setup.sh                       local: on this computer, dashboard at http://localhost:8080
#   ./scripts/setup.sh cloud steward.example.com
#                                            any server with a domain: HTTPS at https://steward.example.com
#
# Builds the image from this checkout (for contributors). To run a released version without cloning,
# use install.sh instead (see docs/install.md). Needs only Docker; everything else (AI model,
# Telegram, WhatsApp, Google…) is set up in the dashboard afterwards ("Get started").
set -eu
cd "$(dirname "$0")/.."

MODE="${1:-local}"
DOMAIN_ARG="${2:-}"
say() { printf '%s\n' "$*"; }
step() { printf '\n==> %s\n' "$*"; }
die() { printf '\nError: %s\n' "$*" >&2; exit 1; }

case "$MODE" in
  local | cloud) ;;
  *) die "usage: ./scripts/setup.sh [local | cloud <domain>]" ;;
esac
[ "$MODE" = cloud ] && [ -z "$DOMAIN_ARG" ] && ! grep -qs '^DOMAIN=.' .env && die "cloud mode needs your domain: ./scripts/setup.sh cloud steward.example.com"

step "Checking Docker"
command -v docker >/dev/null 2>&1 || die "Docker isn't installed. Get it from https://docs.docker.com/get-docker/ and run this again."
docker info >/dev/null 2>&1 || die "Docker is installed but not running. Start Docker Desktop (or the docker service) and run this again."
docker compose version >/dev/null 2>&1 || die "Docker Compose v2 is missing (the 'docker compose' command). Update Docker."

random_b64() { head -c 32 /dev/urandom | base64 | tr -d '\n'; }
random_hex() { od -An -tx1 -N16 /dev/urandom | tr -d ' \n'; }
# Set KEY=VALUE in .env (replace or append) without sed -i differences between macOS and Linux.
set_env() {
  if grep -qs "^$1=" .env; then
    awk -v k="$1" -v v="$2" 'BEGIN { FS = OFS = "=" } $1 == k { print k "=" v; next } { print }' .env > .env.tmp && mv .env.tmp .env
  else
    printf '%s=%s\n' "$1" "$2" >> .env
  fi
}

if [ ! -f .env ]; then
  PG="$(random_hex)"
  umask 077
  cat > .env <<EOF
# Created by scripts/setup.sh. Everything else is configured in the dashboard.
# Back up APP_SECRET: saved credentials can't be decrypted without it.
APP_SECRET=$(random_b64)
POSTGRES_PASSWORD=$PG
# PUBLIC_URL isn't needed: Steward uses the address you open it at. Set it only to fix one address.
# For running the server outside Docker (npm run dev) against the Docker Postgres:
DATABASE_URL=postgres://steward:$PG@localhost:5432/steward
STEWARD_MODE=local
EOF
  step "Created .env with fresh secrets"
fi

if [ "$MODE" = cloud ]; then
  DOMAIN="${DOMAIN_ARG:-$(grep '^DOMAIN=' .env | cut -d= -f2-)}"
  set_env STEWARD_MODE cloud
  set_env DOMAIN "$DOMAIN"
  set_env PUBLIC_URL "https://$DOMAIN"
  say "HTTPS for $DOMAIN: its DNS A record must point at this server and ports 80 and 443 must be open."
else
  set_env STEWARD_MODE local
fi

step "Building and starting Steward (the first build takes a few minutes)"
./scripts/compose.sh up -d --build

printf 'Waiting for Steward to be ready…'
i=0
until ./scripts/compose.sh exec -T server node -e "fetch('http://localhost:8080/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" </dev/null >/dev/null 2>&1; do
  i=$((i + 1))
  [ "$i" -gt 90 ] && { printf '\n'; ./scripts/compose.sh logs --tail 40 server; die "the server didn't become healthy. The log is above."; }
  printf '.'
  sleep 2
done
printf ' ok\n'

URL="$(grep '^PUBLIC_URL=' .env | cut -d= -f2- || true)"
[ -n "$URL" ] || URL=http://localhost:8080
LINK="$(./scripts/compose.sh exec -T server node --import tsx apps/server/src/cli/login-link.ts </dev/null | tail -n 1)"
say ""
say "Steward is running at $URL"
say ""
say "Sign in with this one-time link (valid 1 hour), then follow Get started:"
say "  $LINK"
say ""
say "Manage it with ./scripts/compose.sh  logs -f server | down | ps · re-run this script to update"
say "New sign-in link: npm run login-link · backups: ./scripts/backup.sh and ./scripts/restore.sh"
