Build specification
This is the contract for tables, statuses, API and screens. An agent may add indexes and internal columns, but changes to anything listed here need approval.
Conventions
• Tenant tables have id, tenant_id, created_at, created_by. Master data also has active and version.
• Documents also have number, status, doc_date, posted_at, reverses_id, reversed_by_id.
• Line tables have parent_id and line_no.
• Master data is deactivated, never deleted. Edits send version; a stale version returns 409.
• Drafts may be edited. Posted documents change only through a reversal.
Tables
Table	Main columns beyond the conventions
tenants	name, slug, timezone, currency, decimals, cash_rounding_step, status, go_live_date, tax_registered_from, tax_registered_until, period_lock_days (empty: months are closed by people), language (id or en: of emails, receipts and the names a new company starts with), address, phone, tax_number (NPWP) and receipt_note (closing line), all for receipts, suspended_at, exported_at (an owner last downloaded all data)
users	email, password_hash, totp_secret (encrypted), is_platform_admin, status
memberships	user_id, tenant_id, role
sessions, user_tokens	user_id, token_hash, expires_at, revoked_at, purpose
audit_log	user_id, action, entity, entity_id, before, after
platform_log	user_id, action (suspend, resume, export, delete, grant_admin, revoke_admin), tenant_id, tenant_name, reason. Not a tenant table: it stays after the company is deleted
backup_runs	kind (backup, dump, restore_test, disk), started_at, finished_at, ok, detail. Not a tenant table: it is about the whole database
idempotency_keys	key, request_hash, response, expires_at
accounts	code, name, type, parent_id, is_system, is_control
account_roles	role, account_id
tax_codes	name, rate, inclusive, base_numerator, base_denominator
payment_methods	name, kind (cash, bank, clearing), account_id
periods	starts_on, ends_on, status, reopened_on
number_sequences	doc_type, year, next_value
units, categories	name
items	sku, barcode, name, kind (stock, service, non_stock), unit_id, category_id, price, tax_code_id, reorder_point, reorder_qty, preferred_supplier_id
customers, suppliers	code, name, phone, email, tax_number, payment_terms_days, credit_limit (customers)
warehouses, registers	name; registers have warehouse_id
cash_shifts	register_id, user_id, method_id (the cash drawer), opened_at, closed_at, opening_cash, counted_cash, expected_cash
sales	customer_id, register_id (empty for opening invoices), shift_id, subtotal, discount, tax, rounding, total, due_date, is_opening
sale_lines	item_id, qty, price, discount, tax_code_id, net_amount, tax_base, tax_rate, tax_amount, unit_cost
sale_payments	sale_id, method_id, amount, reference, settlement_id
customer_receipts, receipt_allocations	customer_id, method_id, shift_id (the drawer, for cash), amount; sale_id, amount
sales_returns, sales_return_lines, sales_return_refunds	sale_id, shift_id, refund_method_id (used first), subtotal, tax, rounding, total, applied_amount (lowers the unpaid invoice first); sale_line_id, qty, restock, net_amount, tax_amount, cost; method_id, amount, settlement_id
purchase_orders, po_lines	supplier_id; item_id, qty, price
goods_receipts, receipt_lines	po_id, supplier_id, warehouse_id; po_line_id, item_id, qty, cost
supplier_bills, bill_lines	supplier_id, supplier_ref, due_date, tax_creditable, method_id and warehouse_id (paid at once), total, is_opening; receipt_line_id (goods received before), item_id, account_id (services), qty, price, tax_code_id, net_amount, tax_base, tax_rate, tax_amount
supplier_payments, payment_allocations	supplier_id, method_id, amount; bill_id, amount
purchase_returns, purchase_return_lines	supplier_id, bill_id, total; receipt_line_id, item_id, qty, credit_price, net_amount, tax_amount
stock_movements	item_id, warehouse_id, qty, value, source_type, source_line_id
stock_balances	item_id, warehouse_id, quantity, total_value
stock_counts, transfers and their lines	warehouse_id or from/to, is_opening (counts); item_id, expected_qty, counted_qty or qty, unit_cost (opening)
money_entries	kind (expense, cash transfer, capital, drawings, opening balance, supplier refund, bad debt, tax payment), from_account_id, to_account_id, amount, supplier_id, sale_id, tax_settlement_id, note
settlements	method_id, bank_account_id, gross, fee, net
bank_reconciliations, reconciliation_lines	account_id, statement_date, statement_balance, undone_at; journal_line_id
tax_settlements	from_date, to_date, output, input (claimed), due, is_opening. What is paid follows from the money entries
year_closes	year, net_profit, drawings
alerts	kind (mismatch, job failed, reorder), subject, message, resolved_at
journal_entries	entry_date, period_id, source_type, source_id, rule_version, is_closing, memo
journal_lines	entry_id, account_id, debit, credit, customer_id, supplier_id
Statuses are draft, posted and reversed. Purchase orders use draft, approved, partial, closed and cancelled. Paid state on invoices and bills is derived from allocations. Periods are open or closed.
Tax
• The rate applies to a taxable base: the net price after discount, times base_numerator / base_denominator. Ordinary goods under PPN use 12% on 11/12.
• Round the base, then the tax. Net price plus tax is always the amount paid.
• Documents store the net price, base, rate and tax of each line.
• Output tax is charged only when the document date is within the company’s registration for PPN. Otherwise the whole price is revenue.
API
• REST under /api/v1, JSON, with money and quantities as strings.
• Lists use cursor, limit, from, to and q.
• Every posting request requires an Idempotency-Key header. Reusing a key with a different body returns 409.
• Errors use 400 validation, 401, 403, 404, 409 conflict and 422 business rule.
• Zod schemas in packages/shared define requests and responses and generate OpenAPI.
Module	Endpoints
Identity	/signup, /login, /logout, /password-reset, /totp, /users, /invitations
Catalog	/items, /units, /categories, /customers, /customers/choices, /suppliers, /warehouses, /registers, /imports
Sales	/shifts, /shifts/{id}/close, /sales, /sales/{id}/void, /sales-returns, /sales-returns/returnable, /invoices, /customer-receipts, /settlements, /settlements/unsettled
Purchasing	/purchase-orders, /goods-receipts, /supplier-bills, /supplier-bills/unbilled, /supplier-payments, /supplier-payments/open, /purchase-returns, /purchase-returns/returnable
Inventory	/stock, /stock-counts, /transfers, /opening-stock
Accounting	/accounts, /tax-codes, /tax-registration, /go-live, /company-settings, /payment-methods, /periods, /journals, /money-entries, /bank-reconciliations, /bank-reconciliations/unreconciled, /bank-reconciliations/{id}/undo, /tax-settlements, /tax-settlements/next, /year-closes, /opening-invoices, /opening-bills, /opening-tax
Alerts	/alerts with state=open or resolved
Reports	/reports/{name} with format=json or csv, and for csv language=id (semicolons, decimal commas, Indonesian words) or en (the default): trial-balance, balance-sheet, receivables-aging, payables-aging and stock-valuation at the end of a day (to); profit-and-loss, cash-flow, journal, ledger (accountId), stock-card (itemId), sales-summary, purchase-summary and tax-summary for a span of days (from, to)
Platform	/platform/tenants with suspend, resume, export and delete actions. Export asks the owners by email to download the data. /export, for owners: all data of the company as a zip file of CSV tables, with the same choice of language
Documents are posted with POST /{resource}/{id}/post and reversed with /reverse. A POS sale posts in one request.
Screens
Area	Screens
Public	Landing page, at the start address for people who are not signed in
Overview	The start page after signing in: what needs attention, and for those who see reports the result of the month, sales of the last 7 days and the balance
Access	Signup, login, password reset, two-factor, users
Setup	Company settings, opening balances, accounts, tax codes, payment methods, periods, warehouses, registers
Catalog	Items, partners, CSV import
POS	Open shift, sell, receipt, return, close shift
Sales	Sales list, invoices, customer receipts, settlements
Purchasing	Orders, receipts, bills, payments, returns
Inventory	Stock list and card, counts, transfers
Accounting	Journals, money entries, bank reconciliation, tax settlement, year-end, reports, alerts
Platform	Tenant list and actions
Permissions
Action	Owner	Accountant	Manager	Cashier
Sell, own shift, draft return	Yes	No	Yes	Yes
Approve return, void sale	Yes	No	Yes	No
Items, partners, purchasing, stock	Yes	View	Yes	View items
Journals, money entries, periods, tax, bank	Yes	Yes	No	No
Financial reports	Yes	Yes	No	No
Users and company settings	Yes	No	No	No
Supplier payments need Owner or Accountant. Customer receipts need Owner, Accountant or Manager. Anyone who sells can sell on credit, up to the credit limit, and look up customers by code and name only. Platform administrators manage tenants and cannot read tenant business data through the app. They are made and unmade on the server.
Suspended companies
A suspended company is read-only for everyone in it, and its owners can download the data. It can be deleted once it was suspended for 30 days and its owners were asked 30 days ago to download the data, or have done so since. Deleting removes all its records for good, and the accounts of people who were in no other company.