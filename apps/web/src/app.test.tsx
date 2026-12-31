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

const noContent = () => new Response(null, { status: 204 });

test('asks for a password reset without saying whether the account exists', async () => {
  const fetch = open('/forgot-password', noContent());
  type('Email', 'a@example.com');
  await click('Send link');
  expect(await screen.findByText(/If a@example.com has an account/)).toBeTruthy();
  expect(fetch.mock.lastCall?.[1].body).toBe('{"email":"a@example.com"}');
});

test('sets a new password with the token from the link', async () => {
  const message = 'This link has expired or was already used';
  const fetch = open('/reset-password#abc', failure(422, message), noContent());
  type('New password', 'a new long password');
  await click('Change password');
  expect((await screen.findByRole('alert')).textContent).toBe(message);
  await click('Change password');
  expect(await screen.findByRole('heading', { name: 'Password changed' })).toBeTruthy();
  expect(fetch.mock.lastCall?.[1].body).toBe('{"token":"abc","password":"a new long password"}');
});

test('a new person chooses a password to accept an invitation', async () => {
  const details = { company: 'Shop A', email: 'b@example.com', needsPassword: true };
  open('/accept-invitation#abc', Response.json(details), noContent());
  await screen.findByRole('heading', { name: 'Join Shop A' });
  type('New password', 'a new long password');
  await click('Join');
  expect(await screen.findByRole('heading', { name: 'You joined Shop A' })).toBeTruthy();
});

test('someone with an account accepts without a password', async () => {
  const details = { company: 'Shop A', email: 'b@example.com', needsPassword: false };
  const fetch = open('/accept-invitation#abc', Response.json(details), noContent());
  await click('Join');
  await screen.findByRole('heading', { name: 'You joined Shop A' });
  expect(fetch.mock.lastCall?.[1].body).toBe('{"token":"abc"}');
});

test('an invitation that no longer works says what to do', async () => {
  const response = Response.json({ code: 'invalid_link', message: 'x' }, { status: 422 });
  open('/accept-invitation#abc', response);
  expect((await screen.findByRole('alert')).textContent).toContain('Ask for a new one');
});

const list = (...items: object[]) => Response.json({ items, nextCursor: null });
const cashier = {
  id: crypto.randomUUID(),
  email: 'b@example.com',
  role: 'cashier',
  active: true,
  version: 3,
};

test('changes a role with the version it was shown, and shows a refusal', async () => {
  const fetch = open(
    '/users',
    Response.json(ready),
    list(cashier),
    list(),
    failure(409, 'Someone else changed this user. Reload and try again'),
    list({ ...cashier, role: 'manager', version: 4 }),
    list(),
  );
  fireEvent.change(await screen.findByLabelText('Role of b@example.com'), {
    target: { value: 'accountant' },
  });
  expect((await screen.findByRole('alert')).textContent).toContain('Someone else changed');
  expect(fetch.mock.calls[3]?.[1].body).toBe('{"role":"accountant","active":true,"version":3}');
  // The list was loaded again, so the next try starts from the current state.
  expect(screen.getByLabelText<HTMLSelectElement>('Role of b@example.com').value).toBe('manager');
});

test('sends an invitation and lists it', async () => {
  const waitingPerson = {
    id: crypto.randomUUID(),
    email: 'c@example.com',
    role: 'manager',
    expiresAt: '2027-01-07T00:00:00.000Z',
  };
  const fetch = open(
    '/users',
    Response.json(ready),
    list(cashier),
    list(),
    noContent(),
    list(cashier),
    list(waitingPerson),
  );
  await screen.findByLabelText('Role of b@example.com');
  type('Email', 'c@example.com');
  type('Role', 'manager');
  await click('Send invitation');
  expect(await screen.findByText('Invitation sent to c@example.com')).toBeTruthy();
  expect(await screen.findByRole('button', { name: 'Cancel c@example.com' })).toBeTruthy();
  expect(fetch.mock.calls[3]?.[1].body).toBe('{"email":"c@example.com","role":"manager"}');
});

test('hides user management from other roles', async () => {
  const tenant = { ...shop, role: 'cashier' as const };
  open('/', Response.json({ ...ready, tenant }));
  await screen.findByRole('heading', { name: 'Shop A' });
  expect(screen.queryByRole('link', { name: 'Users' })).toBeNull();
});
