# Runbook

For whoever runs the server. All commands start in the folder of the repository on the server. They assume the folder `/srv/pos` from the setup below.

**In a hurry?** Go to [When something is wrong](#when-something-is-wrong).

## Set up the server

Needs a server with Docker, a domain on Cloudflare and an email service. Nothing on the server is open to the internet: people come in through a Cloudflare Tunnel, and the database has no port.

1. Make the secrets, in a folder outside the repository. Keep a copy in a password manager.
   ```sh
   sudo mkdir -p /srv/pos && sudo chown "$USER" /srv/pos
   sh deploy/make-secrets.sh /srv/pos/secrets
   ```
2. In the Cloudflare dashboard, make a tunnel with a public hostname whose service is `http://app:3000`. Turn on **Always Use HTTPS** for the domain.
3. Make a private bucket for the off-site backups at any service that works like Amazon S3, in another place than the server. Make a key that can only use that bucket.
4. Add four more files to the folder, without showing them on the screen:
   - `tunnel_token`, with the token from Cloudflare.
   - `smtp_url`, such as `smtps://user:password@smtp.example.com`. It must start with `smtps://`, because emails contain links to sign in. Write special characters in the password as in a web address, such as `%40` for `@`.
   - `offsite_key_id` and `offsite_key_secret`, with the two parts of the key for the bucket.
   ```sh
   nano /srv/pos/secrets/tunnel_token   # and the other three
   chmod 444 /srv/pos/secrets/*
   ```
5. At a service that watches from outside, such as healthchecks.io, make a check that expects a sign every 5 minutes and warns you after 15. Its address is `HEARTBEAT_URL`. At any uptime service, also let `https://your-address/api/v1/health` be opened every few minutes.
6. Copy `deploy/production.env.example` to `/srv/pos/production.env` and fill it in. Make the folder of `BACKUP_DIR`, on another disk than the database.
7. Start it. Use the same command after each update of the code: it makes a backup first, and stops if that fails.
   ```sh
   sh deploy/update.sh /srv/pos/production.env
   ```
8. Make yourself a platform administrator (see [Companies](#companies)), because problems are reported to those.

Changing a secret later takes more than changing its file, see [Secrets leaked](#secrets-leaked-or-someone-broke-in). Never use `down --volumes`, which deletes the database. `sh deploy/check-production.sh` starts a throwaway copy and checks that the database cannot be reached; it needs the local image.

Before real people use it, restore a backup on this server yourself, and time it. `sh deploy/restore.sh /srv/pos/production.env` with only a test company in it is the best moment.

## Routine

| When | What |
|---|---|
| Every day | Nothing, if no email came. |
| Every month | Update: `git pull`, then `sh deploy/update.sh /srv/pos/production.env`. Outside shop hours: the app is away for a moment. |
| Every month | See that the last restore test went well: `docker compose -p pos logs backup \| grep restore_test` |
| Every 3 months | `sh deploy/check-backup.sh` on another computer. Look if the secrets in the password manager still are those on the server. |
| When someone who knew the secrets leaves | [Replace them](#secrets-leaked-or-someone-broke-in). |

## Watching the server

The server watches itself and sends platform administrators an email, at most once a day for the same problem, when:

- a backup, dump or test of restoring failed or is missing, or changes are not being sent to the backups
- a disk is 80% full
- work of the last day failed for good, such as an email that could not be sent

If one of these is the case, or the app or the database does not answer, the sign of life to `HEARTBEAT_URL` stops too, so you also hear of it when email is the problem. The reason is in `docker compose -p pos logs --tail 100 worker`. People can only reach the app if the tunnel works too, which is what the uptime service checks.

Update at least every month: pull the code, then run `sh deploy/update.sh`. GitHub looks for known vulnerabilities every Monday and writes to you if the check fails. To look yourself, and to see how much the server can take before you add companies:

```sh
POS_IMAGE=pos:production POS_DB_IMAGE=pos-db:production sh deploy/check-images.sh
POS_IMAGE=pos:production DAYS=365 sh deploy/check-load.sh
```

The second one starts a throwaway copy with 40 companies. It makes the computer busy, so do not run it while people sell.

## Backups and restoring

Every change goes to `BACKUP_DIR` and to the off-site storage within about 5 minutes. Every night at 01:00 in Jakarta there is a backup in both places and a dump in `BACKUP_DIR/dumps`. Every month the off-site backup is restored next to the database to see if it works. Everything is encrypted with `backup_passphrase`, and **without that file no backup can be read**. Backups go back 5 weeks, dumps 2 weeks. Administrators get an email when something failed or is missing.

```sh
# How it went
docker compose -p pos logs --tail 100 backup
# Put back the latest state, also on a new server with the same secrets and settings
sh deploy/restore.sh /srv/pos/production.env
# Go back to a moment. Everything after it is gone from the app, for all companies
sh deploy/restore.sh /srv/pos/production.env '2027-01-31 14:30+07'
```

Restoring keeps the old files of the database in its volume, in a folder named `before-` and the time. Remove that folder once all is well, because it takes as much room as the database. After going back to an earlier time, delete again any company that was deleted since then.

To open a dump with any PostgreSQL: `openssl enc -d -aes-256-cbc -pbkdf2 -pass file:/srv/pos/secrets/backup_passphrase -in FILE | pg_restore --no-owner --no-acl --dbname NEW_DATABASE`.

`sh deploy/check-backup.sh` is the restore drill. It destroys and restores a throwaway copy, never the real one.

## Companies

Platform administrators can suspend and delete companies, but cannot see their records. Sign up first, then give that account the right:

```sh
docker compose -p pos exec app node apps/api/src/platform-admin.ts grant you@example.com
```

On your own computer, write `docker compose -f deploy/compose.yaml exec app` instead of the first part. Sign in again and open **Platform**. `revoke` takes the right away.

- **Suspend** makes a company read-only. Its people can still look and download.
- **Ask to download data** sends the owners an email.
- **Delete** is possible once the company was suspended for 30 days, and the owners downloaded their data since then or were asked 30 days ago. It cannot be undone.

## When something is wrong

Look first. This changes nothing:

```sh
docker compose -p pos ps --all                       # what runs, and what is unhealthy
docker compose -p pos logs --tail 100 app worker db  # the reason is usually in the last lines
df -h                                                # a full disk
```

Never use `down --volumes`, and never delete files of the database to make room.

### Nobody can open the app

1. `docker compose -p pos ps --all`. If `app`, `db` and `tunnel` are healthy, the problem is between Cloudflare and people. Look at the tunnel in the Cloudflare dashboard, at the domain, and at cloudflarestatus.com.
2. If `tunnel` is not healthy, read its log. A wrong token needs a new one from Cloudflare in `tunnel_token`.
3. If `app` or `db` is not healthy, read its log, then `docker compose -p pos restart app` (or `db`). Restarting loses no posted record.
4. If it started right after an update, go back to the version before: `git log --oneline`, `git checkout VERSION`, `sh deploy/update.sh /srv/pos/production.env`. The database refuses to start with an older version if its tables have changed. Then fix it forward, or restore to the moment before the update.
5. Tell shops to write sales on paper and enter them later.

### A disk is almost full

Find out what fills it: `df -h` and `docker system df`. Usually one of these:

- Old images after many updates: `docker image prune`. It removes only images nothing uses.
- A folder `before-…` from an old restore. Remove it only once the restored app is known to be good:
  `docker compose -p pos exec db sh -c 'ls -d /var/lib/postgresql/18/before-*'`
- The log of the database, because a backup place cannot be reached. Repair that, and it empties by itself.

Otherwise get a larger disk. Backups remove themselves.

### A backup failed or is missing

1. `docker compose -p pos logs --tail 100 backup` has the reason. Common: the disk of `BACKUP_DIR` is not there, or the key of the off-site storage was changed or not paid for.
2. Repair it and try: `docker compose -p pos exec backup flock /tmp/lock pos-backup now`.
3. Do it the same day. Until then you have one copy at most.

If the log speaks of a **checksum**, a stored backup is damaged. Keep it, make a new one in an empty folder (see step 4 under [Secrets leaked](#secrets-leaked-or-someone-broke-in)), and check the disk.

### No sign of life, but the app works

The worker reports only when all is well, so this is usually a backup, a disk or email. `docker compose -p pos logs --tail 100 worker` names it. After work failed for good, the sign stays away for a day.

### Emails do not arrive

Look for errors in the log of `worker`. Test the account at the email service. Correct `smtp_url`, then start again with the command in step 2 under [Secrets leaked](#secrets-leaked-or-someone-broke-in). Invitations can be sent again under **Users**. New links for passwords have to be asked for again.

### An alert says the books do not agree

The ledger and the documents of a company differ. This is a fault in the app, not of the user.

1. Do not correct it with a journal, and do not change the database by hand.
2. Note the alert, the company and the time. Keep the logs: `docker compose -p pos logs > /srv/pos/logs.txt`
3. Ask the company's accountant to close no month until it is explained.
4. Have it repaired in the code, with a test that shows the fault.

### Someone entered or deleted the wrong things

Posted records are reversed in the app. That needs no restore. Going back in time takes away the work of **all** companies since then, so do it only when the database itself is damaged.

### The server is lost

You need the folder with secrets, the off-site storage and the code.

1. On a new server, do steps 1, 4 and 6 of the setup, but put back the **old** secrets instead of making new ones.
2. `sh deploy/restore.sh /srv/pos/production.env`. It takes the newest backup it can reach, and the tunnel comes up at the new place.
3. Make sure the old server never starts again with the same tunnel.
4. Ask each shop to compare its last sales. At most about 5 minutes are missing. Shops enter those again.

### An owner lost phone and recovery codes

First make sure it is really them, by calling a number you already know. An email is not enough, because whoever has it could be the thief. Then, with their address in small letters:

```sh
docker compose -p pos exec -T db psql -h /var/run/postgresql -U postgres -d pos -v ON_ERROR_STOP=1 -v email=owner@example.com <<'SQL'
BEGIN;
UPDATE users SET totp_secret = NULL, totp_enabled_at = NULL, totp_last_step = NULL, recovery_code_hashes = '{}'
  WHERE email = :'email';
UPDATE sessions SET revoked_at = now()
  WHERE revoked_at IS NULL AND user_id = (SELECT id FROM users WHERE email = :'email');
COMMIT;
SQL
```

It must say `UPDATE 1` first. They sign in with their password and set up a new phone at once. The same works for a platform administrator. Write down who asked and when, because the app does not record this.

### Secrets leaked, or someone broke in

If someone is in the server now, stop the way in first: `docker compose -p pos stop tunnel`. Keep the logs before you start anything again. If the server itself was entered, build a new one rather than cleaning this one.

Then replace what they could have seen. Do it outside shop hours. Save the old files in the password manager first, because **old backups open only with the old `backup_passphrase`**.

1. Passwords of the database:
   ```sh
   cd /srv/pos/secrets
   for pair in postgres:postgres_password pos_owner:db_owner_password pos_app:db_app_password; do
     file=${pair#*:}
     openssl rand -hex 32 > new && chmod 444 new && mv -f new "$file"
     echo "ALTER ROLE ${pair%:*} PASSWORD '$(cat "$file")'" |
       docker compose -p pos exec -T db psql -h /var/run/postgresql -U postgres -d pos
   done
   cd -
   ```
   It must say `ALTER ROLE` three times.
2. `tunnel_token`, `smtp_url`, `offsite_key_id` and `offsite_key_secret`: make new ones at each service, put them in the files, and take the old ones away there. Then start everything with the new files:
   ```sh
   docker compose -f deploy/production.yaml --env-file /srv/pos/production.env up --detach --wait --force-recreate
   ```
3. `app_secret_key` protects two-factor. After a new one (`openssl rand -base64 32`), nobody's authenticator or recovery code works. This signs everyone out and lets them set up a new phone:
   ```sh
   docker compose -p pos exec -T db psql -h /var/run/postgresql -U postgres -d pos -v ON_ERROR_STOP=1 <<'SQL'
   UPDATE users SET totp_secret = NULL, totp_enabled_at = NULL, totp_last_step = NULL, recovery_code_hashes = '{}';
   UPDATE sessions SET revoked_at = now() WHERE revoked_at IS NULL;
   SQL
   ```
   Use the command of step 2 again. Do step 5 right after, because until then a password alone is enough to set up a phone.
4. `backup_passphrase` cannot change for backups that exist. Write a new one (`openssl rand -hex 32`), and name a new empty folder in `BACKUP_DIR` and a new bucket in `OFFSITE_BUCKET`. Use the command of step 2, then make a backup at once:
   ```sh
   docker compose -p pos exec backup flock /tmp/lock pos-backup now
   ```
   Keep the old folder, bucket and passphrase for 6 weeks.
5. Ask all owners and administrators to change their password with **Forgot your password?**.
6. If someone may have seen personal data, the law can ask you to tell the people and the authorities within days. Ask a lawyer the same day.
