Multi-Tenant POS with Autonomous Accounting: Architecture and Plan
Prepared by Claude · 28 December 2026
1. Scope and principles
The app does three things: sales, purchases and stock. Every one of them ends in a balanced journal entry against a Chart of Accounts (COA), so financial reports are always current.
• Documents in, journals out. Users record business events. They never pick debit or credit accounts.
• One transaction. A document, its stock movement and its journal commit together or not at all.
• Append only. Posted records are never edited or deleted. Corrections are reversals.
• Modular monolith. One application and one database. No microservices, Kubernetes or message broker.
Assumptions: accrual accounting, perpetual inventory, moving weighted average cost, one base currency per tenant, and an online connection to the server.
Out of scope for version 1: offline selling, government e-invoicing, multi-currency, manufacturing, payroll, fixed assets, serial or lot tracking, landed cost, withholding tax, customer deposits, store credit, gift cards, loyalty and supplier advances paid before a bill. If a tenant is legally required to issue e-invoices or cannot stop selling during an internet outage, resolve that before onboarding them.
2. Recommended tech stack
Layer	Choice	Why
Language	TypeScript everywhere	One language and shared types
Runtime	Node.js 26 LTS	Current long-term support line
API	Fastify with Zod validation	Small, fast, explicit
Frontend	React and Vite, built to static files	No server rendering needed
Database	PostgreSQL 18	ACID, Row-Level Security, exact decimals. Move to 19 after a few minor releases
Data access	Drizzle ORM plus hand-written SQL migrations	SQL stays visible for policies and triggers
Jobs	pg-boss (queue inside PostgreSQL)	No Redis to run
Auth	Server-side sessions, argon2id, TOTP for owners	Simple and revocable
Decimals	NUMERIC in the database, decimal.js in code	Never use floating point for money
Proxy and TLS	Cloudflare Tunnel, or Caddy with a public IP	No need to expose the server directly
Packaging	Docker Compose	Same files on a PC server or Synology
Testing	Vitest, fast-check, Playwright	Unit, accounting invariants, end to end
3. System architecture
Browser (POS and back office)
        | HTTPS
Cloudflare Tunnel or Caddy
        |
app: Fastify API + static React files
  modules: identity, tenancy, catalog, sales,
           purchasing, inventory, accounting, reporting
        |
PostgreSQL (RLS)  <---  worker: scheduled jobs, same image
        |
Backups: local, plus encrypted off-site copy
Sales, purchasing and inventory never write journal tables directly. They call one posting engine in the accounting module. This is the single place where accounting logic lives.
4. Multi-tenant design
Use one database and one schema, with tenant_id on every business table. It is the cheapest option to migrate, back up and run on a NAS.
• Enable and force Row-Level Security on every tenant table.
• The app connects as a role that owns no tables and cannot bypass RLS. Migrations use a separate role.
• Each request opens a transaction and runs SET LOCAL app.tenant_id, taken from the session and never from the request body.
• Policies apply tenant_id = current_setting('app.tenant_id')::uuid to reads and writes.
• Foreign keys and unique constraints include tenant_id, so a row cannot point into another tenant.
• Resolve the tenant by login, or by subdomain such as shopa.yourdomain.com.
• Rate limit per tenant. Keep the platform admin area separate and audited.
• Export one tenant’s data with a filtered export job. A database restore covers all tenants, so restore into a scratch database to recover just one.
Roles inside a tenant: Owner (everything), Accountant (reports, periods, expenses), Manager (purchases, adjustments, returns) and Cashier (sales and own shift).
5. Chart of Accounts
The five account types and their normal balances drive all logic: Assets = Liabilities + Equity, with revenue increasing equity and expenses reducing it. Assets and expenses are debit normal. Liabilities, equity and revenue are credit normal.
Each new tenant gets this template automatically.
Code	Account	Type	System role
1100	Cash on Hand	Asset	CASH
1110	Bank	Asset	BANK
1120	Payment Clearing (card, e-wallet, QR)	Asset	CLEARING
1200	Accounts Receivable	Asset	AR
1300	Inventory	Asset	INVENTORY
1400	Input Tax	Asset	TAX_IN
1410	Prepaid Expenses	Asset	
1420	Supplier Advances	Asset	
1500	Fixed Assets	Asset	
1590	Accumulated Depreciation	Contra asset	
2100	Accounts Payable	Liability	AP
2110	Goods Received Not Invoiced	Liability	GRNI
2120	Customer Deposits	Liability	
2130	Accrued Expenses	Liability	
2200	Output Tax	Liability	TAX_OUT
2210	Tax Payable	Liability	TAX_DUE
2300	Loans	Liability	
3100	Owner Capital	Equity	CAPITAL
3150	Owner Drawings	Contra equity	DRAWINGS
3200	Retained Earnings	Equity	RETAINED
3900	Opening Balance Equity	Equity	OPENING
4100	Sales Revenue	Revenue	SALES
4200	Sales Returns	Contra revenue	SALES_RETURN
4300	Sales Discounts	Contra revenue	SALES_DISCOUNT
4900	Other Income	Revenue	OTHER_INCOME
5100	Cost of Goods Sold	Expense	COGS
5200	Purchase Price Variance	Expense	PPV
5300	Inventory Shrinkage	Expense	SHRINKAGE
6100	Operating Expenses	Expense	OPEX
6200	Bad Debt Expense	Expense	BAD_DEBT
6500	Depreciation	Expense	
6900	Payment Fees	Expense	FEES
6980	Cash Over/Short	Expense	CASH_DIFF
6990	Cash Rounding	Expense	ROUNDING
7100	Interest Expense	Expense	
8100	Income Tax	Expense	
Posting rules refer to system roles, not codes. Tenants may rename, renumber or add sub-accounts without breaking automation. System accounts cannot be deleted. Control accounts (AR, AP, Inventory, GRNI, tax) reject manual entries so they always match their detail records.
Tax rates are configurable per tenant, inclusive or exclusive, for example PPN. Have a local accountant confirm the template and tax treatment.
6. Posting rules
Event	Debit	Credit
Sale: revenue	Cash, Clearing or AR; Sales Discounts	Sales Revenue (gross, before tax); Output Tax
Sale: cost	COGS	Inventory
Customer pays invoice	Cash or Bank	AR
Card or QR settlement	Bank; Payment Fees	Clearing
Sales return	Sales Returns; Output Tax	Cash, Clearing or AR
Returned goods restocked (original cost)	Inventory	COGS
Damaged return written off	Inventory Shrinkage	Inventory
Bad debt write-off	Bad Debt Expense	AR
Goods received	Inventory	GRNI
Supplier bill	GRNI; Input Tax	AP
Bill higher than receipt	Inventory (units still on hand); PPV (units gone)	AP
Bill lower than receipt	GRNI (the difference)	Inventory (units still on hand); PPV (units gone)
Direct cash purchase	Inventory; Input Tax	Cash or Bank
Service or non-stock purchase	Operating Expenses; Input Tax	AP, Cash or Bank
Supplier payment	AP	Cash or Bank
Purchase return	AP (or GRNI if unbilled); PPV if average cost exceeds credit	Inventory (average cost); Input Tax (if billed); PPV if credit exceeds average cost
Supplier refunds a credit	Cash or Bank	AP
Stock count loss	Inventory Shrinkage	Inventory
Stock count gain	Inventory	Inventory Shrinkage
Opening stock, cash or bank	Inventory, Cash or Bank	Opening Balance Equity
Opening customer invoice	AR	Opening Balance Equity
Opening supplier bill	Opening Balance Equity	AP
Opening input tax	Input Tax	Opening Balance Equity
Opening output tax or tax payable	Opening Balance Equity	Output Tax or Tax Payable
Opening goods received, not billed	Opening Balance Equity	GRNI
Deposit cash to bank	Bank	Cash
Withdraw cash from bank	Cash	Bank
Owner puts money in	Cash or Bank	Owner Capital
Owner takes money out	Owner Drawings	Cash or Bank
Settle tax for a period	Output Tax	Input Tax; Tax Payable (net amount)
Pay the settled tax	Tax Payable	Bank
Close a year	Revenue; Retained Earnings (for a loss)	Expenses; Owner Drawings; Retained Earnings (for a profit)
Expense voucher	Operating Expenses	Cash or Bank
Cash shift short	Cash Over/Short	Cash
Cash shift over	Cash	Cash Over/Short
Cash rounding down	Rounding	Cash
Cash rounding up	Cash	Rounding
Stock transfers between warehouses post no journal, because the value stays in the same Inventory account. If input tax exceeds output tax, only the output amount is offset and the rest carries forward. If more came back than was sold or bought, that balance moves the other way in the next settlement. Other events, such as loans, use an accountant’s manual journal on non-control accounts.
Inventory costing
Keep quantity and total_value per item per warehouse. Average cost is value divided by quantity.
• A receipt adds quantity and value.
• A sale removes quantity at the current average. When quantity reaches zero, it removes all remaining value, leaving no rounding residue.
• Lock the balance row (SELECT ... FOR UPDATE), in a fixed item order, to avoid races and deadlocks.
• Block negative stock by default. Selling before receiving corrupts COGS.
• Damaged returns are restocked and then written off to Shrinkage.
Business rules
• Price differences: the share on hand is the smaller of on-hand and received quantity, divided by received quantity. That share adjusts Inventory and the rest goes to PPV.
• Dates: stock movements take the posting date and cannot be backdated. Non-stock entries may use any date in an open period. Opening entries are dated at go-live, before the first transaction.
• Void: a manager may void a sale in the same open shift, before settlement. It reverses every entry. After that, use a return.
• Returns: reduce the unpaid invoice first, then refund the rest by the original payment method. A card refund credits Clearing, which may net against later settlements.
• Services and non-stock items: they post no stock movement or COGS.
• Partial documents: receipts, bills and payments may be partial. No document may exceed the quantity or amount still open.
• Supplier credit: a return on a paid bill leaves a debit balance in AP, applied to a later bill or refunded.
• Rounding: cash totals may round to a tenant-set step, with the difference posted to Rounding.
7. Core data model
Area	Tables
Platform	tenants, users, memberships, sessions, audit_log
Setup	accounts, account_roles, tax_codes, payment_methods, periods, number_sequences
Master	items, units, categories, customers, suppliers, warehouses
Sales	sales, sale_lines, sale_payments, sales_returns, cash_shifts
Purchasing	purchase_orders, goods_receipts, supplier_bills, purchase_returns, payments
Inventory	stock_movements, stock_balances, stock_counts, transfers
Accounting	journal_entries, journal_lines, account_period_balances
Each journal entry stores its source type, source ID and posting rule version. A unique constraint on these prevents double posting.
8. Making it autonomous
At signup: create the tenant, owner, COA, account roles, tax codes, payment methods, main warehouse, number sequences and first period in one transaction.
On every transaction: validate, price, calculate tax, number the document, move stock, compute COGS, post the journal and write the audit log. An idempotency key stops a double click or network retry from creating two sales.
Database guardrails:
• A deferred constraint trigger rejects any entry where debits do not equal credits.
• Each line has either a debit or a credit, never negative.
• Triggers block updates and deletes on posted journals and stock movements.
• Posting into a closed period is rejected.
Scheduled jobs:
• Nightly reconciliation: trial balance nets to zero; Inventory account equals stock value; AR, AP and GRNI equal their open documents.
• Alert on any mismatch. Do not auto-correct it, because that would hide a bug.
• Low stock detection creates draft purchase orders from reorder points.
• Open new periods, lock old ones after a grace period the tenant sets, and post the year-end close to Retained Earnings.
• Back up, verify and report failures.
People still have to count physical stock, approve returns and reversals, confirm supplier bills and match bank settlements.
9. Reports
All financial reports read from journal lines only.
• General Ledger and Journal
• Trial Balance
• Profit and Loss: sales less returns and discounts give net sales; less cost of sales (goods sold, price variance, shrinkage) gives gross profit
• Balance Sheet, including current-year earnings
• Cash Flow (direct method, from cash and bank lines)
• Inventory valuation and stock card
• AR and AP aging
• Sales and purchase summaries, tax summary
Query live at first. Add period balance snapshots only when reports become slow.
Profit and Loss excludes year-end closing entries, so closed years still show their results. The closing entry moves revenue, expenses and Owner Drawings into Retained Earnings. Every report exports to CSV.
10. Deployment
Item	Remote PC server	Synology NAS
OS	Ubuntu Server LTS	DSM 7.2.1 or later with Container Manager
Hardware	4 cores, 16 GB RAM, SSD, UPS	x86 Plus model, 8 GB RAM or more, SSD volume, UPS
Best for	More tenants and room to grow	A few small tenants
HTTPS	Caddy or Cloudflare Tunnel	Cloudflare Tunnel (DSM already uses ports 80 and 443)
The hardware figures are starting estimates. Load test before adding tenants.
Recommendation: use the PC server or a VPS for paying tenants, and the NAS as a backup target. A NAS at home or in an office depends on that site’s power and internet.
Compose services: app, worker, db, migrate (runs once), backup and tunnel.
• Never publish the database port.
• Pin image versions. Keep secrets in files outside the repository.
• Take a nightly pg_dump, plus WAL archiving with pgBackRest to limit data loss.
• Keep three copies on two media with one off-site, encrypted. On Synology, Hyper Backup can copy the dump folder, but do not copy live database files.
• Test a restore every month.
• Deploy by building the image in CI, backing up, migrating and restarting. Migrations only move forward.
• Monitor uptime, disk space, job failures and backup age.
Recovery targets: lose at most 15 minutes of data and restore service within 4 hours. Test both.
Devices: USB barcode scanners act as keyboards. Receipts print from the browser at 58 or 80 mm. Direct thermal printing and cash drawer control are not in version 1.
Tenant lifecycle: an SMTP service sends invitations and password resets. Suspended tenants are read-only. Tenants can export their data before deletion, and retention periods follow local accounting and personal data law.
11. Security
• HTTPS only, secure HTTP-only cookies and CSRF protection.
• Permission checks on the server for every route.
• Login rate limiting and two-factor for owners and platform admins.
• Automated tests that try to read and write across tenants on every table.
• Admin access to DSM or SSH only over VPN.
• Regular dependency and image updates.
12. Build roadmap
Estimates assume one experienced full-time developer.
Phase	Deliverable	Weeks	Done when
0	Repository, Compose, CI, app shell	2	Runs on the target server
1	Auth, tenancy, RLS, users	3	Cross-tenant tests pass
2	COA, posting engine, periods, money entries	3	Unbalanced entries are impossible
3	Items, partners, stock, costing, import	3	Stock value equals Inventory account
4	Purchasing, bills, payments, returns	3	GRNI and AP reconcile
5	POS, shifts, settlements, returns, receivables	5	A full trading day balances
6	Reports, tax, year-end, opening documents, jobs	3	Accountant signs off sample books
7	Administration, backups, security, pilot	3	Restore tested, one tenant live
Total: about 25 weeks, including all screens.
Build the posting engine before any sales screen. Write each row of the posting table as a test with expected journal lines, then use random transaction sequences to check that the books always balance and stock value always matches.