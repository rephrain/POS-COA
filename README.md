# POS with automatic accounting

Multi-tenant sales, purchasing and stock, where every event posts a balanced journal entry.
Read [architecture](docs/architecture.md), [specification](docs/spec.md), [plan](docs/plan.md) and [progress](docs/progress.md).

## Run it

Needs only Docker. Opens on http://localhost:3000.

```sh
docker compose -f deploy/compose.yaml up --build --detach --wait
```

Emails are not sent; read them at http://localhost:8025. To start, choose **Create a company** on the sign-in page and open the link in that email. Set `APP_PORT` or `MAIL_PORT` if a port is taken. `docker compose -f deploy/compose.yaml down` stops it and keeps the data.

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
