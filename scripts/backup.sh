#!/usr/bin/env bash
# Encrypted Postgres backup. Run nightly from cron on the VPS, e.g.:
#   15 3 * * *  cd /opt/steward && ./scripts/backup.sh >> backups/backup.log 2>&1
#
# Requires: age (https://github.com/FiloSottile/age). Set BACKUP_AGE_RECIPIENT to your age public key
# (generate a keypair with `age-keygen` on your Mac and keep the private key OFF the server).
# Optional: BACKUP_RCLONE_REMOTE (e.g. "b2:steward-backups") to copy each backup off-site with rclone.
set -euo pipefail

cd "$(dirname "$0")/.."
: "${BACKUP_AGE_RECIPIENT:?Set BACKUP_AGE_RECIPIENT to an age public key (age1...)}"
KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"

mkdir -p backups
out="backups/steward-$(date -u +%Y%m%dT%H%M%SZ).sql.gz.age"

docker compose -f infra/docker-compose.yml exec -T postgres \
  pg_dump -U steward --no-owner --clean --if-exists steward \
  | gzip -9 \
  | age -r "$BACKUP_AGE_RECIPIENT" > "$out"

echo "$(date -u +%FT%TZ) wrote $out ($(du -h "$out" | cut -f1))"

if [[ -n "${BACKUP_RCLONE_REMOTE:-}" ]]; then
  rclone copy "$out" "$BACKUP_RCLONE_REMOTE"
fi

find backups -name 'steward-*.sql.gz.age' -mtime +"$KEEP_DAYS" -delete

# Restore (on any machine holding the private key):
#   age -d -i key.txt backups/steward-XXXX.sql.gz.age | gunzip | \
#     docker compose -f infra/docker-compose.yml exec -T postgres psql -U steward steward
