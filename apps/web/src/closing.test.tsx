import type { SessionState } from '@pos/shared';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from './app.tsx';

const uuid = () => crypto.randomUUID();
const tenant = { id: uuid(), name: 'Shop', role: 'accountant' as const };
const session: SessionState = { status: 'ready', email: 'a@example.com', tenant, tenants: [tenant] };
const account = (code: string, name: string, role: string) => ({
  id: uuid(), code, name, type: 'asset', parentId: null, role, isControl: false, isSystem: true, active: true, version: 1,
});
const [cash, bank] = [account('1100', 'Cash', 'CASH'), account('1110', 'Bank', 'BANK')];
const document = (number: string, change: object = {}) => ({
  id: uuid(), number, status: 'posted', docDate: '2026-11-30', note: null, reversesId: null, reversedById: null, version: 1, ...change,
});
const settlement = (number: string, change: object = {}) =>
  document(number, {
    fromDate: '2026-11-01', toDate: '2026-11-30', output: '500.0000', input: '200.0000', due: '300.0000', paid: '0.0000',
    isOpening: false, ...change,
  });
const partner = { id: uuid(), code: 'C-1', name: 'Budi', phone: null, email: null, taxNumber: null, paymentTermsDays: 0, active: true, version: 1 };
const list = (...items: object[]) => ({ items, nextCursor: null });

let sent: { path: string; body: unknown; key: string | null }[];
let answers: Record<string, () => object | Response>;
beforeEach(() => {
  sent = [];
  vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => {
    const path = url.replace('/api/v1', '').split('?')[0] ?? '';
    if (init.method === 'POST') {
      sent.push({ path, body: init.body ? JSON.parse(init.body as string) : null, key: new Headers(init.headers).get('idempotency-key') });
    }
    const answer = answers[`${init.method ?? 'GET'} ${path}`]?.();
    if (answer instanceof Response) return Promise.resolve(answer);
    return Promise.resolve(answer ? Response.json(answer) : Response.json({ code: 'x', message: `No ${path}` }, { status: 404 }));
  }));
  answers = { 'GET /session': () => session, 'GET /accounts': () => list(cash, bank) };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const open = (path: string) => render(<MemoryRouter initialEntries={[path]}><App /></MemoryRouter>);
const type = (label: string | RegExp, value: string, inside = screen as Pick<typeof screen, 'getByLabelText'>) =>
  fireEvent.change(inside.getByLabelText(label), { target: { value } });
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });

test('settles the tax of a month with the part of the input tax that is claimed', async () => {
  answers['GET /tax-settlements'] = () => (sent.length ? list(settlement('TAX-1')) : list());
  answers['GET /tax-settlements/next'] = () => ({ from: '2026-11-01', to: '2026-11-30', output: '500.0000', input: '230.0000' });
  answers['POST /tax-settlements'] = () => settlement('TAX-1');
  open('/tax-settlements');
  await screen.findByText('No tax was settled yet.');
  type('Settle up to', '2026-11-30');
  fireEvent.click(button('Work out'));
  await screen.findByLabelText('Input tax you claim');
  const result = () => screen.getByText(/^To pay/).textContent;
  expect(result()).toBe('To pay: 270. Input tax left for later: 0.');
  for (const wrong of ['231', '-1', 'x', '']) {
    type('Input tax you claim', wrong);
    expect(button('Settle tax').disabled, wrong).toBe(true);
  }
  type('Input tax you claim', '200');
  expect(result()).toBe('To pay: 300. Input tax left for later: 30.');
  fireEvent.click(button('Settle tax'));
  expect(await screen.findByText('Posted TAX-1')).toBeTruthy();
  expect(sent.map(({ body }) => body)).toEqual([{ to: '2026-11-30', output: '500.0000', input: '200', note: '' }]);
  expect(screen.queryByLabelText('Input tax you claim')).toBeNull();
  expect(screen.getByRole('link', { name: 'Pay TAX-1' }).textContent).toBe('Pay 300');
});

test('a refused settlement can be sent again with the same key', async () => {
  let tries = 0;
  answers['GET /tax-settlements'] = () => list();
  answers['GET /tax-settlements/next'] = () => ({ from: '2026-11-01', to: '2026-11-30', output: '5.0000', input: '0.0000' });
  answers['POST /tax-settlements'] = () =>
    (tries += 1) === 1 ? Response.json({ code: 'internal', message: 'Lost' }, { status: 500 }) : settlement('TAX-1');
  open('/tax-settlements');
  await screen.findByText('No tax was settled yet.');
  fireEvent.click(button('Work out'));
  await screen.findByLabelText('Input tax you claim');
  fireEvent.click(button('Settle tax'));
  await screen.findByRole('alert');
  await waitFor(() => { expect(button('Settle tax').disabled).toBe(false); });
  fireEvent.click(button('Settle tax'));
  await screen.findByText('Posted TAX-1');
  expect(sent[0]?.key).toBeTruthy();
  expect(sent[1]?.key).toBe(sent[0]?.key);
  // After a reversal, the same amounts are a new settlement.
  fireEvent.click(button('Work out'));
  await screen.findByLabelText('Input tax you claim');
  fireEvent.click(button('Settle tax'));
  await waitFor(() => { expect(sent).toHaveLength(3); });
  expect(sent[2]?.key).not.toBe(sent[0]?.key);
});

test('pays settled tax from the bank, and reverses an opening one at its own address', async () => {
  const [unpaid, paid] = [settlement('TAX-1', { paid: '100.0000' }), settlement('OPT-1', { isOpening: true, paid: '300.0000' })];
  answers['GET /tax-settlements'] = () => list(unpaid, paid, settlement('TAX-0', { status: 'reversed' }));
  answers['GET /money-entries'] = () => list();
  answers['POST /money-entries'] = () => ({
    ...document('x', { number: null, status: 'draft' }), kind: 'tax_payment', amount: '200', fromAccountId: bank.id, toAccountId: null,
    supplierId: null, saleId: null, taxSettlementId: unpaid.id,
  });
  answers[`POST /opening-tax/${paid.id}/reverse`] = () => settlement('OPT-2');
  vi.stubGlobal('confirm', () => true);
  open('/tax-settlements');
  await screen.findByText('Paid');
  expect(screen.queryByRole('button', { name: 'Reverse TAX-0' })).toBeNull();
  fireEvent.click(button('Reverse OPT-1'));
  await screen.findByText('Posted OPT-2');
  fireEvent.click(screen.getByRole('link', { name: 'Pay TAX-1' }));
  await screen.findByRole('option', { name: 'TAX-1, 200 to pay' });
  expect(screen.getByLabelText<HTMLSelectElement>('Tax settlement').value).toBe(unpaid.id);
  expect(screen.queryByRole('option', { name: /OPT-1/ })).toBeNull();
  const from = screen.getByLabelText('Paid from');
  expect(within(from).getAllByRole('option').map(({ textContent }) => textContent)).toEqual(['Choose an account', '1110 Bank']);
  type('Paid from', bank.id);
  type('Amount', '200');
  type('Date', '2026-12-10');
  fireEvent.click(button('Save draft'));
  await screen.findByText('Draft saved');
  expect(sent.at(-1)?.body).toEqual({
    kind: 'tax_payment', docDate: '2026-12-10', amount: '200', fromAccountId: bank.id, toAccountId: null, supplierId: null,
    saleId: null, taxSettlementId: unpaid.id, note: '',
  });
});

test('closes a year after asking, and reverses only the last close, with a reason', async () => {
  const close = (year: number, change: object = {}) =>
    document(`YEC-${year}`, { year, netProfit: '670.0000', drawings: '100.0000', ...change });
  const [old, last] = [close(2024, { netProfit: '-40.0000', drawings: '0.0000' }), close(2025)];
  answers['GET /year-closes'] = () => (sent.length ? list(last, old) : list(old));
  answers['POST /year-closes'] = () => last;
  answers[`POST /year-closes/${last.id}/reverse`] = () => last;
  const ask = vi.fn(() => false);
  vi.stubGlobal('confirm', ask);
  vi.stubGlobal('prompt', () => ' A late bill ');
  open('/year-end');
  await screen.findByText('Loss 40');
  expect(screen.getByLabelText<HTMLInputElement>('Year').value).toBe('2025');
  fireEvent.click(button('Close year'));
  expect(sent).toEqual([]);
  ask.mockReturnValue(true);
  fireEvent.click(button('Close year'));
  await screen.findByText('Closed 2025 with YEC-2025');
  expect(screen.getByText('Profit 670, taken out 100')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Reverse the close of 2024' })).toBeNull();
  fireEvent.click(button('Reverse the close of 2025'));
  await screen.findByText('Reversed the close of 2025');
  expect(sent.map(({ body }) => body)).toEqual([{ year: 2025 }, { reason: 'A late bill' }]);
});

test('enters opening invoices, bills and tax, and each invoice once', async () => {
  const debt = (number: string) => document(number, { partnerId: partner.id, partnerName: 'Budi', supplierRef: null, dueDate: '2025-11-01', total: '900.0000' });
  const answersFor = (what: string, number: string) => {
    answers[`GET /opening-${what}`] = () => (sent.some(({ path }) => path === `/opening-${what}`) ? list(debt(number)) : list());
    answers[`POST /opening-${what}`] = () => debt(number);
  };
  answersFor('invoices', 'OPI-1');
  answersFor('bills', 'OPB-1');
  answers['GET /customers'] = () => list({ ...partner, creditLimit: null }, { ...partner, id: uuid(), name: 'Old', active: false, creditLimit: null });
  answers['GET /suppliers'] = () => list({ ...partner, name: 'PT Jaya' });
  answers['POST /opening-tax'] = () => settlement('OPT-1', { isOpening: true });
  open('/opening-balances');
  await screen.findByText('There are no opening invoices yet.');
  await screen.findByText('There are no opening bills yet.');
  for (const [title, who, name, number] of [['Customer invoices', 'Customer', 'Post invoice', 'OPI-1'], ['Supplier bills', 'Supplier', 'Post bill', 'OPB-1']] as const) {
    const section = within(screen.getByRole('region', { name: title }));
    expect(section.queryByRole('option', { name: /Old/ })).toBeNull();
    type(who, partner.id, section);
    type('Still open', '900', section);
    type('Due date', '2025-11-01', section);
    type('Old number', 'F-12', section);
    fireEvent.click(section.getByRole('button', { name }));
    await section.findByText(`Posted ${number}`);
    // Empty, ready for the next one.
    expect(section.getByLabelText<HTMLInputElement>('Still open').value).toBe('');
  }
  type('Input tax, not claimed yet', '22000');
  fireEvent.click(button('Post tax'));
  await screen.findByText('Posted OPT-1');
  expect(sent.map(({ body }) => body)).toEqual([
    { customerId: partner.id, amount: '900', dueDate: '2025-11-01', note: 'F-12' },
    { supplierId: partner.id, amount: '900', dueDate: '2025-11-01', supplierRef: 'F-12' },
    { output: '0', input: '22000', due: '0' },
  ]);
  // The same customer can have two invoices of the same amount, so the next one gets a key of its own.
  const invoices = within(screen.getByRole('region', { name: 'Customer invoices' }));
  type('Customer', partner.id, invoices);
  type('Still open', '900', invoices);
  type('Due date', '2025-11-01', invoices);
  type('Old number', 'F-12', invoices);
  fireEvent.click(invoices.getByRole('button', { name: 'Post invoice' }));
  await waitFor(() => { expect(sent).toHaveLength(4); });
  expect(sent[3]?.key).not.toBe(sent[0]?.key);
});
