#!/usr/bin/env sh
# Set up (or update) Steward with Docker. Safe to re-run: it keeps your .env and data.
#
#   ./scripts/setup.sh                       local: on this computer, dashboard at http://localhost:8080
#   ./scripts/setup.sh cloud steward.example.com
#                                            any server with a domain: HTTPS at https://steward.example.com
#
# Needs only Docker (Docker Desktop on macOS/Windows, Docker Engine on Linux). Everything else
# (Claude, Telegram, WhatsApp, Google…) is set up in the dashboard afterwards.
set -eu
cd "$(dirname "$0")/.."

MODE="${1:-local}"
DOMAIN_ARG="${2:-}"
say() { printf '%s\n' "$*"; }
die() { printf 'Error: %s\n' "$*" >&2; exit 1; }

case "$MODE" in
  local | cloud) ;;
  *) die "usage: ./scripts/setup.sh [local | cloud <domain>]" ;;
esac
[ "$MODE" = cloud ] && [ -z "$DOMAIN_ARG" ] && ! grep -qs '^DOMAIN=.' .env && die "cloud mode needs your domain: ./scripts/setup.sh cloud steward.example.com"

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
PUBLIC_URL=http://localhost:8080
# For running the server outside Docker (npm run dev) against the Docker Postgres:
DATABASE_URL=postgres://steward:$PG@localhost:5432/steward
STEWARD_MODE=local
EOF
  say "Created .env with fresh secrets."
fi

if [ "$MODE" = cloud ]; then
  DOMAIN="${DOMAIN_ARG:-$(grep '^DOMAIN=' .env | cut -d= -f2-)}"
  set_env STEWARD_MODE cloud
  set_env DOMAIN "$DOMAIN"
  set_env PUBLIC_URL "https://$DOMAIN"
  say "Cloud mode for https://$DOMAIN. Make sure its DNS A record points at this server and ports 80 and 443 are open."
else
  set_env STEWARD_MODE local
fi

say "Building and starting Steward (the first run takes a few minutes)…"
./scripts/compose.sh up -d --build

say "Waiting for the server to be ready…"
i=0
until ./scripts/compose.sh exec -T server node -e "fetch('http://localhost:8080/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; do
  i=$((i + 1))
  [ "$i" -gt 90 ] && { ./scripts/compose.sh logs --tail 40 server; die "the server didn't become healthy. The log is above."; }
  sleep 2
done

URL="$(grep '^PUBLIC_URL=' .env | cut -d= -f2-)"
say ""
say "Steward is running at $URL"
say "Sign in with this one-time link (valid 1 hour):"
./scripts/compose.sh exec -T server node --import tsx apps/server/src/cli/login-link.ts | tail -n 1
say ""
say "Next, in the dashboard: Connectors → Claude (API key or Amazon Bedrock), then Telegram and/or WhatsApp."
say "Later: ./scripts/compose.sh logs -f server · ./scripts/compose.sh down · re-run this script to update."
