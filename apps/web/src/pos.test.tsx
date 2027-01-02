import type { Role, SessionState } from '@pos/shared';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from './app.tsx';

const uuid = () => crypto.randomUUID();
const edit = { active: true, version: 1 };
const list = (...items: object[]) => Response.json({ items, nextCursor: null });
const failure = (status: number, code: string, message: string) =>
  Response.json({ code, message }, { status });

const tax10 = { id: uuid(), name: 'Tax', rate: '10.0000', inclusive: false, baseNumerator: 1, baseDenominator: 1, ...edit };
const with10 = { ...tax10, id: uuid(), name: 'Included', inclusive: true };
const register = { id: uuid(), name: 'Kasir 1', warehouseId: uuid(), ...edit };
const cash = { id: uuid(), name: 'Tunai', kind: 'cash', accountId: uuid(), ...edit };
const qr = { id: uuid(), name: 'QRIS', kind: 'clearing', accountId: uuid(), ...edit };
const item = (sku: string, name: string, price: string, change: object = {}) => ({
  id: uuid(), sku, barcode: null as string | null, name, kind: 'stock', unitId: null, categoryId: null,
  price: `${price}.0000`, taxCodeId: tax10.id, reorderPoint: null, reorderQty: null,
  preferredSupplierId: null, ...edit, ...change,
});
const kopi = item('KOPI', 'Kopi', '20000', { barcode: '899' });
const teh = item('899', 'Teh', '5000');
const gula = item('GULA', 'Gula', '22000', { taxCodeId: with10.id });
const lama = item('LAMA', 'Lama', '1', { active: false });

const shift = {
  id: uuid(), registerId: register.id, registerName: 'Kasir 1', userId: uuid(), userEmail: 'a@example.com',
  methodId: cash.id, openedAt: '2026-12-31T01:00:00.000Z', closedAt: null as string | null, openingCash: '100000.0000',
  countedCash: null as string | null, expectedCash: null as string | null, version: 1,
};
const other = { ...shift, id: uuid(), registerName: 'Kasir 2', userEmail: 'b@example.com' };
const budi = { id: uuid(), code: 'C-1', name: 'Budi' };
let shifts: (typeof shift)[];
/** What was sent to open and close shifts. */
let moves: object[];

interface Sent { key: string | null; body: { lines: object[]; payments: object[] } }
let items: ReturnType<typeof item>[];
let step: string;
let sales: Sent[];
/** Answers each sale. Throwing means that no answer arrives. */
let answer: (body: Sent['body']) => Response;
let slow: Promise<void> | null;

const sold = (total = '1.0000') =>
  Response.json({
    id: uuid(), number: 'INV-2026-000001', status: 'posted', postedAt: '2026-12-31T03:05:00.000Z', docDate: '2026-12-31', note: null,
    reversesId: null, reversedById: null, version: 1, registerId: register.id, registerName: 'Kasir 1', shiftOpen: true,
    customerId: null, customerName: null, dueDate: null, credit: '0', subtotal: '1', discount: '0', tax: '0', rounding: '0', total, lines: [], payments: [],
  }, { status: 201 });

const respond = async (url: string, init: RequestInit): Promise<Response> => {
  const { pathname, searchParams } = new URL(url, 'http://x');
  const path = pathname.replace('/api/v1', '');
  if (path === '/sales') {
    const body = JSON.parse(init.body as string) as Sent['body'];
    sales.push({ key: new Headers(init.headers).get('idempotency-key'), body });
    return answer(body);
  }
  if (path === '/shifts' && init.method === 'POST') {
    moves.push(JSON.parse(init.body as string) as object);
    shifts = [other, shift];
    return Response.json(shift, { status: 201 });
  }
  if (path === `/shifts/${shift.id}/close`) {
    moves.push(JSON.parse(init.body as string) as object);
    shifts = [other];
    return Response.json({ ...shift, closedAt: '2026-12-31T09:00:00.000Z', countedCash: '98000', expectedCash: '100000' });
  }
  if (path === '/items') {
    const [code, q] = [searchParams.get('code'), searchParams.get('q')?.toLowerCase()];
    if (code === '899' && slow) await slow;
    return list(...items.filter(({ sku, barcode, name }) =>
      q ? `${sku} ${name}`.toLowerCase().includes(q) : barcode === code || sku.toLowerCase() === code?.toLowerCase()));
  }
  const answers: Record<string, () => Response> = {
    '/customers/choices': () => Response.json({
      items: [budi].filter(({ name }) => name.toLowerCase().includes(searchParams.get('q')?.toLowerCase() ?? '')),
    }),
    '/session': () => Response.json(session),
    '/shifts': () => list(...shifts),
    '/registers': () => list(register),
    '/payment-methods': () => list(qr, cash),
    '/tax-codes': () => list(tax10, with10),
    '/company-settings': () => Response.json({
      name: 'Shop', currency: 'IDR', timezone: 'Asia/Jakarta', decimals: 0, cashRoundingStep: step, periodLockDays: null,
      language: 'en', address: null, phone: null, taxNumber: null, receiptNote: null, version: 1,
    }),
    '/tax-registration': () => Response.json({ from: '2000-01-01', until: null, version: 1 }),
  };
  return answers[path]?.() ?? failure(404, 'not_found', path);
};

let session: SessionState;
const tenantId = uuid();
async function openAs(role: Role): Promise<void> {
  const tenant = { id: tenantId, name: 'Shop', role };
  session = { status: 'ready', email: 'a@example.com', tenant, tenants: [tenant] };
  vi.stubGlobal('fetch', vi.fn(respond));
  render(<MemoryRouter initialEntries={['/sell']}><App /></MemoryRouter>);
  await screen.findByText('Kasir 1');
}
beforeEach(() => {
  items = [teh, kopi, gula, lama];
  step = '0';
  sales = [];
  shifts = [other, shift];
  moves = [];
  slow = null;
  answer = () => sold();
});
afterEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
  vi.unstubAllGlobals();
});

const field = (label: string) => screen.getByLabelText<HTMLInputElement>(label);
const type = (label: string, value: string) => fireEvent.change(field(label), { target: { value } });
const SCANNER = 'Scan a barcode, or type a SKU or name';
const scan = (code: string) => {
  type(SCANNER, code);
  fireEvent.keyDown(field(SCANNER), { key: 'Enter' });
};
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const completeButton = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Complete sale' });
const complete = async () => {
  await waitFor(() => { expect(completeButton().matches(':disabled')).toBe(false); });
  fireEvent.click(completeButton());
};
const totalIs = (total: string) =>
  waitFor(() => { expect(screen.getByText('Total').nextSibling?.textContent).toBe(total); });

test('scans, takes cash, shows the change, and starts the next sale', async () => {
  answer = () => sold('49500.0000');
  await openAs('cashier');
  // An effect gives it the focus, just after the screen appears.
  await waitFor(() => { expect(document.activeElement).toBe(field(SCANNER)); });
  // The barcode of Kopi is the SKU of Teh. A scan means the barcode.
  scan('899');
  scan('899');
  await waitFor(() => { expect(field('Quantity of Kopi').value).toBe('2'); });
  await totalIs('44,000');
  scan('gula');
  await totalIs('66,000');
  type('Quantity of Gula', '0,25');
  await totalIs('49,500');
  expect(screen.queryByLabelText('Price of Kopi')).toBeNull();

  type('Cash received', '40000');
  expect(screen.getByText('9,500 more cash is needed.')).toBeTruthy();
  expect(completeButton().disabled).toBe(true);
  type('Cash received', '50000');
  expect(screen.getByText('Change: 500')).toBeTruthy();
  // A scan into the wrong field ends with Enter, which must not sell.
  fireEvent.keyDown(field('Cash received'), { key: 'Enter' });
  expect(document.activeElement).toBe(field(SCANNER));
  expect(sales).toEqual([]);

  await complete();
  expect((await screen.findByRole('status')).textContent).toBe('Sold INV-2026-000001 for 49,500.Change: 500');
  // The receipt shows the cash, and after printing the next scan can start.
  const print = vi.fn();
  vi.stubGlobal('print', print);
  click('Print receipt');
  expect(print).toHaveBeenCalledOnce();
  expect(document.querySelector('.to-print')?.textContent).toContain('Cash received50,000Change500');
  expect(document.activeElement).toBe(field(SCANNER));
  expect(sales.map(({ body }) => body)).toEqual([{
    shiftId: shift.id,
    note: null,
    customerId: null,
    credit: '0',
    lines: [
      { itemId: kopi.id, qty: '2', price: '20000', discount: '0' },
      { itemId: gula.id, qty: '0.25', price: '22000', discount: '0' },
    ],
    payments: [{ methodId: cash.id, amount: '49500', reference: null }],
  }]);
  expect(screen.getByText('No items yet.')).toBeTruthy();
  await waitFor(() => { expect(document.activeElement).toBe(field(SCANNER)); });
  scan('gula');
  await screen.findByText('Gula');
  expect(screen.queryByRole('status')).toBeNull();
});

test('fast scans are all kept, in order, and block selling until they are found', async () => {
  let release = () => {};
  slow = new Promise((resolve) => { release = resolve; });
  await openAs('cashier');
  scan('gula');
  await screen.findByText('Gula');
  scan('899');
  scan('salah');
  scan('LAMA');
  scan('899');
  expect(field(SCANNER).value).toBe('');
  expect(completeButton().disabled).toBe(true);
  release();
  expect((await screen.findByRole('alert')).textContent).toContain('No item found for salah.');
  await waitFor(() => { expect(field('Quantity of Kopi').value).toBe('2'); });
  // A failed scan stays visible although others followed.
  expect(screen.getByRole('alert').textContent).toContain('No item found for salah. Lama is no longer sold.');
  click('OK');
  expect(screen.queryByRole('alert')).toBeNull();
});

test('part of a name or code is never added without asking', async () => {
  await openAs('cashier');
  scan('gul');
  const choice = await screen.findByRole('button', { name: 'GULA Gula, 22,000' });
  expect(screen.getByText('No items yet.')).toBeTruthy();
  fireEvent.click(choice);
  expect(field('Quantity of Gula').value).toBe('1');
  expect(document.activeElement).toBe(field(SCANNER));
});

test('a manager gives a discount, cash is rounded, and a payment is split', async () => {
  step = '100.0000';
  await openAs('manager');
  scan('gula');
  await screen.findByText('Gula');
  type('Quantity of Gula', '2');
  type('Discount on Gula, for the whole line', '4430');
  // 44,000 less 4,430 is 39,570 with 3,597 tax, and cash is rounded to 39,600.
  await totalIs('39,600');
  expect(screen.getByText('Cash rounding').nextSibling?.textContent).toBe('30');
  expect(screen.getByText('Tax in the total').nextSibling?.textContent).toBe('3,597');
  type('Payment method', qr.id);
  await totalIs('39,570');
  expect(screen.queryByText('Cash rounding')).toBeNull();

  click('Split the payment');
  expect(screen.getByText('Enter the amount of each payment that is not cash.')).toBeTruthy();
  type('Amount 1', '40000');
  expect(screen.getByText('The payments are more than the total.')).toBeTruthy();
  type('Amount 1', '20000');
  type('Reference 1', ' A1 ');
  // 19,570 is left for cash.
  await totalIs('39,600');
  await complete();
  await screen.findByRole('status');
  expect(sales[0]?.body).toMatchObject({
    lines: [{ qty: '2', price: '22000', discount: '4430' }],
    payments: [
      { methodId: qr.id, amount: '20000', reference: 'A1' },
      { methodId: cash.id, amount: '19600', reference: null },
    ],
  });
});

test('what is missing or wrong on a line blocks the sale', async () => {
  await openAs('manager');
  scan('gula');
  await screen.findByText('Gula');
  for (const [label, wrong, right] of [
    ['Quantity of Gula', '0', '1'],
    ['Quantity of Gula', '', '1'],
    ['Price of Gula', 'x', '22000'],
    ['Discount on Gula, for the whole line', '22001', ''],
  ] as const) {
    type(label, wrong);
    expect(screen.getByText('Check the marked items.')).toBeTruthy();
    expect(completeButton().disabled).toBe(true);
    type(label, right);
    expect(completeButton().disabled).toBe(false);
  }
});

test('without an answer, the same sale is sent again, also after a reload', async () => {
  answer = () => { throw new TypeError('Failed to fetch'); };
  await openAs('cashier');
  scan('gula');
  await screen.findByText('Gula');
  type('Cash received', '25000');
  await complete();
  await screen.findByRole('button', { name: 'Send again' });
  // The cart cannot change meanwhile.
  expect(field('Quantity of Gula').matches(':disabled')).toBe(true);
  expect(completeButton().matches(':disabled')).toBe(true);

  cleanup();
  await openAs('cashier');
  expect(field('Quantity of Gula').value).toBe('1');
  // Being signed out says nothing about the first try.
  answer = () => failure(401, 'unauthorized', 'Sign in to continue');
  click('Send again');
  await screen.findByText('Sign in to continue');
  answer = () => failure(500, 'internal', 'Something went wrong');
  click('Send again');
  await screen.findByText('Something went wrong');
  answer = () => sold('22000.0000');
  click('Send again');
  expect((await screen.findByRole('status')).textContent).toContain('Change: 3,000');
  expect(sales).toHaveLength(4);
  expect(new Set(sales.map((sale) => JSON.stringify(sale))).size).toBe(1);
  expect(sales[0]?.key).toBeTruthy();
  expect(sessionStorage).toHaveLength(0);
});

test('after a refusal the cart shows the new price and can be sold', async () => {
  answer = () => {
    items = [{ ...gula, price: '23000.0000' }];
    return failure(409, 'price_changed', 'The price of Gula is now 23000');
  };
  await openAs('cashier');
  scan('gula');
  await screen.findByText('Gula');
  await complete();
  expect((await screen.findByRole('alert')).textContent).toBe('The price of Gula is now 23000');
  await totalIs('23,000');
  answer = () => sold();
  await complete();
  await screen.findByRole('status');
  expect(sales.map(({ body }) => body.lines)).toMatchObject([[{ price: '22000' }], [{ price: '23000' }]]);
  expect(sales[0]?.key).not.toBe(sales[1]?.key);
});

test('a shift is opened before selling, and closed by counting without knowing the answer', async () => {
  // Someone else has a shift, which this user cannot sell in.
  shifts = [other];
  await openAs('manager');
  expect(screen.queryByLabelText(SCANNER)).toBeNull();
  type('Cash in the drawer now', '100000');
  click('Open shift');
  await screen.findByLabelText(SCANNER);
  await waitFor(() => { expect(document.activeElement).toBe(field(SCANNER)); });

  // Not while something is being sold.
  scan('gula');
  await screen.findByText('Gula');
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Close shift' }).disabled).toBe(true);
  click('Remove Gula');
  click('Close shift');
  expect(field(SCANNER).matches(':disabled')).toBe(true);
  expect(document.body.textContent).not.toContain('100,000');
  type('Cash counted in the drawer', '98000');
  click('Close this shift');
  expect((await screen.findByRole('status')).textContent).toBe(
    'Shift closed. Counted 98,000, expected 100,000: 2,000 short',
  );
  await screen.findByLabelText('Cash in the drawer now');
  expect(moves).toEqual([
    { registerId: register.id, methodId: cash.id, openingCash: '100000' },
    { countedCash: '98000', version: 1 },
  ]);
});

test('a sale without an answer can be sent again after the shift was closed', async () => {
  answer = () => { throw new TypeError('Failed to fetch'); };
  await openAs('cashier');
  scan('gula');
  await screen.findByText('Gula');
  shifts = [];
  await complete();
  await screen.findByRole('button', { name: 'Send again' });
  expect(screen.queryByRole('button', { name: 'Open shift' })).toBeNull();
  answer = () => sold('22000.0000');
  click('Send again');
  expect((await screen.findByRole('status')).textContent).toContain('Sold INV-2026-000001');
  expect(new Set(sales.map(({ key }) => key)).size).toBe(1);
  await screen.findByRole('button', { name: 'Open shift' });
});

test('a manager sees all shifts and closes one that was left open', async () => {
  await openAs('manager');
  fireEvent.click(screen.getByRole('link', { name: 'Shifts' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Close the shift of a@example.com' }));
  type('Cash counted in the drawer', '98000');
  click('Close this shift');
  expect(await screen.findByText(/^Shift closed\. Counted 98,000/)).toBeTruthy();
});

const sellOnCredit = async () => {
  click('Sell on credit');
  type('Customer code or name', 'bud');
  fireEvent.keyDown(field('Customer code or name'), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('button', { name: 'C-1 Budi' }));
};

test('sells on credit: all of it, a typed part, or what is not paid now', async () => {
  step = '100.0000';
  await openAs('cashier');
  scan('gula');
  await screen.findByText('Gula');
  await sellOnCredit();
  // Nothing is paid now, so nothing is asked about payments, and nothing is rounded.
  expect(screen.queryByLabelText('Payment method')).toBeNull();
  expect(screen.queryByLabelText('Cash received')).toBeNull();
  expect(field('On credit to Budi').placeholder).toBe('22,000');
  await complete();
  await screen.findByRole('status');
  expect(sales[0]?.body).toMatchObject({ payments: [], customerId: budi.id, credit: '22000' });

  scan('gula');
  await screen.findByText('Gula');
  await sellOnCredit();
  type('On credit to Budi', '30000');
  expect(screen.getByText('The amount on credit is more than the total.')).toBeTruthy();
  type('On credit to Budi', '12030');
  expect(completeButton().disabled).toBe(true);
  click('Add a payment');
  // 9,970 is left for cash, which is rounded to 10,000.
  await totalIs('22,030');
  await complete();
  await waitFor(() => { expect(sales).toHaveLength(2); });
  expect(sales[1]?.body).toMatchObject({
    customerId: budi.id, credit: '12030', payments: [{ methodId: cash.id, amount: '10000' }],
  });
  await screen.findByText('No items yet.');

  // The next customer pays at once again.
  scan('gula');
  await screen.findByText('Gula');
  await complete();
  await waitFor(() => { expect(sales).toHaveLength(3); });
  expect(sales[2]?.body).toMatchObject({ customerId: null, credit: '0', payments: [{ amount: '22000' }] });
});

test('a customer that is not found or is removed leaves an ordinary sale', async () => {
  await openAs('cashier');
  scan('gula');
  await screen.findByText('Gula');
  click('Sell on credit');
  type('Customer code or name', 'xyz');
  click('Find');
  expect((await screen.findByRole('alert')).textContent).toContain('No customer found for xyz.');
  click('Cancel');
  await sellOnCredit();
  click('Remove Budi');
  expect(field('Payment method')).toBeTruthy();
  await complete();
  await screen.findByRole('status');
  expect(sales[0]?.body).toMatchObject({ customerId: null, credit: '0', payments: [{ methodId: cash.id, amount: '22000' }] });
});

test('a refused sale on credit says why and stays', async () => {
  answer = () => failure(422, 'credit_limit', 'Budi has only 300 credit left');
  await openAs('cashier');
  scan('gula');
  await screen.findByText('Gula');
  await sellOnCredit();
  await complete();
  expect((await screen.findByRole('alert')).textContent).toContain('Budi has only 300 credit left');
  expect(screen.getByText('Gula')).toBeTruthy();
  expect(field('On credit to Budi')).toBeTruthy();
});

test('changes a quantity with the buttons, and never below one', async () => {
  await openAs('cashier');
  scan('899');
  await waitFor(() => { expect(field('Quantity of Kopi').value).toBe('1'); });
  const fewer = screen.getByRole<HTMLButtonElement>('button', { name: 'One less of Kopi' });
  expect(fewer.disabled).toBe(true);
  click('One more of Kopi');
  click('One more of Kopi');
  expect(field('Quantity of Kopi').value).toBe('3');
  await totalIs('66,000');
  fireEvent.click(fewer);
  expect(field('Quantity of Kopi').value).toBe('2');
  // A part of one, such as a weight, stays as exact as it was typed.
  type('Quantity of Kopi', '0,25');
  click('One more of Kopi');
  expect(field('Quantity of Kopi').value).toBe('1.25');
});
