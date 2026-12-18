#!/usr/bin/env bash
# Run the TypeScript contract worker + driver against a running engine.
#
# Assumes an Orcher engine is already listening on the gRPC port given by
# ORCHER_SERVER_URL (default http://localhost:50051). This script does not start
# the engine or its Postgres and Redis.
#
# Requires the built SDK + native module (`npm run build` in packages/sdk).
#
# The shared contract scenarios are run by orcher-verify, from sdk-core at the
# commit contract/orcher-verify.rev names; it is installed on first use with
# cargo, under ORCHER_VERIFY_ROOT (default ~/.cache/orcher-verify). Set
# ORCHER_VERIFY to an orcher-verify binary to use that one instead.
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

exec npx ts-node --project contract/tsconfig.json contract/run.ts "$@"
