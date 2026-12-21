#!/usr/bin/env bash
# rox-verify against the local setup, e.g. local/verify.sh block 5000
set -euo pipefail
source "$(dirname "$0")/env.sh"
ANCHOR_CONTRACT="$(contract)"; export ANCHOR_CONTRACT
exec node "$REPO/packages/verifier/src/cli.ts" "$@"
