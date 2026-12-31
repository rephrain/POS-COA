import {
  accountRoles,
  accounts,
  paymentMethods,
  taxCodes,
  type Transaction,
} from '@pos/db';
import {
  accountRoleSchema,
  PAYMENT_KIND_ROLE,
  type AccountRole,
  type AccountType,
  type PaymentKind,
} from '@pos/shared';
import type { Auth } from '../../app.ts';

/** The chart of accounts of every new tenant, from docs/architecture.md. */
const TEMPLATE: Record<AccountRole, [code: string, name: string, type: AccountType]> = {
  CASH: ['1100', 'Cash on Hand', 'asset'],
  BANK: ['1110', 'Bank', 'asset'],
  CLEARING: ['1120', 'Payment Clearing', 'asset'],
  AR: ['1200', 'Accounts Receivable', 'asset'],
  INVENTORY: ['1300', 'Inventory', 'asset'],
  TAX_IN: ['1400', 'Input Tax', 'asset'],
  AP: ['2100', 'Accounts Payable', 'liability'],
  GRNI: ['2110', 'Goods Received Not Invoiced', 'liability'],
  TAX_OUT: ['2200', 'Output Tax', 'liability'],
  TAX_DUE: ['2210', 'Tax Payable', 'liability'],
  CAPITAL: ['3100', 'Owner Capital', 'equity'],
  DRAWINGS: ['3150', 'Owner Drawings', 'equity'],
  RETAINED: ['3200', 'Retained Earnings', 'equity'],
  OPENING: ['3900', 'Opening Balance Equity', 'equity'],
  SALES: ['4100', 'Sales Revenue', 'revenue'],
  SALES_RETURN: ['4200', 'Sales Returns', 'revenue'],
  SALES_DISCOUNT: ['4300', 'Sales Discounts', 'revenue'],
  OTHER_INCOME: ['4900', 'Other Income', 'revenue'],
  COGS: ['5100', 'Cost of Goods Sold', 'expense'],
  PPV: ['5200', 'Purchase Price Variance', 'expense'],
  SHRINKAGE: ['5300', 'Inventory Shrinkage', 'expense'],
  OPEX: ['6100', 'Operating Expenses', 'expense'],
  BAD_DEBT: ['6200', 'Bad Debt Expense', 'expense'],
  FEES: ['6900', 'Payment Fees', 'expense'],
  CASH_DIFF: ['6980', 'Cash Over/Short', 'expense'],
  ROUNDING: ['6990', 'Cash Rounding', 'expense'],
};

/** Ordinary accounts for manual journals. A company may deactivate those it does not need. */
const EXTRA_ACCOUNTS: [code: string, name: string, type: AccountType][] = [
  ['1410', 'Prepaid Expenses', 'asset'],
  ['1420', 'Supplier Advances', 'asset'],
  ['1500', 'Fixed Assets', 'asset'],
  ['1590', 'Accumulated Depreciation', 'asset'],
  ['2120', 'Customer Deposits', 'liability'],
  ['2130', 'Accrued Expenses', 'liability'],
  ['2300', 'Loans', 'liability'],
  ['6500', 'Depreciation', 'expense'],
  ['7100', 'Interest Expense', 'expense'],
  ['8100', 'Income Tax', 'expense'],
];

const CONTROL = new Set<AccountRole>([
  'AR',
  'AP',
  'INVENTORY',
  'GRNI',
  'TAX_IN',
  'TAX_OUT',
  'TAX_DUE',
]);

const PAYMENT_METHODS: [name: string, kind: PaymentKind][] = [
  ['Cash', 'cash'],
  ['Bank transfer', 'bank'],
  ['Card, e-wallet or QR', 'clearing'],
];

/** Creates the accounts, roles, tax code and payment methods a new tenant starts with. */
export async function createAccountingSetup(tx: Transaction, auth: Auth): Promise<void> {
  const owned = { tenantId: auth.tenantId, createdBy: auth.userId };
  const roles = accountRoleSchema.options;
  const created = await tx
    .insert(accounts)
    .values(
      roles.map((role) => {
        const [code, name, type] = TEMPLATE[role];
        return { ...owned, code, name, type, isSystem: true, isControl: CONTROL.has(role) };
      }),
    )
    .returning({ id: accounts.id, code: accounts.code });
  const idByCode = new Map(created.map(({ id, code }) => [code, id]));
  const accountId = (role: AccountRole) => {
    const id = idByCode.get(TEMPLATE[role][0]);
    if (!id) throw new Error(`Account for ${role} was not created`);
    return id;
  };

  await tx
    .insert(accounts)
    .values(EXTRA_ACCOUNTS.map(([code, name, type]) => ({ ...owned, code, name, type })));

  await tx
    .insert(accountRoles)
    .values(roles.map((role) => ({ ...owned, role, accountId: accountId(role) })));
  // Tax rates differ by country and change over time, so tenants add their own.
  await tx.insert(taxCodes).values({ ...owned, name: 'No tax', rate: '0', inclusive: false });
  await tx.insert(paymentMethods).values(
    PAYMENT_METHODS.map(([name, kind]) => ({
      ...owned,
      name,
      kind,
      accountId: accountId(PAYMENT_KIND_ROLE[kind]),
    })),
  );
}
