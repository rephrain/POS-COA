# Progress

Tick a task only when its "Passes when" condition in plan.md is met.

## Phase 0: Foundation

- [x] T01 Workspace, strict TypeScript, lint, Vitest
- [x] T02 Docker Compose, PostgreSQL, migration runner
- [ ] T03 CI pipeline and image build
- [x] T04 App shell, API conventions, idempotency, shared types

## Phase 1: Identity and tenancy

- [x] T05 Database roles, tenant tables, RLS helper
- [x] T06 Login, sessions, TOTP, rate limit
- [x] T07 Role permissions and audit log
- [x] T08 Automatic isolation test over all tenant tables
- [x] T09 Users, invitations, password reset, email

## Phase 2: Accounting core

- [x] T10 Accounts, system roles, tax codes, payment methods
- [x] T11 Journal tables, numbering, database guardrails
- [x] T12 Posting engine and reversals
- [x] T13 Signup and tenant provisioning
- [x] T14 Periods, manual journals, expenses, cash transfers, capital and drawings

## Phase 3: Catalog and inventory

- [x] T15 Items, services, units, warehouses, registers; extend provisioning
- [x] T16 Customers and suppliers
- [x] T17 Stock ledger and average costing
- [x] T18 Counts, adjustments, transfers
- [x] T19 CSV import and opening stock, cash and bank

## Phase 4: Purchasing

- [x] T20 Purchase orders and goods receipts
- [x] T21 Supplier bills and price differences
- [x] T22 Supplier payments, returns and credits
- [x] T23 Direct cash and service purchases

## Phase 5: Sales

- [x] T24 Sale API: price, discount, tax, rounding, stock, journal
- [x] T25 POS screen with barcode input
- [x] T26 Receipt printing, 58 and 80 mm
- [x] T27 Cash shifts and sale void
- [x] T28 Settlements and bank reconciliation
- [x] T29 Sales returns and refunds
- [x] T30 Credit sales, receipts, credit limit, bad debt

## Phase 6: Reports and automation

- [x] T31 Ledger, trial balance, P&L, balance sheet
- [x] T32 Cash flow, aging, stock and summary reports, CSV
- [x] T33 Tax settlement, year-end close, opening invoices and bills
- [x] T34 Reconciliation, reorder, period jobs and alerts

## Phase 7: Release

- [x] T35 Platform admin: suspend, export, delete
- [x] T36 Production Compose, tunnel, secrets
- [x] T37 Backup, WAL archiving, restore
- [x] T38 Monitoring, load and security tests
- [ ] T39 User guide, runbook, pilot tenant

## Phase 8: Indonesia

- [x] T40 Language and numbers
- [x] T41 Receipts
- [x] T42 Emails and accounts
- [x] T43 Excel files
- [x] T44 Guide and rehearsal

## Phase 9: Public page

- [x] T45 Landing page
- [x] T46 New design of the landing page

## Phase 10: One design

- [x] T47 The design of the landing page in the whole app

## Notes

- **T03**: CI passes on GitHub. Still open: make the `check` and `image` jobs required on `main`. Until then nothing blocks a merge.
- **T05**: new tenant tables call `protect_tenant_table('name')` and grant `pos_app` access in the migration that creates them.
- **T05**: to add a foreign key to an existing tenant table, lift FORCE RLS around it as `0002_tenancy.sql` does. Otherwise the check of existing rows can miss other tenants' rows.
- **T05, for the Phase 1 review**: `tenants`, `users` and `memberships` have no RLS, because login reads them before a tenant is known. A lint rule limits `@pos/db/platform` to the identity and tenancy modules, but it cannot catch raw SQL.
- **T05**: status values are not in the spec. Chosen: tenants `active`/`suspended`, users `active`/`disabled`. Memberships also have `active`, because rows that authored records cannot be deleted.
- **T06**: `request.auth` is set only when the session is live, two-factor is done where required, and a company is chosen. Routes must use it, never tenant or user IDs from the request.
- **T06**: endpoints added beyond the spec, which the screens need: `GET /session`, `PUT /session/tenant`, `POST /totp/verify`. Status 429 was added for rate limits.
- **T06**: limits chosen: sessions last 12 hours; 10 logins per account and address, 100 logins per address and 10 codes per user, each per 15 minutes; 1,200 requests per company per minute. Counts are in memory, so they assume one app process.
- **T06, decided 2026-12-31**: someone who loses their authenticator uses a one-time recovery code (8 are shown at setup) through `POST /totp/recover`, then must set up a new authenticator. The old one stays valid until the new one is confirmed.
- **T07**: every API route sets `config.access` to `public`, `session`, `platform` or a permission from `packages/shared/src/permissions.ts`. The app does not start if one is missing. Reuse `can()` to hide buttons in the web app.
- **T07**: every change to a tenant record calls `writeAudit` in its transaction. Nothing uses it yet; T09 is the first. The spec has no endpoint or screen for reading the log.
- **T08**: `packages/db/test/tenant-tables.test.ts` finds every table by itself and tries to cross tenants on it. A table is exempt only if listed in `PLATFORM_TABLES`; review any addition there like a policy change.
- **T08, for T34**: pg-boss creates its own schema, which this test will report. Decide then how to exempt it.
- **T09**: endpoints added beyond the spec: `/password-reset/confirm`, `/invitations/lookup`, `/invitations/accept` and `/invitations/{id}/cancel`. Status 503 means an email could not be sent.
- **T09**: invitation links last 7 days and reset links 1 hour. Passwords need at least 12 characters. `user_tokens` was added to `PLATFORM_TABLES`, because a link is opened before a company is known.
- **T09, for T34**: emails are sent directly by the app and not retried. Move them to the job queue when it exists.
- **T10**: `/tax-codes` and `/payment-methods` were added; the spec lists their tables and screens but no endpoints. Every role can read them, because items and sales use them. Owners and accountants change them.
- **T10**: contra accounts (drawings, sales returns, sales discounts) are stored as `equity` or `revenue` and simply carry a debit balance. Reports must show them that way.
- **T10**: control accounts take no sub-accounts, because entries there would break the match with detail records. An account keeps its type and parent. A tax code keeps its rate, and a payment method its kind and account, because past documents refer to them.
- **T10, for T35**: `account_roles` blocks deleting accounts, so deleting a tenant must remove its roles first.
- **T11**: a source can have only one journal entry. The architecture also puts the rule version in that unique key; it was left out, because a source could then be posted twice after the rules change.
- **T12**: documents call `post` and `reverse` in `modules/accounting/posting`, with amounts already rounded by `roundMoney`. The engine refuses finer amounts instead of rounding, so the document and the journal cannot differ.
- **T12**: a sale's revenue and cost lines go into one entry. A reversal is stored as `<type>_reversal` with the same source ID, so an event can be reversed only once.
- **T12**: chosen accounts are checked. Money must move through Cash, Bank or Clearing or their sub-accounts, as each rule allows. Expenses may use Operating Expenses, its sub-accounts, or an expense account the tenant added.
- **T12, for the accountant**: the expected journal lines for each row of the posting table are in `apps/api/test/posting-rules.test.ts`.
- **T11, for T35**: triggers stop even the table owner from deleting journals. Deleting a tenant needs a reviewed way around them.
- **T13**: signup first sends a link to the email address (valid 1 day), then creates the company from it. Otherwise someone could register another person's address and receive their later invitations. Endpoints added: `/signup/lookup` and `/signup/complete`.
- **T13**: `provisionTenant` creates everything in one transaction. T15 adds the warehouse and register there. Number sequences start by themselves with the first document.
- **T14**: periods are calendar months. A new one must be next to an existing one, so there are no gaps. A closed period can be opened again; T33 must decide whether that still holds after the year-end close.
- **T14, for T34**: a new company starts with only the current month. Until T34 opens periods automatically, someone must open each new month on the Periods screen, or posting stops.
- **T14**: a manual journal posts in one request, because the spec has no table that could hold a draft. Money entries are drafted, edited, posted and reversed like other documents.
- **T14, for later documents**: use `protect_document()` on every document table. A posted row can then only become `reversed`. A reversal is a new, posted row with its own number and `reverses_id`; its journal entry belongs to the original.
- **T14**: amounts with more decimals than the company uses are refused even if they are zeros (`assertDecimals`). Otherwise "1.000", typed for a thousand rupiah, would become 1.
- **T14**: only the document can reverse its journal. `/journals/{id}/reverse` accepts manual journals only.
- **Accountant review, 2026-12-31, applied** (migration `0011`, posting rules version 2): 12 accounts added; tax is settled at period end and paid later through Tax Payable; opening tax and opening unbilled receipts; count gains go to Inventory Shrinkage; drawer differences are separate from rounding; manual journals are numbered `JV`; reopening a month needs a reason.
- **Accountant review, already covered**: an unbilled return clears GRNI at receipt cost with the difference in PPV; a return of a discounted sale posts Sales Returns net of the discount; card refunds credit Clearing; negative stock is blocked and leftover value is cleared at zero quantity; the share on hand is the smaller of on-hand and received quantity.
- **Accountant review, open, not approved yet**: these change the spec, so each needs a decision before its task.
  - Left out of T19: clearing and locking Opening Balance Equity; stock taken by the owner or given away; freight-in.
  - Before T21: tax that cannot be credited goes into cost; tax invoice number and status; the claim deadline.
  - Before T27 to T30: drawer differences per cashier; matching each payout to Clearing.
  - After T31: the reporting standard, with a bad-debt allowance and inventory write-downs if SAK EP. The reports name no standard. Net sales and PPV in cost of sales are done.
  - Before T33: no reopening after the tax return is filed; settle only the input tax claimed.
  - No task yet: second approval above an amount, limits on manual posting to 3200 and 3900, equity accounts for a PT, regional restaurant tax.
- **PPN settings, approved 2026-12-31** (migration `0012`, before T15): tax codes have a taxable base as a fraction, and the company has PPN registration dates. The dates are on the Tax codes screen, because there is no company settings screen yet. Owners change them; everyone can read them.
- **PPN, for T21 and T24**: use `calculateTax` with `isTaxRegistered(taxRegistration, docDate)` for every line, and store its net, base, rate and tax. It charges no tax when the company is not registered; tax on a purchase is then still billed and goes into cost.
- **PPN, for the tax adviser**: the base is rounded before the tax is worked out, and per line. Confirm this matches the tax invoice.
- **T15**: signup also creates a main warehouse and a first register, and migration `0013` adds them to existing companies.
- **T15**: an item's kind is fixed once created. Unit and category are optional; a tax code is required. SKUs differ by more than case, and barcodes are unique, also among inactive items.
- **T16**: customers and suppliers have a code that is unique per company, ignoring case. Cashiers cannot read them, as the permission table says.
- **T16, for T20 to T30**: pass `customerId` or `supplierId` to `post`, and the receivable or payable lines carry it. Reversals copy it. It is optional in the engine, so each document must have its own test that it is set.
- **T17**: only `moveStock` in `modules/inventory/stock.ts` writes stock, and lint enforces it through `@pos/db/stock`. Documents call it in their own transaction and post the values it returns, so stock and journal get the same amounts.
- **T17, for T19 to T29**: call `moveStock` or `reverseStock` once per transaction, with every line. A second call can deadlock.
- **T17**: leave out the value for stock going out at average cost. Give it for stock coming in, for undoing a movement at its own cost, and with quantity 0 for a price difference. If undoing would leave value without stock, or less than nothing, it is refused (`stock_value`).
- **T17**: a warehouse with stock cannot be deactivated, and an inactive one takes no movements. An item with stock can still be deactivated; its stock stays in the list.
- **T17**: added `GET /stock/{item}/movements` for the stock card. Cashiers cannot see stock, because it shows costs.
- **T18**: there is no separate adjustment document, because the spec has none. Stock is adjusted with a count of only the items that are wrong, with the reason in the note.
- **T18**: a count line keeps the stock at the moment it was saved, and posting applies the difference, so sales in between are not undone. When a draft is edited, only changed numbers are compared with the stock again.
- **T18**: stock found takes the current average cost. If none is left, it takes the unit cost of the item's last movement in any warehouse. An item that was never received is refused (`no_cost`).
- **T18**: counts and transfers are dated the day they are posted. A count needs an open period for its journal entry; a transfer posts none, so it does not.
- **T18**: numbers are `CNT` for counts and `STF` for stock transfers, because `TRF` is taken by cash transfers. A reversal has a number but no lines; they are those of the original.
- **T18**: a reversal moves stock back at its original value. It is refused if the stock is gone (`insufficient_stock`) or its value no longer fits (`stock_value`). Then a new count or transfer corrects it.
- **T18, for T20 to T29**: line tables use the trigger `protect_document_line('parent_table')`. Insert the document as a draft, then its lines, then post it.
- **T19, spec changed**: opening stock is a stock count with `is_opening` and a unit cost per line, and opening cash or bank is a money entry of the kind `opening_balance`. Added `/opening-stock`, `/go-live` and the Opening balances screen.
- **T19**: only the owner sets the go-live date. It cannot be later than the first entry, and it cannot change while an opening balance is posted. No entry can be dated before it, because the opening balances contain that already.
- **T19**: opening balances are posted from the go-live day on, dated then, and undone on the same date. An account has one opening balance. An item gets opening stock only while it has not moved in that warehouse in any other way.
- **T19**: imports only add records, and never change existing ones. The file is checked completely first; then everything is saved in one transaction, or nothing. Units, categories, tax codes and suppliers must exist. Opening stock becomes a draft.
- **T19**: a quantity or cost such as `1.250` is refused in a file, because it can mean 1250. So are numbers that Excel shortened, such as `8,99E+12`.
- **T19, for T33**: opening invoices, bills, tax and unbilled receipts are still to be built. Date them with `openingDate`. An overdrawn bank account needs a manual journal, because amounts are positive.
- **T20**: a purchase order posts nothing. It gets its number (`PO`) and date when approved, and cannot be edited after that. It can be cancelled until something is received; after that it can only be closed, for when the rest will not come.
- **T20**: posting or reversing a receipt sets the order to approved, partial or closed. Reversing a receipt therefore also reopens an order that was closed by hand.
- **T20**: a receipt (`GR`) takes only ordered items, up to the open quantity, but its cost may differ from the order. Extra or unordered goods need a receipt without an order. An item appears once per order and per receipt.
- **T20**: receipts are dated the day they are posted, like all stock. Goods entered late are therefore dated late.
- **T20, for T21**: prices and costs are per unit and without tax that can be claimed back. The value of a receipt line is `roundMoney(qty × cost)`, the same as its stock movement and its part of GRNI. Bill lines point to `receipt_lines.id`.
- **T20, for T21 and T22**: a receipt can still be reversed at any time. Refuse that once it is billed or partly returned, and lock the receipt before checking.
- **T20, for T23**: orders and receipts take stock items only. Services are bought with a bill.
- **T20, for T34**: low stock can create an order as a draft; use the checks in `modules/purchasing/orders.ts`.
- **T21, spec changed**: `supplier_bills` has `tax_creditable`, `bill_lines` has `tax_code_id` (like `sale_lines`) and the internal `received_value`. Added `GET /supplier-bills/unbilled`, the received goods of a supplier that are still to be billed.
- **T21**: a bill takes received goods only, from one or more receipts of one supplier, whole or in part. Prices on a bill never contain tax, also when the tax code is for prices that do.
- **T21**: tax that cannot be claimed back goes into the cost of the goods, split over units on hand and gone like a price difference. That is the case when the box on the bill is not ticked, or the company is not registered for PPN on the date of the bill.
- **T21**: a price difference counts the units in the warehouse of the receipt. Units transferred elsewhere count as gone, so their share goes to PPV. A lower price never takes out more than the stock is worth; the rest goes to PPV too.
- **T21**: a bill can have any date in an open period, but not before its goods were received. If it changes the value of stock, it must be dated today, because stock cannot be backdated. The same holds for its reversal.
- **T21**: bills for a part take a share of what is left of the receipt, so GRNI ends at exactly zero. A billed receipt cannot be reversed; reverse the bill first.
- **T21, open**: a bill with a price difference cannot be reversed while the stock that took the difference is gone (`stock_value`). It can again once there is enough stock of the item.
- **T21, open**: tax is rounded per line, so a total can be a rupiah off from a tax invoice that rounds once. Decide with the tax adviser whether the tax of a bill can be typed in.
- **T21, open, for the accountant**: tax invoice number, date and status, and the deadline for claiming input tax. A bill keeps the supplier's number, but not yet these.
- **T21, for T22**: refuse reversing a bill once it is paid or its goods were returned. An unbilled return must lower the open quantity in `loadReceived` in `modules/purchasing/bills.ts`.
- **T21, for T23**: bills for services need `receipt_line_id` to be optional; the posting rule takes `expenses` already.
- **T22, spec changed**: returns store their total, item, net price and tax per line. Added `GET /supplier-payments/open` (open bills and credit of a supplier) and `GET /purchase-returns/returnable` (goods of a bill that can still go back).
- **T22**: Accounts Payable always equals open bills less supplier credit. `modules/purchasing/payables.ts` works both out from posted documents; nothing stores a balance. T31 can use it for the payables report.
- **T22**: everything that changes what a supplier is owed calls `lockSupplier` first, then locks receipts, then stock, then takes the number. Keep this order, or two documents can wait for each other.
- **T22**: a return lowers its bill first, up to what is open. The rest is credit. A payment whose bills add up to more than the money takes the difference from the credit; with no money at all it has no payment method and posts no journal.
- **T22**: goods go back at their current average cost, from the warehouse that received them. A difference with the credit goes to PPV. The credit per unit cannot be more than the price on the bill.
- **T22**: a return is dated the day it is posted, like all stock. A payment can have any date in an open period, but not before its bills.
- **T22**: tax goes back in proportion. Returning everything in parts credits exactly what was billed.
- **T22**: a refund is a money entry of the kind `supplier_refund`, and never more than the credit.
- **T22**: undo in the opposite order: a bill cannot be reversed while a payment or return settles it, nor a return whose credit was used.
- **T22, open**: money paid to a supplier before there is a bill (an advance) is refused, as the architecture leaves it out of version 1.
- **T22, for T33**: opening bills must be included in `loadBills`, which they are once they are posted `supplier_bills`.
- **T23, spec changed**: a purchase that is paid at once is a supplier bill with a payment method (`method_id`), and the warehouse where its goods arrive. A bill line for a service has an item and optionally an expense account (`account_id`), and no receipt line.
- **T23**: paid at once, a purchase posts `direct_purchase`: no receipt, GRNI or Accounts Payable. It is never open, and `payables.ts` leaves it out. Goods that were received before are paid with a supplier payment instead.
- **T23**: stock items on a bill to pay later need a receipt. Services and non-stock items go to Operating Expenses or a chosen expense account, and never move stock.
- **T23**: with stock items, a purchase paid at once is dated today. With only services, it can have any date in an open period.
- **T23**: posting or reversing a purchase paid at once needs the right to change purchasing and to pay suppliers, which only the owner has. A manager can prepare the draft.
- **T23, open**: goods paid at once cannot be returned with a purchase return, because it points to a receipt. The whole purchase can be reversed while the goods are there.
- **T23, for T31**: input tax and purchases of both kinds are in `bill_lines`.
- **T24, spec changed**: added `GET` and `PUT /company-settings`, with a screen for the cash rounding step. Every role reads it, the owner changes it. The other company settings are only shown.
- **T24**: `POST /sales` creates and posts a sale in one request, dated today, with a number like INV-2026-000001. There are no saved drafts. Stock leaves the warehouse of the register.
- **T24**: `priceLine` and `cashDue` in `packages/shared/src/sales.ts` work out a line and the cash rounding. The POS screen (T25) must use them too, or its total can differ from the server.
- **T24**: `price` and `discount` of a line are what the customer sees, so with tax if the price contains tax. `subtotal`, `discount` and `net_amount` of the sale are before tax, as posted. The discount is for the whole line.
- **T24**: only the part paid in cash is rounded, half up to the step. Payments are without change given back, and must match the total exactly less the part on credit.
- **T24, to confirm**: a cashier sells at the price of the item. Only an owner or manager can change a price or give a discount. The permission table does not mention it.
- **T24**: an item with a deactivated tax code cannot be sold.
- **T24**: PPN registration dates cannot change in a way that alters the tax status of a day with posted sales of taxed items, or with bills whose input tax was claimed.
- **T24**: a cashier sees only their own sales. Sales never show costs. `sale_lines.unit_cost` is rounded; returns (T29) must use the value of the stock movement.
- **T25, API changed**: `GET /items?code=` finds the item with exactly this barcode or SKU. A scan uses it, and a barcode goes before a SKU. Part of a code or name only shows choices, so an unknown barcode never adds another item.
- **T25**: the Sell screen is in `apps/web/src/pos.tsx`. Scans are queued and looked up in order. Enter in another field goes back to scanning and never completes a sale, because scanners end with Enter.
- **T25**: when a sale gets no answer, the screen keeps it in the browser tab and only offers to send the same sale with the same key again, also after a reload. So it cannot be sold twice. Closing the tab loses it.
- **T25**: the screen does not show the quantity left, because cashiers cannot see stock. The server refuses what is not there and says how much is left.
- **T25**: the screen works with one cash method per sale. The register is remembered on the device.
- **T26**: receipts are in `apps/web/src/receipt.tsx`. They print from the browser on 58 or 80 mm paper, remembered on the device. The page is as long as the receipt. The printer settings of the computer must use the same paper, without headers and footers.
- **T26**: lines show the price as the customer saw it. Tax that is added to prices is a line of its own; tax inside prices is named below the total.
- **T26**: cash received and change are printed only right after the sale, because they are not stored. A reprint shows the amounts paid.
- **T26**: a receipt uses the current names of the company, items and payment methods, so a reprint after a rename shows the new name. Amounts never change.
- **T26**: the sample receipts were approved on 2026-12-31.
- **T26, open**: a receipt has no company address, phone or tax number, because the spec has no fields for them. The text and the way numbers are written are English.
- **T26**: added the Sales screen, a list that is searched by number or note. A cashier sees only their own sales. `/sales` now also returns `postedAt`.
- **T27, spec changed**: `cash_shifts` has `method_id`, the cash payment method of the drawer. Cash sales of the shift must use it, so the expected cash belongs to one account and a difference is posted there. Added `POST /shifts/{id}/close`; a shift is opened with `POST /shifts`.
- **T27**: selling needs the seller's own open shift. `POST /sales` takes `shiftId`, which decides the register. One open shift for each person and each register. A shift may pass midnight; a difference is dated the day of closing.
- **T27, confirmed**: a manager or the owner can close the shift of someone else, so a register is not blocked when a cashier has left. The audit log shows who did.
- **T27**: the expected cash is the opening cash plus the cash of sales that were not voided. It is hidden until the count is saved. The opening cash is only a count and posts nothing.
- **T27, open**: cash taken out of the drawer during a shift, with a money entry or a cash transfer, is not in the expected cash, so it shows as short. Take it out between shifts, or decide on a way to record it.
- **T27**: a void is a sale without lines, numbered `VOID`, that reverses the entry and puts the goods back at the cost they left with. Exclude rows with `reverses_id` and the status `reversed` in sums (T31).
- **T27**: a register cannot move or be deactivated, nor its cash method be deactivated, while a shift is open there.
- **T27**: lock order for sales: company, shift, sale, register, items, payment methods, stock, number, period.
- **T28, spec changed**: added `GET /settlements/unsettled` (payments that wait for a payout), `GET /bank-reconciliations/unreconciled` (entries on no statement yet) and `POST /bank-reconciliations/{id}/undo`, with `undone_at`.
- **T28**: `POST /settlements` creates and posts at once. The gross amount is the sum of the chosen payments of one method, the fee is what did not arrive. So Clearing always equals the payments without a settlement. Reversing a settlement lets go of its payments.
- **T28**: a sale with a settled payment cannot be voided. Lock order: sale, payments, number, period.
- **T28**: a reconciliation posts nothing. It is saved only when earlier statements plus the ticked entries equal the statement balance exactly. Missing bank fees or interest are entered first as a money entry or journal. Only the last statement of an account can be undone.
- **T28**: `modules/accounting/posting/queries.ts` reads the bank lines, because only the posting engine may use the journal tables.
- **T28, open**: money that reached Clearing in another way, such as an opening balance, a journal or a cash transfer, has no payment to choose. Move it to the bank with a cash transfer.
- **T28, open**: a provider that keeps more than it pays out, such as with chargebacks, needs a journal.
- **T28, for T34**: check that Clearing equals the unsettled payments less the unsettled refunds, for companies without other entries on it.
- **T29, spec changed**: a return also stores its shift and amounts, and its lines store their price, tax and cost. The new table `sales_return_refunds` holds the money given back per payment method, because a sale can be paid in several ways. `refund_method_id` is the one used first. Added `GET /sales-returns/returnable` (what of a sale can still come back).
- **T29**: a cashier drafts, an owner or manager approves with `/post`. Everything is worked out again then. Drafts hold nothing back, so two drafts of the same goods can exist, but only one can be approved.
- **T29**: price, tax, cost and cash rounding are worked out for all returned units of a sale together, less what came back before. So returning everything in parts gives back exactly what was paid and what the goods cost.
- **T29**: never more is refunded by a method than was paid with it. Cash comes from the drawer of the shift of the return, whichever drawer took it, and lowers the expected cash of that shift.
- **T29**: goods come back into the warehouse of the register of that shift, at the cost they left with. Damaged goods leave again at the average cost, as `sales_return_damaged`.
- **T29**: a return is reversed like a void: only while its shift is open, and before its refund is settled. A sale with a return cannot be voided.
- **T29**: a card refund is listed with a negative amount in `/settlements/unsettled`. A payout must stay above zero, so refunds alone wait for a later payout.
- **T29**: lock order: return, shift, sale, refunds, stock, number, period.
- **T29, open**: a cashier can only return sales of their own, because they see no others. An owner or manager handles the rest.
- **T29, open**: a return prints no receipt.
- **T36**: behind the tunnel or Caddy, configure Fastify `trustProxy`. Otherwise every visitor shares one address and one login limit. Set a real `APP_SECRET_KEY`, back it up separately, and leave `INSECURE_COOKIES` unset. Set `PUBLIC_URL`, `MAIL_FROM` and an `SMTP_URL` that uses TLS (`smtps://`), and leave out the test mailbox.
- **Versions**: TypeScript stays on 6.0 until typescript-eslint supports 7.
- **T30, spec changed**: `customer_receipts` stores the shift whose drawer took the cash, and `sales_returns` the part that lowered the invoice (`applied_amount`). Added `GET /invoices` (sales on credit and what is open) and `GET /customers/choices` (code and name only, for cashiers). New permission `receive_payments` for owner, accountant and manager.
- **T30**: `test('the full golden scenario')` in `apps/api/test/receivables.test.ts` runs all 11 steps through the API and closes the shift. T31 can build its reports on it.
- **T30**: Accounts Receivable always equals the open invoices. `modules/sales/receivables.ts` works that out from posted documents; nothing stores a balance. Everything that changes it holds the customer row first. T31 can use it for the receivables report.
- **T30**: a sale names a customer only when part of it is on credit. The part on credit is not rounded. Due date: sale date plus the payment terms, where 0 days means due at once. A credit limit of null means no limit, and 0 means no credit.
- **T30**: a receipt is posted by one request and always equals its allocations, because customer deposits are out of scope. It is cash or bank only: `/settlements` knows only card payments of sales.
- **T30**: cash into a drawer with an open shift must name that shift and is dated today. It counts in the expected cash. A reversal names the drawer that gives the money back, which can be a later shift.
- **T30**: a return lowers the invoice first, then refunds by the methods it was paid with, also later. Undo in the opposite order: a receipt cannot be reversed after its invoice was refunded, nor a sale voided once collected or written off.
- **T30**: a bad debt is a money entry. An invoice with a write-off takes no returns until that is reversed. If the customer pays after all, reverse the write-off, then record the payment.
- **T30**: lock order: shift, sale, customer, then items and stock as before.
- **T30, open**: ask the accountant whether a debt that is paid after its year was closed may be recovered by reversing the write-off, and how output tax on bad debts is treated. Bad debt now posts the whole open amount, including tax.
- **T30, for T33**: `sales.is_opening` still has to be added.
- **T31**: reports are in `modules/reporting`. They read journal lines only, with plain SQL, and store nothing. The server decides the layout, so the CSV of T32 can use the same functions.
- **T31**: an account belongs to the group of its role, or of the nearest account above it with a role. Revenue without a sales role is other income, and expenses without a cost role are expenses. Interest and income tax are ordinary expenses, because their accounts have no role.
- **T31**: Profit and Loss leaves out entries with `is_closing`; all other reports include them. T33 must set `is_closing` on the year-end entry and move revenue, expenses and drawings into Retained Earnings. `reports.test.ts` checks this with a hand-made closing entry.
- **T31**: the year is the calendar year. The Balance Sheet shows results of earlier years separately until they are closed.
- **T31**: ledger balances are positive on the normal side of the account type, so contra accounts are negative. Its lines and totals come from one statement.
- **T32, spec changed**: nine more report names in `docs/spec.md`, each with `format=json` or `csv`. All need `view_reports`.
- **T32**: aging, summaries and stock are added up from documents and movements, not from the journal, and each report compares itself with its control accounts in `checks`. The screen shows a difference as a mistake in the app. `checkReports` in `apps/api/test/helpers.ts` compares all of them; call it in tests of new documents.
- **T32**: a document counts on its own date and its reversal on the date of the reversal, so undoing something later does not change a report of an earlier day. Only a document with an earlier date does.
- **T32**: aging counts days past the due date, per partner. Credit with a supplier that no bill used yet has its own column.
- **T32**: cash flow uses the direct method. Money between cash and bank accounts is no flow, card sales count once settled, and a manual journal is split over the accounts it was for. So loans and equipment are listed by account under Other.
- **T32**: the summaries follow the documents. Journals typed in by hand and bad debts are not in them.
- **T32**: stock movements always have the date of their journal entry. Keep that so, or the valuation of an earlier day no longer matches.
- **T32**: a CSV has all lines, also of paged reports. It uses commas and decimal points, and text that a spreadsheet would run as a formula gets a leading quote.
- **T32, open**: Excel with Indonesian settings expects semicolons and decimal commas, so it may need the import dialog.
- **T32, for T33**: opening invoices and bills must be in the aging reports, but not in the sales, purchase and tax summaries. The checks there look only at the events of sales and purchases. Add tax settlement to `ACTIVITIES` if it gets a new event.
- **T33, spec changed**: new table `year_closes`; `tax_settlements` has `due` and `is_opening`, and no `paid` and `bank_account_id`, because tax is paid with money entries of the new kind `tax_payment`, also in parts. New endpoints `/tax-settlements/next`, `/year-closes`, `/opening-invoices`, `/opening-bills` and `/opening-tax`. `sales.register_id` is empty for opening invoices.
- **T33**: these documents are posted by one request (`modules/accounting/posted-documents.ts`) and reversed on their own date, as if they had never been there. Owners and accountants only.
- **T33**: a settlement takes everything on Output and Input Tax up to its last day that was not settled yet, also what was entered late. The accountant enters the input tax claimed; the rest carries forward. Only the last one can be reversed, and only when it is not paid. It needs an open period.
- **T33**: posting rules version 3: a tax balance on the other side, after returns, moves along with the settlement.
- **T33, answers T14**: closing a year closes all its months, and the months before it. None can be opened, and no month added there, until the close is reversed with a reason. Years are closed in order and reversed in the other order. December is opened inside that transaction only.
- **T33**: December's tax must be settled before the year is closed, because the settlement is dated 31 December. Otherwise January's settlement takes it along.
- **T33**: opening invoices are `sales` with `is_opening` and without lines, and opening bills are `supplier_bills` with `is_opening`. They are in the invoice, payment and aging lists, and not in the lists and summaries of sales and purchases. `visibleTo` and `PayableKind.where` keep them out.
- **T33**: goods received before go-live and not billed yet have no opening document. Leave them out of the opening stock and enter a goods receipt; the books are then the same.
- **T33, for T34**: TAX_DUE equals the due amounts of standing settlements less their payments.
- **T33, for T35**: `close` in `year-closes.ts` can be called by the job. It refuses a year that is not over or not in order.
- **T33, open**: ask the accountant whether a month must stay closed after its tax return was filed. Now it can be opened again with a reason, unless its year is closed.
- **T34, spec changed**: new table `alerts`, endpoint `GET /alerts` and screen Alerts; `tenants.period_lock_days`, set under Company settings; `periods.reopened_on`. New service `worker` in Compose, from the same image.
- **T34**: pg-boss 12.43.0 keeps its queue in the schema `pgboss`. `installJobs` in `packages/db/src/jobs.ts` creates it as `pos_owner` with every migration; the worker runs as `pos_app` and cannot change tables. `packageExtensions` in `pnpm-workspace.yaml` keeps one copy of Drizzle; change the version there too when updating pg-boss.
- **T34, answers T08**: the isolation test leaves out the schema `pgboss`, because the queue is not per company. Jobs may hold only ids. `jobs.test.ts` checks that.
- **T34**: the worker looks every hour, and when it starts, for companies where a new day began in their time zone. Each job in `apps/api/src/jobs/daily.ts` is one transaction per company and day, with an idempotency key such as `daily reorder 2027-01-31`. A new daily job is one more line in `JOBS`.
- **T34**: what the app does by itself is recorded under the user `automatic@pos.invalid`. It is disabled, its membership is inactive, and it is not in the list of users.
- **T34**: the nightly check compares the trial balance, each entry, Accounts Receivable, Accounts Payable, Inventory, Goods Received Not Invoiced, Tax Payable, and the stock balances with their movements, in one database snapshot. It corrects nothing. `checkBooks` in `apps/api/test/helpers.ts` runs it in tests; call it in tests of new documents.
- **T34**: an alert stays open until the check no longer finds its cause, and nobody can dismiss it. People get one email when it opens: owners and accountants about the books and failed jobs, owners and managers about items. The queue retries emails for about a day.
- **T34**: an item is ordered when what is on hand in all warehouses plus what is on order, drafts included, is at or below its reorder point. The draft has whole lots of the reorder quantity and the last cost, or 0. A cancelled draft comes back the next night while the item is low.
- **T34**: months open a week early. They close by themselves only if the company set a number of days, counted again after someone reopens one. Then a year is closed too once all its months are, unless someone reversed its close.
- **T34, T09 not changed**: invitations, signup and password links are still sent directly. In the queue, those secret links would be stored readable in the database, and people see at once when sending fails.
- **T34, T28 not added**: Clearing is not checked, because manual entries on it are allowed and would raise false alerts.
- **T34, for T38**: the worker logs one JSON line per job. Watch for `"level":"error"`, and for a worker that logs nothing for a day.
- **T35, spec changed**: new table `platform_log`; `tenants.suspended_at` and `exported_at`; endpoints `/platform/tenants/{id}/resume` and `/export`; the rules for deleting under Suspended companies in `docs/spec.md`.
- **T35**: `withTenant` makes the transaction read-only in PostgreSQL while the company is suspended, so new code is covered without doing anything. The access check refuses changes earlier, with the code `suspended`. `platform.test.ts` calls every route of the API. A change that was already running when the company was suspended still finishes.
- **T35**: administrators may not see business data, so their export action only sends the owners an email. The owner downloads the file under Company settings, also while suspended.
- **T35**: the download has every table with RLS except `idempotency_keys`, found in the database, so new tables are included. It is written to a temporary file first; the app needs a writable `/tmp` with room for it. An archive over 4 GB is refused.
- **T35, answers T10 and T11**: `delete_tenant` in migration 0029 deletes everything with the company's `tenant_id` in one statement, also from new tables. It runs as `pos_owner`. The triggers that protect posted records let only that function through (`is_deleting`). **A new trigger that stops deletes must call `is_deleting` too**; `delete-tenant.test.ts` fails if it does not.
- **T35**: 30 days is `suspension_period()` in migration 0029. `suspended_at` is set by a trigger, so the app cannot make a suspension older.
- **T35**: make the first administrator with `platform-admin.ts grant`, see `README.md`. The account must exist.
- **T35, for T36**: give the app container a writable `/tmp`, and a proxy timeout that suits a large download.
- **T35, for T37**: a deleted company is still in the backups until those expire. Decide how long they are kept, and delete the company again after restoring an older backup; `platform_log` in the newer database tells which.
- **T35, open**: ask the tax adviser how long the operator itself must keep the books of a company that leaves. Indonesian tax law asks the company to keep them for 10 years, so the email tells the owners to keep the file.
- **T36**: `deploy/production.yaml` is separate from the local `compose.yaml` and has its own project name, `pos`. No service publishes a port. The database is only in the network `data`, which has no way out; the tunnel is only in `web`.
- **T36**: `deploy/check-production.sh` runs in CI. It starts the stack with throwaway secrets and tries the database from the networks of the tunnel and of email. `production.test.ts` checks the files. Neither starts the tunnel, which needs a real token.
- **T36**: a secret is a file named by `<NAME>_FILE` (`packages/db/src/settings.ts`), so it is not in `docker inspect`. The files are readable inside the containers; the folder around them keeps others on the server out. Each service gets only its own.
- **T36**: with `TRUST_PROXY: uniquelocal` the limits on signing in count the last address in `X-Forwarded-For` that is not private. Cloudflare adds the real visitor there. Only safe while the app has no port. Turn off Cloudflare's Remove visitor IP headers.
- **T36**: the app stops if `PUBLIC_URL` is not https, unless `INSECURE_COOKIES` is set.
- **T36**: Cloudflare gives up when an answer takes too long to start, about 100 seconds. A download of 400,000 rows took 1 second and a deletion 9.
- **T36, for T37**: back up before `migrate` in every update. The superuser password is in `postgres_password`. Back up the folder with secrets separately from the database. The network `data` has no internet, so an off-site copy needs another one.
- **T36, for T38**: security headers such as HSTS and a content policy are not set yet. Limits on memory are not set either.
- **T36, open**: the architecture builds the image in CI. Now the server builds it, because publishing it needs a registry that was not chosen. `POS_IMAGE` can name a published one.
- **T37, spec changed**: new table `backup_runs`, about the whole database and without a `tenant_id`. The app may only read it; the backup service writes it as the superuser.
- **T37**: pgBackRest keeps two encrypted copies that do not depend on each other: in `BACKUP_DIR`, and in S3 storage elsewhere. The log is sent every 5 minutes, or sooner when 16 MB are full. The `backup` service makes a backup and a dump every night and tests a restore of the off-site copy every month.
- **T37**: the drill is `deploy/check-backup.sh`, also in CI. It sends the log every 10 seconds instead of 5 minutes, and its off-site storage is a container. With `ROWS=14000000 PATIENCE=500` the database was 1.8 GB and the restore took 8 seconds, on a laptop without a real network in between.
- **T37, high, fixed after the release branch was merged**: when the off-site storage could not be reached, pgBackRest stopped after about four files of the log, so the local copy of the log and the local backups stopped too. `pos-pgbackrest-archive` now sends the log to each place on its own. Its name must contain `pgbackrest`, or pgBackRest refuses to make backups.
- **T37**: the off-site log is sent in the background (`archive-async`). This leaves a process behind for a moment, and the database needs `init: true` for that. Without it, PostgreSQL took the end of that process for a crash and restarted.
- **T37**: the drill missed this because it made a backup within seconds after stopping the storage. It now lets ten files of the log wait first, and also tries it the other way round.
- **T37**: while one of the two places cannot be reached, PostgreSQL keeps its log, so the disk fills slowly. The worker reports it after 15 minutes.
- **T37**: when the database stops, it first tries to send the last of its log, up to six times. `archive-timeout=10` for `archive-push` keeps that to about a minute while a storage does not answer. With the usual 60 seconds, Docker killed the database after 2 minutes.
- **T37**: the database is now also in the network `offsite`, only to send its log out. No other service than `backup` and `restore` is in it.
- **T37, answers T35**: backups are kept for 35 days and can go back to the full backup before that, so a deleted company is in them for about 6 weeks. Dumps are kept for 14 days. After restoring an older backup, delete those companies again.
- **T37**: use `deploy/update.sh` for every update. It makes a backup in both places first and changes nothing if that fails.
- **T37**: the test of restoring needs as much free room as the database, next to it. So does a restore, which keeps the old files.
- **T37, for T38**: the worker reports failed and missing backups to platform administrators by email. It cannot do that when the server, the database or the email is down, so something outside the server must watch too. Disk space is not watched yet.
- **T37, not tested**: a real off-site service, a real server and real email. Do a restore on the real server before release, as `docs/plan.md` asks.
- **T38, spec changed**: `backup_runs.kind` can also be `disk`. Reports and downloads of one company wait for each other, and are refused with 429 when too many wait.
- **T38, high, fixed**: downloading the journal of a company with a year of sales used all memory of the app and stopped it for everyone. Long reports are now read in parts and written to a temporary file (`apps/api/src/downloads.ts`). **A report that can list every line needs `whole` in `reporting/routes.ts`, not `toTable`.**
- **T38, high, fixed**: many large reports at once took all database connections, and sales of other companies took 6 seconds. `CompanyTurns` allows 2 reports per company and 4 in all, and 1 and 3 downloads. Use it for new slow work.
- **T38, high, fixed**: `@fastify/static` 9 had a path traversal. npm, `gosu` and old Alpine packages in the images had known vulnerabilities; the images no longer have the first two.
- **T38, medium, fixed**: the limits on signing in counted each IPv6 address. Now a whole /64 counts as one (`visitor`).
- **T38**: no severe finding is open. Accepted: `cloudflared` has a C library with CVE-2026-146838, without a fix yet, which only matters for the Yiddish locale. The database image starts as root and then becomes `postgres`, like the official one.
- **T38, open, medium**: someone with many addresses can try 10 passwords per address for one account. A limit per account would let strangers lock people out. Owners and administrators have two-factor; the others could turn it on.
- **T38**: `apps/api/test/security.test.ts` tries every route of the API: without signing in, from another website, with each role, and with IDs of another company. A new route must be added to `MAY_USE` there by hand.
- **T38**: the content policy allows inline styles, because a receipt sets its paper size that way, but no inline scripts. Unit tests do not notice what a policy blocks, so open new kinds of pages in a real browser. All 53 screens were opened in one, and a receipt was printed.
- **T38**: load test on a laptop with 12 cores and the memory limits of production: 80 registers in 40 companies, 183,000 sales in one of them. With a customer every 1.5 seconds per register and 30 large reports at once, 95% of sales took under 45 ms. Run `deploy/check-load.sh` on the real server too.
- **T38, CI only, approved**: a machine of GitHub was as slow as one core of that laptop, so the load test failed at times with the same code. CI now runs it with `SLACK=4`, 4 times the normal limits. Failed requests, wrong books and too little memory still fail it. Never use `SLACK` on the real server: there the normal limits decide if it is fast enough.
- **T38**: each company can send 1,200 requests a minute. A very large shop could reach that.
- **T38**: the sign of life stops for a day after work failed for good, so a later outage within that day is only seen by the uptime service.
- **T39, not done until a person signs**: `docs/user-guide.md`, `docs/runbook.md` and `docs/pilot.md` are ready. Tick T39 when the accountant has signed the sheet in `docs/pilot.md` after a real week.
- **T39**: the practice week in `docs/pilot.md` was entered in a real browser from start to end. Every figure there is what the app showed and agrees with a calculation by hand. If a posting rule changes, do it again and correct the figures.
- **T39**: the runbook now holds everything about the server that was in `README.md`. Replacing every secret and resetting a lost authenticator were tried on throwaway copies.
- **T39, open**: only someone with access to the database can help an owner who lost both phone and recovery codes, and the app does not record it. Decide if platform administrators should get a button for it.
- **T40**: write every text on a screen as t`…` (or rich`…` with links in it), and its Indonesian in `apps/web/src/indonesian.ts`. The English text is the key. `language.test.tsx` fails if one is missing, also for messages in `apps/api` and `packages/shared`.
- **T40**: the server keeps writing English. The screen finds the translation by pattern (`serverText`), so changing a message means changing its pattern too. Names, notes and accounts that people wrote are never translated; use `noteText` for notes, because the server writes some of them.
- **T40**: the language is kept in the browser, not in the account. Switching loads the page again, because many texts are made once at the start.
- **T40, fixed**: a quantity typed as `1.000` was read as 1. Now each language takes only its own separators: in Indonesian a point groups thousands and a comma starts decimals, and `12.5` is refused. In English `1.000` is refused. `amounts.ts` is the only place that reads what people type; use `toPrice` for unit prices.
- **T41, spec changed**: `tenants` has `address`, `phone`, `tax_number` and `receipt_note`, all empty at first. Owners set them under Company settings; every role reads them, because cashiers print.
- **T41**: a receipt shows the company as it is now, so a reprint after a move has the new address. Nothing of it is stored with the sale.
- **T41**: a return has a receipt once it is approved. Its lines include tax and discount, as the customer paid them. A void, a draft and a reversed return have none.
- **T42, spec changed**: `tenants` has `language`, `id` or `en`. It is chosen when the company is created, first that of the device, and owners change it under Company settings.
- **T42**: the language of the company decides its emails, its receipts and the names it starts with. The screens, and the emails for signing up and a forgotten password, follow the device.
- **T42**: changing the language renames nothing. Companies from before T42 became Indonesian and kept every name; an owner who wants English emails and receipts chooses it once.
- **T42**: emails are written in both languages in `apps/api/src/mail-texts.ts`. The emails to the operator about the server stay English, like the runbook.
- **T42**: account names, and the translations that the server needs too, are in `packages/shared/src/indonesian.ts`. Posting still finds accounts by role, so names never matter to it.
- **T43, spec changed**: reports as CSV and `/export` take `language`. With `id` a file has semicolons and decimal commas, which Excel needs on a computer with Indonesian settings, and the words of a report are Indonesian. Without it the files are as before. The screens ask for the language of the device.
- **T43**: in the file with all data, tables and columns keep the names they have in the database.
- **T43**: an import looks at the file, not at the device. Semicolons mean Indonesian numbers: `25.000` is 25000 and `12.5` is refused. In another file `1.250` can mean two things and is refused, except for money of a company with fewer than 3 decimals, where it can only be 1250.
- **T43**: imports take column names and kinds of items in both languages (`IMPORT_NAMES`), and the empty file is in the language of the device.
- **T44**: the user guide and the pilot with its practice week are in both languages, each with the button names of its own language. Change both files together. `language.test.tsx` fails if a button in an English guide is missing under its Indonesian name in the other.
- **T44**: the practice week was entered in a real browser in a new Indonesian company, with Indonesian buttons and amounts such as 2.000.000. Every figure is the same as in English.
- **T40, open**: the accountant must check the Indonesian terms before the pilot, such as Penyelesaian PPN, Pencairan, Balik, Liabilitas and Prive.
- **T45, spec changed**: people who are not signed in see a public page at `/`, and sign in at `/sign-in`. Every other address still asks them to sign in, as before. After signing out the sign-in form stays.
- **T45**: the browser remembers under `signed-in` that somebody is signed in, only so that the public page does not flash before their company. It gives no access.
- **T45**: every figure on the page is from the practice week in `docs/pilot.md`, and the accounts are those of `template.ts`. If a posting rule or a name there changes, change `landing-week.ts` too (`landing.tsx` before T46). `landing.test.tsx` checks that the examples balance.
- **T45**: the content policy now allows fonts from our own address (`font-src 'self'`). The page has its own font, Host Grotesk (SIL Open Font License), in `apps/web/src/fonts`.
- **T45**: the title and description that search engines read first are in `apps/web/index.html`, in Indonesian, the default language.
- **T45, open**: the app does not serve the user guide, so the page has no link to it.
- **T46**: the page was designed again. `landing-week.ts` holds the 15 events of the practice week. The balances that the page shows after each event are added up from them, and the test compares the end with `docs/pilot.md`. `apps/web/DESIGN.md` describes the design.
- **T46**: `landing-seal.tsx` draws the line patterns from the amounts of an entry. They are decoration, so this is the only place where an amount becomes a floating point number.
- **T46**: two more fonts, Hedvig Letters Serif and Spline Sans Mono (both SIL Open Font License), in `apps/web/src/fonts`. Since T47 the app uses them too.
- **T46**: the button that leads to signing up is now “Start your business” (“Mulai untuk usaha Anda”), also in the guides.
- **T47**: the app now shares its look with the public page. `theme.css` has the fonts and tokens, `style.css` the components of the app (all inside `.app`), and `ui.tsx` the parts that screens are built from. `apps/web/DESIGN.md` describes them. Nothing changed in the API, the database or the rules.
- **T47, spec changed**: the start page after signing in is an overview. It only reads endpoints that existed, and each part asks for the same permission as its own screen.
- **T47**: the menu is in `navigation.ts`, in groups. Each role sees the same places as before, except that goods receipts, purchase returns, stock counts and transfers are now in it too. Which groups are open is kept on the device under `menu-open`.
- **T47**: questions before something is final are still those of the browser (`confirm` and `prompt`).
- **T47**: the words for `posted` and `reversed` were missing in `TERMS`. A test now checks every status of a document.
- **Scripts in `deploy`**: Docker on a Mac hides who owns a file. On Linux, a container that runs as root leaves files the caller cannot remove, and one that runs as `node` cannot read the folder with secrets. Because of this the image scan passed on a Mac and failed in CI, and the load test would have.
- **Random tests**: a test that expects every kind of step to happen needs a fixed example with all of them. Random steps miss one now and then.
- **Web tests**: what an effect or the router changes (focus, `setParams`) can come a moment after the text a test waited for, when the computer is busy. Wait for it with `waitFor`. Two tests in `pos.test.tsx` and `sales-returns.test.tsx` did not.
