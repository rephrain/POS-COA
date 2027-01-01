#!/bin/sh
# The restore drill. Starts the production stack with throwaway secrets, writes to it all the time,
# destroys the server with its local backups, and restores it from the off-site copy alone. Then it
# goes back to a moment before a mistake. Needs the image that POS_IMAGE names.
# ROWS adds that many rows first, to see how long a larger database takes.
set -eu
cd "$(dirname "$0")"
PROJECT=pos-drill
POS_IMAGE=${POS_IMAGE:-pos-coa:local}
POS_DB_IMAGE=pos-db:check
# Production uses 5 minutes. Less here, so the drill does not take long.
ARCHIVE_SECONDS=10
WORK=$(mktemp -d)
SECRETS_DIR=$WORK/secrets
BACKUP_DIR=$WORK/backups
PUBLIC_URL=https://pos.example
MAIL_FROM='POS <no-reply@pos.example>'
OFFSITE_ENDPOINT=storage OFFSITE_REGION=here OFFSITE_BUCKET=bucket
HEARTBEAT_URL=http://app:3000/api/v1/health
EXTRA=check-backup.yaml
SERVICES='db app worker backup'
NO_BUILD=1
export PROJECT POS_IMAGE POS_DB_IMAGE ARCHIVE_SECONDS WORK SECRETS_DIR BACKUP_DIR PUBLIC_URL MAIL_FROM \
  OFFSITE_ENDPOINT OFFSITE_REGION OFFSITE_BUCKET HEARTBEAT_URL EXTRA SERVICES NO_BUILD

stack() { docker compose -p "$PROJECT" -f production.yaml -f "$EXTRA" --profile restore "$@"; }
finish() {
  code=$?
  [ "$code" = 0 ] || stack logs --tail 40 migrate db backup storage || true
  stack down --volumes >/dev/null 2>&1 || true
  # The backups belong to the user of the database.
  docker run --rm -v "$WORK:/work" "$POS_DB_IMAGE" rm -rf /work/backups >/dev/null 2>&1 || true
  rm -rf "$WORK"
  exit "$code"
}
trap finish EXIT
trap 'exit 1' INT TERM
fail() { echo "FAILED: $1" >&2; exit 1; }
query() { stack exec -T db psql -h /var/run/postgresql -U postgres -d pos -v ON_ERROR_STOP=1 -qtAc "$1"; }
start() { stack up --detach --wait --no-build storage db app worker backup >/dev/null 2>"$WORK/up.log" || { cat "$WORK/up.log"; fail 'the stack does not start'; }; }
wait_for() { # what seconds sql
  n=0
  until [ "$(query "$3" 2>/dev/null)" = t ]; do
    n=$((n + 1))
    bad=$(query 'SELECT kind || chr(10) || detail FROM backup_runs WHERE NOT ok' 2>/dev/null || true)
    [ -z "$bad" ] || fail "$bad"
    [ "$n" -lt "$2" ] || fail "$1 did not happen in $2 seconds"
    sleep 1
  done
}

sh make-secrets.sh "$SECRETS_DIR" >/dev/null
printf 'smtps://a:b@127.0.0.1:1' > "$SECRETS_DIR/smtp_url"
printf 'x' > "$SECRETS_DIR/tunnel_token"
printf 'check-id' > "$SECRETS_DIR/offsite_key_id"
printf 'check-secret' > "$SECRETS_DIR/offsite_key_secret"
mkdir "$BACKUP_DIR"
docker build --quiet --tag "$POS_DB_IMAGE" backup >/dev/null
docker run --rm -v "$WORK:/work" --entrypoint openssl "$POS_DB_IMAGE" req -x509 -newkey rsa:2048 -nodes -days 2 \
  -subj /CN=storage -keyout /work/key.pem -out /work/cert.pem 2>/dev/null
chmod -R a+rX "$SECRETS_DIR"
touch "$WORK/production.env"

echo '1. The first night: backup, dump and a test of restoring, without anybody asking'
docker compose -p "$PROJECT" -f production.yaml -f "$EXTRA" create storage >/dev/null 2>&1
docker run --rm -v "${PROJECT}_storage:/data" --entrypoint mkdir rclone/rclone:1.76.0 -p /data/bucket
start
if [ -n "${ROWS:-}" ]; then
  query "CREATE TABLE load AS SELECT g AS id, md5(g::text) || md5((g * 7)::text) || md5((g * 13)::text) AS value FROM generate_series(1, $ROWS) g" >/dev/null
  stack exec -T backup flock /tmp/lock pos-backup now >/dev/null
fi
wait_for 'the first backup, dump, test and look at the disks' "${PATIENCE:-180}" "SELECT count(DISTINCT kind) = 4 FROM backup_runs WHERE ok"
query "SELECT '   ' || kind || ': ' || split_part(detail, chr(10), -1) FROM backup_runs ORDER BY id"
query "SELECT '   database: ' || pg_size_pretty(pg_database_size('pos'))"

if stack exec -T -e DISK_LIMIT=0 backup flock /tmp/lock pos-backup disk >/dev/null 2>&1; then fail 'a full disk was not noticed'; fi
query "DELETE FROM backup_runs WHERE kind = 'disk' AND NOT ok" >/dev/null

echo '2. The server is lost while people work, with its disk and its local backups'
query 'CREATE TABLE work (at timestamptz PRIMARY KEY DEFAULT clock_timestamp())'
(while query 'INSERT INTO work DEFAULT VALUES'; do sleep 0.3; done) >/dev/null 2>&1 &
writer=$!
sleep $((ARCHIVE_SECONDS * 2 + 5))
lost=$(query 'SELECT max(at) FROM work')
stack kill db app worker backup >/dev/null 2>&1
kill "$writer" 2>/dev/null || true
stack rm --force db app worker backup migrate >/dev/null 2>&1
docker volume rm "${PROJECT}_db" "${PROJECT}_socket" "${PROJECT}_scratch" >/dev/null
docker run --rm -v "$WORK:/work" "$POS_DB_IMAGE" sh -c 'rm -rf /work/backups/*'
echo restore | sh restore.sh "$WORK/production.env" > "$WORK/restore.log" 2>&1 || { cat "$WORK/restore.log"; fail 'restoring from the off-site copy'; }
echo "   $(grep 'Restored in' "$WORK/restore.log")"
seconds=$(query "SELECT ceil(extract(epoch FROM '$lost'::timestamptz - max(at))) FROM work")
echo "   Lost: the last $seconds seconds of work. The log was sent every $ARCHIVE_SECONDS seconds."
[ "$seconds" -le $((ARCHIVE_SECONDS + 15)) ] || fail 'more was lost than the log explains'
[ -z "${ROWS:-}" ] || [ "$(query 'SELECT count(*) FROM load')" = "$ROWS" ] || fail 'rows are missing'

echo '3. The restored server makes backups again, and goes back to before a mistake'
count() { query "SELECT count(*) FROM backup_runs WHERE kind = 'backup' AND ok"; }
good=$(count)
sh update.sh "$WORK/production.env" > "$WORK/now.log" 2>&1 || { cat "$WORK/now.log"; fail 'an update after restoring'; }
[ "$(count)" -gt "$good" ] || fail 'the update did not make a backup first'
rows=$(query 'SELECT count(*) FROM work')
before=$(query "SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'")
sleep 2
query 'DELETE FROM work'
echo restore | sh restore.sh "$WORK/production.env" "$before" > "$WORK/restore.log" 2>&1 || { cat "$WORK/restore.log"; fail 'restoring to a moment'; }
[ "$(query 'SELECT count(*) FROM work')" = "$rows" ] || fail 'the mistake is still there'
stack exec -T backup sh -c 'ls -d /var/lib/postgresql/18/before-*' >/dev/null || fail 'the old files were not kept'
query 'INSERT INTO work DEFAULT VALUES'

echo '4. The off-site storage cannot be reached: the local copy goes on, and the failure is recorded'
stack stop storage >/dev/null 2>&1
# Long enough that much of the log waits for the other place.
newest() { # repository. The last file of the log that arrived there
  stack exec -T -u postgres backup pos-pgbackrest info --repo="$1" | sed -n 's/.*wal archive min.*\///p' | tail -n 1
}
fill_log() {
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    last=$(query "INSERT INTO work DEFAULT VALUES; SELECT pg_walfile_name(pg_switch_wal())" | tail -n 1)
  done
}
arrives() { # repository seconds
  n=0
  until [ "$(newest "$1")" = "$last" ] || [ "$(newest "$1" | tr -d '\n')" \> "$last" ]; do
    n=$((n + 1))
    [ "$n" -lt "$2" ] || return 1
    sleep 1
  done
}
fill_log
arrives 1 90 || fail 'the local copy of the log stopped too'
local_backups() { stack exec -T -u postgres backup pos-pgbackrest info --repo=1 | grep -c ' backup: '; }
made=$(local_backups)
if sh update.sh "$WORK/production.env" >/dev/null 2>&1; then fail 'an update goes on without the off-site copy'; fi
[ "$(local_backups)" -gt "$made" ] || fail 'the local backup was not made'
[ "$(query "SELECT ok FROM backup_runs WHERE kind = 'backup' ORDER BY id DESC LIMIT 1")" = f ] || fail 'the failure was not recorded'

# The other way round: the local copy is gone, and the off-site one goes on.
stack start storage >/dev/null 2>&1
arrives 2 90 || fail 'the off-site copy did not catch up'
stack exec -T backup mv /backups/pgbackrest/archive /backups/pgbackrest/away
fill_log
arrives 2 90 || fail 'the off-site copy of the log stopped too'
stack exec -T backup mv /backups/pgbackrest/away /backups/pgbackrest/archive
arrives 1 90 || fail 'the local copy did not catch up'
echo '   Each copy went on without the other, and caught up'

# Worse than stopped: it accepts connections and never answers.
stack start storage >/dev/null 2>&1
stack pause storage >/dev/null 2>&1
query 'SELECT pg_switch_wal()' >/dev/null
stack stop app worker >/dev/null 2>&1
began=$(date +%s)
stack stop db >/dev/null 2>&1
[ "$(docker inspect --format '{{.State.ExitCode}}' "$(stack ps --all --quiet db)")" = 0 ] || fail 'the database had to be killed'
echo "   The database stopped by itself in $(($(date +%s) - began)) seconds"
stack unpause storage >/dev/null 2>&1

echo '5. Every stored file is encrypted, and a damaged one is noticed'
docker run --rm -v "$WORK:/work" -v "${PROJECT}_storage:/data" "$POS_DB_IMAGE" sh -c '
  find /work/backups /data -type f -size +0 | while read -r file; do
    [ "$(head -c 8 "$file")" = Salted__ ] || { echo "$file"; exit 1; }
  done' || fail 'this file is not encrypted'
docker run --rm -v "$WORK:/work" "$POS_DB_IMAGE" sh -c '
  file=$(find /work/backups/pgbackrest/backup/pos/*F/pg_data/base -type f -size +8 | head -n 1)
  printf damaged | dd of="$file" bs=1 seek=2000 conv=notrunc 2>/dev/null'
start
if stack exec -T backup flock /tmp/lock pos-backup now > "$WORK/now.log" 2>&1; then fail 'the damaged backup was not noticed'; fi
grep -q 'checksum' "$WORK/now.log" || { cat "$WORK/now.log"; fail 'the backup failed for another reason'; }
! stack logs db 2>/dev/null | grep -q 'untracked child process\|reinitializing' || fail 'the database restarted by itself'
echo 'The drill passed.'
