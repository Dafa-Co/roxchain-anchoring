#!/usr/bin/env bash
# Anchors through local RoxCustody until Ctrl+C. Refuses to run twice: both would use the same API key.
set -euo pipefail
source "$(dirname "$0")/env.sh"
[[ -f $DATA/custody.env ]] || { echo "no API key yet: run node local/get-api-key.mjs" >&2; exit 1; }
ANCHOR_CONTRACT="$(contract)"; export ANCHOR_CONTRACT
export ANCHORING_ENABLED=true DATABASE_URL=postgres://postgres:local@127.0.0.1:18433/anchor
export MAX_WINDOW="${MAX_WINDOW:-500}" ANCHOR_INTERVAL_MIN=1 POLL_SECONDS=5 HTTP_PORT=19464
exec flock -n -F "$DATA/relayer.lock" node --env-file="$DATA/custody.env" "$REPO/packages/relayer/src/main.ts"
