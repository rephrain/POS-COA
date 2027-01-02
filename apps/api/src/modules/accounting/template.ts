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
  type Language,
  type PaymentKind,
} from '@pos/shared';
import type { Auth } from '../../app.ts';

type Name = Record<Language, string>;

/** The chart of accounts of every new tenant, from docs/architecture.md. */
const TEMPLATE: Record<AccountRole, [code: string, name: Name, type: AccountType]> = {
  CASH: ['1100', { en: 'Cash on Hand', id: 'Kas' }, 'asset'],
  BANK: ['1110', { en: 'Bank', id: 'Bank' }, 'asset'],
  CLEARING: ['1120', { en: 'Payment Clearing', id: 'Dana Belum Cair' }, 'asset'],
  AR: ['1200', { en: 'Accounts Receivable', id: 'Piutang Usaha' }, 'asset'],
  INVENTORY: ['1300', { en: 'Inventory', id: 'Persediaan Barang Dagang' }, 'asset'],
  TAX_IN: ['1400', { en: 'Input Tax', id: 'PPN Masukan' }, 'asset'],
  AP: ['2100', { en: 'Accounts Payable', id: 'Utang Usaha' }, 'liability'],
  GRNI: ['2110', { en: 'Goods Received Not Invoiced', id: 'Barang Diterima Belum Ditagih' }, 'liability'],
  TAX_OUT: ['2200', { en: 'Output Tax', id: 'PPN Keluaran' }, 'liability'],
  TAX_DUE: ['2210', { en: 'Tax Payable', id: 'Utang PPN' }, 'liability'],
  CAPITAL: ['3100', { en: 'Owner Capital', id: 'Modal Pemilik' }, 'equity'],
  DRAWINGS: ['3150', { en: 'Owner Drawings', id: 'Prive' }, 'equity'],
  RETAINED: ['3200', { en: 'Retained Earnings', id: 'Laba Ditahan' }, 'equity'],
  OPENING: ['3900', { en: 'Opening Balance Equity', id: 'Ekuitas Saldo Awal' }, 'equity'],
  SALES: ['4100', { en: 'Sales Revenue', id: 'Penjualan' }, 'revenue'],
  SALES_RETURN: ['4200', { en: 'Sales Returns', id: 'Retur Penjualan' }, 'revenue'],
  SALES_DISCOUNT: ['4300', { en: 'Sales Discounts', id: 'Potongan Penjualan' }, 'revenue'],
  OTHER_INCOME: ['4900', { en: 'Other Income', id: 'Pendapatan Lain-lain' }, 'revenue'],
  COGS: ['5100', { en: 'Cost of Goods Sold', id: 'Harga Pokok Penjualan' }, 'expense'],
  PPV: ['5200', { en: 'Purchase Price Variance', id: 'Selisih Harga Pembelian' }, 'expense'],
  SHRINKAGE: ['5300', { en: 'Inventory Shrinkage', id: 'Selisih Persediaan' }, 'expense'],
  OPEX: ['6100', { en: 'Operating Expenses', id: 'Beban Operasional' }, 'expense'],
  BAD_DEBT: ['6200', { en: 'Bad Debt Expense', id: 'Beban Piutang Tak Tertagih' }, 'expense'],
  FEES: ['6900', { en: 'Payment Fees', id: 'Beban Biaya Pembayaran' }, 'expense'],
  CASH_DIFF: ['6980', { en: 'Cash Over/Short', id: 'Selisih Kas' }, 'expense'],
  ROUNDING: ['6990', { en: 'Cash Rounding', id: 'Pembulatan Kas' }, 'expense'],
};

/** Ordinary accounts for manual journals. A company may deactivate those it does not need. */
const EXTRA_ACCOUNTS: [code: string, name: Name, type: AccountType][] = [
  ['1410', { en: 'Prepaid Expenses', id: 'Beban Dibayar di Muka' }, 'asset'],
  ['1420', { en: 'Supplier Advances', id: 'Uang Muka Pemasok' }, 'asset'],
  ['1500', { en: 'Fixed Assets', id: 'Aset Tetap' }, 'asset'],
  ['1590', { en: 'Accumulated Depreciation', id: 'Akumulasi Penyusutan' }, 'asset'],
  ['2120', { en: 'Customer Deposits', id: 'Uang Muka Pelanggan' }, 'liability'],
  ['2130', { en: 'Accrued Expenses', id: 'Beban yang Masih Harus Dibayar' }, 'liability'],
  ['2300', { en: 'Loans', id: 'Utang Pinjaman' }, 'liability'],
  ['6500', { en: 'Depreciation', id: 'Beban Penyusutan' }, 'expense'],
  ['7100', { en: 'Interest Expense', id: 'Beban Bunga' }, 'expense'],
  ['8100', { en: 'Income Tax', id: 'Beban Pajak Penghasilan' }, 'expense'],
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

const PAYMENT_METHODS: [name: Name, kind: PaymentKind][] = [
  [{ en: 'Cash', id: 'Tunai' }, 'cash'],
  [{ en: 'Bank transfer', id: 'Transfer bank' }, 'bank'],
  [{ en: 'Card, e-wallet or QR', id: 'Kartu, e-wallet, atau QRIS' }, 'clearing'],
];

const NO_TAX: Name = { en: 'No tax', id: 'Tanpa pajak' };

/** Creates the accounts, roles, tax code and payment methods a new tenant starts with. */
export async function createAccountingSetup(tx: Transaction, auth: Auth, language: Language): Promise<void> {
  const owned = { tenantId: auth.tenantId, createdBy: auth.userId };
  const roles = accountRoleSchema.options;
  const created = await tx
    .insert(accounts)
    .values(
      roles.map((role) => {
        const [code, name, type] = TEMPLATE[role];
        return { ...owned, code, name: name[language], type, isSystem: true, isControl: CONTROL.has(role) };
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
    .values(EXTRA_ACCOUNTS.map(([code, name, type]) => ({ ...owned, code, name: name[language], type })));

  await tx
    .insert(accountRoles)
    .values(roles.map((role) => ({ ...owned, role, accountId: accountId(role) })));
  // Tax rates differ by country and change over time, so tenants add their own.
  await tx.insert(taxCodes).values({ ...owned, name: NO_TAX[language], rate: '0', inclusive: false });
  await tx.insert(paymentMethods).values(
    PAYMENT_METHODS.map(([name, kind]) => ({
      ...owned,
      name: name[language],
      kind,
      accountId: accountId(PAYMENT_KIND_ROLE[kind]),
    })),
  );
}
