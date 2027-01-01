#!/bin/sh
# Makes the secrets of the production stack in a new folder: sh deploy/make-secrets.sh /srv/pos/secrets
# It never replaces a secret, because the data cannot be read or opened without the old ones.
set -eu
umask 077

directory=${1:?Name the folder to make, outside the repository}
repository=$(cd "$(dirname "$0")/.." && pwd -P)
parent=$(dirname "$directory")
[ -d "$parent" ] || { echo "$parent does not exist. Make it first" >&2; exit 1; }
directory=$(cd "$parent" && pwd -P)/$(basename "$directory")
case "$directory/" in
  "$repository/"*) echo "Choose a folder outside the repository" >&2; exit 1 ;;
esac
# A folder with other things in it would be closed to everyone who uses it now.
if [ -d "$directory" ] && [ ! -e "$directory/app_secret_key" ] && [ -n "$(ls -A "$directory")" ]; then
  echo "$directory holds other files. Name a new folder" >&2
  exit 1
fi
mkdir -p "$directory"
chmod 700 "$directory"

add() {
  if [ -e "$directory/$1" ]; then
    echo "$1: exists, kept"
    return
  fi
  cat > "$directory/$1"
  # The users inside the containers must read it. On the server, the folder keeps others out.
  chmod 444 "$directory/$1"
  echo "$1: made"
}

for name in postgres_password db_owner_password db_app_password backup_passphrase; do
  openssl rand -hex 32 | add "$name"
done
openssl rand -base64 32 | add app_secret_key

for name in smtp_url tunnel_token offsite_key_id offsite_key_secret; do
  [ -s "$directory/$name" ] || echo "$name: still missing, see docs/runbook.md"
done
echo "Keep a copy of this folder in a password manager. Without app_secret_key nobody can use two-factor sign-in, and without backup_passphrase no backup can be read."
