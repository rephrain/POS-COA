# Progress

Tick a task only when its "Passes when" condition in plan.md is met.

## Phase 0: Foundation

- [x] T01 Workspace, strict TypeScript, lint, Vitest
- [x] T02 Docker Compose, PostgreSQL, migration runner
- [ ] T03 CI pipeline and image build
- [x] T04 App shell, API conventions, idempotency, shared types

## Phase 1: Identity and tenancy

- [x] T05 Database roles, tenant tables, RLS helper
- [ ] T06 Login, sessions, TOTP, rate limit
- [ ] T07 Role permissions and audit log
- [ ] T08 Automatic isolation test over all tenant tables
- [ ] T09 Users, invitations, password reset, email

## Phase 2: Accounting core

- [ ] T10 Accounts, system roles, tax codes, payment methods
- [ ] T11 Journal tables, numbering, database guardrails
- [ ] T12 Posting engine and reversals
- [ ] T13 Signup and tenant provisioning
- [ ] T14 Periods, manual journals, expenses, cash transfers, capital and drawings

## Phase 3: Catalog and inventory

- [ ] T15 Items, services, units, warehouses, registers; extend provisioning
- [ ] T16 Customers and suppliers
- [ ] T17 Stock ledger and average costing
- [ ] T18 Counts, adjustments, transfers
- [ ] T19 CSV import and opening stock, cash and bank

## Phase 4: Purchasing

- [ ] T20 Purchase orders and goods receipts
- [ ] T21 Supplier bills and price differences
- [ ] T22 Supplier payments, returns and credits
- [ ] T23 Direct cash and service purchases

## Phase 5: Sales

- [ ] T24 Sale API: price, discount, tax, rounding, stock, journal
- [ ] T25 POS screen with barcode input
- [ ] T26 Receipt printing, 58 and 80 mm
- [ ] T27 Cash shifts and sale void
- [ ] T28 Settlements and bank reconciliation
- [ ] T29 Sales returns and refunds
- [ ] T30 Credit sales, receipts, credit limit, bad debt

## Phase 6: Reports and automation

- [ ] T31 Ledger, trial balance, P&L, balance sheet
- [ ] T32 Cash flow, aging, stock and summary reports, CSV
- [ ] T33 Tax settlement, year-end close, opening invoices and bills
- [ ] T34 Reconciliation, reorder, period jobs and alerts

## Phase 7: Release

- [ ] T35 Platform admin: suspend, export, delete
- [ ] T36 Production Compose, tunnel, secrets
- [ ] T37 Backup, WAL archiving, restore
- [ ] T38 Monitoring, load and security tests
- [ ] T39 User guide, runbook, pilot tenant

## Notes

- **T03**: CI passes on GitHub. Still open: make the `check` and `image` jobs required on `main`. Until then nothing blocks a merge.
- **T05**: new tenant tables call `protect_tenant_table('name')` and grant `pos_app` access in the migration that creates them.
- **T05**: to add a foreign key to an existing tenant table, lift FORCE RLS around it as `0002_tenancy.sql` does. Otherwise the check of existing rows can miss other tenants' rows.
- **T05, for the Phase 1 review**: `tenants`, `users` and `memberships` have no RLS, because login reads them before a tenant is known. A lint rule limits `@pos/db/platform` to the identity and tenancy modules, but it cannot catch raw SQL.
- **T05**: status values are not in the spec. Chosen: tenants `active`/`suspended`, users `active`/`disabled`. Memberships also have `active`, because rows that authored records cannot be deleted.
- **T04**: `request.auth` is always null until T06 fills it from the session, so posting requests return 401.
- **Versions**: TypeScript stays on 6.0 until typescript-eslint supports 7.
