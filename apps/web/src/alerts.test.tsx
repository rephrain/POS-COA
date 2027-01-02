import type { SessionState } from '@pos/shared';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from './app.tsx';

const uuid = () => crypto.randomUUID();
const session = (role: 'owner' | 'manager' | 'cashier'): SessionState => {
  const tenant = { id: uuid(), name: 'Shop', role };
  return { status: 'ready', email: 'a@example.com', tenant, tenants: [tenant] };
};
const list = (...items: object[]) => ({ items, nextCursor: null });
const alert = (message: string, change: object = {}) =>
  ({ id: uuid(), kind: 'mismatch', message, createdAt: '2027-01-02T18:05:00.000Z', resolvedAt: null, ...change });

let sent: unknown[];
let answers: Record<string, () => object>;
beforeEach(() => {
  sent = [];
  vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => {
    const path = url.replace('/api/v1', '').replace(/[?&]limit=\d+/, '');
    if (init.method === 'PUT') sent.push(JSON.parse(init.body as string));
    const answer = answers[path]?.();
    return Promise.resolve(answer ? Response.json(answer) : Response.json({ code: 'x', message: `No ${path}` }, { status: 404 }));
  }));
  answers = { '/session': () => session('owner') };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const open = (path: string) => render(<MemoryRouter initialEntries={[path]}><App /></MemoryRouter>);

test('lists what needs a person, and what was solved', async () => {
  answers['/alerts'] = () => list(
    alert('Inventory: the ledger has 5, but the documents add up to 0.'),
    alert('Teh is low.', { kind: 'reorder' }),
  );
  answers['/alerts?state=resolved'] = () => list(alert('Opening new months did not finish.', { kind: 'job_failed', resolvedAt: '2027-01-03T18:05:00.000Z' }));
  open('/alerts');
  const items = within(await screen.findByRole('list', { name: 'Open' }));
  await screen.findByText(/Inventory: the ledger/);
  expect(items.getAllByRole('listitem').map((item) => item.querySelector('strong')?.textContent)).toEqual(['The books do not agree', 'Low stock']);
  expect(screen.getByText(/mistake in the app, not in your work/)).toBeTruthy();
  expect(within(screen.getByRole('list', { name: 'Solved' })).getAllByRole('listitem')).toHaveLength(1);
  expect(screen.queryByText('Nothing needs attention.')).toBeNull();
});

test('says so when nothing needs attention, and cashiers have no alerts', async () => {
  answers['/alerts'] = answers['/alerts?state=resolved'] = () => list();
  open('/alerts');
  expect(await screen.findByText('Nothing needs attention.')).toBeTruthy();
  expect(screen.queryByText(/mistake in the app/)).toBeNull();
  expect(screen.queryByText('Solved')).toBeNull();
  expect(screen.getByRole('link', { name: 'Alerts' })).toBeTruthy();
  cleanup();
  answers['/session'] = () => session('cashier');
  open('/');
  await screen.findByText(/signed in as cashier/);
  expect(screen.queryByRole('link', { name: 'Alerts' })).toBeNull();
});

test('low stock is not called a mistake in the app', async () => {
  answers['/alerts'] = () => list(alert('Teh is low.', { kind: 'reorder' }));
  answers['/alerts?state=resolved'] = () => list();
  open('/alerts');
  await screen.findByText(/Teh is low/);
  expect(screen.queryByText(/mistake in the app/)).toBeNull();
});

test('the owner chooses when months close, or that they never do', async () => {
  let periodLockDays: number | null = null;
  answers['/company-settings'] = () => {
    const last = sent.at(-1) as { periodLockDays: number | null } | undefined;
    if (last) periodLockDays = last.periodLockDays;
    return { name: 'Shop', currency: 'IDR', timezone: 'Asia/Jakarta', decimals: 0, cashRoundingStep: '0.0000', periodLockDays,
      language: 'en', address: null, phone: null, taxNumber: null, receiptNote: null, version: 1 + sent.length };
  };
  open('/company-settings');
  await screen.findByText('Months stay open until someone closes them.');
  const field = () => screen.getByLabelText<HTMLInputElement>(/^Close a month after/);
  const save = (days: string) => {
    fireEvent.change(field(), { target: { value: days } });
    fireEvent.click(screen.getByRole('button', { name: 'Save days' }));
  };
  save('40');
  expect(await screen.findByText(/^A month closes by itself 40 days after it ends/)).toBeTruthy();
  expect(field().value).toBe('40');
  save('');
  expect(await screen.findByText('Months stay open until someone closes them.')).toBeTruthy();
  expect(sent).toEqual([{ periodLockDays: 40, version: 1 }, { periodLockDays: null, version: 2 }]);
});
