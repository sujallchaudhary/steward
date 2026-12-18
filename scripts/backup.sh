#!/usr/bin/env bash
# Back up Steward's database (everything: tasks, memory, settings, sessions).
#   ./scripts/backup.sh                → backups/steward-<time>.sql.gz.age (or .sql.gz without age)
# Nightly from cron, e.g.:  15 3 * * *  cd /path/to/steward && ./scripts/backup.sh >> backups/backup.log 2>&1
#
# Encryption (recommended on servers): install age (https://github.com/FiloSottile/age), run
# `age-keygen -o steward-backup.key` on a machine you trust, and set BACKUP_AGE_RECIPIENT in .env to
# its public key (age1…). Keep the private key OFF the server. Without it, backups are plain gzip
# files readable only by you (fine on your own computer).
# Optional: BACKUP_RCLONE_REMOTE (e.g. "b2:steward-backups") copies each backup off-site with rclone.
# Restore anywhere with ./scripts/restore.sh.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ -f .env ]] && { set -a; source .env; set +a; }
KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"

mkdir -p backups && chmod 700 backups
stamp="$(date -u +%Y%m%dT%H%M%SZ)${BACKUP_TAG:-}"
dump() { ./scripts/compose.sh exec -T postgres pg_dump -U steward --no-owner --clean --if-exists steward | gzip -9; }

if [[ "${BACKUP_AGE_RECIPIENT:-}" == age1* ]] && command -v age >/dev/null; then
  out="backups/steward-$stamp.sql.gz.age"
  dump | age -r "$BACKUP_AGE_RECIPIENT" > "$out"
else
  out="backups/steward-$stamp.sql.gz"
  dump > "$out"
  echo "note: not encrypted (set BACKUP_AGE_RECIPIENT and install age to encrypt)" >&2
fi
chmod 600 "$out"
echo "$(date -u +%FT%TZ) wrote $out ($(du -h "$out" | cut -f1 | tr -d " "))"

[[ -n "${BACKUP_RCLONE_REMOTE:-}" ]] && rclone copy "$out" "$BACKUP_RCLONE_REMOTE"
find backups -name 'steward-*.sql.gz*' -mtime +"$KEEP_DAYS" -delete
