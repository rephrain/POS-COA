import type { Role, SalesReturn, SessionState } from '@pos/shared';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from './app.tsx';

const uuid = () => crypto.randomUUID();
const [sale, kopi, kirim, mine, theirs, qris, cash] = Array.from({ length: 7 }, uuid) as [
  string, string, string, string, string, string, string,
];
const shift = (id: string, registerName: string, userEmail: string) => ({
  id, registerName, userEmail, registerId: uuid(), userId: uuid(), methodId: cash, closedAt: null,
  openedAt: '2027-01-01T01:00:00.000Z', openingCash: '0', countedCash: null, expectedCash: null, version: 1,
});
const item = (saleLineId: string, name: string, openQty: string, isStock: boolean) =>
  ({ saleLineId, itemId: uuid(), sku: name.toUpperCase(), name, openQty, price: '20000.0000', isStock });
const line = (saleLineId: string, name: string, qty: string, restock: boolean) => ({
  saleLineId, itemId: uuid(), sku: name, name, qty, restock, netAmount: '20000', taxAmount: '2000',
});
const document = (change: Partial<SalesReturn>): SalesReturn => ({
  id: uuid(), number: null, status: 'draft', docDate: '2027-01-01', note: null, reversesId: null, reversedById: null,
  version: 1, saleId: sale, saleNumber: 'INV-1', customerName: null, postedAt: null, shiftId: mine, registerName: 'Kasir 1', shiftOpen: true,
  refundMethodId: null, subtotal: '20000', tax: '2000', rounding: '0', total: '22000', appliedAmount: '0',
  lines: [line(kopi, 'Kopi', '1.0000', false)],
  refunds: [{ methodId: qris, methodName: 'QRIS', amount: '5000' }, { methodId: cash, methodName: 'Cash', amount: '17000' }],
  ...change,
});

let sent: { method: string; path: string; body: unknown; key: string | null }[];
let returns: SalesReturn[];
let shifts: object[];
let methods: object[];
function openWith(role: Role, path: string) {
  const tenant = { id: uuid(), name: 'Shop', role };
  const session: SessionState = { status: 'ready', email: 'me@example.com', tenant, tenants: [tenant] };
  vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => {
    const route = url.replace('/api/v1', '');
    const method = init.method ?? 'GET';
    if (method !== 'GET') {
      const key = new Headers(init.headers).get('idempotency-key');
      sent.push({ method, path: route, body: init.body ? JSON.parse(init.body as string) : null, key });
      return Promise.resolve(Response.json(document({ number: 'RET-1', status: 'posted' })));
    }
    if (route.startsWith('/session')) return Promise.resolve(Response.json(session));
    if (route === `/sales-returns/returnable?saleId=${sale}`) {
      return Promise.resolve(Response.json({
        saleId: sale, saleNumber: 'INV-1', methods,
        items: [item(kopi, 'Kopi', '3.0000', true), item(kirim, 'Kirim', '1.0000', false)],
      }));
    }
    if (route === '/company-settings') {
      return Promise.resolve(Response.json({
        name: 'Shop', currency: 'IDR', timezone: 'Asia/Jakarta', decimals: 0, cashRoundingStep: '0', periodLockDays: null,
        language: 'en', address: 'Jl. Merdeka 1', phone: null, taxNumber: null, receiptNote: null, version: 1,
      }));
    }
    return Promise.resolve(Response.json({ items: route.startsWith('/shifts') ? shifts : returns, nextCursor: null }));
  }));
  render(<MemoryRouter initialEntries={[path]}><App /></MemoryRouter>);
}
beforeEach(() => {
  [sent, returns] = [[], []];
  methods = [{ id: cash, name: 'Cash' }, { id: qris, name: 'QRIS' }];
  shifts = [shift(theirs, 'Kasir 2', 'other@example.com'), shift(mine, 'Kasir 1', 'me@example.com')];
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const press = (name: string) => { fireEvent.click(screen.getByRole('button', { name })); };

test('drafts a return of a sale, at the own register, with damaged goods', async () => {
  openWith('cashier', `/sales-returns?sale=${sale}`);
  await screen.findByLabelText('Return of Kopi');
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save draft' }).disabled).toBe(true);
  expect(screen.queryByLabelText('Kirim is damaged')).toBeNull();
  type('Return of Kopi', '2');
  fireEvent.click(screen.getByLabelText('Kopi is damaged'));
  type('Refund first by', qris);
  type('Note', 'pecah');
  press('Save draft');
  expect(await screen.findByText(/An owner or manager has to approve it before you refund/)).toBeTruthy();
  expect(sent).toMatchObject([{
    method: 'POST', path: '/sales-returns',
    body: { saleId: sale, shiftId: mine, refundMethodId: qris, note: 'pecah', lines: [{ saleLineId: kopi, qty: '2', restock: false }] },
  }]);
  // The form closes through the address, which the router renders a moment after the message.
  await waitFor(() => { expect(screen.queryByLabelText('Return of Kopi')).toBeNull(); });
});

test('does not ask how to refund a sale that was paid in one way', async () => {
  methods = methods.slice(0, 1);
  openWith('manager', `/sales-returns?sale=${sale}`);
  await screen.findByLabelText('Return of Kirim');
  expect(screen.queryByLabelText('Refund first by')).toBeNull();
  type('Return of Kirim', '1');
  press('Save draft');
  expect(await screen.findByText(/Check it below, then approve it/)).toBeTruthy();
  expect(sent[0]?.body).toMatchObject({ refundMethodId: null, lines: [{ saleLineId: kirim, qty: '1', restock: true }] });
});

test('a return needs an open shift', async () => {
  shifts = [];
  openWith('cashier', `/sales-returns?sale=${sale}`);
  expect(await screen.findByText(/^Open a shift first/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Save draft' })).toBeNull();
});

test('a manager sees what is refunded, and approves it', async () => {
  const done = document({ number: 'RET-9', status: 'posted' });
  const old = document({ number: 'RET-8', status: 'posted', shiftOpen: false });
  returns = [document({}), done, old];
  openWith('manager', '/sales-returns');
  expect(await screen.findByText('To approve: refund 5,000 by QRIS and 17,000 by Cash')).toBeTruthy();
  expect(screen.getAllByText('1 × Kopi, damaged')).toHaveLength(3);
  const confirm = vi.fn(() => false);
  vi.stubGlobal('confirm', confirm);
  press('Approve draft for INV-1');
  expect(confirm).toHaveBeenCalledWith('Approve this return of INV-1, refund 5,000 by QRIS and 17,000 by Cash?');
  expect(sent).toEqual([]);
  confirm.mockReturnValue(true);
  press('Approve draft for INV-1');
  await screen.findByText('Posted RET-1');
  const id = returns[0]?.id ?? '';
  expect(sent).toEqual([{ method: 'POST', path: `/sales-returns/${id}/post`, body: { version: 1 }, key: `post-${id}-1` }]);
  press('Reverse RET-9');
  await waitFor(() => { expect(sent[1]?.path).toBe(`/sales-returns/${done.id}/reverse`); });
  expect(screen.queryByRole('button', { name: 'Reverse RET-8' })).toBeNull();
});

test('prints a receipt of an approved return', async () => {
  returns = [
    document({}),
    document({
      number: 'RET-9', status: 'posted', postedAt: '2027-01-01T03:05:00.000Z', customerName: 'Budi', shiftOpen: false,
      tax: '4000', rounding: '-50', total: '43950', appliedAmount: '21950',
      lines: [line(kopi, 'Kopi', '1.5000', true), line(kirim, 'Kirim', '1.0000', true)],
      refunds: [{ methodId: cash, methodName: 'Cash', amount: '22000' }],
    }),
    document({ number: 'RET-8', status: 'reversed' }),
    document({ number: 'RET-10', status: 'posted', reversesId: uuid(), lines: [], refunds: [] }),
  ];
  openWith('cashier', '/sales-returns');
  // Not of a draft, a reversed return or its reversal.
  const buttons = await screen.findAllByRole('button', { name: /^Receipt of/ });
  expect(buttons.map((button) => button.getAttribute('aria-label'))).toEqual(['Receipt of RET-9']);
  press('Receipt of RET-9');
  const receipt = screen.getByRole('region', { name: 'Receipt RET-9' });
  expect(receipt.textContent).toMatch(/^ShopJl\. Merdeka 1ReturnRET-9For sale INV-1Jan 1, 2027, 10:05\sAMKasir 1Customer: Budi/);
  expect([...receipt.querySelectorAll('dd')].map((dd) => `${dd.previousSibling?.textContent ?? ''} | ${dd.textContent}`)).toEqual([
    '1.5 × Kopi | 22,000', '1 × Kirim | 22,000', 'Rounding | -50', 'Total IDR | 43,950',
    'Taken off the invoice | 21,950', 'Refunded, Cash | 22,000',
  ]);
  expect(receipt.textContent).toMatch(/Includes 4,000 taxThank you$/);
});

test('a cashier edits a draft but cannot approve, and a closed shift has to be replaced', async () => {
  returns = [document({ shiftId: uuid(), shiftOpen: false, note: 'lama', version: 4 })];
  openWith('cashier', '/sales-returns');
  await screen.findByText(/Its shift is closed/);
  expect(screen.queryByRole('button', { name: /^Approve/ })).toBeNull();
  press('Edit draft for INV-1');
  expect((await screen.findByLabelText<HTMLInputElement>('Return of Kopi')).value).toBe('1');
  expect(screen.getByLabelText<HTMLInputElement>('Kopi is damaged').checked).toBe(true);
  type('Return of Kirim', '1');
  press('Save draft');
  await waitFor(() => { expect(sent).toHaveLength(1); });
  expect(sent[0]).toMatchObject({
    method: 'PATCH', path: `/sales-returns/${returns[0]?.id ?? ''}`,
    body: {
      shiftId: mine, note: 'lama', version: 4,
      lines: [{ saleLineId: kopi, qty: '1', restock: false }, { saleLineId: kirim, qty: '1', restock: true }],
    },
  });
});
