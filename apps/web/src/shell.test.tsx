import type { Role, SessionState } from '@pos/shared';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from './app.tsx';

beforeEach(() => { localStorage.removeItem('menu-open'); });
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Opens the app for someone with this role. Only the session gets an answer. Returns what was asked for. */
async function openAs(role: Role, path: string) {
  const tenant = { id: crypto.randomUUID(), name: 'Shop A', role };
  const session: SessionState = { status: 'ready', email: 'a@example.com', tenant, tenants: [tenant] };
  const asked: string[] = [];
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    const address = url.replace('/api/v1', '').split('?')[0] ?? '';
    asked.push(address);
    return Promise.resolve(address === '/session'
      ? Response.json(session)
      : Response.json({ code: 'x', message: 'Not today' }, { status: 503 }));
  }));
  render(<MemoryRouter initialEntries={[path]}><App /></MemoryRouter>);
  await screen.findByRole('button', { name: 'Sign out' });
  return asked;
}
test('the menu opens the group of the page, and says where you are', async () => {
  await openAs('owner', '/stock');
  expect(screen.getByRole('button', { name: 'Inventory', expanded: true })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Stock', current: 'page' })).toBeTruthy();
  const trail = screen.getByRole('navigation', { name: 'You are here' });
  expect(within(trail).getAllByRole('listitem').map(({ textContent }) => textContent)).toEqual(['Inventory', 'Stock']);

  const accounting = screen.getByRole('button', { name: 'Accounting', expanded: false });
  expect(screen.queryByRole('link', { name: 'Journals' })).toBeNull();
  fireEvent.click(accounting);
  expect(screen.getByRole('link', { name: 'Journals' })).toBeTruthy();
});

test('the menu of a cashier has only what a cashier may open', async () => {
  await openAs('cashier', '/nope');
  const menu = screen.getByRole('navigation', { name: 'Menu' });
  expect(within(menu).getAllByRole('button').map(({ textContent }) => textContent)).toEqual(['Selling', 'Inventory']);
  // Selling is open from the start.
  fireEvent.click(within(menu).getByRole('button', { name: 'Inventory', expanded: false }));
  expect(within(menu).getAllByRole('link').map(({ textContent }) => textContent))
    .toEqual(['Overview', 'Sell', 'Sales', 'Sales returns', 'Items']);
});

test('the overview of a cashier asks for no reports', async () => {
  const asked = await openAs('cashier', '/');
  expect(await screen.findByRole('heading', { name: 'Latest sales' })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: 'Result of the month' })).toBeNull();
  expect(new Set(asked)).toEqual(new Set(['/session', '/sales']));
});

test('a part of the overview that cannot be read says so, and leaves the others', async () => {
  await openAs('owner', '/');
  expect(await screen.findAllByText('Not today')).not.toHaveLength(0);
  expect(screen.getByRole('heading', { name: 'Balance today' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Go to the till' })).toBeTruthy();
});
