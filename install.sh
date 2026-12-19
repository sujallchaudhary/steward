#!/bin/sh
# Steward installer: a self-hosted personal chief of staff, running in Docker.
#
#   On this computer:
#     curl -fsSL https://raw.githubusercontent.com/sujallchaudhary/steward/main/install.sh | sh
#   On a server, with automatic HTTPS (point the domain's DNS at the server, open ports 80 and 443):
#     curl -fsSL https://raw.githubusercontent.com/sujallchaudhary/steward/main/install.sh | sh -s -- --domain steward.example.com
#
# Options (after `sh -s --`):
#   --domain <name>   serve https://<name> with an automatic certificate (Caddy on ports 80/443)
#   --url <url>       optional with your own reverse proxy: fix the address the dashboard is reached at
#                     (not needed: Steward detects the address you open it at)
#   --port <n>        local port for the dashboard (default 8080)
#   --dir <path>      where to install (default ~/steward)
#   --version <tag>   image version to run, e.g. v0.2.0 (default: the newest release)
#   --no-start        write the files but don't start anything
#
# Re-running it updates Steward and keeps your secrets and data. Afterwards use the `steward`
# helper in the install directory: start | stop | update | logs | backup | restore | login-link |
# status | auto-update | uninstall. Needs only Docker with Compose v2. Everything else is set up in the dashboard.
# Automatic updates (daily, backup first, rollback if unhealthy) are on unless STEWARD_AUTO_UPDATE=off.
#
# For testing: STEWARD_IMAGE=<image:tag> runs a local image instead of the published one, and
# STEWARD_PROJECT=<name> picks the Docker Compose project name (default "steward").
set -eu

REPO="${STEWARD_REPO:-sujallchaudhary/steward}"
OWNER="${REPO%%/*}"
DIR="${STEWARD_DIR:-${HOME:-.}/steward}"
DOMAIN=""
URL=""
PORT=""
VERSION=""
# The image version a fresh install runs. Release copies of this script (attached to each GitHub
# release) have their own tag here, so they install and re-pin exactly that version.
DEFAULT_VERSION="latest"
START=1

say() { printf '%s\n' "$*"; }
step() { printf '\n==> %s\n' "$*"; }
die() {
  printf '\nError: %s\n' "$*" >&2
  exit 1
}

usage() {
  sed -n '2,24p' "$0" 2>/dev/null | sed 's/^# \{0,1\}//' || true
  say "Usage: install.sh [--domain <name> | --url <url>] [--port <n>] [--dir <path>] [--version <tag>] [--no-start]"
}

# Everything runs from main, called on the last line: with `curl | sh`, the shell then has the whole
# script before it runs anything, and no command can swallow the rest of it from stdin.
main() {
while [ $# -gt 0 ]; do
  case "$1" in
    --domain) [ $# -ge 2 ] || die "--domain needs a value"; DOMAIN="$2"; shift 2 ;;
    --domain=*) DOMAIN="${1#*=}"; shift ;;
    --url) [ $# -ge 2 ] || die "--url needs a value"; URL="$2"; shift 2 ;;
    --url=*) URL="${1#*=}"; shift ;;
    --port) [ $# -ge 2 ] || die "--port needs a value"; PORT="$2"; shift 2 ;;
    --port=*) PORT="${1#*=}"; shift ;;
    --dir) [ $# -ge 2 ] || die "--dir needs a value"; DIR="$2"; shift 2 ;;
    --dir=*) DIR="${1#*=}"; shift ;;
    --version) [ $# -ge 2 ] || die "--version needs a value"; VERSION="$2"; shift 2 ;;
    --version=*) VERSION="${1#*=}"; shift ;;
    --no-start) START=0; shift ;;
    -h | --help) usage; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done

# ---- Validate the inputs before touching anything ----
case "$DOMAIN" in
  "") ;;
  http://* | https://* | */* | *" "*) die "--domain takes a bare name like steward.example.com (no https://, no path)" ;;
  *.*) ;;
  *) die "--domain must be a full name like steward.example.com" ;;
esac
case "$URL" in
  "" | http://* | https://*) ;;
  *) die "--url must start with http:// or https://" ;;
esac
[ -n "$DOMAIN" ] && [ -n "$URL" ] && die "use either --domain (Steward runs HTTPS itself) or --url (your own proxy), not both"
case "$PORT" in
  "") ;;
  *[!0-9]*) die "--port must be a number" ;;
  *) { [ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ]; } || die "--port must be between 1 and 65535" ;;
esac
case "$VERSION" in
  "" | latest | v[0-9]* | [0-9]*) ;;
  *) die "--version takes a release tag like v0.2.0, or latest" ;;
esac
case "${STEWARD_AUTO_UPDATE:-}" in
  "" | on | off) ;;
  *) die "STEWARD_AUTO_UPDATE must be on or off" ;;
esac
case "$DIR" in
  /*) ;;
  *) DIR="$(pwd)/$DIR" ;;
esac

# ---- Docker ----
step "Checking Docker"
OS="$(uname -s 2>/dev/null || echo unknown)"
docker_help() {
  case "$OS" in
    Darwin) say "Install Docker Desktop for Mac: https://docs.docker.com/desktop/setup/install/mac-install/" ;;
    Linux)
      if grep -qi microsoft /proc/version 2>/dev/null; then
        say "On Windows (WSL), install Docker Desktop and turn on WSL integration: https://docs.docker.com/desktop/features/wsl/"
      else
        say "Install Docker Engine: https://docs.docker.com/engine/install/  (quick way: curl -fsSL https://get.docker.com | sh)"
      fi
      ;;
    *) say "Install Docker: https://docs.docker.com/get-docker/" ;;
  esac
}
if ! command -v docker >/dev/null 2>&1; then
  docker_help
  die "Docker isn't installed. Install it, then run this again."
fi
if ! docker info >/dev/null 2>&1; then
  case "$OS" in
    Darwin) say "Start Docker Desktop and wait until it says it's running." ;;
    *) say "Start Docker (e.g. sudo systemctl start docker). If it's running, your user may need to be in the docker group: sudo usermod -aG docker \$USER, then log in again." ;;
  esac
  die "Docker is installed but not reachable."
fi
docker compose version >/dev/null 2>&1 || die "Docker Compose v2 (the 'docker compose' command) is missing. Update Docker: https://docs.docker.com/compose/install/"
say "Docker $(docker version --format '{{.Server.Version}}' 2>/dev/null || echo '?') with $(docker compose version --short 2>/dev/null || echo 'Compose v2')"

# ---- Files ----
mkdir -p "$DIR" "$DIR/backups" "$DIR/state" "$DIR/logs"
chmod 700 "$DIR/backups"
# state/ is mounted read-only into the server (the auto-update status shown in Settings → Updates).
chmod 755 "$DIR/state"
cd "$DIR"
DIR="$(pwd -L)"
DIR_REAL="$(pwd -P)"
ENV_FILE="$DIR/.env"

random_secret() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -base64 32 | tr -d '\n'
  else
    head -c 32 /dev/urandom | base64 | tr -d '\n'
  fi
}
random_hex() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 16
  else
    od -An -tx1 -N16 /dev/urandom | tr -d ' \n'
  fi
}
# Read KEY from .env (empty if unset). Values are written by this script, so no quoting to undo.
env_get() { sed -n "s/^$1=//p" "$ENV_FILE" 2>/dev/null | tail -n 1; }
# Set KEY=VALUE in .env (replace or append), the same on macOS and Linux.
env_set() {
  if grep -q "^$1=" "$ENV_FILE" 2>/dev/null; then
    awk -v k="$1" -v v="$2" 'BEGIN { FS = OFS = "=" } $1 == k { print k "=" v; next } { print }' "$ENV_FILE" > "$ENV_FILE.tmp"
    cat "$ENV_FILE.tmp" > "$ENV_FILE" && rm -f "$ENV_FILE.tmp"
  else
    printf '%s=%s\n' "$1" "$2" >> "$ENV_FILE"
  fi
}

FIRST_RUN=0
if [ ! -f "$ENV_FILE" ]; then
  FIRST_RUN=1
  step "Creating $ENV_FILE with fresh secrets"
  (
    umask 077
    cat > "$ENV_FILE" <<EOF
# Steward settings for Docker Compose, created by install.sh. Re-running the installer keeps them.
# Everything else (AI model, Telegram, WhatsApp, Google…) is set up in the dashboard.
#
# Back up APP_SECRET somewhere safe (a password manager): your saved credentials are encrypted with
# it and can't be decrypted without it. Never change it on an existing install.
APP_SECRET=$(random_secret)
POSTGRES_PASSWORD=$(random_hex)
# PUBLIC_URL isn't needed: Steward uses the address you open it at (this computer, your network, or a
# domain behind your own reverse proxy). Set it only to fix one address, e.g. PUBLIC_URL=https://steward.example.com

# Which image runs: a release tag (e.g. v0.2.0, recommended) or latest (follows main).
# Change it with: ./steward update [version]
STEWARD_VERSION=${VERSION:-$DEFAULT_VERSION}
# Automatic updates (./steward auto-update on | off | status): once a day, back up, move to the newest
# release the policy allows, and roll back if it isn't healthy. Policy: patch (x.y.Z only), minor
# (default: everything except a new major version), all.
STEWARD_AUTO_UPDATE=${STEWARD_AUTO_UPDATE:-on}
STEWARD_AUTO_UPDATE_POLICY=minor
# The dashboard's port, and who can reach it: 127.0.0.1 = this computer only, 0.0.0.0 = your network.
STEWARD_PORT=8080
STEWARD_BIND=127.0.0.1
# HTTPS with an automatic certificate: set DOMAIN and COMPOSE_PROFILES=https (install.sh --domain does).
DOMAIN=
COMPOSE_PROFILES=
COMPOSE_PROJECT_NAME=${STEWARD_PROJECT:-steward}
EOF
  )
else
  step "Updating the install in $DIR (your secrets and data are kept)"
fi
chmod 600 "$ENV_FILE"

# Fill in anything an older .env lacks, then apply this run's options.
[ -n "$(env_get APP_SECRET)" ] || die "$ENV_FILE has no APP_SECRET. Restore it from your backup (a new one can't decrypt saved credentials)."
[ -n "$(env_get POSTGRES_PASSWORD)" ] || die "$ENV_FILE has no POSTGRES_PASSWORD. Restore it from your backup."
for kv in "STEWARD_VERSION=$DEFAULT_VERSION" "STEWARD_PORT=8080" "STEWARD_BIND=127.0.0.1" "DOMAIN=" "COMPOSE_PROFILES=" "COMPOSE_PROJECT_NAME=${STEWARD_PROJECT:-steward}" \
  "STEWARD_AUTO_UPDATE=${STEWARD_AUTO_UPDATE:-on}" "STEWARD_AUTO_UPDATE_POLICY=minor"; do
  grep -q "^${kv%%=*}=" "$ENV_FILE" || env_set "${kv%%=*}" "${kv#*=}"
done
# An explicit STEWARD_AUTO_UPDATE=on|off on this run wins; otherwise the saved choice stays.
[ -n "${STEWARD_AUTO_UPDATE:-}" ] && env_set STEWARD_AUTO_UPDATE "$STEWARD_AUTO_UPDATE"
# A fork's installer checks its own releases (the server reads this too).
if [ "$REPO" != sujallchaudhary/steward ]; then env_set STEWARD_UPDATE_REPO "$REPO"; fi
if [ -n "$VERSION" ]; then
  env_set STEWARD_VERSION "$VERSION"
elif [ "$DEFAULT_VERSION" != latest ]; then
  env_set STEWARD_VERSION "$DEFAULT_VERSION"
fi
[ -n "$PORT" ] && env_set STEWARD_PORT "$PORT"
if [ -n "${STEWARD_IMAGE:-}" ]; then env_set STEWARD_IMAGE "$STEWARD_IMAGE"; fi
if [ -n "$DOMAIN" ]; then
  env_set DOMAIN "$DOMAIN"
  env_set COMPOSE_PROFILES https
  env_set PUBLIC_URL "https://$DOMAIN"
elif [ -n "$URL" ]; then
  env_set DOMAIN ""
  env_set COMPOSE_PROFILES ""
  env_set PUBLIC_URL "${URL%/}"
elif [ -z "$(env_get DOMAIN)" ]; then
  # Local: no PUBLIC_URL needed (the server detects its address). An older install's localhost value
  # is only a fallback for the server; keep it in step with the port, but don't add one.
  case "$(env_get PUBLIC_URL)" in
    http://localhost:*) env_set PUBLIC_URL "http://localhost:$(env_get STEWARD_PORT)" ;;
  esac
fi
PROJECT="$(env_get COMPOSE_PROJECT_NAME)"
[ -n "$PROJECT" ] || PROJECT=steward

# Another compose project with this name from a different folder (e.g. a source checkout) would be
# replaced by this one. Stop rather than take it over.
other="$(docker ps -a --filter "label=com.docker.compose.project=$PROJECT" --format '{{.Label "com.docker.compose.project.working_dir"}}' 2>/dev/null | sort -u | grep -vxF -e "$DIR" -e "$DIR_REAL" | head -n 1 || true)"
if [ -n "$other" ]; then
  die "another Steward is running as Docker Compose project \"$PROJECT\" from $other.
Stop it first (in that checkout: ./scripts/compose.sh down), or install this one next to it under another name:
  curl -fsSL https://raw.githubusercontent.com/$REPO/main/install.sh | STEWARD_PROJECT=steward2 sh -s -- --dir ~/steward2 --port 8081
To move your data over, see docs/DEPLOY.md (Upgrading from a source install)."
fi

# A fresh .env can't open an old database (its password is in the old .env). Don't start on top of one.
if [ "$FIRST_RUN" = 1 ] && docker volume inspect "${PROJECT}_db" >/dev/null 2>&1; then
  rm -f "$ENV_FILE"
  die "there's already a Steward database here from an earlier install (Docker volume ${PROJECT}_db).
To keep it: put that install's .env back in $DIR and run this again.
To start over: docker volume rm ${PROJECT}_db, then run this again (this deletes that data)."
fi

step "Writing compose.yml and the steward helper"
cat > compose.yml <<EOF
# Steward, written by install.sh. Re-running the installer replaces this file: put your own changes
# in compose.override.yml next to it (Docker Compose picks it up automatically). Settings: .env.
name: \${COMPOSE_PROJECT_NAME:-steward}

services:
  postgres:
    image: pgvector/pgvector:pg16
    restart: unless-stopped
    environment:
      POSTGRES_USER: steward
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD in .env}
      POSTGRES_DB: steward
    volumes:
      - db:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U steward -d steward"]
      interval: 5s
      timeout: 3s
      retries: 20

  server:
    image: \${STEWARD_IMAGE:-ghcr.io/$OWNER/steward:\${STEWARD_VERSION:-latest}}
    init: true
    restart: unless-stopped
    stop_grace_period: 20s
    env_file: .env
    environment:
      DATABASE_URL: postgres://steward:\${POSTGRES_PASSWORD}@postgres:5432/steward
      # Settings → Updates: how this install updates, and the host's auto-update status (read-only).
      STEWARD_INSTALL: installer
      STEWARD_HOST_STATE_DIR: /steward-host
    volumes:
      - ./state:/steward-host:ro
    ports:
      - "\${STEWARD_BIND:-127.0.0.1}:\${STEWARD_PORT:-8080}:8080"
    # Reach services on this machine, e.g. Ollama at http://host.docker.internal:11434/v1
    extra_hosts:
      - "host.docker.internal:host-gateway"
    depends_on:
      postgres:
        condition: service_healthy

  # HTTPS for \$DOMAIN with an automatic certificate (COMPOSE_PROFILES=https in .env).
  caddy:
    profiles: ["https"]
    image: caddy:2-alpine
    restart: unless-stopped
    environment:
      DOMAIN: \${DOMAIN:-localhost}
    ports: ["80:80", "443:443", "443:443/udp"]
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy_data:/data
      - caddy_config:/config
    depends_on: [server]

volumes:
  # Named apart from a source checkout's volume (pgdata), so the two never share a database.
  db:
  caddy_data:
  caddy_config:
EOF

cat > Caddyfile <<'EOF'
# Written by install.sh. The domain comes from DOMAIN in .env; Caddy gets and renews the certificate.
{$DOMAIN} {
	encode gzip
	reverse_proxy server:8080
}
EOF

cat > steward <<'HELPER'
#!/bin/sh
# Steward helper, written by install.sh (re-running the installer refreshes it).
#   ./steward start | stop | restart | update [version] | logs [service] | backup | restore <file> [age-key]
#             login-link | status | auto-update [on | off | status | run] | uninstall [--purge]
set -eu
HERE="__STEWARD_DIR__"
[ -f "$HERE/compose.yml" ] || HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE"

say() { printf '%s\n' "$*"; }
die() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}
env_get() { sed -n "s/^$1=//p" .env 2>/dev/null | tail -n 1; }
env_set() {
  if grep -q "^$1=" .env; then
    awk -v k="$1" -v v="$2" 'BEGIN { FS = OFS = "=" } $1 == k { print k "=" v; next } { print }' .env > .env.tmp
    cat .env.tmp > .env && rm -f .env.tmp
  else
    printf '%s=%s\n' "$1" "$2" >> .env
  fi
}
dc() { docker compose "$@"; }
# Where to open the dashboard: PUBLIC_URL when set (--domain/--url), else this computer on the port.
url() { u="$(env_get PUBLIC_URL)"; [ -n "$u" ] || u="http://localhost:$(env_get STEWARD_PORT)"; printf '%s\n' "$u"; }

healthy() { dc exec -T server node -e "fetch('http://localhost:8080/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" </dev/null >/dev/null 2>&1; }
wait_healthy() {
  printf 'Waiting for Steward to be ready…'
  i=0
  until healthy; do
    i=$((i + 1))
    if [ "$i" -gt 90 ]; then
      printf '\n'
      dc logs --tail 40 server >&2 || true
      die "Steward didn't become healthy. The last log lines are above; ./steward logs shows more."
    fi
    printf '.'
    sleep 2
  done
  printf ' ok\n'
}
wait_postgres() {
  dc up -d postgres >/dev/null 2>&1
  i=0
  until dc exec -T postgres pg_isready -U steward -d steward </dev/null >/dev/null 2>&1; do
    i=$((i + 1))
    [ "$i" -gt 30 ] && die "the database didn't start (./steward logs postgres)."
    sleep 2
  done
}
login_link() { dc exec -T server node --import tsx apps/server/src/cli/login-link.ts </dev/null | tail -n 1; }
confirm() {
  # $1 = prompt, $2 = the word to type. STEWARD_YES=1 skips (for scripts).
  [ "${STEWARD_YES:-}" = 1 ] && return 0
  [ -r /dev/tty ] || die "needs confirmation; re-run with STEWARD_YES=1"
  printf '%s Type %s to continue: ' "$1" "$2"
  read -r answer < /dev/tty
  [ "$answer" = "$2" ] || die "cancelled."
}

backup() {
  wait_postgres
  mkdir -p backups && chmod 700 backups
  stamp="$(date -u +%Y%m%dT%H%M%SZ)${1:-}"
  failed="backups/.failed-$stamp"
  recipient="$(env_get BACKUP_AGE_RECIPIENT)"
  dump() { dc exec -T postgres pg_dump -U steward --no-owner --clean --if-exists steward </dev/null || : > "$failed"; }
  case "$recipient" in
    age1*)
      command -v age >/dev/null 2>&1 || die "BACKUP_AGE_RECIPIENT is set but age isn't installed (https://github.com/FiloSottile/age)."
      out="backups/steward-$stamp.sql.gz.age"
      dump | gzip -9 | age -r "$recipient" > "$out"
      ;;
    *)
      out="backups/steward-$stamp.sql.gz"
      dump | gzip -9 > "$out"
      ;;
  esac
  if [ -e "$failed" ]; then
    rm -f "$failed" "$out"
    die "the backup failed (pg_dump error above)."
  fi
  chmod 600 "$out"
  find backups -name 'steward-*.sql.gz*' -mtime +"$(env_get BACKUP_KEEP_DAYS | grep . || echo 14)" -exec rm -f {} + 2>/dev/null || true
  say "Backed up to $HERE/$out ($(du -h "$out" | cut -f1 | tr -d ' '))"
}

restore() {
  file="${1:-}"
  key="${2:-}"
  [ -n "$file" ] || die "usage: ./steward restore <backup.sql.gz | backup.sql.gz.age key-file | backup.sql>"
  [ -f "$file" ] || die "no such file: $file"
  case "$file" in *.age) [ -n "$key" ] || die "this backup is encrypted: pass the age key file as well." ;; esac
  confirm "This replaces all data in this Steward with $file." restore
  say "Saving the current data first…"
  backup -before-restore
  saved="$out"
  dc stop server >/dev/null 2>&1 || true
  # Load into an empty database: restoring over live tables trips on partitioned job tables.
  dc exec -T postgres psql -q -v ON_ERROR_STOP=1 -U steward -d postgres -c "DROP DATABASE IF EXISTS steward WITH (FORCE)" -c "CREATE DATABASE steward OWNER steward" </dev/null >/dev/null
  failed=".restore-failed"
  rm -f "$failed"
  case "$file" in
    *.age) age -d -i "$key" "$file" | gunzip ;;
    *.gz) gunzip -c "$file" ;;
    *) cat "$file" ;;
  esac | { dc exec -T postgres psql -q -v ON_ERROR_STOP=1 --single-transaction -U steward steward >/dev/null || : > "$failed"; }
  if [ -e "$failed" ]; then
    rm -f "$failed"
    die "the restore failed (psql error above) and Steward is stopped. Your previous data is in $HERE/$saved: put it back with ./steward restore $saved"
  fi
  dc up -d server >/dev/null 2>&1 # migrations bring an older backup up to date on start
  wait_healthy
  say "Restored $file. Keep the same APP_SECRET as the old install, or re-enter credentials in the dashboard."
}

# ---- Updates: releases, the update itself (with rollback), and automatic updates ----
# The image is always pinned to a release tag (STEWARD_VERSION=vX.Y.Z); `latest` is never followed
# automatically. STEWARD_DRY_RUN=1 changes nothing outside logs/ and state/ (no Docker, .env, timers
# or backups); STEWARD_UPDATE_API_FILE=<file> reads the release from a file instead of GitHub. Both
# are for testing (scripts/test-auto-update.sh).
REPO_NAME="__STEWARD_REPO__"
STATE="$HERE/state"
STATUS_FILE="$STATE/update-status.json"
LAST_FILE="$STATE/update-last"
LOG_FILE="$HERE/logs/update.log"
DRY="${STEWARD_DRY_RUN:-}"
now_utc() { date -u +%Y-%m-%dT%H:%M:%SZ; }

ulog() {
  mkdir -p "$HERE/logs"
  printf '%s %s\n' "$(now_utc)" "$*" >> "$LOG_FILE"
  [ "${STEWARD_QUIET:-}" = 1 ] || say "$*"
}
rotate_log() {
  [ -f "$LOG_FILE" ] || return 0
  [ "$(wc -c < "$LOG_FILE" | tr -d ' ')" -gt 524288 ] && mv -f "$LOG_FILE" "$LOG_FILE.1"
  return 0
}
# Run a command, or only log it in a dry run.
act() {
  if [ "$DRY" = 1 ]; then ulog "dry run: $*"; else "$@"; fi
}

semver_ok() { printf '%s\n' "$1" | grep -Eq '^v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'; }
ver_field() { printf '%s\n' "${1#v}" | cut -d. -f"$2"; }
# ver_newer A B: A is a later release than B.
ver_newer() {
  for vf in 1 2 3; do
    va="$(ver_field "$1" "$vf")"
    vb="$(ver_field "$2" "$vf")"
    [ "$va" -gt "$vb" ] && return 0
    [ "$va" -lt "$vb" ] && return 1
  done
  return 1
}
policy() {
  case "$(env_get STEWARD_AUTO_UPDATE_POLICY)" in
    patch) echo patch ;;
    all) echo all ;;
    *) echo minor ;;
  esac
}
# policy_allows CURRENT TARGET POLICY
policy_allows() {
  case "$3" in
    all) return 0 ;;
    patch) [ "$(ver_field "$1" 1).$(ver_field "$1" 2)" = "$(ver_field "$2" 1).$(ver_field "$2" 2)" ] ;;
    *) [ "$(ver_field "$1" 1)" = "$(ver_field "$2" 1)" ] ;;
  esac
}

# The newest release tag (never a pre-release or draft), from GitHub's fixed API URL. No token.
release_json() {
  if [ -n "${STEWARD_UPDATE_API_FILE:-}" ]; then
    cat "$STEWARD_UPDATE_API_FILE"
    return
  fi
  api="https://api.github.com/repos/$REPO_NAME/releases/latest"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --max-time 30 -H 'Accept: application/vnd.github+json' -H 'User-Agent: steward-auto-update' "$api"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO- --timeout=30 --header='Accept: application/vnd.github+json' "$api"
  else
    return 1
  fi
}
latest_tag() {
  json="$(release_json 2>/dev/null)" || return 1
  # tag_name is a top-level field; a quote inside the notes is always escaped, so it can't match.
  tag="$(printf '%s\n' "$json" | tr ',' '\n' | sed -n 's/^[[:space:]{]*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
  semver_ok "$tag" || return 1
  printf '%s\n' "$tag"
}
# What runs now: the pinned tag, or (for latest or a floating tag like 0.2) what the image says.
running_version() {
  rv="$(env_get STEWARD_VERSION)"
  if semver_ok "$rv"; then
    printf '%s\n' "$rv"
  elif [ "$DRY" = 1 ]; then
    printf '%s\n' "${STEWARD_DRY_RUN_RUNNING:-}"
  else
    dc exec -T server printenv STEWARD_BUILD_VERSION </dev/null 2>/dev/null | tr -d '\r' || true
  fi
}

# Health that doesn't exit: a dry run fakes it (STEWARD_DRY_RUN_HEALTH=down | fail | fail-all).
is_healthy() {
  if [ "$DRY" = 1 ]; then
    case "${STEWARD_DRY_RUN_HEALTH:-ok}:$1" in
      down:*) return 1 ;;
      fail:after | fail-all:after | fail-all:rollback) return 1 ;;
      *) return 0 ;;
    esac
  fi
  healthy
}
wait_healthy_for() { # $1 = seconds, $2 = phase (for dry runs)
  if [ "$DRY" = 1 ]; then
    is_healthy "$2"
    return
  fi
  deadline=$(($(date +%s) + $1))
  until is_healthy "$2"; do
    [ "$(date +%s)" -ge "$deadline" ] && return 1
    sleep 3
  done
}

auto_enabled() { [ "$(env_get STEWARD_AUTO_UPDATE)" = on ]; }
json_str() { printf '%s' "$1" | tr -d '\000-\037' | sed 's/\\/\\\\/g; s/"/\\"/g'; }
jv() { if [ -n "$1" ]; then printf '"%s"' "$(json_str "$1")"; else printf 'null'; fi; }
last_get() { sed -n "s/^$1=//p" "$LAST_FILE" 2>/dev/null | tail -n 1; }
# state/update-status.json: read (read-only mount) by the dashboard's Settings → Updates.
write_status() {
  mkdir -p "$STATE"
  chmod 755 "$STATE" 2>/dev/null || true
  if auto_enabled; then en=true; else en=false; fi
  printf '{"enabled":%s,"policy":%s,"scheduler":%s,"at":%s,"command":%s,"lastRun":%s,"lastResult":%s,"message":%s,"from":%s,"to":%s,"backup":%s}\n' \
    "$en" "$(jv "$(policy)")" "$(jv "$(env_get STEWARD_AUTO_UPDATE_SCHEDULER)")" "$(jv "$(env_get STEWARD_AUTO_UPDATE_AT)")" "$(jv "$HERE/steward")" \
    "$(jv "$(last_get lastRun)")" "$(jv "$(last_get lastResult)")" "$(jv "$(last_get message)")" \
    "$(jv "$(last_get from)")" "$(jv "$(last_get to)")" "$(jv "$(last_get backup)")" > "$STATUS_FILE.tmp"
  chmod 644 "$STATUS_FILE.tmp"
  mv -f "$STATUS_FILE.tmp" "$STATUS_FILE"
}
# record RESULT MESSAGE [FROM] [TO] [BACKUP]: the outcome of a run, in the log and the status file.
record() {
  mkdir -p "$STATE"
  {
    printf 'lastRun=%s\n' "$(now_utc)"
    printf 'lastResult=%s\n' "$1"
    printf 'message=%s\n' "$(printf '%s' "${DRY:+Dry run: }$2" | tr '\n' ' ')"
    printf 'from=%s\nto=%s\nbackup=%s\n' "${3:-}" "${4:-}" "${5:-}"
  } > "$LAST_FILE.tmp"
  mv -f "$LAST_FILE.tmp" "$LAST_FILE"
  write_status
  ulog "$1: $2"
}

prune_images() {
  # Remove the Steward images an update replaced (only ours, by their source label).
  act docker image prune -f --filter "label=org.opencontainers.image.source=https://github.com/$REPO_NAME" >/dev/null 2>&1 || true
}

# apply_version TARGET [pull-all]: back up, pull TARGET, restart, wait for health; roll back to the
# previous tag if it doesn't come up. Migrations are backward compatible, so the previous version runs
# on the migrated database and no restore is needed (the backup path is logged just in case).
# Returns 0 updated, 1 rolled back, 2 rollback failed too, 3 nothing changed (backup or pull failed).
apply_version() {
  target="$1"
  prev="$(env_get STEWARD_VERSION)"
  BACKUP_PATH=""
  if is_healthy before; then
    ulog "Backing up before moving from $prev to ${target}…"
    if [ "$DRY" = 1 ]; then
      BACKUP_PATH="backups/steward-dry-run.sql.gz"
      ulog "dry run: backup"
    elif bout="$( (backup) 2>&1)"; then
      BACKUP_PATH="$(printf '%s\n' "$bout" | sed -n 's/^Backed up to \(.*\) ([^)]*)$/\1/p' | tail -n 1)"
      ulog "Backup: $BACKUP_PATH"
    else
      ulog "$bout"
      FAIL_REASON="the backup failed, so nothing was changed"
      return 3
    fi
  fi
  [ "$DRY" = 1 ] || env_set STEWARD_VERSION "$target"
  ulog "Pulling Steward ${target}…"
  if [ "${2:-}" = pull-all ]; then pulled="$(act dc pull 2>&1)" || pulled="failed: $pulled"; else pulled="$(act dc pull server 2>&1)" || pulled="failed: $pulled"; fi
  case "$pulled" in
    failed:*)
      ulog "$pulled"
      [ "$DRY" = 1 ] || env_set STEWARD_VERSION "$prev"
      FAIL_REASON="couldn't download $target (network, or the image isn't published yet)"
      return 3
      ;;
  esac
  act dc up -d --remove-orphans >/dev/null 2>&1 || true
  if wait_healthy_for "${STEWARD_HEALTH_TIMEOUT:-180}" after; then
    prune_images
    return 0
  fi
  ulog "Steward $target didn't become healthy. Last log lines:"
  [ "$DRY" = 1 ] || dc logs --tail 40 server >> "$LOG_FILE" 2>&1 || true
  ulog "Rolling back to ${prev}…"
  [ "$DRY" = 1 ] || env_set STEWARD_VERSION "$prev"
  act dc up -d --remove-orphans >/dev/null 2>&1 || true
  if wait_healthy_for "${STEWARD_HEALTH_TIMEOUT:-180}" rollback; then
    FAIL_REASON="$target didn't become healthy; rolled back to $prev"
    return 1
  fi
  FAIL_REASON="$target didn't become healthy and $prev didn't come back either"
  return 2
}

# `steward update` with no version: the newest release (any major: you asked for it).
resolve_update_target() {
  cur="$(env_get STEWARD_VERSION)"
  if ! newest="$(latest_tag)"; then
    say "Couldn't ask GitHub for the newest release; pulling $cur again." >&2
    printf '%s\n' "$cur"
    return
  fi
  running="$(running_version)"
  if semver_ok "$running" && ! ver_newer "$newest" "$running"; then
    if semver_ok "$cur"; then printf '%s\n' "$cur"; else printf '%s\n' "$running"; fi
  else
    printf '%s\n' "$newest"
  fi
}

auto_update_run() {
  scheduled="${1:-}"
  if [ "$scheduled" = --scheduled ] && ! auto_enabled; then exit 0; fi
  mkdir -p "$STATE" "$HERE/logs"
  rotate_log
  lock="$STATE/.update.lock"
  find "$lock" -maxdepth 0 -mmin +120 -exec rmdir {} \; 2>/dev/null || true
  mkdir "$lock" 2>/dev/null || {
    ulog "Another update is running; skipping."
    exit 0
  }
  trap 'rmdir "$lock" 2>/dev/null || true' EXIT
  trap 'exit 1' INT TERM
  ulog "Automatic update check (policy $(policy))${DRY:+ [dry run]}"
  if [ -n "$(env_get STEWARD_IMAGE)" ]; then
    record skipped "A custom image (STEWARD_IMAGE) is set; automatic updates leave it alone."
    return 0
  fi
  if ! newest="$(latest_tag)"; then
    record check-failed "Couldn't get the newest release from GitHub (offline or rate-limited). Will try again tomorrow."
    return 0
  fi
  cur="$(env_get STEWARD_VERSION)"
  running="$(running_version)"
  if semver_ok "$running"; then
    if ! ver_newer "$newest" "$running"; then
      # Up to date; a floating tag (latest, 0.2) gets pinned to the release it runs.
      if ! semver_ok "$cur"; then
        [ "$DRY" = 1 ] || env_set STEWARD_VERSION "v${running#v}"
        record up-to-date "On ${running}, the newest release. Pinned STEWARD_VERSION to v${running#v} (was $cur)." "$cur" "v${running#v}"
      else
        record up-to-date "On $running, the newest release." "$running" "$running"
      fi
      return 0
    fi
    if ! policy_allows "$running" "$newest" "$(policy)"; then
      record skipped "$newest is available, but the policy ($(policy)) doesn't take it automatically. Update by hand: $HERE/steward update $newest" "$running" "$newest"
      return 0
    fi
  fi
  if ! is_healthy before; then
    record skipped "Steward isn't running, so nothing was updated. Start it with $HERE/steward start." "${running:-$cur}" "$newest"
    return 0
  fi
  from="${running:-$cur}"
  rc=0
  apply_version "$newest" || rc=$?
  case "$rc" in
    0) record updated "Updated from $from to $newest." "$from" "$newest" "$BACKUP_PATH" ;;
    1) record rolled-back "$FAIL_REASON. No data was lost; the backup from before is kept." "$from" "$newest" "$BACKUP_PATH" ;;
    2) record rollback-failed "$FAIL_REASON. See $LOG_FILE; your data is in $BACKUP_PATH." "$from" "$newest" "$BACKUP_PATH" ;;
    *) record failed "Not updated: $FAIL_REASON." "$from" "$newest" "$BACKUP_PATH" ;;
  esac
  [ "$rc" = 0 ]
}

# ---- Scheduling the daily run: systemd timer (root: system, else user with lingering), launchd on
# macOS, or cron. ----
unit_name() { printf 'steward-update-%s' "$(env_get COMPOSE_PROJECT_NAME | tr -c 'A-Za-z0-9_-' '-' | sed 's/-*$//' | grep . || echo steward)"; }
cron_tag() { printf '# steward-auto-update %s' "$HERE"; }
user_unit_dir() { printf '%s/systemd/user' "${XDG_CONFIG_HOME:-$HOME/.config}"; }
launchd_label() { printf 'dev.steward.update.%s' "$(unit_name | sed 's/^steward-update-//')"; }
launchd_plist() { printf '%s/Library/LaunchAgents/%s.plist' "$HOME" "$(launchd_label)"; }
pick_scheduler() {
  if [ -n "${STEWARD_SCHEDULER:-}" ]; then
    echo "$STEWARD_SCHEDULER"
    return
  fi
  if [ "$(uname -s)" = Darwin ] && command -v launchctl >/dev/null 2>&1; then
    echo launchd
    return
  fi
  if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
    if [ "$(id -u)" = 0 ]; then
      echo systemd-system
      return
    fi
    # User timers only run while logged out with lingering on (loginctl enable-linger).
    if systemctl --user show-environment >/dev/null 2>&1 && loginctl show-user "$(id -un)" -p Linger 2>/dev/null | grep -q '^Linger=yes'; then
      echo systemd-user
      return
    fi
  fi
  if command -v crontab >/dev/null 2>&1; then echo cron; else echo none; fi
}
# A random time between 03:00 and 05:59, so installs don't all pull at the same minute. Kept in .env.
update_time() {
  at="$(env_get STEWARD_AUTO_UPDATE_AT)"
  case "$at" in
    [0-2][0-9]:[0-5][0-9]) ;;
    *)
      r="$(od -An -N2 -tu2 /dev/urandom 2>/dev/null | tr -d ' ' || echo 0)"
      at="$(printf '%02d:%02d' $((3 + r % 3)) $((r / 3 % 60)))"
      ;;
  esac
  printf '%s\n' "$at"
}
safe_path_env() {
  case "${PATH:-}" in
    "" | *[\"\'%\\\$]*) echo "/usr/local/bin:/usr/bin:/bin:/usr/local/sbin:/usr/sbin:/sbin:/opt/homebrew/bin" ;;
    *) echo "$PATH" ;;
  esac
}
remove_schedulers() {
  name="$(unit_name)"
  if [ -f "/etc/systemd/system/$name.timer" ]; then
    if [ "$(id -u)" = 0 ]; then
      act systemctl disable --now "$name.timer" >/dev/null 2>&1 || true
      act rm -f "/etc/systemd/system/$name.timer" "/etc/systemd/system/$name.service"
      act systemctl daemon-reload || true
    else
      say "A system timer ($name.timer) exists; remove it with: sudo $HERE/steward auto-update off" >&2
    fi
  fi
  udir="$(user_unit_dir)"
  if [ -f "$udir/$name.timer" ]; then
    act systemctl --user disable --now "$name.timer" >/dev/null 2>&1 || true
    act rm -f "$udir/$name.timer" "$udir/$name.service"
    act systemctl --user daemon-reload >/dev/null 2>&1 || true
  fi
  plist="$(launchd_plist)"
  if [ -f "$plist" ]; then
    act launchctl unload -w "$plist" >/dev/null 2>&1 || true
    act rm -f "$plist"
  fi
  if command -v crontab >/dev/null 2>&1 && crontab -l 2>/dev/null | grep -qF "$(cron_tag)"; then
    tag="$(cron_tag)"
    current_cron="$(crontab -l 2>/dev/null | awk -v t="$tag" 'substr($0, length($0) - length(t) + 1) != t')"
    if [ "$DRY" = 1 ]; then ulog "dry run: remove the crontab line ending in: $tag"; elif [ -n "$current_cron" ]; then printf '%s\n' "$current_cron" | crontab -; else crontab -r 2>/dev/null || true; fi
  fi
}
install_systemd() { # $1 = system | user
  name="$(unit_name)"
  if [ "$1" = system ]; then
    udir=/etc/systemd/system
    sctl="systemctl"
    after="network-online.target docker.service"
  else
    udir="$(user_unit_dir)"
    sctl="systemctl --user"
    after="network-online.target"
  fi
  service="[Unit]
Description=Steward automatic update ($HERE)
Wants=network-online.target
After=$after

[Service]
Type=oneshot
Environment=\"PATH=$(safe_path_env)\"
ExecStart=\"$HERE/steward\" auto-update run --scheduled
"
  timer="[Unit]
Description=Daily Steward update check ($HERE)

[Timer]
OnCalendar=*-*-* $AT:00
RandomizedDelaySec=15min
Persistent=true

[Install]
WantedBy=timers.target
"
  if [ "$DRY" = 1 ]; then
    ulog "dry run: write $udir/$name.service:"
    say "$service"
    ulog "dry run: write $udir/$name.timer:"
    say "$timer"
    ulog "dry run: $sctl daemon-reload && $sctl enable --now $name.timer"
    return 0
  fi
  mkdir -p "$udir"
  printf '%s' "$service" > "$udir/$name.service"
  printf '%s' "$timer" > "$udir/$name.timer"
  # shellcheck disable=SC2086
  $sctl daemon-reload && $sctl enable --now "$name.timer" >/dev/null 2>&1
}
install_launchd() {
  plist="$(launchd_plist)"
  body="<?xml version=\"1.0\" encoding=\"UTF-8\"?>
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">
<plist version=\"1.0\">
<dict>
  <key>Label</key><string>$(launchd_label)</string>
  <key>ProgramArguments</key>
  <array><string>$HERE/steward</string><string>auto-update</string><string>run</string><string>--scheduled</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>$(safe_path_env)</string></dict>
  <key>StartCalendarInterval</key>
  <dict><key>Hour</key><integer>$(printf '%s' "${AT%%:*}" | sed 's/^0\(.\)/\1/')</integer><key>Minute</key><integer>$(printf '%s' "${AT#*:}" | sed 's/^0\(.\)/\1/')</integer></dict>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key><string>/dev/null</string>
</dict>
</plist>
"
  if [ "$DRY" = 1 ]; then
    ulog "dry run: write $plist and launchctl load -w it:"
    say "$body"
    return 0
  fi
  mkdir -p "$(dirname "$plist")"
  printf '%s' "$body" > "$plist"
  launchctl load -w "$plist"
}
install_cron() {
  min="$(printf '%s' "${AT#*:}" | sed 's/^0\(.\)/\1/')"
  hour="$(printf '%s' "${AT%%:*}" | sed 's/^0\(.\)/\1/')"
  line="$min $hour * * * PATH='$(safe_path_env)' '$HERE/steward' auto-update run --scheduled >/dev/null 2>&1 $(cron_tag)"
  if [ "$DRY" = 1 ]; then
    ulog "dry run: add to crontab: $line"
    return 0
  fi
  tag="$(cron_tag)"
  { crontab -l 2>/dev/null | awk -v t="$tag" 'substr($0, length($0) - length(t) + 1) != t' || true; printf '%s\n' "$line"; } | crontab -
}
auto_update_on() {
  case "$HERE" in *[\"\'%\\\$\&\<\>]*) die "automatic updates can't be scheduled for a folder whose path has quotes, %, &, <, >, \\ or \$ in it. Move Steward, or run '$HERE/steward auto-update run' daily yourself." ;; esac
  AT="$(update_time)"
  sched="$(pick_scheduler)"
  remove_schedulers
  case "$sched" in
    systemd-system) install_systemd system ;;
    systemd-user) install_systemd user ;;
    launchd) install_launchd ;;
    cron) install_cron ;;
    *)
      [ "$DRY" = 1 ] || env_set STEWARD_AUTO_UPDATE off
      die "found neither systemd nor cron to run the daily update. Run '$HERE/steward auto-update run' once a day with your own scheduler."
      ;;
  esac
  if [ "$DRY" != 1 ]; then
    env_set STEWARD_AUTO_UPDATE on
    env_set STEWARD_AUTO_UPDATE_AT "$AT"
    env_set STEWARD_AUTO_UPDATE_SCHEDULER "$sched"
    grep -q '^STEWARD_AUTO_UPDATE_POLICY=' .env || env_set STEWARD_AUTO_UPDATE_POLICY minor
    write_status
  fi
  [ "${STEWARD_QUIET:-}" = 1 ] || say "Automatic updates are on: daily around $AT ($sched), policy $(policy). Log: $LOG_FILE"
}
auto_update_off() {
  remove_schedulers
  if [ "$DRY" != 1 ]; then
    env_set STEWARD_AUTO_UPDATE off
    env_set STEWARD_AUTO_UPDATE_SCHEDULER none
    write_status
  fi
  [ "${STEWARD_QUIET:-}" = 1 ] || say "Automatic updates are off. Update by hand with: $HERE/steward update"
}
auto_update_status() {
  if [ -n "$(env_get STEWARD_IMAGE)" ]; then
    say "Automatic updates: paused while a custom image (STEWARD_IMAGE) is set"
  elif auto_enabled; then
    say "Automatic updates: on · daily around $(env_get STEWARD_AUTO_UPDATE_AT) ($(env_get STEWARD_AUTO_UPDATE_SCHEDULER)) · policy $(policy)"
  else
    say "Automatic updates: off (turn on: $HERE/steward auto-update on)"
  fi
  say "Running: $(env_get STEWARD_VERSION)"
  if [ -f "$LAST_FILE" ]; then
    say "Last run: $(last_get lastRun) · $(last_get lastResult) · $(last_get message)"
  fi
  [ -f "$LOG_FILE" ] && say "Log: $LOG_FILE"
  return 0
}
# The installer's pin: a fresh install (or a re-run from main) runs the newest release, not `latest`.
installer_pin() { # $1 = fresh | rerun
  newest="$(latest_tag)" || return 0
  cur="$(env_get STEWARD_VERSION)"
  if semver_ok "$cur"; then
    ver_newer "$newest" "$cur" && env_set STEWARD_VERSION "$newest"
  elif [ "$1" = fresh ] || auto_enabled; then
    env_set STEWARD_VERSION "$newest"
  fi
  return 0
}

cmd="${1:-help}"
[ $# -gt 0 ] && shift
case "$cmd" in
  start)
    dc up -d --remove-orphans
    wait_healthy
    [ "${STEWARD_QUIET:-}" = 1 ] || say "Steward is running at $(url)"
    ;;
  stop)
    dc down
    say "Stopped. Your data is kept; ./steward start brings it back."
    ;;
  restart)
    dc restart server
    wait_healthy
    ;;
  update)
    if [ -n "$(env_get STEWARD_IMAGE)" ]; then
      # A local image (testing): nothing to resolve or pull for the server.
      if healthy; then
        say "Backing up first…"
        backup
      fi
      dc pull postgres
      dc up -d --remove-orphans
      wait_healthy
      say "Updated. Steward is running at $(url)"
      exit 0
    fi
    if [ -n "${1:-}" ]; then
      case "$1" in
        latest | v[0-9]* | [0-9]*) target="$1" ;;
        *) die "usage: ./steward update [version], e.g. ./steward update v0.2.0 (or latest)" ;;
      esac
    else
      target="$(resolve_update_target)"
    fi
    from="$(env_get STEWARD_VERSION)"
    rc=0
    apply_version "$target" pull-all || rc=$?
    case "$rc" in
      0)
        record updated "Updated from $from to $target (steward update)." "$from" "$target" "$BACKUP_PATH"
        say "Updated. Steward $target is running at $(url)"
        ;;
      1)
        record rolled-back "$FAIL_REASON (steward update)." "$from" "$target" "$BACKUP_PATH"
        die "$FAIL_REASON. Details: $LOG_FILE"
        ;;
      2)
        record rollback-failed "$FAIL_REASON (steward update)." "$from" "$target" "$BACKUP_PATH"
        die "$FAIL_REASON. Details: $LOG_FILE. Your data is backed up in $BACKUP_PATH."
        ;;
      *) die "not updated: $FAIL_REASON." ;;
    esac
    ;;
  auto-update)
    case "${1:-status}" in
      on) auto_update_on ;;
      off) auto_update_off ;;
      status) auto_update_status ;;
      run) auto_update_run "${2:-}" ;;
      *) die "usage: ./steward auto-update on | off | status | run" ;;
    esac
    ;;
  _pin) installer_pin "${1:-rerun}" ;;
  logs)
    [ $# -gt 0 ] || set -- server
    dc logs -f --tail 200 "$@"
    ;;
  backup) backup ;;
  restore) restore "$@" ;;
  login-link | login)
    healthy || die "Steward isn't running. Start it with ./steward start"
    say "Sign in with this one-time link (valid 1 hour):"
    login_link
    ;;
  status)
    dc ps
    if healthy; then say "Healthy · $(url) · version $(env_get STEWARD_VERSION)"; else say "Not running or not healthy. Try ./steward start or ./steward logs"; fi
    if auto_enabled; then say "Automatic updates: on (./steward auto-update status)"; else say "Automatic updates: off (./steward auto-update on)"; fi
    ;;
  uninstall)
    if [ "${1:-}" = "--purge" ]; then
      confirm "This deletes Steward, its database, its backups and .env (with APP_SECRET) in $HERE." delete
      dc --profile https down -v --remove-orphans
      remove_schedulers
      # Only what the installer created; the folder itself goes if nothing else is in it.
      rm -rf backups state logs
      rm -f compose.yml compose.override.yml Caddyfile .env .env.tmp steward
      cd / && rmdir "$HERE" 2>/dev/null || true
      say "Steward and all its data were removed."
    else
      dc --profile https down --remove-orphans
      say "Steward is stopped and its containers removed. Your data (Docker volumes) and $HERE are kept:"
      say "  ./steward start brings it back; ./steward uninstall --purge deletes everything."
    fi
    ;;
  help | -h | --help)
    sed -n '2,4p' "$0" | sed 's/^# \{0,1\}//'
    ;;
  *) die "unknown command: $cmd (try ./steward help)" ;;
esac
HELPER
# Bake in the install directory so a symlink on PATH works too. "|" can't appear in a path we accept here.
case "$DIR" in *"|"*) die "the install directory can't contain '|'" ;; esac
sed -e "s|__STEWARD_DIR__|$DIR|" -e "s|__STEWARD_REPO__|$REPO|" steward > steward.tmp && mv steward.tmp steward
chmod 755 steward

# Run a release, not `latest`: a fresh install (or a re-run of this script from main) pins the newest
# release tag. A release copy of this script, or --version, already chose one.
if [ -z "$VERSION" ] && [ "$DEFAULT_VERSION" = latest ] && [ -z "$(env_get STEWARD_IMAGE)" ]; then
  if [ "$FIRST_RUN" = 1 ]; then ./steward _pin fresh; else ./steward _pin rerun; fi
fi

# Automatic updates: a daily systemd timer or cron entry (./steward auto-update on|off).
if [ -n "$(env_get STEWARD_IMAGE)" ]; then
  AUTO_LINE="Automatic updates: off while a custom image (STEWARD_IMAGE) is set."
elif [ "$(env_get STEWARD_AUTO_UPDATE)" = on ]; then
  if STEWARD_QUIET=1 ./steward auto-update on; then
    AUTO_LINE="Automatic updates: on (daily around $(env_get STEWARD_AUTO_UPDATE_AT), policy $(env_get STEWARD_AUTO_UPDATE_POLICY), rollback if unhealthy). Turn off: $DIR/steward auto-update off"
  else
    AUTO_LINE="Automatic updates couldn't be scheduled (see above). Update with: $DIR/steward update"
  fi
else
  STEWARD_QUIET=1 ./steward auto-update off >/dev/null 2>&1 || true
  AUTO_LINE="Automatic updates: off. Turn on: $DIR/steward auto-update on"
fi

if [ "$START" = 0 ]; then
  say ""
  say "Files are ready in $DIR. Start Steward with: $DIR/steward start"
  say "$AUTO_LINE"
  exit 0
fi

# ---- Start ----
if [ "$FIRST_RUN" = 1 ] && command -v nc >/dev/null 2>&1 && nc -z 127.0.0.1 "$(env_get STEWARD_PORT)" >/dev/null 2>&1; then
  die "port $(env_get STEWARD_PORT) is already in use. Re-run with --port <another port>, e.g. --port 8081."
fi

# Updating an install that has data: back it up first (the new version may migrate the database).
if [ "$FIRST_RUN" = 0 ] && docker volume inspect "${PROJECT}_db" >/dev/null 2>&1; then
  step "Backing up before updating"
  ./steward backup
fi

step "Downloading Steward $(env_get STEWARD_VERSION) (the first time takes a minute or two)"
if [ -n "$(env_get STEWARD_IMAGE)" ]; then
  say "Using the image $(env_get STEWARD_IMAGE)."
  docker compose pull --quiet postgres || die "couldn't download the database image. Check your internet connection."
else
  docker compose pull --quiet || die "couldn't download ghcr.io/$OWNER/steward:$(env_get STEWARD_VERSION). Check your internet connection and the version (--version)."
fi

step "Starting Steward"
STEWARD_QUIET=1 ./steward start

LINK="$(./steward login-link | tail -n 1)"
say ""
OPEN_URL="$(env_get PUBLIC_URL)"
[ -n "$OPEN_URL" ] || OPEN_URL="http://localhost:$(env_get STEWARD_PORT)"
say "Steward is running at $OPEN_URL"
if [ -n "$(env_get DOMAIN)" ]; then
  say "(HTTPS: the DNS for $(env_get DOMAIN) must point at this server and ports 80 and 443 must be open. The certificate can take a minute.)"
fi
say ""
say "Sign in with this one-time link (valid 1 hour), then follow Get started:"
say "  $LINK"
say ""
say "Manage it with $DIR/steward  start | stop | update | logs | backup | restore | login-link | status | auto-update | uninstall"
say "$AUTO_LINE"
say "Keep a copy of $ENV_FILE (at least APP_SECRET) somewhere safe."
}

main "$@" </dev/null
