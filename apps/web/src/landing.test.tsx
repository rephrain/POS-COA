import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from './app.tsx';
import { ACCOUNTS, WEEK, balanceAfter, totalOf } from './landing-week.ts';

beforeEach(() => { localStorage.removeItem('signed-in'); });
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const tenant = { id: crypto.randomUUID(), name: 'Shop A', role: 'owner' };
const ready = () => Response.json({ status: 'ready', email: 'a@example.com', tenant, tenants: [tenant] });
const nobody = () => Response.json({ code: 'x', message: 'Sign in to continue' }, { status: 401 });
function open(path: string, answer: () => Response | Promise<Response>) {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(answer())));
  render(<MemoryRouter initialEntries={[path]}><App /></MemoryRouter>);
}
const HEADLINE = 'Every transaction has a story. Every number has its place.';
const headline = () => screen.findByRole('heading', { level: 1, name: HEADLINE });

test('shows the public page to visitors, and leads to signing in and signing up', async () => {
  open('/', nobody);
  await headline();
  const all = (name: string) => screen.getAllByRole('link', { name }).map((link) => link.getAttribute('href'));
  expect(new Set(all('Start your business'))).toEqual(new Set(['/signup']));
  expect(new Set(all('Sign in'))).toEqual(new Set(['/sign-in']));
  // Every link on the page leads to a place that is there.
  for (const link of document.querySelectorAll('a[href^="#"]')) {
    expect(document.querySelector(link.getAttribute('href') ?? ''), link.textContent).toBeTruthy();
  }
  fireEvent.click(screen.getAllByRole('link', { name: 'Sign in' })[0] as HTMLElement);
  expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeTruthy();
});

test('every example is an entry that balances', async () => {
  open('/', nobody);
  await headline();
  const choices = within(screen.getByRole('group', { name: 'Choose what happens in the shop' })).getAllByRole('button');
  expect(choices).toHaveLength(4);
  const totals = choices.map((choice) => {
    fireEvent.click(choice);
    expect(choice.getAttribute('aria-pressed')).toBe('true');
    const entry = screen.getByRole('table', { name: /^Journal entry for/ });
    const [, debit, credit] = within(entry).getByRole('row', { name: /^Total/ }).children;
    expect(debit?.textContent).toBe(credit?.textContent);
    return debit?.textContent;
  });
  expect(totals).toEqual(['855,000', '854,700', '300,000', '21,000']);
});

test('every entry of the practice week balances, and the week ends as docs/pilot.md says', () => {
  expect(WEEK).toHaveLength(15);
  for (const { number, entry } of WEEK) expect(totalOf(entry, 'debit'), number).toBe(totalOf(entry, 'credit'));
  expect(Object.fromEntries(ACCOUNTS.map(({ name }) => [name, balanceAfter(name, WEEK.length)]))).toEqual({
    'Cash on Hand': '2224900', Bank: '9965000', 'Payment Clearing': '0', 'Accounts Receivable': '333000',
    Inventory: '1494000', 'Input Tax': '84700', 'Accounts Payable': '854700', 'Goods Received Not Invoiced': '0',
    'Output Tax': '136400', 'Owner Drawings': '200000', 'Sales Revenue': '1250000', 'Sales Returns': '10000',
    'Cost of Goods Sold': '755000', 'Inventory Shrinkage': '21000', 'Operating Expenses': '150000',
    'Payment Fees': '1500', 'Cash Over/Short': '2000',
  });
});

test('shows the entry of any event of the week, and plays them one after the other', async () => {
  open('/', nobody);
  await headline();
  const shown = () => screen.getByRole('table', { name: 'What was booked for it' }).textContent;
  fireEvent.click(screen.getByRole('button', { name: 'Stock count, Sun Jan 31' }));
  expect(shown()).toContain('Inventory Shrinkage21,000');
  fireEvent.click(screen.getByRole('button', { name: 'Next event' }));
  expect(shown()).toContain('Owner Drawings200,000');
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Next event' }).disabled).toBe(true);
  vi.useFakeTimers();
  try {
    // At the end it starts again from the first event.
    fireEvent.click(screen.getByRole('button', { name: 'Play the week' }));
    expect(shown()).toContain('Cash on Hand555,000');
    act(() => { vi.advanceTimersByTime(1500); });
    expect(shown()).toContain('Payment Clearing166,500');
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    act(() => { vi.advanceTimersByTime(5000); });
    expect(shown()).toContain('Payment Clearing166,500');
  } finally {
    vi.useRealTimers();
  }
});

test('a posting rule opens when its event is chosen', async () => {
  open('/', nobody);
  await headline();
  const rule = screen.getByRole('button', { name: 'A supplier is paid' });
  fireEvent.click(rule);
  expect(rule.getAttribute('aria-expanded')).toBe('true');
  expect(document.getElementById(rule.getAttribute('aria-controls') ?? '')?.textContent).toBe('DebitAccounts PayableCreditCash or Bank');
  expect(screen.getByRole('button', { name: 'Goods are received' }).getAttribute('aria-expanded')).toBe('false');
});

test('opens and closes the menu of a phone', async () => {
  open('/', nobody);
  await headline();
  const menu = screen.getByRole('button', { name: 'Main menu' });
  fireEvent.click(menu);
  expect(menu.getAttribute('aria-expanded')).toBe('true');
  fireEvent.keyDown(menu, { key: 'Escape' });
  expect(menu.getAttribute('aria-expanded')).toBe('false');
});

test('people who are signed in go to their company, without seeing the public page first', async () => {
  open('/', ready);
  expect(await screen.findByRole('heading', { name: 'Shop A' })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: HEADLINE })).toBeNull();
  cleanup();
  // The next time, while the server has not answered yet.
  open('/', () => new Promise<Response>(() => undefined));
  expect(screen.queryByRole('heading', { name: HEADLINE })).toBeNull();
  cleanup();
  open('/sign-in', ready);
  expect(await screen.findByRole('heading', { name: 'Shop A' })).toBeTruthy();
});

test('screens of a company still ask visitors to sign in', async () => {
  open('/sales', nobody);
  expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeTruthy();
});
