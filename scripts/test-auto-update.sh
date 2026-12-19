#!/bin/sh
# Tests the installer helper's update logic (`steward update` / `steward auto-update`) in dry-run mode:
# a fake install folder, fake GitHub answers from files, and stand-ins for docker, crontab, systemctl
# and launchctl that fail the test if anything calls them. Touches nothing outside a temp folder.
#
#   sh scripts/test-auto-update.sh
#   HELPER_SH=/usr/bin/dash sh scripts/test-auto-update.sh    # run the helper under another shell
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
T="$(mktemp -d "${TMPDIR:-/tmp}/steward-au-test.XXXXXX")"
trap 'rm -rf "$T"' EXIT
fails=0
pass() { printf 'ok   %s\n' "$1"; }
fail() {
  printf 'FAIL %s\n' "$1"
  fails=$((fails + 1))
}
check() { # name, then a command that must succeed
  check_name="$1"
  shift
  if "$@"; then pass "$check_name"; else fail "$check_name"; fi
}

# Stand-ins: any call is a bug in dry-run mode.
mkdir -p "$T/bin"
for tool in docker crontab systemctl launchctl loginctl; do
  printf '#!/bin/sh\necho "%s $*" >> "%s/forbidden-calls"\nexit 1\n' "$tool" "$T" > "$T/bin/$tool"
  chmod 755 "$T/bin/$tool"
done
# shellcheck disable=SC2016 # $1 and $* belong to the generated script
# Reading the crontab is allowed (an empty one); changing it isn't.
printf '#!/bin/sh
[ "$1" = -l ] && exit 1
echo "crontab $*" >> "%s/forbidden-calls"
exit 1
' "$T" > "$T/bin/crontab"
PATH="$T/bin:$PATH"
HOME="$T/home"
mkdir -p "$HOME"
unset XDG_CONFIG_HOME
export PATH HOME

# A fake install: the helper exactly as install.sh writes it.
I="$T/steward"
mkdir -p "$I"
awk "/^cat > steward <<'HELPER'/{f=1;next}/^HELPER\$/{f=0}f" "$ROOT/install.sh" | sed -e "s|__STEWARD_DIR__|$I|" -e "s|__STEWARD_REPO__|sujallchaudhary/steward|" > "$I/steward"
if [ -n "${HELPER_SH:-}" ]; then sed -i.bak "1s|.*|#!$HELPER_SH|" "$I/steward" && rm -f "$I/steward.bak"; fi
chmod 755 "$I/steward"
: > "$I/compose.yml"

reset_install() { # $1 = STEWARD_VERSION, $2 = policy
  cat > "$I/.env" <<EOF
APP_SECRET=test
POSTGRES_PASSWORD=test
STEWARD_VERSION=$1
STEWARD_AUTO_UPDATE=on
STEWARD_AUTO_UPDATE_POLICY=$2
STEWARD_AUTO_UPDATE_AT=04:17
STEWARD_AUTO_UPDATE_SCHEDULER=cron
COMPOSE_PROJECT_NAME=steward
EOF
  rm -rf "$I/state" "$I/logs"
}
api() { # $1 = tag
  printf '{"url":"https://api.github.com/repos/x/y/releases/1","body":"Mentions \\"tag_name\\": \\"v9.9.9\\", ignore","tag_name":"%s","name":"Steward %s","draft":false,"prerelease":false}\n' "$1" "$1" > "$T/release.json"
}
run() { # extra env assignments, then: auto-update run
  env STEWARD_DRY_RUN=1 STEWARD_UPDATE_API_FILE="$T/release.json" STEWARD_QUIET=1 "$@" "$I/steward" auto-update run > "$T/out" 2>&1
}
status_has() { grep -q "$1" "$I/state/update-status.json" 2>/dev/null; }
expect() { # name, result, [extra grep on status]
  if status_has "\"lastResult\":\"$2\"" && { [ -z "${3:-}" ] || status_has "$3"; }; then pass "$1"; else
    fail "$1"
    cat "$I/state/update-status.json" 2>/dev/null || cat "$T/out"
  fi
}

reset_install v0.2.0 minor
api v0.2.1
run
expect "patch release with policy minor updates" updated '"to":"v0.2.1"'
check "pulls only the server image" grep -q 'dry run: dc pull server' "$I/logs/update.log"
check "dry run leaves .env alone" grep -q '^STEWARD_VERSION=v0.2.0$' "$I/.env"
check "backs up first" status_has '"backup":"backups/steward-dry-run.sql.gz"'
check "lock released" test ! -d "$I/state/.update.lock"

reset_install v0.2.0 minor
api v0.3.0
run
expect "minor release with policy minor updates" updated '"to":"v0.3.0"'

reset_install v0.2.1 minor
api v0.2.1
run
expect "same version: up to date" up-to-date

reset_install v0.3.0 minor
api v0.2.9
run
expect "older release is never a downgrade" up-to-date

reset_install v0.2.0 minor
api v1.0.0
run
expect "major release waits under policy minor" skipped 'steward update v1.0.0'

reset_install v0.2.0 patch
api v0.3.0
run
expect "minor release waits under policy patch" skipped

reset_install v0.2.0 patch
api v0.2.4
run
expect "patch release under policy patch updates" updated

reset_install v0.2.0 all
api v1.0.0
run
expect "policy all takes a major release" updated '"to":"v1.0.0"'

reset_install v0.2.0 minor
api v0.2.1
if run STEWARD_DRY_RUN_HEALTH=fail; then fail "unhealthy update exits non-zero"; else pass "unhealthy update exits non-zero"; fi
expect "unhealthy update rolls back" rolled-back 'rolled back to v0.2.0'

reset_install v0.2.0 minor
api v0.2.1
run STEWARD_DRY_RUN_HEALTH=fail-all || true
expect "rollback that fails is reported" rollback-failed

reset_install v0.2.0 minor
api v0.2.1
run STEWARD_DRY_RUN_HEALTH=down
expect "stopped Steward is left alone" skipped "isn't running"

reset_install v0.2.0 minor
api v0.3.0-rc.1
run
expect "pre-release is ignored" check-failed

reset_install v0.2.0 minor
printf 'rate limit exceeded' > "$T/release.json"
run
expect "garbage answer is a quiet check failure" check-failed

reset_install latest minor
api v0.2.1
run STEWARD_DRY_RUN_RUNNING=v0.2.1
expect "latest running the newest release gets pinned" up-to-date 'Pinned STEWARD_VERSION to v0.2.1'

reset_install latest minor
api v0.2.1
run STEWARD_DRY_RUN_RUNNING=v0.2.0
expect "latest running an older release updates to a pinned tag" updated '"to":"v0.2.1"'

reset_install v0.2.0 minor
sed -i.bak 's/^STEWARD_AUTO_UPDATE=on$/STEWARD_AUTO_UPDATE=off/' "$I/.env"
api v0.2.1
env STEWARD_DRY_RUN=1 STEWARD_UPDATE_API_FILE="$T/release.json" STEWARD_QUIET=1 "$I/steward" auto-update run --scheduled > "$T/out" 2>&1
check "timer run does nothing when turned off" test ! -f "$I/state/update-status.json"

reset_install v0.2.0 minor
printf 'STEWARD_IMAGE=steward:local\n' >> "$I/.env"
api v0.2.1
run
expect "a custom image is left alone" skipped

# The status file is valid JSON the server can read.
reset_install v0.2.0 minor
api v0.2.1
run
if command -v node > /dev/null 2>&1; then
  check "status file is valid JSON" node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(s.enabled!==true||s.policy!=="minor"||s.at!=="04:17"||!s.lastRun) process.exit(1)' "$I/state/update-status.json"
fi

# Scheduling, printed instead of installed.
for sched in cron systemd-user systemd-system launchd; do
  reset_install v0.2.0 minor
  env STEWARD_DRY_RUN=1 STEWARD_SCHEDULER="$sched" "$I/steward" auto-update on > "$T/out" 2>&1 || true
  case "$sched" in
    cron) want="17 4 \* \* \* PATH=.*'$I/steward' auto-update run --scheduled >/dev/null 2>&1 # steward-auto-update $I" ;;
    systemd-*) want="OnCalendar=\*-\*-\* 04:17:00" ;;
    launchd) want="<integer>17</integer>" ;;
  esac
  if grep -q "$want" "$T/out"; then pass "auto-update on ($sched)"; else
    fail "auto-update on ($sched)"
    cat "$T/out"
  fi
done

# The plain `steward update` target: the newest release, any major.
reset_install v0.2.0 minor
api v1.0.0
out="$(env STEWARD_DRY_RUN=1 STEWARD_UPDATE_API_FILE="$T/release.json" STEWARD_QUIET=1 "$I/steward" update 2>&1 || true)"
if status_has '"to":"v1.0.0"'; then pass "steward update moves to the newest release"; else
  fail "steward update moves to the newest release"
  printf '%s\n' "$out"
fi

if [ -f "$T/forbidden-calls" ]; then
  fail "dry run called no system tools"
  cat "$T/forbidden-calls"
else
  pass "dry run called no system tools"
fi

[ "$fails" = 0 ] || {
  printf '%s failed\n' "$fails"
  exit 1
}
printf 'all passed\n'
