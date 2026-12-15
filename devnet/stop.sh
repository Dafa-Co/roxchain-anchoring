#!/usr/bin/env bash
set -euo pipefail
DATA="${DEVNET_DATA:-$(cd "$(dirname "$0")" && pwd)/.data}"
for i in 1 2 3 4; do
  pidfile="$DATA/node$i/pid"
  if [[ -f "$pidfile" ]]; then
    kill "$(cat "$pidfile")" 2>/dev/null && echo "node$i stopped" || true
    rm -f "$pidfile"
  fi
done
