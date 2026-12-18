#!/usr/bin/env bash
# Restore a backup into this Steward (replaces its current data). Also how you move from your
# computer to a server: back up there, copy the file over, restore here.
#
#   ./scripts/restore.sh backups/steward-XXXX.sql.gz
#   ./scripts/restore.sh backups/steward-XXXX.sql.gz.age steward-backup.key
#
# Use the same APP_SECRET as the old install (copy it into .env first), or saved credentials
# (Claude key, Telegram token, WhatsApp session…) can't be decrypted and must be entered again.
set -euo pipefail
cd "$(dirname "$0")/.."
FILE="${1:?usage: restore.sh <backup.sql.gz[.age]> [age-key-file]}"
KEY="${2:-}"
[[ -f "$FILE" ]] || { echo "No such file: $FILE" >&2; exit 1; }
[[ "$FILE" == *.age && -z "$KEY" ]] && { echo "This backup is encrypted: pass the age key file as the second argument." >&2; exit 1; }

if [[ "${RESTORE_YES:-}" != "1" ]]; then
  read -r -p "This replaces all data in this Steward with $FILE. Type 'restore' to continue: " answer
  [[ "$answer" == "restore" ]] || { echo "Cancelled."; exit 1; }
fi

./scripts/compose.sh up -d postgres
for _ in $(seq 1 30); do ./scripts/compose.sh exec -T postgres pg_isready -U steward -d steward >/dev/null 2>&1 && break; sleep 2; done
echo "Saving the current data first…"
BACKUP_TAG=-before-restore ./scripts/backup.sh
./scripts/compose.sh stop server >/dev/null 2>&1 || true # nothing writes while we restore

# Load into an empty database: restoring over live tables trips on pg-boss's partitioned tables.
./scripts/compose.sh exec -T postgres psql -q -v ON_ERROR_STOP=1 -U steward -d postgres \
  -c "DROP DATABASE IF EXISTS steward WITH (FORCE)" -c "CREATE DATABASE steward OWNER steward" >/dev/null
if [[ "$FILE" == *.age ]]; then age -d -i "$KEY" "$FILE"; else cat "$FILE"; fi \
  | gunzip \
  | ./scripts/compose.sh exec -T postgres psql -q -v ON_ERROR_STOP=1 --single-transaction -U steward steward >/dev/null \
  || { echo "The restore failed (see above) and the server is stopped. The backup made just before is the newest file in backups/." >&2; exit 1; }

./scripts/compose.sh up -d server # migrations bring an older backup up to date on start
echo "Restored $FILE. The server is starting; check with ./scripts/compose.sh logs -f server"
