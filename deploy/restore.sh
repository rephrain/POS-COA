#!/bin/sh
# Puts the database back from the backups, also on a new server with the same secrets:
#   sh deploy/restore.sh /srv/pos/production.env                          the latest state
#   sh deploy/restore.sh /srv/pos/production.env '2027-01-31 14:30+07'    as it was then
# Everything after that time is gone from the app. The old files of the database are kept.
set -eu
# PROJECT, EXTRA and SERVICES are for check-backup.sh.
settings=${1:?Name the file with settings, such as /srv/pos/production.env}
time=${2:-}
stack() { docker compose ${PROJECT:+-p "$PROJECT"} -f "$(dirname "$0")/production.yaml" ${EXTRA:+-f "$EXTRA"} --env-file "$settings" "$@"; }

echo "This stops the app and replaces its database with the backup${time:+ of $time}."
printf 'Type restore to go on: '
read -r answer
[ "$answer" = restore ] || { echo 'Nothing was changed'; exit 1; }

began=$(date +%s)
stack stop --timeout 120 tunnel app worker backup db 2>/dev/null || true
stack run --rm --no-deps restore pos-backup restore ${time:+"$time"}
stack up --detach --no-deps db
echo 'The database starts and reads its log. This can take a while.'
until [ "$(stack exec -T db psql -h /var/run/postgresql -U postgres -d pos -tAc 'SELECT pg_is_in_recovery()' 2>/dev/null)" = f ]; do
  # A wrong time, for example, stops it at once.
  if [ -z "$(stack ps --quiet --status running db)" ] || [ "$(docker inspect --format '{{.RestartCount}}' "$(stack ps --quiet db)")" -gt 2 ]; then
    stack logs --tail 20 db
    echo 'The database did not start. Its old files are still in the volume, in a folder named before-…' >&2
    exit 1
  fi
  sleep 2
done
# shellcheck disable=SC2086
stack up --detach --wait ${SERVICES:-}
echo "Restored in $(($(date +%s) - began)) seconds. Look at the last sales in the app before people use it."
