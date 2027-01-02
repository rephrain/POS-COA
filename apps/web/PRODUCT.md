# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

**Primary: the owner running the shop.** They often do everything: sell, buy, count stock and pay suppliers. They want to know whether the shop earns money, without knowing accounting. When the needs of roles conflict, the owner comes first.

**Also:**

- **Cashier:** sells and takes back goods while a customer waits, and opens and closes their own shift with counted cash.
- **Manager:** buys, receives and counts stock, approves returns and voids sales.
- **Accountant:** checks the books, reconciles the bank, settles tax and closes months and years.
- **Platform administrator:** suspends, exports and deletes companies. Cannot read their business data through the app.

**Shops it is meant for:** small groceries and minimarkets, cafés and food stalls, specialty retail, and wholesalers or distributors. So items are found by barcode or by name, baskets are small or large, and customers pay at once or later.

## Product Purpose

Sales, purchasing and stock for many companies, where every business event posts a balanced journal entry by itself. Financial reports are therefore always current.

It works when an accountant can rely on the books after a real week in a shop, and an owner can answer these from the app: did we earn money, what do we have and owe, who has to pay us, and what is the stock worth.

## Positioning

**The books keep themselves.** People record what happened: a sale, a delivery, a bill, a count. They never pick debit or credit for it. The document, its stock movement and its journal entry are saved together or not at all.

## Operating Context

- **Devices:** PC or laptop at the till with a USB barcode scanner that acts as a keyboard, tablet at the till, phone, and office PC or laptop. All four are in real use.
- **Receipts** print from the browser at 58 or 80 mm.
- **Rhythm of the work:** a shift opens and closes with counted cash; stock counts; weekly checks of alerts, shifts and overdue invoices; month-end with bank reconciliation, PPN settlement and closing the period; closing the year.
- **Starting out:** company, tax, settings, warehouses and registers, items and partners (by hand or CSV), opening balances, then inviting people.
- **Around the app:** paper supplier bills, bank statements, payouts of card, e-wallet and QR providers, authenticator apps, and Excel, often with Indonesian settings.

## Capabilities and Constraints

Sources of truth: [specification](../../docs/spec.md), [architecture](../../docs/architecture.md), and the user guide in [English](../../docs/user-guide.md) and [Indonesian](../../docs/user-guide.id.md). Changes to the screens, statuses or API listed in the specification need approval.

**What every screen must respect**

- Most documents are a draft first. **Post** makes them final. Posted records are never edited or deleted, only reversed, and both stay visible. A POS sale posts in one step.
- After a lost connection, a sale is sent again safely with **Send again** and never counts twice. The screen must make clear not to enter it anew.
- Closing a shift shows the expected cash only after the counted cash was entered.
- Permissions differ per role, and the server enforces them. A suspended company is read-only.
- Money and quantities are exact decimals, never floating point.

**Language and numbers**

- Indonesian is the default, with a switch to English on each device. Every text needs both.
- Numbers follow the language: `25.000` in Indonesian, `25,000` in English.
- The language of the company, not of the device, decides its receipts and its emails. Emails for signing up and a forgotten password follow the device.

**Terms:** use the words of the user guide, in both languages. Account names, notes and other words that people wrote are never translated.

**Not in version 1:** selling offline, e-invoicing (receipts are not a faktur pajak), multiple currencies, loyalty, gift cards, store credit, customer deposits, paying suppliers in advance, direct thermal printing and cash drawer control. The app does not move money, send orders or file tax.

**Undecided:** an accountant still has to check the Indonesian accounting terms, such as Penyelesaian PPN, Pencairan, Balik, Liabilitas and Prive.

## Brand Commitments

- The product is named **POS-COA**, with the line "POS with automatic accounting". The name and its mark, a T-account in midnight navy and ivory, stand on the public page and where people sign in. Inside the app each company sees the mark with its own name.
- Companies can set an address, phone number, NPWP and closing line for receipts. They cannot upload a logo.
- The public page set the look, and the app shares it: [DESIGN.md](DESIGN.md).
- The public page is a Persuade surface. The app is an Operate surface. Its figures come from the practice week, and it claims no savings, accuracy or customers.
- Existing voice: short, plain sentences that say what happened and what to do next.

## Evidence on Hand

- A practice week with checked figures: [English](../../docs/pilot.md) and [Indonesian](../../docs/pilot.id.md). Use it for realistic demo data.
- No trial week in a real shop has been signed off yet. There are no customers, testimonials, case studies, photos or logos. Do not make any up.

## Product Principles

1. **Ask what happened, not how to book it.** Accounting words belong where accounting is the job.
2. **The owner understands it without help.** Answer the business question first and keep the accounting detail within reach.
3. **Say what is final before it is final.** Draft, posted and reversed must never be confused.
4. **Show problems, do not hide them.** Differences, failed saves and mismatches are stated plainly, with the next step.
5. **The till does not wait.** Putting the owner first does not make selling slower for whoever stands there.

## Accessibility & Inclusion

WCAG 2.2 level AA on every screen, in both languages.
