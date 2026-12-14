#!/usr/bin/env bash
# Anchors through local RoxCustody until Ctrl+C. Refuses to run twice: both would use the same API key.
set -euo pipefail
source "$(dirname "$0")/env.sh"
[[ -f $DATA/custody.env ]] || { echo "no API key yet: run node local/get-api-key.mjs" >&2; exit 1; }
ANCHOR_CONTRACT="$(contract)"; export ANCHOR_CONTRACT
export ANCHORING_ENABLED=true DATABASE_URL=postgres://postgres:local@127.0.0.1:18433/anchor
# Read from the public node: good enough for local tests, not for production.
export ROX_VALIDATORS="${ROX_VALIDATORS:-0:0x7E44B7B9403068c4a1A449F4E34e1112253A3141,0xB3c07E23eDCbd85c14069ef440A381AdC7561c0B,0xa2356dC655E6506BB0cD4Fa0523A854eF5bdA065,0xe840C787ef85371f2774D852C3d5FF02f0dD76b8}"
export MAX_WINDOW="${MAX_WINDOW:-500}" ANCHOR_INTERVAL_MIN=1 POLL_SECONDS=5 HTTP_PORT=19464
exec flock -n -F "$DATA/relayer.lock" node --env-file="$DATA/custody.env" "$REPO/packages/relayer/src/main.ts"
