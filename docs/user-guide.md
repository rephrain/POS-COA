# User guide

**English** | [Bahasa Indonesia](user-guide.id.md)

For everyone who works in the app. Read the part for your work:

- [Cashiers](#sell-and-take-back): signing in, selling, returns, closing the drawer
- [Managers](#buy-and-keep-stock): buying, stock and customers who pay later
- [Owners](#set-up-the-company): setting up the company and inviting people
- [Accountants](#money-and-month-end): bank, tax, closing months and reports

Names of screens, fields and buttons are in **bold**, exactly as the app shows them in English. To switch, choose **English** at the top, or at the bottom of the sign-in page. Everyone chooses the language on their own device. You never need to write journal entries for sales, purchases or stock: the app posts them by itself.

## Three rules for everything

1. **Draft, then post.** Most documents are first a draft. You can change a draft, and it does nothing to stock or to the books. **Post** makes it final.
2. **Posted stays posted.** Nothing that was posted can be changed or deleted. If it was wrong, choose **Reverse** and enter it again. Both stay visible.
3. **Amounts.** Type `25000` or `25,000`. A point is only for decimals, such as `12.5`.

## Sign in

Open the address you got from the owner and choose **Sign in**. Save that page as a bookmark, so you get there at once. Enter your email and password, then **Sign in**.

- **First time:** open the link in the invitation email. It works for 7 days. Choose a password of at least 12 characters, then **Join**.
- **Forgotten password:** choose **Forgot your password?**. The link in the email works for 1 hour.
- **Owners** also enter a 6-digit code from an authenticator app on their phone. At setup the app shows recovery codes. Print them or keep them in a password manager. Each one works once, through **Lost your authenticator?**
- You stay signed in for 12 hours. Choose **Sign out** on a computer that others use.
- After signing in you see the **Overview**. What needs attention stands first. The menu is in groups: choose one to open or close it. On a phone or tablet, open the menu with the button at the top left.

Everyone needs an account of their own. Otherwise nobody can tell whose drawer was short.

### What each role can do

| | Owner | Accountant | Manager | Cashier |
|---|---|---|---|---|
| Sell and close a shift | Yes | | Yes | Own shift |
| Prepare a return | Yes | | Yes | Own sales |
| Approve a return, void a sale | Yes | | Yes | |
| Items, customers, suppliers, buying, stock | Yes | Look only | Yes | See items |
| Record a payment by a customer | Yes | Yes | Yes | |
| Pay suppliers | Yes | Yes | | |
| Bank, tax, journals, closing months, reports | Yes | Yes | | |
| Users and company settings | Yes | | | |

## Sell and take back

### Start: open a shift

1. Count the money in the drawer.
2. Open **Sell**. Choose the **Register** and enter **Cash in the drawer now**.
3. Choose **Open shift**.

### Sell

1. Scan the barcode, or type the SKU or name and choose **Add**. Change the quantity in the line if needed.
2. Check the **Total** and choose the **Payment method**.
3. For cash, type what the customer gives under **Cash received**. The app shows the change. Leave it empty if the amount is exact.
4. Choose **Complete sale**, and **Print receipt** if the customer wants one.

- **Two ways to pay:** choose **Split the payment** and enter the amount of each.
- **Pay later:** choose **Sell on credit**, find the customer and choose them. The app refuses a sale above their credit limit. Only managers and owners can add customers.
- **“It is not known yet whether this sale was saved”:** the connection failed. **Do not enter the sale again.** Choose **Send again**. It never sells twice.

### A mistake, or goods that come back

- **The sale is wrong and your shift is still open:** a manager or owner opens **Sales** and chooses **Void**. Give back what the screen says. Then enter the sale again.
- **The customer brings something back:** open **Sales**, find the sale and choose **Return**. Enter how many come back, tick what is damaged, and choose **Save draft**. A manager or owner then chooses **Approve** under **Sales returns**. Only give the money back after that. **Receipt** at the return prints a receipt for it.

Damaged goods do not go back into stock. A shift must be open for a return. Cashiers see only their own sales, so a manager has to help with a sale by somebody else.

### End: close the shift

1. On **Sell**, choose **Close shift**.
2. Count the drawer, and enter **Cash counted in the drawer**.
3. Choose **Close this shift**. If you are not done yet, choose **Keep it open**.

Only now the app shows what should have been there. A difference is posted by itself as cash over or short. A closed shift cannot be opened again, so count twice.

## Buy and keep stock

### Buy and pay later

1. **Supplier bills** and payments need a supplier. Add it under **Suppliers**, with the **Days to pay**.
2. If you order first: **Purchase orders**, add the items, **Save draft**, then **Approve**. The app does not send the order; you do.
3. When the goods come: choose **Receive goods** at the order, or open **Goods receipts** if there was no order. Enter what really arrived and **Post**. Now it is in stock.
4. When the bill comes: **Supplier bills**, choose the supplier and then the receipt, which starts with “Add GR-”. Enter the **Number on their bill**, and check prices and tax. Then **Save draft** and **Post**.
5. The owner or accountant pays it: **Supplier payments**, choose the supplier, enter how much of each bill you pay or choose **In full**, then **Save draft** and **Post**. This only records the payment. Move the money at your bank yourself.

If the rest of an order will not come, choose **Close order**.

### Buy and pay at once

For the market, for example: **Supplier bills**, and choose “Paid now” under **Payment**. No receipt is needed. An owner or accountant has to post it. Goods bought like this cannot be sent back with a purchase return, so reverse the bill instead.

### Send goods back to a supplier

Choose **Return goods** at the bill. For goods without a bill yet, open **Purchase returns**. If the bill was already paid, the app keeps the credit for your next payment to that supplier.

### Stock

- **Stock** shows what you have. **Stock card** shows every movement of an item.
- **Stock counts:** enter what is really there, for all items or only some. Post it right after counting. The difference becomes a loss or a gain in the books.
- **Transfers** move goods between warehouses.
- **Alerts** shows items that are low. If an item has **Reorder at**, **Quantity to order** and **Preferred supplier**, the app makes a draft order every night. You still check and approve it.

### Customers who pay later

Open **Invoices** and choose **Receive payment**. Choose how it was paid under **Received by**, enter the amount of each invoice or choose **In full**, then **Record payment**. Cash goes into the drawer of an open shift.

## Set up the company

Do this once, in this order. Your accountant can help with steps 2, 3 and 6.

1. **Create the company.** On the start page choose **Start your business** and open the link in the email. The **Language** decides the names of the accounts you start with, and the language of emails and receipts. Time zone, currency and decimals cannot be changed later.
2. **Tax.** If the company is PKP, enter the date under **Registered from** on **Tax codes** and choose **Save registration**. Then check the tax codes. A rate cannot be changed once added. If the rate is wrong, add a new code and deactivate the old one. Tick **Prices include this tax** if your shelf prices already hold the tax.
3. **Company settings.** Choose if cash totals are rounded, such as to 100. Under **Receipts**, enter the address, phone number, NPWP and closing line that customers see. Changing the **Language** here changes new emails and receipts, not the names of accounts.
4. **Shop.** Add **Units and categories**, then **Warehouses** and registers. Check the **Payment methods**.
5. **Items, customers, suppliers.** Add them by hand, or many at once under **Import**. Choose what to import, download the empty file, fill it in and save it as CSV UTF-8. Write numbers as your Excel does. If a number can mean two things, such as 1.250, the app asks you to write it in full. If one row has an error, nothing is imported. Import only adds; it does not change what is there.
6. **Opening balances.** First save the **Go-live date**, the day you start with the app. Then enter what you had that day:
   - each cash and bank account, as a money entry of the kind **Opening balance**
   - each unpaid customer invoice and supplier bill
   - tax that is not settled yet, if you are registered for PPN
   - stock, with quantity and what each unit cost
7. **Invite people** under **Users**. Enter the email, choose the role, and **Send invitation**. Have at least two owners, so you are not locked out when one loses a phone.
8. Ask your accountant to compare the **Trial balance** with your old books **before the first sale**.

When somebody leaves, choose **Deactivate** under **Users** that same day.

**Your data:** under **Company settings**, **Download all data** gives a file with everything. It holds data about customers and staff, so keep it safe.

## Money and month-end

### During the month

| What happened | Where |
|---|---|
| Rent, electricity, wages | **Money entries**, **Expense** |
| Cash brought to the bank | **Money entries**, **Cash transfer** |
| Owner puts money in or takes it out | **Money entries**, **Owner puts money in** or **Owner takes money out** |
| A supplier pays you back | **Money entries**, **Supplier pays back a credit** |
| A customer will never pay | **Money entries**, **Bad debt, an invoice that will not be paid** |
| A card, e-wallet or QR provider pays out | **Settlements** |
| Loans, depreciation and the rest | **Journals** |

For a payout, tick the payments it covers and enter the **Amount that arrived**. The app posts the rest as a fee.

Take money from the drawer only between shifts. The app does not know about it during a shift, so the drawer then shows as short.

### Every week

- **Alerts.** “The books do not agree” should never be there. Tell whoever runs the app at once.
- **Shifts.** Look at who was over or short.
- **Invoices** and **Supplier bills.** See what is late.

### Every month

1. Enter and post all supplier bills of the month.
2. Count stock, at least the expensive and the fast items.
3. Enter all payouts under **Settlements**.
4. **Bank reconciliation:** enter the **Statement date** and the **Balance on the statement**. Tick what is on the statement until nothing is different, then **Save reconciliation**. If the bank charged something that is not listed, enter it first.
5. If registered for PPN: **Tax settlements**, enter the last day of the month, **Work out**, check, and **Settle tax**. This works only after that day is over. When you pay it, enter a money entry **Payment of settled tax**. The app does not send anything to the tax office.
6. Read the reports below, then close the month under **Periods**. Nothing can be dated in a closed month.

After December, do the same and then choose **Close year** under **Year-end**.

### Reports

| Question | Report |
|---|---|
| Did we earn money? | **Profit and loss** |
| What do we have and owe? | **Balance sheet** |
| Where did the cash go? | **Cash flow** |
| Who has to pay us? | **Customers owe** |
| Who do we have to pay? | **Owed to suppliers** |
| What is the stock worth? | **Stock value** |
| What sells well? | **Sales by item** |
| How much PPN? | **Tax** |
| Everything, for the accountant | **Trial balance**, **General ledger**, **Journal** |

Choose an account in a report to see what is behind it. **Download as CSV** is for a spreadsheet. If everything lands in one column, your Excel has other settings than the language of the app: switch the language at the top and download it again.

## What the app does not do yet

- Receipts are not tax invoices (faktur pajak).
- No payments to suppliers in advance.
- It does not work without internet.
- It does not move money, send orders or file tax.

## When something is wrong

| You see | Do |
|---|---|
| A red message | Read it. It says what to change. Nothing was saved. |
| The page does not open | Check the internet on your phone. If others have it too, tell whoever runs the app. Write sales on paper and enter them later. |
| “Send again” after a sale | Choose it. Do not enter the sale again. |
| Not enough stock, but it is on the shelf | A goods receipt is missing, or the count is wrong. A manager posts one of them. |
| A date is refused | That month is closed. An accountant can open it under **Periods**. |
| You cannot sign in any more | Use **Forgot your password?**. After too many attempts, wait 15 minutes. |
| An owner lost phone and recovery codes | Another owner cannot fix this. Ask whoever runs the app. |
