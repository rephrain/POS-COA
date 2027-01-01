#!/bin/sh
# Starts the production stack, or updates it: sh deploy/update.sh /srv/pos/production.env
# A running database is backed up before its tables change, and nothing changes if that fails.
set -eu
settings=${1:?Name the file with settings, such as /srv/pos/production.env}
# PROJECT, EXTRA, SERVICES and NO_BUILD are for check-backup.sh.
stack() { docker compose ${PROJECT:+-p "$PROJECT"} -f "$(dirname "$0")/production.yaml" ${EXTRA:+-f "$EXTRA"} --env-file "$settings" "$@"; }

[ -n "${NO_BUILD:-}" ] || stack build
if [ -n "$(stack ps --quiet --status running db)" ]; then
  stack up --detach --no-deps backup
  stack exec -T backup flock /tmp/lock pos-backup now
fi
# shellcheck disable=SC2086
stack up --detach --wait ${SERVICES:-}
