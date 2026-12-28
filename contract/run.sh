#!/usr/bin/env bash
# Run the shared contract scenarios against the TypeScript contract worker.
#
# Assumes an Orcher engine is already listening on the gRPC port given by
# ORCHER_SERVER_URL (default http://localhost:50051). This script does not start
# the engine or its Postgres and Redis.
#
# Requires the built SDK + native module (`npm run build` in packages/sdk).
#
# orcher-verify, sdk-core's scenario runner, runs every scenario and starts
# this SDK's worker (contract/run.ts) itself, once for each queue a scenario
# needs. It is installed from sdk-core at the commit contract/orcher-verify.rev
# names (the commit CI's contract action runs too), on first use with cargo,
# under ORCHER_VERIFY_ROOT (default ~/.cache/orcher-verify). Set ORCHER_VERIFY
# to an orcher-verify binary to use that one instead. Arguments are passed on
# to orcher-verify scenarios (such as --only <id>).
set -euo pipefail

SERVER_URL="${ORCHER_SERVER_URL:-http://localhost:50051}"
PORT="${SERVER_URL##*:}"

cd "$(dirname "$0")/.."

if ! nc -z localhost "$PORT" 2>/dev/null; then
  echo "error: no engine reachable on localhost:$PORT" >&2
  echo "       start the Orcher engine, or set ORCHER_SERVER_URL to where it listens" >&2
  exit 2
fi

if [ -z "${ORCHER_VERIFY:-}" ]; then
  REV="$(tr -d '[:space:]' < contract/orcher-verify.rev)"
  ROOT="${ORCHER_VERIFY_ROOT:-$HOME/.cache/orcher-verify}/$REV"
  if [ ! -x "$ROOT/bin/orcher-verify" ]; then
    echo "contract: installing orcher-verify from sdk-core $REV" >&2
    cargo install -q --git https://github.com/orcher-io/sdk-core --rev "$REV" \
      --root "$ROOT" orcher-verify
  fi
  export ORCHER_VERIFY="$ROOT/bin/orcher-verify"
fi

QUEUE="contract-$$"
REPORTS="$(mktemp -d "${TMPDIR:-/tmp}/orcher-contract-wire.XXXXXX")"
trap 'rm -rf "$REPORTS"' EXIT

status=0
ORCHER_CONTRACT_WIRE_REPORT="$REPORTS" "$ORCHER_VERIFY" scenarios \
  --server-url "$SERVER_URL" \
  --namespace "${ORCHER_NAMESPACE:-contract}" \
  --sdk typescript \
  --task-queue "$QUEUE" \
  --worker-command "npx ts-node --project contract/tsconfig.json contract/run.ts" \
  "$@" || status=$?

# The worker that served the suite checked its own wire measurements when stopped.
contract/check-wire-reports.sh "$REPORTS" "$QUEUE" || status=1
exit "$status"
