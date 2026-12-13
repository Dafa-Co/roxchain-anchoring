#!/usr/bin/env bash
# Stops only what start.sh started. Stop the relayer first (Ctrl+C). Data is kept.
source "$(dirname "$0")/env.sh"
for name in policy-manager corporate-api anvil; do
  [[ -f $DATA/$name.pid ]] && kill "$(cat "$DATA/$name.pid")" 2>/dev/null && echo "$name stopped"
  rm -f "${DATA:?}/${name:?}.pid"
done
docker stop roxcustody-scn-scm1-1 roxcustody-scn-scm2-1 "$DB"
