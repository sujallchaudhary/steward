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
#   --url <url>       you run your own reverse proxy: the address the dashboard is reached at
#   --port <n>        local port for the dashboard (default 8080)
#   --dir <path>      where to install (default ~/steward)
#   --version <tag>   image version to run, e.g. v0.2.0 (default: latest)
#   --no-start        write the files but don't start anything
#
# Re-running it updates Steward and keeps your secrets and data. Afterwards use the `steward`
# helper in the install directory: start | stop | update | logs | backup | restore | login-link |
# status | uninstall. Needs only Docker with Compose v2. Everything else is set up in the dashboard.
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
  sed -n '2,23p' "$0" 2>/dev/null | sed 's/^# \{0,1\}//' || true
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
mkdir -p "$DIR" "$DIR/backups"
chmod 700 "$DIR/backups"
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
PUBLIC_URL=http://localhost:8080

# Which image runs: a release tag (e.g. v0.2.0, recommended) or latest (follows main).
# Change it with: ./steward update <version>
STEWARD_VERSION=${VERSION:-$DEFAULT_VERSION}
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
for kv in "STEWARD_VERSION=$DEFAULT_VERSION" "STEWARD_PORT=8080" "STEWARD_BIND=127.0.0.1" "DOMAIN=" "COMPOSE_PROFILES=" "COMPOSE_PROJECT_NAME=${STEWARD_PROJECT:-steward}"; do
  grep -q "^${kv%%=*}=" "$ENV_FILE" || env_set "${kv%%=*}" "${kv#*=}"
done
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
  # Local: keep PUBLIC_URL in step with the port unless it was pointed somewhere else.
  case "$(env_get PUBLIC_URL)" in
    "" | http://localhost:*) env_set PUBLIC_URL "http://localhost:$(env_get STEWARD_PORT)" ;;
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
#   ./steward start | stop | restart | update [version] | logs [service] | backup
#             restore <file> [age-key] | login-link | status | uninstall [--purge]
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
url() { env_get PUBLIC_URL; }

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
    if [ -n "${1:-}" ]; then
      case "$1" in
        latest | v[0-9]* | [0-9]*) env_set STEWARD_VERSION "$1" ;;
        *) die "usage: ./steward update [version], e.g. ./steward update v0.2.0 (or latest)" ;;
      esac
    fi
    if healthy; then
      say "Backing up first…"
      backup
    fi
    say "Pulling Steward $(env_get STEWARD_VERSION)…"
    if [ -n "$(env_get STEWARD_IMAGE)" ]; then dc pull postgres; else dc pull; fi
    dc up -d --remove-orphans
    wait_healthy
    # Remove the Steward images this update replaced (only ours, by their source label).
    docker image prune -f --filter "label=org.opencontainers.image.source=https://github.com/__STEWARD_REPO__" >/dev/null 2>&1 || true
    say "Updated. Steward is running at $(url)"
    ;;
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
    ;;
  uninstall)
    if [ "${1:-}" = "--purge" ]; then
      confirm "This deletes Steward, its database, its backups and .env (with APP_SECRET) in $HERE." delete
      dc --profile https down -v --remove-orphans
      # Only what the installer created; the folder itself goes if nothing else is in it.
      rm -rf backups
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

if [ "$START" = 0 ]; then
  say ""
  say "Files are ready in $DIR. Start Steward with: $DIR/steward start"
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

step "Downloading Steward (the first time takes a minute or two)"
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
say "Steward is running at $(env_get PUBLIC_URL)"
if [ -n "$(env_get DOMAIN)" ]; then
  say "(HTTPS: the DNS for $(env_get DOMAIN) must point at this server and ports 80 and 443 must be open. The certificate can take a minute.)"
fi
say ""
say "Sign in with this one-time link (valid 1 hour), then follow Get started:"
say "  $LINK"
say ""
say "Manage it with $DIR/steward  start | stop | update | logs | backup | restore | login-link | status | uninstall"
say "Keep a copy of $ENV_FILE (at least APP_SECRET) somewhere safe."
}

main "$@" </dev/null
