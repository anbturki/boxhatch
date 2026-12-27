#!/bin/sh
# Runs every test against the quickstart's own containers, on their own ports, and removes them.
set -eu
cd "$(dirname "$0")/.."

work="$(mktemp -d)"
env_file="$work/env"
export SANDBOX_INSTALL=test SANDBOX_PORT=3896 SANDBOX_PREVIEW_PORT=3897
export SANDBOX_MAX_SANDBOXES=12 SANDBOX_MAX_CPUS=0.5 SANDBOX_MAX_DISK_MB=32
export SANDBOX_MAX_MEMORY_MB="${SANDBOX_MAX_MEMORY_MB:-128}"
export SANDBOX_MAX_PROCESSES="${SANDBOX_MAX_PROCESSES:-64}"

compose() {
  docker compose -p boxhatch-test --env-file "$env_file" \
    -f compose.yaml -f server/test/compose.yaml "$@"
}

finish() {
  status=$?
  [ "$status" -eq 0 ] || compose logs --tail 40 || true
  compose exec -T driver node server/src/driver/main.ts remove-all >/dev/null 2>&1 || true
  compose --profile contract down --volumes --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$work"
  exit "$status"
}

# Set SANDBOX_ISOLATION to insist on one, as CI does.
wanted="${SANDBOX_ISOLATION:-}"
sh scripts/setup.sh "$env_file"
trap finish EXIT
trap 'exit 130' INT TERM
compose build server
compose up --detach --wait
set -a
. "$env_file"
set +a
SANDBOX_ISOLATION="${wanted:-$SANDBOX_ISOLATION}"
compose logs driver | grep -F "\"isolation\":\"$SANDBOX_ISOLATION\""
compose run --rm contract >"$work/contract.log" 2>&1 &
contract=$!
node --test server/test/sandbox.test.ts
wait "$contract" || { cat "$work/contract.log"; exit 1; }
cat "$work/contract.log"
# Changes the host's firewall for a moment, so it has to be asked for.
[ -z "${SANDBOX_TEST_FIREWALL:-}" ] || node --test server/test/firewall.test.ts
node --test server/test/crash.test.ts
# An install runs the published image of its version. CI has the one built here stand in for it.
if [ -n "${CI:-}" ]; then
  version="$(node -p 'require("./client/package.json").version')"
  docker tag boxhatch:local "ghcr.io/anbturki/boxhatch:$version"
  node --test server/test/setup.test.ts
fi
