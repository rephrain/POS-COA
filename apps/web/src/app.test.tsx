import type { SessionState } from '@pos/shared';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';
import { App } from './app.tsx';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const company = (name: string) => ({ id: crypto.randomUUID(), name, role: 'owner' as const });
const shop = company('Shop A');
const ready: SessionState = { status: 'ready', email: 'a@example.com', tenant: shop, tenants: [shop] };
const waiting = (status: SessionState['status']): SessionState => ({
  status,
  email: 'a@example.com',
  tenant: null,
  tenants: [],
});
const failure = (status: number, message: string) =>
  Response.json({ code: 'x', message }, { status });

/** Opens the app. Each request gets the next response. */
function open(path: string, ...responses: Response[]) {
  const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
  for (const response of responses) fetch.mockResolvedValueOnce(response);
  vi.stubGlobal('fetch', fetch);
  render(<MemoryRouter initialEntries={[path]}><App /></MemoryRouter>);
  return fetch;
}
const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const click = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }));

test('signs in, shows a wrong password, then opens the company', async () => {
  const fetch = open(
    '/',
    failure(401, 'Sign in to continue'),
    failure(401, 'Email or password is incorrect'),
    Response.json(ready),
  );
  await screen.findByRole('heading', { name: 'Sign in' });
  type('Email', 'a@example.com');
  type('Password', 'secret');
  await click('Sign in');
  expect((await screen.findByRole('alert')).textContent).toBe('Email or password is incorrect');
  await click('Sign in');
  expect(await screen.findByRole('heading', { name: 'Shop A' })).toBeTruthy();
  expect(fetch.mock.lastCall?.[1].body).toBe('{"email":"a@example.com","password":"secret"}');
});

test('sets up two-factor with a QR code and a key to type', async () => {
  const setup = {
    secret: 'ABCDEFGH',
    uri: 'otpauth://totp/POS:a?secret=ABCDEFGH',
    recoveryCodes: ['AAAAA-BBBBB', 'CCCCC-DDDDD'],
  };
  open(
    '/',
    Response.json(waiting('totp_setup_required')),
    Response.json(setup),
    Response.json(ready),
  );
  await click('Start setup');
  expect(await screen.findByText('CCCCC-DDDDD')).toBeTruthy();
  await click('I have saved them');
  expect(await screen.findByRole('img', { name: 'QR code for setup' })).toBeTruthy();
  expect(screen.getByText('ABCD EFGH')).toBeTruthy();
  type('6-digit code', '123456');
  await click('Turn on');
  expect(await screen.findByRole('heading', { name: 'Shop A' })).toBeTruthy();
});

test('asks for a code, and allows changing account', async () => {
  open('/', Response.json(waiting('totp_required')), new Response(null, { status: 204 }));
  await screen.findByLabelText('6-digit code');
  await click('Use another account');
  expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeTruthy();
});

test('accepts a recovery code when the authenticator is lost', async () => {
  const fetch = open(
    '/',
    Response.json(waiting('totp_required')),
    Response.json(waiting('totp_setup_required')),
  );
  await click('Lost your authenticator?');
  type('Recovery code', 'AAAAA-BBBBB');
  await click('Continue');
  expect(await screen.findByRole('heading', { name: 'Set up two-factor sign-in' })).toBeTruthy();
  expect(fetch.mock.lastCall?.[0]).toBe('/api/v1/totp/recover');
});

test('lets the user choose a company', async () => {
  const tenants = [shop, company('Shop B')];
  open('/', Response.json({ ...waiting('tenant_required'), tenants }), Response.json(ready));
  await screen.findByRole('button', { name: 'Shop B' });
  await click('Shop A');
  expect(await screen.findByRole('heading', { name: 'Shop A' })).toBeTruthy();
});

test('signs out', async () => {
  open('/', Response.json(ready), new Response(null, { status: 204 }));
  await click('Sign out');
  expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeTruthy();
});

test('offers to try again when the server is failing', async () => {
  open('/', new Response('Bad gateway', { status: 502 }), Response.json(ready));
  await screen.findByRole('heading', { name: 'Cannot reach the server' });
  await click('Try again');
  expect(await screen.findByRole('heading', { name: 'Shop A' })).toBeTruthy();
});

test('unknown pages offer a way back', async () => {
  open('/nope', Response.json(ready));
  expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeTruthy();
});
