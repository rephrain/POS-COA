import type { SessionState } from '@pos/shared';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from './app.tsx';

const uuid = () => crypto.randomUUID();
const tenant = { id: uuid(), name: 'Shop', role: 'accountant' as const };
const session: SessionState = { status: 'ready', email: 'a@example.com', tenant, tenants: [tenant] };
const account = (code: string, name: string, role: string | null, parentId: string | null = null) => ({
  id: uuid(), code, name, type: 'asset', parentId, role, isControl: false, isSystem: true, active: true, version: 1,
});
const bank = account('1110', 'Bank', 'BANK');
const qr = { id: uuid(), name: 'QRIS', kind: 'clearing', accountId: uuid(), active: true, version: 1 };
const cash = { ...qr, id: uuid(), name: 'Tunai', kind: 'cash' };
const payment = (saleNumber: string, docDate: string, amount: string, reference: string | null = null) =>
  ({ id: uuid(), saleNumber, docDate, amount, reference });

let sent: { path: string; body: unknown }[];
let answers: Record<string, () => object>;
beforeEach(() => {
  sent = [];
  vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => {
    const path = url.replace('/api/v1', '').split('?')[0] ?? '';
    if (init.method === 'POST') sent.push({ path, body: init.body ? JSON.parse(init.body as string) : null });
    const answer = answers[`${init.method ?? 'GET'} ${path}`];
    return Promise.resolve(
      answer ? Response.json(answer()) : Response.json({ code: 'x', message: `No ${path}` }, { status: 404 }),
    );
  }));
  answers = {
    'GET /session': () => session,
    'GET /accounts': () => ({ items: [account('1100', 'Cash', 'CASH'), bank], nextCursor: null }),
    'GET /payment-methods': () => ({ items: [cash, qr], nextCursor: null }),
  };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const open = (path: string) => render(<MemoryRouter initialEntries={[path]}><App /></MemoryRouter>);
const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });

test('chooses the payments of a payout and posts the difference as a fee', async () => {
  const [first, second, later] = [
    payment('INV-1', '2027-01-02', '100000', 'A1'), payment('INV-2', '2027-01-03', '30000'), payment('INV-3', '2027-01-09', '5000'),
  ];
  const settlement = {
    id: uuid(), number: 'STL-2027-000001', status: 'posted', docDate: '2027-01-05', note: null, reversesId: null,
    reversedById: null, version: 1, methodId: qr.id, methodName: 'QRIS', bankAccountId: bank.id,
    gross: '130000', fee: '910', net: '129090',
  };
  answers['GET /settlements'] = () => ({ items: sent.length ? [settlement] : [], nextCursor: null });
  answers['GET /settlements/unsettled'] = () => ({ items: sent.length ? [later] : [first, second, later], hasMore: false });
  answers['POST /settlements'] = () => settlement;
  open('/settlements');
  await screen.findByLabelText('Arrived on');
  type('Arrived on', '2027-01-01');
  expect(await screen.findByText(/No payments by QRIS up to this date are waiting/)).toBeTruthy();
  type('Arrived on', '2027-01-05');
  await screen.findByLabelText('INV-1, A1');
  // Sold after the money arrived.
  expect(screen.queryByLabelText('INV-3')).toBeNull();
  fireEvent.click(screen.getByLabelText('All payments'));
  fireEvent.click(screen.getByLabelText('INV-2'));
  type('Amount that arrived', '100500');
  expect(screen.getByText('500 more than the payments')).toBeTruthy();
  expect(button('Post settlement').disabled).toBe(true);
  fireEvent.click(screen.getByLabelText('INV-2'));
  type('Amount that arrived', '129090');
  expect(screen.getByText('Fee: 910')).toBeTruthy();
  fireEvent.click(button('Post settlement'));
  expect(await screen.findByText('Posted STL-2027-000001')).toBeTruthy();
  expect(sent).toEqual([{
    path: '/settlements',
    body: {
      methodId: qr.id, bankAccountId: bank.id, date: '2027-01-05', fee: '910', note: '', paymentIds: [first.id, second.id],
    },
  }]);
  await screen.findByText(/130,000 less 910 fee/);
  expect(button('Reverse STL-2027-000001')).toBeTruthy();
});

test('ticks bank entries until nothing is different, and undoes only the last statement', async () => {
  const line = (memo: string, date: string, amount: string) =>
    ({ id: uuid(), date, sourceType: 'settlement', number: null, memo, amount });
  const [comesIn, goesOut] = [line('STL-1', '2027-01-05', '129090'), line('STL-2', '2027-01-06', '-9090')];
  const statement = (statementDate: string, undoneAt: string | null = null) =>
    ({ id: uuid(), accountId: bank.id, statementDate, statementBalance: '50000', undoneAt, lineCount: 1 });
  const saved = [statement('2027-01-04', '2027-01-05T00:00:00.000Z'), statement('2027-01-03'), statement('2027-01-01')];
  answers['GET /bank-reconciliations'] = () => ({ items: saved, nextCursor: null });
  answers['GET /bank-reconciliations/unreconciled'] = () =>
    ({ reconciled: '50000', lastDate: '2027-01-03', items: [comesIn, goesOut], hasMore: false });
  answers['POST /bank-reconciliations'] = () => statement('2027-01-31');
  open('/bank-reconciliation');
  await screen.findByLabelText('Settlement STL-1');
  type('Statement date', '2027-01-31');
  type('Balance on the statement', '170000');
  fireEvent.click(await screen.findByLabelText('Settlement STL-1'));
  const difference = () => screen.getByText('Still different from the statement').closest('dt')?.nextSibling?.textContent;
  // 170,000 less 50,000 of earlier statements and 129,090.
  expect(difference()).toBe('-9,090');
  expect(button('Save reconciliation').disabled).toBe(true);
  fireEvent.click(screen.getByLabelText('Settlement STL-2'));
  expect(difference()).toBe('0');
  fireEvent.click(button('Save reconciliation'));
  await waitFor(() => { expect(sent).toHaveLength(1); });
  expect(sent[0]?.body).toEqual({
    accountId: bank.id, statementDate: '2027-01-31', statementBalance: '170000', lineIds: [comesIn.id, goesOut.id],
  });
  await screen.findByText('Saved. The entries match the statement');
  expect(screen.getAllByRole('button', { name: /^Undo/ }).map((b) => b.getAttribute('aria-label'))).toEqual(['Undo Jan 3, 2027']);
});
