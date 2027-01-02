AI implementation plan
An AI coding agent builds the app in 39 ordered tasks. Each task must pass its tests before the next starts, and a person approves each phase.
How to run it
1.  Export all three tabs as Markdown, adding the specification as docs/spec.md, with the others as docs/architecture.md and docs/plan.md.
2.  Save the rules below as AGENTS.md. For Claude Code, use CLAUDE.md.
3.  Give the agent one task per session: “Read AGENTS.md and docs. Do task T07 only. Show your plan first, then implement, run all checks and report.”
4.  Review the diff, merge, and tick the task in docs/progress.md.
Agent rules
# Rules
- Follow docs/architecture.md, docs/spec.md and docs/plan.md. If unclear or conflicting, ask.
- Do one task only. Add no unrequested features or services.
- Only the posting engine writes journal tables. Only the inventory module writes stock tables.
- Each business event is one database transaction and takes an idempotency key.
- Every tenant table has tenant_id, forced RLS, composite foreign keys and an isolation test.
- Set the tenant with set_config('app.tenant_id', $1, true) inside the transaction, from the session.
- Never use floating point for money or quantity.
- Never update or delete posted records. Reverse them.
- Never edit an applied migration. Add a new one.
- Never weaken, skip or delete a test to make it pass.
- Never touch production data or secrets. Never deploy without approval.
- Done means: typecheck, lint and tests pass, and docs/progress.md is updated.
Fixed decisions
These stop the agent from guessing.
Topic	Decision
Repository	pnpm workspace: apps/api, apps/web, packages/shared, packages/db, deploy
API modules	identity, tenancy, catalog, sales, purchasing, inventory, accounting, reporting
IDs	UUIDv7
Money	NUMERIC(19,4) stored; posted amounts rounded half up to the tenant currency’s decimals
Quantity	NUMERIC(19,4)
Tax	Calculated per line, then rounded
Time	timestamptz in UTC; accounting date uses the tenant time zone
Numbering	Per tenant, type and year, such as INV-2027-000001, using a locked counter row
Errors	One JSON shape: code, message, details
Platform tables	users, sessions, memberships and tenants are reached only through the identity and tenancy modules
Worker	Processes one tenant per transaction, with the tenant set the same way as the API
Tasks
Every task includes its API, screens and tests as listed in the specification.
Phase 0: Foundation
ID	Task	Passes when
T01	Workspace, strict TypeScript, lint, Vitest	All checks run with one command
T02	Docker Compose, PostgreSQL, migration runner	A clean machine starts with one command
T03	CI pipeline and image build	A failing test blocks merge
T04	App shell, API conventions, idempotency, shared types	A repeated request runs once
Phase 1: Identity and tenancy
ID	Task	Passes when
T05	Database roles, tenant tables, RLS helper	App role cannot bypass RLS
T06	Login, sessions, TOTP, rate limit	Revoked sessions are refused
T07	Role permissions and audit log	The permission matrix is tested
T08	Automatic isolation test over all tenant tables	A new unprotected table fails CI
T09	Users, invitations, password reset, email	Expired or reused tokens fail
Phase 2: Accounting core
ID	Task	Passes when
T10	Accounts, system roles, tax codes, payment methods	System accounts cannot be deleted
T11	Journal tables, numbering, database guardrails	Unbalanced or edited entries are rejected
T12	Posting engine and reversals	Each posting rule has a unit test
T13	Signup and tenant provisioning	A complete tenant is created atomically
T14	Periods, manual journals, expenses, cash transfers, capital and drawings	Closed periods and control accounts reject entries
Phase 3: Catalog and inventory
ID	Task	Passes when
T15	Items, services, units, warehouses, registers; extend provisioning	New tenants get a warehouse and register
T16	Customers and suppliers	Isolation and validation tests pass
T17	Stock ledger and average costing	Random and concurrent movements stay consistent
T18	Counts, adjustments, transfers	Inventory account equals stock value
T19	CSV import and opening stock, cash and bank	A bad row rejects the whole file
Phase 4: Purchasing
ID	Task	Passes when
T20	Purchase orders and goods receipts	Partial receipts post GRNI once each
T21	Supplier bills and price differences	On-hand and sold shares split correctly
T22	Supplier payments, returns and credits	AP equals open bills less credits
T23	Direct cash and service purchases	Services create no stock
Phase 5: Sales
ID	Task	Passes when
T24	Sale API: price, discount, tax, rounding, stock, journal	Inclusive and exclusive tax tests pass
T25	POS screen with barcode input	End-to-end sale works
T26	Receipt printing, 58 and 80 mm	Sample receipts are approved by a person
T27	Cash shifts and sale void	Over, short and void post correctly
T28	Settlements and bank reconciliation	Clearing clears to the settled amount
T29	Sales returns and refunds	Returned cost equals original cost
T30	Credit sales, receipts, credit limit, bad debt	The full golden scenario passes
Phase 6: Reports and automation
ID	Task	Passes when
T31	Ledger, trial balance, P&L, balance sheet	Figures match the golden scenario
T32	Cash flow, aging, stock and summary reports, CSV	Totals match control accounts
T33	Tax settlement, year-end close, opening invoices and bills	Closed-year P&L still shows results
T34	Reconciliation, reorder, period jobs and alerts	An injected mismatch raises an alert
Phase 7: Release
ID	Task	Passes when
T35	Platform admin: suspend, export, delete	Suspended tenants are read-only
T36	Production Compose, tunnel, secrets	Database port is not reachable
T37	Backup, WAL archiving, restore	Recovery targets are met in a drill
T38	Monitoring, load and security tests	No open high-severity findings
T39	User guide, runbook, pilot tenant	An accountant signs off a trial week
Phase 8: Indonesia
Indonesian is the default and each person can switch to English on their own device. Not included: e-Faktur and Coretax files, and QRIS payments that confirm themselves.
ID	Task	Passes when
T40	Language and numbers	Every screen and server message has an Indonesian text, and 25.000 is read as 25000
T41	Receipts in Indonesian, with address, phone, NPWP and a closing line; a receipt for returns	A sale and a return print with the details of the company
T42	Language per company: emails and the accounts of new companies	A new Indonesian company has Indonesian accounts and emails; existing accounts keep their names
T43	Files for Excel with Indonesian settings	A download opens in columns with real numbers, and an import reads 25.000 as 25000
T44	Indonesian guide and practice week	The practice week in Indonesian gives the same figures
Phase 9: Public page
ID	Task	Passes when
T45	Landing page for visitors, in both languages; signing in moves to /sign-in	Visitors see the page, people who are signed in see their company, and every example entry on it balances
T46	New design of the landing page: the week of a shop as one picture	Every entry of the week balances and the balances at its end are those of docs/pilot.md
Phase 10: One design
ID	Task	Passes when
T47	The design of the landing page in the whole app: shared tokens and components, a new menu and an overview	Every screen uses them in light and dark, on phone, tablet and PC, and nothing changes in what the app does
Golden scenario
The agent must reproduce these numbers exactly. The tax rate is 10% for illustration, and prices exclude tax.
Step	Event	Stock after	Average cost
1	Receive and bill 10 units at 10,000, no tax	10 units, 100,000	10,000
2	Receive and bill 10 units at 12,000, no tax	20 units, 220,000	11,000
3	Cash sale of 5 units at 20,000 plus tax	15 units, 165,000	11,000
4	Customer returns 1 unit, cash refund	16 units, 176,000	11,000
5	Credit sale of 2 units at 22,000 including tax, 10% discount	14 units, 154,000	11,000
6	Customer pays 39,600 cash	14 units, 154,000	11,000
7	Receive 10 units at 11,000, not yet billed	24 units, 264,000	11,000
8	Cash sale of 18 units at 20,000 plus tax	6 units, 66,000	11,000
9	Bill for step 7 arrives at 12,000, no tax	6 units, 72,000	12,000
10	Return 2 units to supplier against the step 1 bill	4 units, 48,000	12,000
11	Cash sale of 1 unit at 19,950 plus tax, rounded to nearest 100	3 units, 36,000	12,000
Expected trial balance:
Account	Debit	Credit
Cash	545,500	
Inventory	36,000	
Cost of Goods Sold	276,000	
Sales Discounts	4,000	
Sales Returns	20,000	
Purchase Price Variance	8,000	
Rounding	45	
Accounts Payable		320,000
Sales Revenue		519,950
Output Tax		49,595
Total	889,545	889,545
Accounts Receivable and GRNI end at zero.
Human approval gates
• After Phase 1: review RLS policies and authentication.
• After Phase 2: an accountant checks the COA and posting tests.
• After Phase 5: run a full trading day by hand.
• Before release: restore a backup yourself and approve deployment.
Tests written by the same agent can share its mistakes. Write or check the expected accounting figures yourself, and use a fresh AI session to review security-sensitive diffs.