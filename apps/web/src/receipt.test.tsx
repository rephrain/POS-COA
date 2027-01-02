import type { CompanySettings, Role, Sale, SessionState } from '@pos/shared';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from './app.tsx';

const uuid = () => crypto.randomUUID();
type Line = Sale['lines'][number];
const line = (name: string, change: Partial<Line>): Line => ({
  itemId: uuid(), sku: name, name, qty: '1.0000', price: '0.0000', discount: '0.0000',
  netAmount: '0.0000', taxBase: '0.0000', taxRate: '10.0000', taxAmount: '0.0000', ...change,
});
const sale = (change: Partial<Sale>): Sale => ({
  id: uuid(), number: 'INV-2026-000001', status: 'posted', docDate: '2026-12-31', note: null,
  postedAt: '2026-12-31T03:05:00.000Z', reversesId: null, reversedById: null, version: 1,
  registerId: uuid(), registerName: 'Kasir 1', shiftOpen: false,
  customerId: null, customerName: null, dueDate: null, credit: '0', subtotal: '0.0000', discount: '0.0000', tax: '0.0000',
  rounding: '0.0000', total: '0.0000', lines: [], payments: [], ...change,
});
const paid = (methodName: string, amount: string, reference: string | null = null) =>
  ({ methodId: uuid(), methodName, amount, reference });

const print = vi.fn();
let asked: string[];
/** What the company prints on receipts. */
let details: Partial<CompanySettings> = {};
function openWith(role: Role, ...sales: Sale[]) {
  asked = [];
  const tenant = { id: uuid(), name: 'Toko Demo', role };
  const session: SessionState = { status: 'ready', email: 'a@example.com', tenant, tenants: [tenant] };
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    asked.push(url);
    if (url.includes('/session')) return Promise.resolve(Response.json(session));
    if (url.includes('/company-settings')) {
      return Promise.resolve(Response.json({
        name: 'Toko Demo', currency: 'IDR', timezone: 'Asia/Jakarta', decimals: 0, cashRoundingStep: '0', periodLockDays: null,
        language: 'en', address: null, phone: null, taxNumber: null, receiptNote: null, version: 1, ...details,
      }));
    }
    return Promise.resolve(Response.json({ items: sales, nextCursor: null }));
  }));
  render(<MemoryRouter initialEntries={['/sales']}><App /></MemoryRouter>);
}
beforeEach(() => { vi.stubGlobal('print', print); });
afterEach(() => {
  cleanup();
  localStorage.clear();
  details = {};
  print.mockClear();
  vi.unstubAllGlobals();
});
const openReceipt = async (number = 'INV-2026-000001') => {
  fireEvent.click(await screen.findByRole('button', { name: `Receipt of ${number}` }));
  return screen.getByRole('region', { name: `Receipt ${number}` });
};
/** Each label with its amount, as printed. */
const rows = (receipt: HTMLElement) =>
  [...receipt.querySelectorAll('dd')].map((dd) => `${dd.previousSibling?.textContent ?? ''} | ${dd.textContent}`);

test('tax that is added to prices, a discount and cash rounding add up to the total', async () => {
  // 2 × 10,000 less 1,000 is 19,000, plus 1,900 tax is 20,900, and 19,950 plus 1,995 is 21,945.
  openWith('cashier', sale({
    subtotal: '39950', discount: '1000', tax: '3895', rounding: '-45', total: '42800',
    lines: [
      line('Teh', { qty: '2.0000', price: '10000.0000', discount: '1000.0000', netAmount: '19000', taxAmount: '1900' }),
      line('Kopi', { price: '19950.0000', netAmount: '19950', taxAmount: '1995' }),
    ],
    payments: [paid('QRIS', '20000', 'A1'), paid('Cash', '22800')],
  }));
  const receipt = await openReceipt();
  expect(rows(receipt)).toEqual([
    '2 × 10,000 | 20,000', 'Discount | -1,000', '1 × 19,950 | 19,950',
    'Subtotal | 38,950', 'Tax | 3,895', 'Rounding | -45', 'Total IDR | 42,800',
    'QRIS A1 | 20,000', 'Cash | 22,800',
  ]);
  // The time is that of the shop, seven hours ahead.
  expect(receipt.textContent).toMatch(/Toko DemoINV-2026-000001Dec 31, 2026, 10:05\sAMKasir 1/);
  expect(receipt.textContent).not.toContain('Prices include');
});

test('tax inside prices is named below, and not added again', async () => {
  openWith('owner', sale({
    subtotal: '40000', discount: '4000', tax: '3600', total: '39600',
    lines: [line('Gula', { qty: '2', price: '22000', discount: '4400', netAmount: '36000', taxAmount: '3600' })],
    payments: [paid('Cash', '39600')],
  }));
  const receipt = await openReceipt();
  expect(rows(receipt)).toEqual([
    '2 × 22,000 | 44,000', 'Discount | -4,400', 'Total IDR | 39,600', 'Cash | 39,600',
  ]);
  expect(receipt.textContent).toContain('Prices include 3,600 tax');
});

test('both kinds of tax on one receipt, and none when nothing was taxed', async () => {
  const mixed = sale({
    tax: '3000', total: '33000',
    lines: [
      line('Gula', { price: '22000', netAmount: '20000', taxAmount: '2000' }),
      line('Teh', { price: '10000', netAmount: '10000', taxAmount: '1000' }),
    ],
  });
  const untaxed = sale({
    number: 'INV-2026-000002', total: '5000', lines: [line('Beras', { qty: '0.2500', price: '20000', netAmount: '5000' })],
  });
  openWith('accountant', mixed, untaxed);
  let receipt = await openReceipt();
  expect(rows(receipt).slice(2)).toEqual(['Subtotal | 32,000', 'Tax | 1,000', 'Total IDR | 33,000']);
  expect(receipt.textContent).toContain('Prices include 2,000 tax');
  receipt = await openReceipt('INV-2026-000002');
  expect(rows(receipt)).toEqual(['0.25 × 20,000 | 5,000', 'Total IDR | 5,000']);
  expect(receipt.textContent).not.toMatch(/tax/i);
});

test('the address, phone, NPWP and closing line of the company are on the receipt', async () => {
  openWith('cashier', sale({}));
  let receipt = await openReceipt();
  expect(receipt.textContent).toMatch(/^Toko DemoINV-.*Thank you$/s);
  expect(receipt.textContent).not.toMatch(/Phone|NPWP/);
  cleanup();
  details = { address: 'Jl. Merdeka 1\nBandung', phone: '022-123', taxNumber: '01.234.567.8-901.000', receiptNote: 'Barang tidak bisa ditukar' };
  openWith('cashier', sale({}));
  receipt = await openReceipt();
  expect(receipt.textContent).toMatch(
    /^Toko DemoJl\. Merdeka 1\nBandungPhone 022-123NPWP 01\.234\.567\.8-901\.000INV-.*Barang tidak bisa ditukar$/s,
  );
  expect(receipt.textContent).not.toContain('Thank you');
});

test('a receipt is in the language of the company, on a device in another one', async () => {
  details = { language: 'id', phone: '022-123' };
  openWith('cashier', sale({
    total: '33000', tax: '3000',
    lines: [line('Kopi', { qty: '1.5000', price: '22000', netAmount: '30000', taxAmount: '3000' })],
    payments: [paid('Tunai', '33000')],
  }));
  const receipt = await openReceipt();
  expect(rows(receipt)).toEqual(['1,5 × 22.000 | 33.000', 'Total | Rp33.000', 'Tunai | 33.000']);
  expect(receipt.textContent).toMatch(/Telp\. 022-123INV-2026-00000131 Des 2026, 10\.05.*Harga sudah termasuk pajak 3\.000Terima kasih$/s);
  expect(screen.getByRole('button', { name: 'Print receipt' })).toBeTruthy();
});

test('prints one copy on the chosen paper, and remembers it', async () => {
  const pageRule = () => [...document.head.querySelectorAll('style')].map((style) => style.textContent).join('');
  openWith('cashier', sale({ total: '1', lines: [line('Teh', {})] }));
  await openReceipt();
  fireEvent.click(screen.getByRole('button', { name: 'Print receipt' }));
  expect(pageRule()).toMatch(/@page \{ size: 80mm \d+mm; margin: 0; \}/);
  fireEvent.change(screen.getByLabelText('Paper'), { target: { value: '58' } });
  fireEvent.click(screen.getByRole('button', { name: 'Print receipt' }));
  expect(pageRule()).toMatch(/^(?!.*80mm).*size: 58mm/s);
  expect(print).toHaveBeenCalledTimes(2);
  const copies = document.querySelectorAll<HTMLElement>('body > .to-print');
  expect([...copies].map(({ style }) => style.width)).toEqual(['48mm']);
  // Closing it leaves other pages as they were.
  fireEvent.click(screen.getByRole('button', { name: 'Receipt of INV-2026-000001' }));
  expect(document.querySelector('.to-print')).toBeNull();
  expect(pageRule()).not.toContain('58mm');
  await openReceipt();
  expect(screen.getByLabelText<HTMLSelectElement>('Paper').value).toBe('58');
});

test('sales are found by number, and a reversed sale has no receipt', async () => {
  const reversed = sale({ number: 'INV-2026-000003', status: 'reversed', shiftOpen: true, reversedById: uuid() });
  const reversal = sale({ number: 'VOID-2026-000001', note: 'Void of INV-2026-000003', shiftOpen: true, reversesId: reversed.id });
  openWith('manager', reversal, reversed);
  await screen.findByText('INV-2026-000003');
  expect(within(screen.getByRole('main')).getAllByRole('listitem').map(({ textContent }) => textContent)).toEqual([
    'VOID-2026-000001 Void of INV-2026-000003Dec 31, 2026, Kasir 10',
    'INV-2026-000003 Dec 31, 2026, Kasir 1, voided0',
  ]);
  expect(screen.queryByRole('button', { name: /^(Receipt|Void)/ })).toBeNull();
  fireEvent.change(screen.getByLabelText('Find by number or note'), { target: { value: ' 0003 ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Find' }));
  await vi.waitFor(() => { expect(asked).toContain('/api/v1/sales?q=0003&limit=50'); });
});

test('only a manager voids a sale, and only while its shift is open', async () => {
  const open = sale({ shiftOpen: true, total: '22000', lines: [line('Gula', {})] });
  const closed = sale({ number: 'INV-2026-000002' });
  openWith('cashier', open, closed);
  await screen.findByText('INV-2026-000001');
  expect(screen.queryByRole('button', { name: /^Void/ })).toBeNull();
  cleanup();

  openWith('manager', open, closed);
  const button = await screen.findByRole('button', { name: 'Void INV-2026-000001' });
  expect(screen.queryByRole('button', { name: 'Void INV-2026-000002' })).toBeNull();
  const confirm = vi.fn(() => false);
  vi.stubGlobal('confirm', confirm);
  fireEvent.click(button);
  expect(confirm).toHaveBeenCalledWith('Void INV-2026-000001 and give back 22,000? This cannot be undone.');
  expect(asked.some((url) => url.endsWith('/void'))).toBe(false);
  confirm.mockReturnValue(true);
  fireEvent.click(button);
  await vi.waitFor(() => { expect(asked).toContain(`/api/v1/sales/${open.id}/void`); });
});
