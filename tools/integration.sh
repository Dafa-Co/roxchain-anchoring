#!/usr/bin/env bash
# End-to-end test of everything except RoxCustody:
#   local RoxChain devnet (Besu) + anvil as Base Sepolia + throwaway Postgres.
# Needs besu (BESU=...), foundry and docker. Stops only what it started.
#   KEEP=1 leaves the environment up and prints how to use it.
set -euo pipefail
cd "$(dirname "$0")/.."

ROX=http://127.0.0.1:18545
BASE_PORT="${BASE_PORT:-18547}"
PG_PORT="${PG_PORT:-18432}"
BASE="http://127.0.0.1:$BASE_PORT"
MNEMONIC="test test test test test test test test test test test junk" # anvil's public dev accounts
PG_NAME="roxchain-anchor-test-$$"
ANVIL_PID="" STARTED_DEVNET="" STARTED_PG=""

cleanup() {
  [[ -n "$ANVIL_PID" ]] && kill "$ANVIL_PID" 2>/dev/null || true
  [[ -n "$STARTED_PG" ]] && docker rm -f "$PG_NAME" >/dev/null || true
  [[ -n "$STARTED_DEVNET" ]] && bash devnet/stop.sh || true
}
trap cleanup EXIT

wait_for() { # description, command...
  local what="$1"; shift
  for _ in $(seq 60); do "$@" >/dev/null 2>&1 && return 0; sleep 1; done
  echo "timed out waiting for $what" >&2; return 1
}
rox_has_blocks() { [[ "$(cast block-number --rpc-url "$ROX")" -ge 5 ]]; }

if ! cast chain-id --rpc-url "$ROX" >/dev/null 2>&1; then
  STARTED_DEVNET=1
  bash devnet/start.sh
fi
if cast chain-id --rpc-url "$BASE" >/dev/null 2>&1; then echo "port $BASE_PORT is in use (set BASE_PORT)" >&2; exit 1; fi
anvil --port "$BASE_PORT" --chain-id 84532 --block-time 1 --slots-in-an-epoch 1 --silent &
ANVIL_PID=$!
docker run -d --rm --name "$PG_NAME" -e POSTGRES_PASSWORD=test -p "127.0.0.1:$PG_PORT:5432" postgres:16-alpine >/dev/null
STARTED_PG=1
wait_for "the RoxChain devnet" rox_has_blocks
wait_for "anvil" cast chain-id --rpc-url "$BASE"
wait_for "postgres" docker exec "$PG_NAME" pg_isready -h 127.0.0.1 -U postgres

key() { cast wallet private-key --mnemonic "$MNEMONIC" --mnemonic-index "$1"; }
export ROX_CHAIN_ID=1337
ROX_GENESIS_HASH="$(cast block 0 --rpc-url "$ROX" -f hash)"
ANCHOR_ADMIN="$(cast wallet address "$(key 1)")"
ANCHOR_SUBMITTER="$(cast wallet address "$(key 2)")"
export ROX_GENESIS_HASH ANCHOR_ADMIN ANCHOR_SUBMITTER
# From the devnet's own node: fine for a test, never for a real network.
ROX_VALIDATORS="0:$(cast rpc --rpc-url "$ROX" qbft_getValidatorsByBlockNumber latest | tr -d '[]" ')"; export ROX_VALIDATORS
DEPLOY_OUT="$(cd contracts && forge script script/Deploy.s.sol --rpc-url "$BASE" --broadcast --private-key "$(key 0)" 2>&1)" \
  || { echo "$DEPLOY_OUT" >&2; exit 1; }
ANCHOR_CONTRACT="$(sed -n 's/^ *RoxChainAnchor: *\(0x[0-9a-fA-F]\{40\}\).*/\1/p' <<<"$DEPLOY_OUT" | head -1)"
[[ -n "$ANCHOR_CONTRACT" ]] || { echo "could not find the deployed address" >&2; echo "$DEPLOY_OUT" >&2; exit 1; }
echo "contract: $ANCHOR_CONTRACT"

export ANCHOR_CONTRACT ROX_RPC_URL="$ROX" BASE_RPC_URL="$BASE" BASE_CHAIN_ID=84532
export TEST_DATABASE_URL="postgres://postgres:test@127.0.0.1:$PG_PORT/postgres"
export TEST_ADMIN_KEY="$(key 1)" TEST_SUBMITTER_KEY="$(key 2)" TEST_FALLBACK_KEY="$(key 3)"

npm run -s build
node --test "packages/*/test/**/*.test.ts" test/integration.test.ts

if [[ -n "${KEEP:-}" ]]; then
  echo "environment is up: ROX_RPC_URL=$ROX BASE_RPC_URL=$BASE ANCHOR_CONTRACT=$ANCHOR_CONTRACT"
  echo "Ctrl+C to stop"
  while true; do sleep 60; done
fi
