#!/usr/bin/env bash
# Verification API on http://127.0.0.1:8080, until Ctrl+C. Needs the test chain, not custody.
set -euo pipefail
source "$(dirname "$0")/env.sh"
ANCHOR_CONTRACT="$(contract)"; export ANCHOR_CONTRACT
exec node "$REPO/packages/verifier/src/api-main.ts"
