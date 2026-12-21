#!/usr/bin/env bash
# Start the 4 local validators. Node 1 serves JSON-RPC on http://127.0.0.1:18545.
#   DEVNET_DATA, DEVNET_CONFIG  as in init.sh
#   DEVNET_RPC_PORT             node 1's JSON-RPC port (default 18545)
#   DEVNET_P2P_PORT             node 1's p2p port; nodes 2-4 use the next three (default 30403)
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
DATA="${DEVNET_DATA:-$HERE/.data}"
BESU="${BESU:-besu}"
RPC_PORT="${DEVNET_RPC_PORT:-18545}"
P2P_PORT="${DEVNET_P2P_PORT:-30403}"

[[ -d "$DATA" ]] || bash "$HERE/init.sh"

BOOT_PUB="$(sed 's/^0x//' "$DATA/node1/key.pub")"
BOOTNODE="enode://${BOOT_PUB}@127.0.0.1:$P2P_PORT"

for i in 1 2 3 4; do
  dir="$DATA/node$i"
  if [[ -f "$dir/pid" ]] && kill -0 "$(cat "$dir/pid")" 2>/dev/null; then
    echo "node$i already running"
    continue
  fi
  args=(
    --data-path="$dir/data"
    --genesis-file="$DATA/networkFiles/genesis.json"
    --node-private-key-file="$dir/key"
    --p2p-host=127.0.0.1
    --p2p-port=$((P2P_PORT + i - 1))
    --min-gas-price=0
    --logging=WARN
  )
  if [[ $i -eq 1 ]]; then
    args+=(
      --rpc-http-enabled
      --rpc-http-host=127.0.0.1
      --rpc-http-port="$RPC_PORT"
      --rpc-http-api=ETH,NET,WEB3,QBFT
      --host-allowlist="localhost,127.0.0.1"
    )
  else
    args+=(--bootnodes="$BOOTNODE")
  fi
  nohup "$BESU" "${args[@]}" >"$dir/besu.log" 2>&1 &
  echo $! >"$dir/pid"
  echo "node$i started (pid $(cat "$dir/pid"))"
done

echo "RPC: http://127.0.0.1:$RPC_PORT"
