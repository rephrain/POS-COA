#!/bin/sh
# The load test. Starts the production stack with its limits on memory and throwaway secrets, lets
# the registers of many companies sell at once, and removes it again. Needs the image that POS_IMAGE
# names. What it does and what counts as slow is in apps/api/test/load.ts, with settings such as
# DAYS=365 for a longer history, COMPANIES and SECONDS. SLACK=4 allows 4 times as long, for CI only.
set -eu
cd "$(dirname "$0")"
PROJECT=pos-load
POS_DB_IMAGE=pos-db:check
POS_IMAGE=${POS_IMAGE:-pos-coa:local}
WORK=$(mktemp -d)
SECRETS_DIR=$WORK/secrets
PUBLIC_URL=https://pos.example
MAIL_FROM='POS <no-reply@pos.example>'
BACKUP_DIR=$WORK/backups
OFFSITE_ENDPOINT=nowhere.invalid OFFSITE_REGION=none OFFSITE_BUCKET=none
HEARTBEAT_URL=http://app:3000/api/v1/health
export POS_IMAGE POS_DB_IMAGE SECRETS_DIR PUBLIC_URL MAIL_FROM BACKUP_DIR OFFSITE_ENDPOINT OFFSITE_REGION OFFSITE_BUCKET HEARTBEAT_URL

stack() { docker compose -p "$PROJECT" -f production.yaml "$@"; }
finish() {
  code=$?
  [ "$code" = 0 ] || stack logs --tail 30 app worker || true
  stack down --volumes >/dev/null 2>&1 || true
  rm -rf "$WORK"
  exit "$code"
}
trap finish EXIT
trap 'exit 1' INT TERM

sh make-secrets.sh "$SECRETS_DIR" >/dev/null
for name in smtp_url tunnel_token offsite_key_id offsite_key_secret; do echo 'smtps://a:b@127.0.0.1:1' > "$SECRETS_DIR/$name"; done
chmod 444 "$SECRETS_DIR"/*
mkdir "$BACKUP_DIR"
docker build --quiet --tag "$POS_DB_IMAGE" backup >/dev/null
stack up --detach --wait --no-build db app worker >/dev/null 2>&1

failed=
# The files one by one, because the folder is closed to the user in the container.
docker run --rm --init --network "${PROJECT}_data" \
  --volume "$SECRETS_DIR/db_app_password:/secrets/db_app_password:ro" \
  --volume "$SECRETS_DIR/postgres_password:/secrets/postgres_password:ro" \
  --env APP_URL=http://app:3000 --env DATABASE_URL=postgres://pos_app@db:5432/pos \
  --env DATABASE_PASSWORD_FILE=/secrets/db_app_password --env SUPERUSER_PASSWORD_FILE=/secrets/postgres_password \
  --env DAYS --env COMPANIES --env SECONDS --env PAUSE --env SLACK "$POS_IMAGE" node apps/api/test/load.ts || failed=1
# What it took. A container that ran out of memory would have started again.
docker stats --no-stream --format '  {{.Name}}: {{.MemUsage}}' $(stack ps --quiet db app worker)
for container in $(stack ps --quiet db app worker); do
  [ "$(docker inspect --format '{{.RestartCount}} {{.State.OOMKilled}}' "$container")" = '0 false' ] || { echo 'A container ran out of memory'; exit 1; }
done
[ -z "$failed" ]
