# Pilot: one shop, one trial week

**English** | [Bahasa Indonesia](pilot.id.md)

Before other shops join, one real shop uses the app for a week and an accountant checks the books. The app is ready for others when the accountant signs the [sheet at the end](#sign-off).

Three people take part: the **operator**, who runs the server, the **shop owner**, and the **accountant**.

## 1. Before the week

| | Who | Done |
|---|---|---|
| The server is set up with the [runbook](runbook.md), and its release was approved | Operator | |
| A backup was restored on that server, and it worked | Operator | |
| A test email and a warning from the outside watch service arrived | Operator | |
| A sale, a printed receipt and the scanner work on the register of the shop | Owner | |
| The practice week below was done, and every figure agrees | Accountant | |
| The accountant agrees with the chart of accounts, the tax codes and the PPN setting | Accountant | |
| Everyone has an account of their own and read their part of the user guide, in [English](user-guide.md) or [Indonesian](user-guide.id.md) | Owner | |

Choose a week that ends with the last day of a month. PPN of a month can only be settled once that month is over, and the first month-end is where mistakes show.

## 2. Practice week

About an hour, in a new company named “Practice”, never in the company of the shop. It can be done in one day. Choose English as the language of the company, or the accounts below have other names. Use the exact amounts, in this order, or the figures at the end will differ. All sales prices include tax.

**Set up**

- Register for PPN from today. Add a tax code “PPN 12%”: rate 12, 11/12 of the price, prices include this tax.
- Items, both with that tax code: KOPI “Kopi” 33,300 and TEH “Teh” 11,100.
- Supplier S-1 “PT Jaya”, 30 days to pay. Customer C-1 “Bu Sari”, 14 days to pay, credit limit 1,000,000.
- Go-live date today. Opening balances: cash 2,000,000, bank 10,000,000, Bu Sari owes 300,000, we owe PT Jaya 800,000. Stock: 50 Kopi at 20,000 and 100 Teh at 5,000.

**Then**

| Day | Enter | The app should say |
|---|---|---|
| 1 | Open a shift with 2,000,000 | |
| | Sell 10 Kopi and 20 Teh for cash, 600,000 received | Total 555,000, change 45,000 |
| | Sell 5 Kopi by QR | Total 166,500 |
| | Close the shift, 2,555,000 counted | No difference |
| 2 | Goods receipt from PT Jaya: 35 Kopi at 22,000 | |
| | Supplier bill for it, number F-100, with PPN 12% that is claimed back | Total 854,700 |
| 3 | Open a shift with 2,555,000 | |
| | Sell 10 Kopi on credit to Bu Sari | She owes 333,000 |
| | Take back 1 Teh of the first sale, not damaged, and approve it | Refund 11,100 |
| | Close the shift, 2,543,900 counted | No difference |
| 4 | Bu Sari pays the old 300,000 by bank transfer | |
| | Pay PT Jaya the old 800,000 by bank transfer | |
| | Settle the QR sale, 165,000 arrived | Fee 1,500 |
| 5 | Expense: electricity 150,000, from cash | |
| | Cash transfer: 500,000 from cash to bank | |
| 6 | Open a shift with 1,893,900 | |
| | Sell 30 Teh for cash, the exact amount | Total 333,000 |
| | Close the shift, 2,224,900 counted | 2,000 short |
| 7 | Stock count: 59 Kopi | |
| | The owner takes 200,000 out of the bank | |
| | Bank reconciliation with a statement of 9,965,000, everything ticked | Nothing is different |

**Trial balance at the end**

| Account | Debit | Credit |
|---|---:|---:|
| 1100 Cash on Hand | 2,224,900 | |
| 1110 Bank | 9,965,000 | |
| 1200 Accounts Receivable | 333,000 | |
| 1300 Inventory | 1,494,000 | |
| 1400 Input Tax | 84,700 | |
| 2100 Accounts Payable | | 854,700 |
| 2200 Output Tax | | 136,400 |
| 3150 Owner Drawings | 200,000 | |
| 3900 Opening Balance Equity | | 13,000,000 |
| 4100 Sales Revenue | | 1,250,000 |
| 4200 Sales Returns | 10,000 | |
| 5100 Cost of Goods Sold | 755,000 | |
| 5300 Inventory Shrinkage | 21,000 | |
| 6100 Operating Expenses | 150,000 | |
| 6900 Payment Fees | 1,500 | |
| 6980 Cash Over/Short | 2,000 | |
| **Total** | **15,241,100** | **15,241,100** |

Also check: gross profit 464,000 and net profit 310,500; total assets 14,101,600; 59 Kopi at 21,000 and 51 Teh at 5,000; output tax less input tax 51,700.

Kopi costs 21,000 after day 2, because 35 were left at 20,000 and 35 came at 22,000.

## 3. The real week

**Keep the old way of bookkeeping going all week.** It is what the app is compared with, and what the shop falls back on.

**The evening before:** enter the opening balances. The accountant compares the trial balance with the old books before the first sale.

**Every day**

| | 1 | 2 | 3 | 4 | 5 | 6 | 7 |
|---|---|---|---|---|---|---|---|
| Every register was opened and closed with counted cash | | | | | | | |
| Cash over or short, with the reason | | | | | | | |
| Total of sales is the same as in the old books | | | | | | | |
| **Alerts** has nothing about the books | | | | | | | |
| What went wrong or took too long is written down | | | | | | | |

**At least once in the week**, for real if it happens: a sale by QR or card and its payout, a sale on credit and its payment, a return, a void, a goods receipt with its bill, a payment to a supplier, an expense, and cash to the bank. What did not happen is marked on the sheet as not tried.

**On the last evening:** count all stock.

**Stop, go back to the old way and call the operator if** the books do not agree, a sale is missing or counted twice, somebody sees data of another company, or the shop cannot sell for more than an hour.

## 4. What the accountant checks

After the week, and after the PPN of the month was settled if the shop is registered:

| Compare | With |
|---|---|
| Trial balance | Old books. Explain every difference |
| Cash on Hand | Money counted in all drawers and the safe |
| Bank | Bank statement, through **Bank reconciliation** |
| Payment Clearing | Payouts that are still on their way |
| Accounts Receivable | **Customers owe**, and what two customers say they owe |
| Accounts Payable | **Owed to suppliers**, and the bills on paper |
| Inventory | **Stock value**, and the stock count |
| Output and input tax | **Tax**, and the tax invoices |
| Ten sales, three bills and every reversal | Their entries under **Journals** |

## Sign-off

| | Yes, no or not tried | Note |
|---|---|---|
| The opening balances agree with the old books | | |
| The trial balance agrees, or every difference is explained | | |
| Cash, bank, customers, suppliers and stock agree | | |
| Tax on sales and purchases is right | | |
| Returns, voids and corrections can be followed | | |
| The month could be closed | | |
| The reports are good enough for the tax return and the owner | | |

Differences that are left, and what will be done about them:

&nbsp;

**I checked the books of this week, and they can be relied on:** yes / no / yes, if the points above are solved

| | Name | Date | Signature |
|---|---|---|---|
| Accountant | | | |
| Shop owner | | | |
| Operator | | | |
