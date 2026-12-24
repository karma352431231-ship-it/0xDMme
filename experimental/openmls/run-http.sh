#!/bin/sh
set -eu

cd "$(dirname "$0")/../.."
cluster=$(mktemp -d /private/tmp/pq-openmls-http.XXXXXX)

cleanup() {
  if [ -f "$cluster/data/postmaster.pid" ]; then
    pg_ctl -D "$cluster/data" -w -t 15 -m fast stop >/dev/null || return 1
  fi
  rm -rf -- "$cluster"
}
trap cleanup EXIT

initdb -D "$cluster/data" -U pq_lab -A trust --locale=C --encoding=UTF8 \
  --locale-provider=icu --icu-locale=und >"$cluster/init.log" 2>&1 || {
  tail -15 "$cluster/init.log"
  exit 1
}
pg_ctl -D "$cluster/data" -l "$cluster/server.log" -w -t 15 \
  -o "-k $cluster -p 55473 -c listen_addresses=''" start >/dev/null || {
  tail -15 "$cluster/server.log"
  exit 1
}
OPENMLS_PILOT_DB_SOCKET="$cluster" npm_config_update_notifier=false npm run test:openmls-pilot:http || {
  tail -20 "$cluster/server.log"
  exit 1
}
