import type { CustomerReceipt, Invoice, Role, SessionState } from '@pos/shared';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from './app.tsx';

const uuid = () => crypto.randomUUID();
const [budi, ani, cash, bank, card, mine, theirs] = Array.from({ length: 7 }, uuid) as [
  string, string, string, string, string, string, string,
];
const invoice = (number: string, customerId: string, dueDate: string, openAmount: string): Invoice => ({
  id: uuid(), number, customerId, customerName: customerId === budi ? 'Budi' : 'Ani', docDate: '2026-12-01',
  dueDate, total: '50000.0000', openAmount,
});
const late = invoice('INV-2', budi, '2026-12-15', '39600.0000');
const later = invoice('INV-1', budi, '2099-01-01', '50000.0000');
const paid = invoice('INV-0', ani, '2026-12-15', '0.0000');
const method = (id: string, name: string, kind: string) => ({ id, name, kind, accountId: uuid(), active: true, version: 1 });
const shift = (id: string, registerName: string, userEmail: string) => ({
  id, registerName, userEmail, registerId: uuid(), userId: uuid(), methodId: cash, closedAt: null,
  openedAt: '2027-01-01T01:00:00.000Z', openingCash: '0', countedCash: null, expectedCash: null, version: 1,
});
const receipt = (change: Partial<CustomerReceipt> = {}): CustomerReceipt => ({
  id: uuid(), number: 'RCP-1', status: 'posted', docDate: '2027-01-01', note: null, reversesId: null, reversedById: null,
  version: 1, customerId: budi, customerName: 'Budi', methodId: cash, methodName: 'Tunai', shiftId: theirs, amount: '5000.0000',
  allocations: [{ saleId: later.id, saleNumber: 'INV-1', amount: '5000.0000' }], ...change,
});

let sent: { path: string; body: unknown; key: string | null }[];
let asked: string[];
let shifts: object[];
let receipts: CustomerReceipt[];
let fail: boolean;
function openWith(role: Role, path: string) {
  const tenant = { id: uuid(), name: 'Shop', role };
  const session: SessionState = { status: 'ready', email: 'me@example.com', tenant, tenants: [tenant] };
  vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => {
    const route = url.replace('/api/v1', '');
    if (init.method === 'POST') {
      sent.push({
        path: route, body: JSON.parse(init.body as string), key: new Headers(init.headers).get('idempotency-key'),
      });
      return fail ? Promise.reject(new TypeError('offline')) : Promise.resolve(Response.json(receipt({ number: 'RCP-2' })));
    }
    if (route.startsWith('/session')) return Promise.resolve(Response.json(session));
    asked.push(route);
    const answers = {
      invoices: route.includes('open=true') ? [later, late] : [later, late, paid],
      'customer-receipts': receipts,
      'payment-methods': [method(card, 'QRIS', 'clearing'), method(cash, 'Tunai', 'cash'), method(bank, 'Transfer', 'bank')],
      shifts,
    };
    const items = answers[route.slice(1).split('?')[0] as keyof typeof answers];
    return Promise.resolve(Response.json({ items, nextCursor: null }));
  }));
  render(<MemoryRouter initialEntries={[path]}><App /></MemoryRouter>);
}
beforeEach(() => {
  [sent, asked, receipts, fail] = [[], [], [], false];
  shifts = [shift(theirs, 'Kasir 2', 'other@example.com'), shift(mine, 'Kasir 1', 'me@example.com')];
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const field = (label: string) => screen.getByLabelText<HTMLInputElement>(label);
const type = (label: string, value: string) => fireEvent.change(field(label), { target: { value } });
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

test('invoices show what is open and overdue, and lead to the payment', async () => {
  openWith('accountant', '/invoices');
  expect(await screen.findByText('39,600 open, overdue since Dec 15, 2026')).toBeTruthy();
  expect(screen.getByText('due Jan 1, 2099')).toBeTruthy();
  expect(screen.getAllByText('50,000')).toHaveLength(2);
  expect(screen.queryByText('INV-0')).toBeNull();
  fireEvent.click(screen.getByLabelText('Also show what is not open'));
  expect(await screen.findByText('nothing open')).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Receive a payment for INV-0' })).toBeNull();
  fireEvent.click(screen.getByRole('link', { name: 'Receive a payment for INV-2' }));
  await waitFor(() => { expect(field('Customer').value).toBe(budi); });
});

test('records a payment into a drawer, and a retry cannot record it twice', async () => {
  openWith('manager', `/customer-receipts?customer=${budi}`);
  // What is due first is at the top.
  const full = await screen.findAllByRole('button', { name: /was paid in full/ });
  expect(full.map((button) => button.getAttribute('aria-label'))).toEqual(['INV-2 was paid in full', 'INV-1 was paid in full']);
  // Card and QR money comes with a settlement.
  expect([...screen.getByLabelText<HTMLSelectElement>('Received by').options].map(({ text }) => text)).toEqual(['Tunai', 'Transfer']);
  expect(field('Into the drawer of').value).toBe(mine);
  expect(screen.queryByLabelText('Date')).toBeNull();
  const save = screen.getByRole<HTMLButtonElement>('button', { name: 'Record payment' });
  expect(save.disabled).toBe(true);
  click('INV-2 was paid in full');
  type('Paid for INV-1', 'x');
  expect(save.disabled).toBe(true);
  type('Paid for INV-1', '400,5');
  expect(screen.getByText('40,000.5')).toBeTruthy();
  fail = true;
  fireEvent.click(save);
  await screen.findByRole('alert');
  fail = false;
  fireEvent.click(save);
  expect(await screen.findByText('Posted RCP-2')).toBeTruthy();
  expect(sent[0]).toMatchObject({
    path: '/customer-receipts',
    body: {
      customerId: budi, methodId: cash, shiftId: mine, note: '',
      allocations: [{ saleId: late.id, amount: '39600' }, { saleId: later.id, amount: '400.5' }],
    },
  });
  expect(sent[1]).toEqual(sent[0]);
  // The form is empty again, and the same payment once more is a new one.
  await waitFor(() => { expect(field('Customer').value).toBe(''); });
});

test('a bank payment has its own date and no drawer', async () => {
  shifts = [];
  openWith('accountant', `/customer-receipts?customer=${budi}`);
  await screen.findByLabelText('Paid for INV-1');
  type('Received by', bank);
  type('Date', '2026-12-20');
  type('Note', 'BCA');
  type('Paid for INV-1', '1000');
  // Another customer starts with nothing typed.
  type('Customer', '');
  type('Customer', budi);
  expect(field('Paid for INV-1').value).toBe('');
  type('Paid for INV-1', '2000');
  type('Paid for INV-2', '0');
  click('Record payment');
  await screen.findByText('Posted RCP-2');
  expect(sent[0]?.body).toEqual({
    customerId: budi, methodId: bank, shiftId: null, docDate: '2026-12-20', note: 'BCA',
    allocations: [{ saleId: later.id, amount: '2000' }],
  });
});

test('reversing names the drawer that the money comes out of', async () => {
  receipts = [receipt(), receipt({ number: 'RCP-0', status: 'reversed' })];
  openWith('manager', '/customer-receipts');
  const confirm = vi.fn(() => true);
  vi.stubGlobal('confirm', confirm);
  fireEvent.click(await screen.findByRole('button', { name: 'Reverse RCP-1' }));
  await screen.findByText('Posted RCP-2');
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining('the drawer of Kasir 2, other@example.com'));
  expect(sent[0]).toMatchObject({ path: `/customer-receipts/${receipts[0]?.id ?? ''}/reverse`, body: { shiftId: theirs } });
  expect(screen.queryByRole('button', { name: 'Reverse RCP-0' })).toBeNull();
});

test('a cashier has no invoices or customer payments in the menu', async () => {
  openWith('cashier', '/items');
  await screen.findByRole('link', { name: 'Sell' });
  expect(screen.queryByRole('link', { name: 'Invoices' })).toBeNull();
  expect(screen.queryByRole('link', { name: 'Customer payments' })).toBeNull();
});
