# POS with automatic accounting

Multi-tenant sales, purchasing and stock, where every event posts a balanced journal entry.
Read [architecture](docs/architecture.md), [specification](docs/spec.md), [plan](docs/plan.md) and [progress](docs/progress.md).

## Run it

Needs only Docker. Opens on http://localhost:3000.

```sh
docker compose -f deploy/compose.yaml up --build --detach --wait
```

Emails are not sent; read them at http://localhost:8025. To start, choose **Create a company** on the sign-in page and open the link in that email. Set `APP_PORT` or `MAIL_PORT` if a port is taken. `docker compose -f deploy/compose.yaml down` stops it and keeps the data.

## Run it for real

[The runbook](docs/runbook.md) has the setup of a server, updates, backups, restoring, managing companies, and what to do when something is wrong. [The user guide](docs/user-guide.md), also [in Indonesian](docs/user-guide.id.md), is for the people in the shop, and [the pilot](docs/pilot.md), also [in Indonesian](docs/pilot.id.md), is the trial week before others join.

## Work on it

Needs Node.js 26, pnpm 12 (`npm install --global pnpm@12.31.0`) and a running Docker, which the tests use for a disposable PostgreSQL.

```sh
pnpm install
pnpm check   # typecheck, lint and tests
```

Schema changes are new files in `packages/db/migrations`, numbered in sequence. Applied files must never change; the runner refuses to start if one did.
