# POS with automatic accounting

Multi-tenant sales, purchasing and stock, where every event posts a balanced journal entry.
Read [architecture](docs/architecture.md), [specification](docs/spec.md), [plan](docs/plan.md) and [progress](docs/progress.md).

## Run it

Needs only Docker. Opens on http://localhost:3000.

```sh
docker compose -f deploy/compose.yaml up --build --detach --wait
```

Emails are not sent; read them at http://localhost:8025. To start, choose **Create a company** on the sign-in page and open the link in that email. Set `APP_PORT` or `MAIL_PORT` if a port is taken. `docker compose -f deploy/compose.yaml down` stops it and keeps the data.

## Run it in production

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
8. Make yourself a platform administrator (see below), because problems are reported to those.

The database takes its passwords from the files only when it is first made, so changing those files later also needs a change in the database. Never use `down --volumes`, which deletes the database. `sh deploy/check-production.sh` starts a throwaway copy and checks that the database cannot be reached; it needs the local image.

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

## Manage all companies

Platform administrators can suspend and delete companies, but cannot see their records. Sign up first, then give that account the right:

```sh
docker compose -f deploy/compose.yaml exec app node apps/api/src/platform-admin.ts grant you@example.com
```

In production, write `docker compose -p pos exec app` instead of the first part. Sign in again and open **Platform**. `revoke` takes the right away.

## Work on it

Needs Node.js 26, pnpm 12 (`npm install --global pnpm@12.31.0`) and a running Docker, which the tests use for a disposable PostgreSQL.

```sh
pnpm install
pnpm check   # typecheck, lint and tests
```

Schema changes are new files in `packages/db/migrations`, numbered in sequence. Applied files must never change; the runner refuses to start if one did.
