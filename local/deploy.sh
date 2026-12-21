#!/usr/bin/env bash
# First time only: deploys the contract on the local test chain and gives the vault wallet 1 test ETH.
#   local/deploy.sh <anchoring vault wallet address> [admin address]
set -euo pipefail
source "$(dirname "$0")/env.sh"
[[ $# -ge 1 ]] || { sed -n 2,3p "$0"; exit 1; }
[[ ! -f $DATA/contract-address.txt ]] || { echo "already deployed: $(contract)"; exit 1; }
[[ "$(cast client --rpc-url "$BASE_RPC_URL")" == anvil/* ]] || { echo "$BASE_RPC_URL is not a local test chain" >&2; exit 1; }
export ANCHOR_SUBMITTER="$1" ANCHOR_ADMIN="${2:-0x70997970C51812dc3A010C7d01b50e0d17dc79C8}" # default: a public anvil account
ROX_GENESIS_HASH="$(cast block 0 --rpc-url "$ROX_RPC_URL" -f hash)"; export ROX_GENESIS_HASH
out="$(cd "$REPO/contracts" && forge script script/Deploy.s.sol --rpc-url "$BASE_RPC_URL" --broadcast --unlocked \
  --sender 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266 2>&1)" || { echo "$out" >&2; exit 1; }
address="$(sed -n 's/^ *RoxChainAnchor: *\(0x[0-9a-fA-F]\{40\}\).*/\1/p' <<<"$out" | head -1)"
[[ -n $address ]] || { echo "$out" >&2; exit 1; }
cast rpc --rpc-url "$BASE_RPC_URL" anvil_setBalance "$1" 0xde0b6b3a7640000 >/dev/null
echo "$address" >"$DATA/contract-address.txt"
echo "contract $address"
