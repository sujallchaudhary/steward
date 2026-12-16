#!/usr/bin/env bash
# Zero-surprise deploy on the VPS. Called by CI over SSH (or by hand):
#
#   ./infra/deploy.sh ghcr.io/<owner>/steward:<git-sha>
#
# 1. pull the image   2. back up Postgres   3. swap the server container
# 4. wait for /health (container healthcheck)   5. on failure: roll back to the previous image
#
# Migrations run on server start and are forward-only. Keep them backward compatible
# (add columns/tables; don't drop or rename in the same release), so a rollback of the app
# still works against the migrated database. The pre-deploy backup is the escape hatch.
set -euo pipefail

IMAGE="${1:?usage: deploy.sh <image:tag>}"
cd "$(dirname "$0")/.."
# The same compose setup as scripts/setup.sh cloud: repo .env loaded, HTTPS via Caddy.
COMPOSE=(docker compose --env-file .env -f infra/docker-compose.yml --profile cloud)
grep -qs '^DOMAIN=.' .env || { echo "Set DOMAIN in .env (or run ./scripts/setup.sh cloud <domain> once)" >&2; exit 1; }
STATE=".deployed-image"
PREVIOUS="$(cat "$STATE" 2>/dev/null || true)"
log() { echo "[deploy $(date -u +%H:%M:%S)] $*"; }

# Registry login: CI sends a short-lived token on stdin (never on the command line); a manual run can
# rely on an existing `docker login`. We log out right after pulling so no credential stays on disk.
if [[ "${REGISTRY_TOKEN_STDIN:-}" == "1" ]]; then
  IFS= read -r REGISTRY_TOKEN
  echo "$REGISTRY_TOKEN" | docker login ghcr.io -u "${REGISTRY_USER:?REGISTRY_USER required}" --password-stdin >/dev/null
  unset REGISTRY_TOKEN
  trap 'docker logout ghcr.io >/dev/null 2>&1 || true' EXIT
fi

log "pulling $IMAGE"
docker pull --quiet "$IMAGE" >/dev/null
[[ "${REGISTRY_TOKEN_STDIN:-}" == "1" ]] && docker logout ghcr.io >/dev/null 2>&1 || true

# Postgres must be up before we back up / migrate.
"${COMPOSE[@]}" up -d postgres >/dev/null
for _ in $(seq 1 30); do
  "${COMPOSE[@]}" exec -T postgres pg_isready -U steward -d steward >/dev/null 2>&1 && break
  sleep 2
done

# Pre-deploy backup: encrypted when an age recipient is configured, else a private local dump.
mkdir -p backups && chmod 700 backups
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
if grep -qs '^BACKUP_AGE_RECIPIENT=age1' .env && command -v age >/dev/null; then
  ./scripts/backup.sh >/dev/null && log "encrypted backup written"
else
  "${COMPOSE[@]}" exec -T postgres pg_dump -U steward --no-owner --clean --if-exists steward | gzip -9 > "backups/pre-deploy-$STAMP.sql.gz"
  chmod 600 "backups/pre-deploy-$STAMP.sql.gz"
  ls -1t backups/pre-deploy-*.sql.gz 2>/dev/null | tail -n +6 | xargs -r rm -f # keep the last 5
  log "backup: backups/pre-deploy-$STAMP.sql.gz"
fi

swap() {
  STEWARD_IMAGE="$1" "${COMPOSE[@]}" up -d --no-build --remove-orphans server caddy
}

wait_healthy() {
  local cid status
  for _ in $(seq 1 40); do # ~2 minutes
    cid="$("${COMPOSE[@]}" ps -q server)"
    status="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cid" 2>/dev/null || echo missing)"
    [[ "$status" == "healthy" ]] && return 0
    [[ "$status" == "exited" || "$status" == "dead" ]] && return 1
    sleep 3
  done
  return 1
}

log "starting $IMAGE"
swap "$IMAGE"
if wait_healthy; then
  echo "$IMAGE" > "$STATE"
  log "healthy ✓ ($IMAGE)"
  docker image prune -f --filter "until=168h" >/dev/null || true
  exit 0
fi

log "UNHEALTHY. Last server logs:"
"${COMPOSE[@]}" logs --tail 60 server || true
if [[ -n "$PREVIOUS" && "$PREVIOUS" != "$IMAGE" ]]; then
  log "rolling back to $PREVIOUS"
  swap "$PREVIOUS"
  if wait_healthy; then log "rollback healthy"; else log "rollback ALSO unhealthy: check the logs and backups/"; fi
fi
exit 1
