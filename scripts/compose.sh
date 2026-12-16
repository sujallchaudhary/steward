#!/usr/bin/env sh
# docker compose for Steward, with the repo's .env loaded for ${VARS} in infra/docker-compose.yml
# (compose would otherwise look for .env next to the compose file) and the cloud profile when set.
#   ./scripts/compose.sh ps | logs -f server | down | exec server …
set -eu
cd "$(dirname "$0")/.."
set -- -f infra/docker-compose.yml "$@"
[ -f .env ] && set -- --env-file .env "$@"
if [ -f .env ] && grep -qs '^STEWARD_MODE=cloud' .env; then set -- --profile cloud "$@"; fi
exec docker compose "$@"
