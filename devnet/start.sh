#!/usr/bin/env bash
# Start the 4 local validators. Node 1 serves JSON-RPC on http://127.0.0.1:18545.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
DATA="$HERE/.data"
BESU="${BESU:-besu}"
RPC_PORT="${DEVNET_RPC_PORT:-18545}"

[[ -d "$DATA" ]] || bash "$HERE/init.sh"

BOOT_PUB="$(sed 's/^0x//' "$DATA/node1/key.pub")"
BOOTNODE="enode://${BOOT_PUB}@127.0.0.1:30403"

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
    --p2p-port=$((30402 + i))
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
      --rpc-http-cors-origins="http://localhost:8080,http://127.0.0.1:8080" # the local verify page
    )
  else
    args+=(--bootnodes="$BOOTNODE")
  fi
  nohup "$BESU" "${args[@]}" >"$dir/besu.log" 2>&1 &
  echo $! >"$dir/pid"
  echo "node$i started (pid $(cat "$dir/pid"))"
done

echo "RPC: http://127.0.0.1:$RPC_PORT"
