#!/bin/sh
# Starts the production stack with throwaway secrets, without the tunnel, and checks that the
# database cannot be reached. Uses a project of its own and removes it afterwards.
# Needs the image that POS_IMAGE names.
set -eu
cd "$(dirname "$0")"
PROJECT=pos-check
POS_DB_IMAGE=pos-db:check
POS_IMAGE=${POS_IMAGE:-pos-coa:local}
WORK=$(mktemp -d)
SECRETS_DIR=$WORK/secrets
PUBLIC_URL=https://pos.example
MAIL_FROM='POS <no-reply@pos.example>'
# The backups have a check of their own, check-backup.sh.
BACKUP_DIR=$WORK/backups
OFFSITE_ENDPOINT=nowhere.invalid OFFSITE_REGION=none OFFSITE_BUCKET=none
HEARTBEAT_URL=http://app:3000/api/v1/health?sign-of-life
export POS_IMAGE POS_DB_IMAGE SECRETS_DIR PUBLIC_URL MAIL_FROM BACKUP_DIR OFFSITE_ENDPOINT OFFSITE_REGION OFFSITE_BUCKET HEARTBEAT_URL

stack() { docker compose -p "$PROJECT" -f production.yaml "$@"; }
finish() {
  code=$?
  [ "$code" = 0 ] || stack logs --tail 30 || true
  stack down --volumes >/dev/null 2>&1 || true
  rm -rf "$WORK"
  exit "$code"
}
trap finish EXIT
trap 'exit 1' INT TERM
fail() { echo "FAILED: $1" >&2; exit 1; }

sh make-secrets.sh "$SECRETS_DIR" >/dev/null
echo 'smtps://user:mail-password-of-the-check@127.0.0.1:1' > "$SECRETS_DIR/smtp_url"
echo 'token-of-the-check' > "$SECRETS_DIR/tunnel_token"
echo 'offsite-key-of-the-check' > "$SECRETS_DIR/offsite_key_id"
echo 'offsite-secret-of-the-check' > "$SECRETS_DIR/offsite_key_secret"
chmod 444 "$SECRETS_DIR"/*
mkdir "$BACKUP_DIR"
docker build --quiet --tag "$POS_DB_IMAGE" backup >/dev/null
stack up --detach --wait --no-build db app worker

# Tries a port from a network of the stack, as a program there would.
reach() { # network host port
  docker run --rm --network "${PROJECT}_$1" --entrypoint node "$POS_IMAGE" -e '
    const socket = require("node:net").connect({ host: process.argv[1], port: process.argv[2], timeout: 3000 });
    socket.on("connect", () => process.exit(0));
    socket.on("error", () => process.exit(1)).on("timeout", () => process.exit(1));' "$2" "$3"
}
addresses=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' "$(stack ps --quiet db)")
# First that the attempt itself works, or the refusals below would prove nothing.
reach data db 5432 || fail 'the database does not answer in its own network'
reach web app 3000 || fail 'the tunnel would not reach the app'
for network in web mail; do
  for host in db $addresses; do
    if reach "$network" "$host" 5432; then fail "the database is reachable from the network $network as $host"; fi
  done
done

for container in $(docker ps --all --quiet --filter "label=com.docker.compose.project=$PROJECT"); do
  published=$(docker inspect --format '{{range $port, $to := .NetworkSettings.Ports}}{{range $to}}{{.HostPort}} {{end}}{{end}}' "$container")
  [ -z "$published" ] || fail "a container publishes port $published"
  # Docker ignores these in a network without a way out, until someone changes the network.
  [ "$(docker inspect --format '{{len .HostConfig.PortBindings}}' "$container")" = 0 ] || fail 'a container asks to publish a port'
  for secret in "$SECRETS_DIR"/*; do
    { docker inspect "$container"; docker logs "$container" 2>&1; } > "$WORK/shown"
    if grep --quiet --fixed-strings --file "$secret" "$WORK/shown"; then fail "$(basename "$secret") is visible from outside"; fi
  done
done

stack exec -T app sh -c 'touch /tmp/x && rm /tmp/x' || fail 'the app cannot write downloads'
if stack exec -T app sh -c 'touch /app/x' 2>/dev/null; then fail 'the app can change its own files'; fi
if stack exec -T app cat /run/secrets/db_owner_password >/dev/null 2>&1; then fail 'the app sees the password of the owner'; fi
# A command of the runbook, which also shows that the password file works for other programs.
stack exec -T app node apps/api/src/platform-admin.ts grant nobody@example.com 2>&1 | grep --quiet 'No active account' ||
  fail 'the command for administrators cannot use the database'
# The sign of life, which goes to the app itself here. Not before the backups were made, and then also
# without waiting 5 minutes.
sign_of_life() {
  stack exec -T --workdir /app/apps/api worker node --input-type=module -e '
    import { createJobs, QUEUES } from "@pos/db/jobs";
    import { databaseUrl } from "@pos/db";
    const jobs = createJobs(databaseUrl("DATABASE_URL"));
    await jobs.start();
    const id = await jobs.send(QUEUES.signOfLife, {});
    while ((await jobs.findJobs(QUEUES.signOfLife, { id }))[0]?.state !== "completed") await new Promise((done) => setTimeout(done, 200));
    await jobs.stop();'
  stack logs app | grep --quiet 'sign-of-life'
}
if sign_of_life; then fail 'a sign of life is sent without backups'; fi
stack exec -T db psql -h /var/run/postgresql -U postgres -d pos -qc "INSERT INTO backup_runs (kind, started_at, ok, detail)
  SELECT unnest(ARRAY['backup', 'dump', 'restore_test', 'disk']), now(), true, ''"
sign_of_life || fail 'no sign of life was sent'
# A restart keeps the data and needs no new secrets.
stack up --detach --wait --no-build --force-recreate db app worker >/dev/null 2>&1 || fail 'the stack does not start again'
echo 'The production stack works, and its database is not reachable.'
