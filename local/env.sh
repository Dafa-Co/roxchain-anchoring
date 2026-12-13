# Shared by the scripts in this folder.
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(dirname "$HERE")"
DATA="$HERE/.data"
CUSTODY="${ROXCUSTODY_DIR:-$HOME/roxcustody}"
DB=roxchain-anchor-local-db
export ROX_RPC_URL="${ROX_RPC_URL:-https://ro-dev.roxchain.io}" ROX_CHAIN_ID=20260
export BASE_RPC_URL=http://127.0.0.1:18546 BASE_CHAIN_ID=84532
mkdir -p "$DATA/logs"; chmod 700 "$DATA"
contract() { cat "$DATA/contract-address.txt" 2>/dev/null || { echo "no contract yet: run local/deploy.sh first" >&2; return 1; }; }
