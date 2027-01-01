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
3. Add two more files to the folder, without showing them on the screen: `tunnel_token`, with the token from Cloudflare, and `smtp_url`, such as `smtps://user:password@smtp.example.com`. It must start with `smtps://`, because emails contain links to sign in. Write special characters in the password as in a web address, such as `%40` for `@`.
   ```sh
   nano /srv/pos/secrets/tunnel_token
   nano /srv/pos/secrets/smtp_url
   chmod 444 /srv/pos/secrets/*
   ```
4. Copy `deploy/production.env.example` to `/srv/pos/production.env` and fill it in.
5. Start it. Repeat this after each update of the code.
   ```sh
   docker compose -f deploy/production.yaml --env-file /srv/pos/production.env up --build --detach --wait
   ```

**Do not enter real data yet: backups are made in task T37.** The database takes its passwords from the files only when it is first made, so changing those files later also needs a change in the database. Never use `down --volumes`, which deletes all data. `sh deploy/check-production.sh` starts a throwaway copy and checks that the database cannot be reached; it needs the local image.

## Manage all companies

Platform administrators can suspend and delete companies, but cannot see their records. Sign up first, then give that account the right:

```sh
docker compose -f deploy/compose.yaml exec app node apps/api/src/platform-admin.ts grant you@example.com
```

Sign in again and open **Platform**. `revoke` takes the right away.

## Work on it

Needs Node.js 26, pnpm 12 (`npm install --global pnpm@12.31.0`) and a running Docker, which the tests use for a disposable PostgreSQL.

```sh
pnpm install
pnpm check   # typecheck, lint and tests
```

Schema changes are new files in `packages/db/migrations`, numbered in sequence. Applied files must never change; the runner refuses to start if one did.
