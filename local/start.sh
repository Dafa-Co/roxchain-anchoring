#!/usr/bin/env bash
# Starts a local test chain in place of Base, RoxCustody, and the relayer's database.
# Custody's Base Sepolia (network 23) is sent to the test chain through environment variables,
# so custody's own .env files stay untouched.
set -euo pipefail
source "$(dirname "$0")/env.sh"
run() { # name, directory, command...
  local name=$1 dir=$2; shift 2
  if [[ -f $DATA/$name.pid ]] && kill -0 "$(cat "$DATA/$name.pid")" 2>/dev/null; then echo "$name already running"; return; fi
  (cd "$dir" && exec setsid nohup "$@" >>"$DATA/logs/$name.log" 2>&1 </dev/null) &
  echo $! >"$DATA/$name.pid"; echo "$name started (pid $!)"
}
run anvil "$DATA" anvil --port 18546 --chain-id 84532 --block-time 2 --slots-in-an-epoch 1 --state "$DATA/anvil-state.json" --silent
docker start "$DB" 2>/dev/null ||
  docker run -d --name "$DB" -p 127.0.0.1:18433:5432 -e POSTGRES_PASSWORD=local -e POSTGRES_DB=anchor postgres:16-alpine >/dev/null
export RPC_HTTP_URLS='{"23":"http://127.0.0.1:18546"}'
export SLACK_WEBHOOK_URL= # local test errors must not reach the team channel
run corporate-api "$CUSTODY/roxcustody-corporate-api" node dist/src/main
run policy-manager "$CUSTODY/roxcustody-policy-manager" node dist/src/main
docker start roxcustody-scn-scm1-1 roxcustody-scn-scm2-1
