#!/usr/bin/env bash
# Generate a fresh local 4-validator QBFT network mirroring RoxChain's forks
# (Cancun from genesis, zeroBaseFee). Throwaway keys, local use only.
#   DEVNET_CONFIG  network description (default qbftConfigFile.json)
#   DEVNET_DATA    where its data goes (default devnet/.data)
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
DATA="${DEVNET_DATA:-$HERE/.data}"
CONFIG="${DEVNET_CONFIG:-$HERE/qbftConfigFile.json}"
BESU="${BESU:-besu}"

if [[ -d "$DATA" ]]; then
  echo "devnet already initialised at $DATA (run 'rm -rf $DATA' to reset)"
  exit 0
fi

mkdir -p "$DATA"
"$BESU" operator generate-blockchain-config \
  --config-file="$CONFIG" \
  --to="$DATA/networkFiles" \
  --private-key-file-name=key >/dev/null

i=1
for keydir in "$DATA"/networkFiles/keys/*; do
  mkdir -p "$DATA/node$i"
  cp "$keydir/key" "$keydir/key.pub" "$DATA/node$i/"
  i=$((i + 1))
done

echo "devnet initialised: $DATA (4 validators)"
