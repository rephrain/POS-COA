import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from './app.tsx';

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
const HEADLINE = 'Run your business. Let accounting take care of itself.';
const headline = () => screen.findByRole('heading', { level: 1, name: HEADLINE });

test('shows the public page to visitors, and leads to signing in and signing up', async () => {
  open('/', nobody);
  await headline();
  const all = (name: string) => screen.getAllByRole('link', { name }).map((link) => link.getAttribute('href'));
  expect(new Set(all('Get started'))).toEqual(new Set(['/signup']));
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
