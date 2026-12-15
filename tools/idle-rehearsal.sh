#!/usr/bin/env bash
# Rehearsal of RoxChain after block 3,500,000 (a block per second when busy, per minute when idle):
# a throwaway devnet whose idle blocks come every 5 seconds, anvil as Base, the relayer and the
# watcher. No Postgres or RoxCustody. Takes about 4 minutes. Needs besu (BESU=...) and foundry.
# Uses its own ports, so the normal devnet may keep running.
set -euo pipefail
cd "$(dirname "$0")/.."

export DEVNET_DATA="$PWD/devnet/.data-idle" DEVNET_CONFIG="$PWD/devnet/qbftConfigFile.idle.json"
export DEVNET_RPC_PORT="${IDLE_RPC_PORT:-18555}" DEVNET_P2P_PORT="${IDLE_P2P_PORT:-30503}"
ROX="http://127.0.0.1:$DEVNET_RPC_PORT"
BASE_PORT="${IDLE_BASE_PORT:-18557}"
BASE="http://127.0.0.1:$BASE_PORT"
MNEMONIC="test test test test test test test test test test test junk" # anvil's public dev accounts
ANVIL_PID=""

cleanup() {
  [[ -n "$ANVIL_PID" ]] && kill "$ANVIL_PID" 2>/dev/null || true
  bash devnet/stop.sh >/dev/null || true
  rm -rf "$DEVNET_DATA"
}
trap cleanup EXIT

for url in "$ROX" "$BASE"; do
  if cast chain-id --rpc-url "$url" >/dev/null 2>&1; then echo "$url is in use (see the ports at the top)" >&2; exit 1; fi
done
rm -rf "$DEVNET_DATA"
bash devnet/start.sh >/dev/null
anvil --port "$BASE_PORT" --chain-id 84532 --block-time 1 --slots-in-an-epoch 1 --silent &
ANVIL_PID=$!
# The test measures the gaps between the last 5 idle blocks, after the nodes have settled.
for _ in $(seq 150); do [[ "$(cast block-number --rpc-url "$ROX" 2>/dev/null || echo 0)" -ge 14 ]] && break; sleep 1; done
[[ "$(cast block-number --rpc-url "$ROX")" -ge 14 ]] || { echo "the idle devnet did not start" >&2; exit 1; }

key() { cast wallet private-key --mnemonic "$MNEMONIC" --mnemonic-index "$1"; }
export ROX_CHAIN_ID=1338 IDLE_SECONDS=5
ROX_GENESIS_HASH="$(cast block 0 --rpc-url "$ROX" -f hash)"
ANCHOR_ADMIN="$(cast wallet address "$(key 1)")"
ANCHOR_SUBMITTER="$(cast wallet address "$(key 2)")"
export ROX_GENESIS_HASH ANCHOR_ADMIN ANCHOR_SUBMITTER
# From the devnet's own node: fine for a test, never for a real network.
ROX_VALIDATORS="0:$(cast rpc --rpc-url "$ROX" qbft_getValidatorsByBlockNumber latest | tr -d '[]" ')"; export ROX_VALIDATORS
DEPLOY_OUT="$(cd contracts && forge script script/Deploy.s.sol --rpc-url "$BASE" --broadcast --private-key "$(key 0)" 2>&1)" \
  || { echo "$DEPLOY_OUT" >&2; exit 1; }
ANCHOR_CONTRACT="$(sed -n 's/^ *RoxChainAnchor: *\(0x[0-9a-fA-F]\{40\}\).*/\1/p' <<<"$DEPLOY_OUT" | head -1)"
[[ -n "$ANCHOR_CONTRACT" ]] || { echo "$DEPLOY_OUT" >&2; exit 1; }
export ANCHOR_CONTRACT ROX_RPC_URL="$ROX" BASE_RPC_URL="$BASE" TEST_SUBMITTER_KEY="$(key 2)"

npm run -s build
node --test --test-timeout=600000 test/idle-chain.test.ts
