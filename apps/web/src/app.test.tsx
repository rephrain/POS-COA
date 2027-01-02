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
    '/sign-in',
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
  const sent = fetch.mock.calls.filter(([address]) => address === '/api/v1/login').at(-1);
  expect(sent?.[1].body).toBe('{"email":"a@example.com","password":"secret"}');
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
  // A page that asks for nothing else.
  open('/nope', Response.json(ready), new Response(null, { status: 204 }));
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
  expect(fetch.mock.lastCall?.[1].body).toBe('{"email":"a@example.com","language":"en"}');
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

const account = (code: string, extra: object = {}) => ({
  id: crypto.randomUUID(),
  code,
  name: `Account ${code}`,
  type: 'asset',
  parentId: null,
  role: null,
  isSystem: false,
  isControl: false,
  active: true,
  version: 1,
  ...extra,
});
const bank = account('1110', { role: 'BANK', isSystem: true });
const receivable = account('1200', { role: 'AR', isSystem: true, isControl: true });

test('adds a sub-account with the type of its parent', async () => {
  const child = account('1111', { parentId: bank.id });
  const fetch = open(
    '/accounts',
    Response.json(ready),
    list(bank, receivable),
    Response.json(child, { status: 201 }),
    list(bank, child, receivable),
  );
  await screen.findByLabelText('Name of Account 1110');
  // Control accounts are not offered as a parent, and system accounts cannot be deactivated.
  const options = [...screen.getByLabelText<HTMLSelectElement>('Part of').options];
  expect(options.map(({ text }) => text)).toEqual(['No parent', '1110 Account 1110']);
  expect(screen.queryByRole('button', { name: /Deactivate/ })).toBeNull();

  type('Code', '1111');
  type('Name', 'BCA');
  type('Part of', bank.id);
  expect(screen.queryByLabelText('Type')).toBeNull();
  await click('Add account');
  expect(await screen.findByText('Added 1111')).toBeTruthy();
  expect(await screen.findByText('Asset, under 1110')).toBeTruthy();
  const body = { code: '1111', name: 'BCA', type: 'asset', parentId: bank.id };
  expect(fetch.mock.calls[2]?.[1].body).toBe(JSON.stringify(body));
});

test('keeps what was typed when adding an account is refused', async () => {
  open(
    '/accounts',
    Response.json(ready),
    list(bank),
    failure(409, 'This account code is already used'),
    list(bank),
  );
  await screen.findByLabelText('Name of Account 1110');
  type('Code', '1110');
  type('Name', 'BCA');
  await click('Add account');
  expect((await screen.findByRole('alert')).textContent).toBe('This account code is already used');
  expect(screen.getByLabelText<HTMLInputElement>('Name').value).toBe('BCA');
});

test('sends a tax rate as text and shows it without trailing zeros', async () => {
  const tax = {
    id: crypto.randomUUID(),
    name: 'PPN',
    inclusive: true,
    baseNumerator: 1,
    baseDenominator: 1,
    active: true,
    version: 1,
  };
  const ppn = { ...tax, rate: '11.5000', baseNumerator: 11, baseDenominator: 12 };
  const registration = () => Response.json({ from: null, until: null, version: 1 });
  const fetch = open(
    '/tax-codes',
    Response.json(ready),
    list(),
    registration(),
    Response.json(ppn, { status: 201 }),
    list(
      ppn,
      { ...tax, id: crypto.randomUUID(), name: 'Zero', rate: '0.0000' },
      { ...tax, id: crypto.randomUUID(), name: 'Ten', rate: '10.0000' },
    ),
    registration(),
  );
  await screen.findByText(/not registered for PPN/);
  type('Name', 'PPN');
  type('Rate in %', '11,5');
  type('Tax applies to', '11/12');
  fireEvent.click(screen.getByLabelText('Prices include this tax'));
  await click('Add tax code');
  expect(await screen.findByText('11.5% on 11/12 of the price, included in prices')).toBeTruthy();
  expect(screen.getByText('0%, included in prices')).toBeTruthy();
  expect(screen.getByText('10%, included in prices')).toBeTruthy();
  expect(requests(fetch)[0]?.body).toEqual({
    name: 'PPN',
    rate: '11.5',
    inclusive: true,
    baseNumerator: 11,
    baseDenominator: 12,
  });
});

test('the owner sets the PPN registration, and an accountant only sees it', async () => {
  const [none, since] = [
    { from: null, until: null, version: 1 },
    { from: '2027-01-01', until: null, version: 2 },
  ];
  const responses = [list(), Response.json(none), Response.json(since), list(), Response.json(since)];
  const fetch = open('/tax-codes', Response.json(ready), ...responses);
  await screen.findByLabelText('Registered from');
  type('Registered from', '2027-01-01');
  await click('Save registration');
  expect(await screen.findByText('Sales are taxed from Jan 1, 2027.')).toBeTruthy();
  expect(requests(fetch)[0]?.body).toEqual({ from: '2027-01-01', until: null, version: 1 });

  cleanup();
  const tenant = { ...shop, role: 'accountant' as const };
  open('/tax-codes', Response.json({ ...ready, tenant }), list(), Response.json(since));
  expect(await screen.findByText('Sales are taxed from Jan 1, 2027.')).toBeTruthy();
  expect(screen.queryByLabelText('Registered from')).toBeNull();
});

test('offers only accounts that fit the payment kind', async () => {
  const child = account('1111', { parentId: bank.id });
  const closed = account('1112', { parentId: bank.id, active: false });
  const grandchild = account('1111.1', { parentId: child.id });
  open(
    '/payment-methods',
    Response.json(ready),
    list(),
    list(bank, child, grandchild, closed, receivable),
  );
  await screen.findByRole('heading', { name: 'Payment methods' });
  type('Kind', 'bank');
  await screen.findByRole('option', { name: '1110 Account 1110' });
  const options = [...screen.getByLabelText<HTMLSelectElement>('Account').options];
  expect(options.map(({ value }) => value)).toEqual([bank.id, child.id, grandchild.id]);
});

test('creates a company from the link in the email', async () => {
  const details = { email: 'a@example.com', needsPassword: true };
  const fetch = open('/create-company#abc', Response.json(details), noContent());
  await screen.findByRole('heading', { name: 'Create a company' });
  const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
  expect(screen.getByLabelText<HTMLSelectElement>('Time zone').value).toBe(here);
  type('Company name', 'Toko Maju');
  type('Time zone', 'Asia/Jakarta');
  const decimals = () => screen.getByLabelText<HTMLSelectElement>('Amounts look like').value;
  expect(decimals()).toBe('0');
  type('Currency', 'USD');
  expect(decimals()).toBe('2');
  type('Currency', 'IDR');
  // First that of the device.
  expect(screen.getByLabelText<HTMLSelectElement>('Language').value).toBe('en');
  type('Language', 'id');
  type('New password', 'a new long password');
  await click('Create company');
  expect(await screen.findByRole('heading', { name: 'Toko Maju is ready' })).toBeTruthy();
  const company = { name: 'Toko Maju', timezone: 'Asia/Jakarta', currency: 'IDR', decimals: 0, language: 'id' };
  const body = { token: 'abc', password: 'a new long password', company };
  expect(fetch.mock.lastCall?.[1].body).toBe(JSON.stringify(body));
});

test('someone with an account creates a company without a password', async () => {
  const details = { email: 'a@example.com', needsPassword: false };
  open('/create-company#abc', Response.json(details));
  await screen.findByLabelText('Company name');
  expect(screen.queryByLabelText('New password')).toBeNull();
});

test('a signup link that no longer works offers a new one', async () => {
  open('/create-company#abc', failure(422, 'x'));
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Send a new link' })).toBeTruthy();
});

const cash = account('1100', { role: 'CASH', isSystem: true });
const opex = account('6100', { role: 'OPEX', type: 'expense', isSystem: true });
const cogs = account('5100', { role: 'COGS', type: 'expense', isSystem: true });
const rent = account('6300', { type: 'expense' });
const moneyEntry = (extra: object = {}) => ({
  id: crypto.randomUUID(),
  number: null,
  status: 'draft',
  docDate: '2027-03-10',
  kind: 'expense',
  amount: '1250000.0000',
  fromAccountId: cash.id,
  supplierId: null,
  saleId: null,
  toAccountId: rent.id,
  note: 'March',
  reversesId: null,
  reversedById: null,
  version: 1,
  ...extra,
});
const optionsOf = (label: string) =>
  [...screen.getByLabelText<HTMLSelectElement>(label).options].map(({ text }) => text).slice(1);
const requests = (fetch: ReturnType<typeof open>) =>
  fetch.mock.calls
    .filter(([, init]) => init.method !== 'GET')
    .map(([url, init]) => ({
      url,
      body: JSON.parse(init.body as string) as unknown,
      key: new Headers(init.headers).get('idempotency-key'),
    }));

test('drafts an expense, then posts it with a key that a retry reuses', async () => {
  const chart = () => list(cash, bank, receivable, cogs, opex, rent);
  const draft = moneyEntry();
  const done = { ...draft, status: 'posted', number: 'EXP-2027-000001', version: 2 };
  const fetch = open(
    '/money-entries',
    Response.json(ready),
    list(),
    chart(),
    Response.json(draft, { status: 201 }),
    list(draft),
    chart(),
    failure(503, 'Try again'),
    list(draft),
    chart(),
    Response.json(done),
    list(done),
    chart(),
  );
  await screen.findByLabelText('Amount');
  expect(optionsOf('Paid from')).toEqual(['1100 Account 1100', '1110 Account 1110']);
  expect(optionsOf('Expense account')).toEqual(['6100 Account 6100', '6300 Account 6300']);
  type('Date', '2027-03-10');
  type('Amount', '1250000');
  type('Paid from', cash.id);
  type('Expense account', rent.id);
  type('Note', 'March');
  await click('Save draft');
  expect(await screen.findByText('Draft saved')).toBeTruthy();
  expect(screen.getByLabelText<HTMLInputElement>('Amount').value).toBe('');

  await click('Post draft of 1,250,000');
  expect((await screen.findByRole('alert')).textContent).toBe('Try again');
  await click('Post draft of 1,250,000');
  expect(await screen.findByText('Posted EXP-2027-000001')).toBeTruthy();
  expect(await screen.findByRole('button', { name: 'Reverse EXP-2027-000001' })).toBeTruthy();

  const [saved, first, retry] = requests(fetch);
  expect(saved?.body).toEqual({
    kind: 'expense',
    docDate: '2027-03-10',
    amount: '1250000',
    fromAccountId: cash.id,
    supplierId: null,
    saleId: null,
    toAccountId: rent.id,
    note: 'March',
  });
  expect(first).toEqual({
    url: `/api/v1/money-entries/${draft.id}/post`,
    body: { version: 1 },
    key: expect.any(String) as string,
  });
  expect(retry).toEqual(first);
});

test('asks only for the accounts that a kind needs, and edits a draft in place', async () => {
  const draft = moneyEntry();
  const fetch = open(
    '/money-entries',
    Response.json(ready),
    list(draft),
    list(cash, bank, rent),
    Response.json({ ...draft, version: 2 }),
    list({ ...draft, version: 2 }),
    list(cash, bank, rent),
  );
  await click('Edit draft of 1,250,000');
  expect(screen.getByLabelText<HTMLInputElement>('Amount').value).toBe('1250000');
  expect(screen.getByLabelText<HTMLSelectElement>('Expense account').value).toBe(rent.id);
  type('Kind', 'drawings');
  expect(screen.queryByLabelText('Expense account')).toBeNull();
  type('Kind', 'capital');
  expect(screen.queryByLabelText('Paid from')).toBeNull();
  expect(optionsOf('Paid into')).toEqual(['1100 Account 1100', '1110 Account 1110']);
  type('Paid into', bank.id);
  await click('Save draft');
  expect(await screen.findByText('Draft saved')).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'New entry' })).toBeTruthy();
  expect(requests(fetch)[0]?.body).toMatchObject({
    kind: 'capital',
    fromAccountId: null,
    supplierId: null,
    saleId: null,
    toAccountId: bank.id,
    version: 1,
  });
});

test('writes off an invoice as a bad debt, without accounts', async () => {
  const invoice = {
    id: crypto.randomUUID(), number: 'INV-2027-000001', customerId: crypto.randomUUID(), customerName: 'Budi',
    docDate: '2027-03-01', dueDate: '2027-03-31', total: '39600.0000', openAmount: '9600.0000',
  };
  const draft = moneyEntry({ kind: 'bad_debt', fromAccountId: null, toAccountId: null, saleId: invoice.id, note: null });
  const fetch = open(
    '/money-entries', Response.json(ready), list(), list(cash, rent), list(invoice),
    Response.json(draft, { status: 201 }), list({ ...draft, saleNumber: invoice.number }), list(cash, rent),
  );
  await screen.findByLabelText('Kind');
  type('Kind', 'bad_debt');
  expect(screen.queryByLabelText('Paid from')).toBeNull();
  await screen.findByRole('option', { name: 'INV-2027-000001 Budi, 9,600 open' });
  type('Invoice', invoice.id);
  type('Date', '2027-03-10');
  type('Amount', '9600');
  await click('Save draft');
  expect(await screen.findByText(/Bad debt, INV-2027-000001/)).toBeTruthy();
  expect(requests(fetch)[0]?.body).toEqual({
    kind: 'bad_debt', docDate: '2027-03-10', amount: '9600', fromAccountId: null, toAccountId: null,
    supplierId: null, saleId: invoice.id, note: '',
  });
});

test('asks before reversing', async () => {
  const done = moneyEntry({ status: 'posted', number: 'EXP-2027-000001', version: 2 });
  const fetch = open('/money-entries', Response.json(ready), list(done), list(cash, rent));
  const confirm = vi.fn(() => false);
  vi.stubGlobal('confirm', confirm);
  await click('Reverse EXP-2027-000001');
  expect(confirm).toHaveBeenCalledOnce();
  expect(requests(fetch)).toEqual([]);
});

test('posts a manual journal only when it balances', async () => {
  const loan = account('2500', { type: 'liability' });
  const lines = [
    { accountId: bank.id, debit: '0.3000', credit: '0.0000' },
    { accountId: loan.id, debit: '0.0000', credit: '0.3000' },
  ];
  const entry = {
    id: crypto.randomUUID(),
    number: 'JV-2027-000001',
    date: '2027-03-10',
    sourceType: 'manual_journal',
    memo: 'Loan',
    reversed: false,
    lines,
  };
  const fetch = open(
    '/journals',
    Response.json(ready),
    list(),
    list(bank, receivable, loan),
    Response.json(entry, { status: 201 }),
    list(entry),
    list(bank, receivable, loan),
  );
  await screen.findByLabelText('Memo');
  // Control accounts are not offered.
  expect(optionsOf('Account of line 1')).toEqual(['1110 Account 1110', '2500 Account 2500']);
  const postButton = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Post journal' });
  type('Date', '2027-03-10');
  type('Account of line 1', bank.id);
  type('Debit of line 1', '0,1');
  await click('Add line');
  type('Account of line 3', bank.id);
  type('Debit of line 3', '0.2');
  type('Account of line 2', loan.id);
  type('Credit of line 2', '0.2');
  expect(postButton().disabled).toBe(true);
  // 0.1 + 0.2 equals 0.3 only with exact decimals.
  type('Credit of line 2', '0.3');
  expect(postButton().disabled).toBe(false);
  await click('Post journal');
  expect(await screen.findByText('Journal posted')).toBeTruthy();
  expect(await screen.findByRole('button', { name: 'Reverse JV-2027-000001 of Mar 10, 2027' })).toBeTruthy();
  expect(requests(fetch)[0]).toMatchObject({
    url: '/api/v1/journals',
    key: expect.any(String) as string,
    body: {
      lines: [
        { accountId: bank.id, debit: '0.1', credit: '0' },
        { accountId: loan.id, debit: '0', credit: '0.3' },
        { accountId: bank.id, debit: '0.2', credit: '0' },
      ],
    },
  });
});

test('opens the next month and closes one', async () => {
  const period = (month: string, extra: object = {}) => ({
    id: crypto.randomUUID(),
    startsOn: `${month}-01`,
    endsOn: `${month}-28`,
    status: 'open',
    version: 1,
    ...extra,
  });
  const [december, january] = [period('2026-12'), period('2027-01')];
  const closed = { ...december, status: 'closed', version: 2 };
  const fetch = open(
    '/periods',
    Response.json(ready),
    list(december),
    Response.json(january, { status: 201 }),
    list(january, december),
    Response.json(closed),
    list(january, closed),
    Response.json({ ...december, version: 3 }),
    list(january, { ...december, version: 3 }),
  );
  const prompt = vi.fn<() => string | null>().mockReturnValueOnce(null).mockReturnValue('Late bill');
  vi.stubGlobal('prompt', prompt);
  expect(await screen.findByRole('button', { name: 'Open November 2026' })).toBeTruthy();
  await click('Open January 2027');
  expect(await screen.findByText('Opened January 2027')).toBeTruthy();
  await click('Close December 2026');
  expect(await screen.findByRole('button', { name: 'Reopen December 2026' })).toBeTruthy();
  expect(requests(fetch).map(({ body }) => body)).toEqual([
    { month: '2027-01' },
    { status: 'closed', version: 1 },
  ]);
  // Without a reason nothing is sent.
  await click('Reopen December 2026');
  expect(requests(fetch)).toHaveLength(2);
  await click('Reopen December 2026');
  expect(await screen.findByRole('button', { name: 'Close December 2026' })).toBeTruthy();
  expect(requests(fetch)[2]?.body).toEqual({ status: 'open', version: 2, reason: 'Late bill' });
});

const named = (name: string, extra: object = {}) => ({
  id: crypto.randomUUID(),
  name,
  active: true,
  version: 1,
  ...extra,
});
const noTax = named('No tax', { rate: '0', inclusive: false, baseNumerator: 1, baseDenominator: 1 });
const pcs = named('pcs');
const coffee = named('Kopi', {
  sku: 'KOPI',
  barcode: '899',
  kind: 'stock',
  unitId: pcs.id,
  categoryId: null,
  price: '20000.0000',
  taxCodeId: noTax.id,
  reorderPoint: '5.0000',
  reorderQty: null,
  preferredSupplierId: null,
});

const jaya = named('PT Jaya', {
  code: 'S1',
  phone: null,
  email: null,
  taxNumber: null,
  paymentTermsDays: 14,
});

test('adds an item, then deactivates it', async () => {
  const lists = (...items: object[]) => [
    list(...items),
    list(pcs),
    list(),
    list(noTax),
    list(jaya),
  ];
  const off = { ...coffee, active: false, version: 2 };
  const fetch = open(
    '/items',
    Response.json(ready),
    ...lists(),
    Response.json(coffee, { status: 201 }),
    ...lists(coffee),
    Response.json(off),
    ...lists(off),
  );
  await screen.findByText('There are no items yet.');
  type('SKU', 'KOPI');
  type('Barcode', '899');
  // Scanners press Enter after the code. It must not submit the form.
  expect(fireEvent.keyDown(screen.getByLabelText('Barcode'), { key: 'Enter' })).toBe(false);
  type('Name', 'Kopi');
  type('Price', '20000');
  type('Unit', pcs.id);
  type('Reorder at', '5');
  type('Preferred supplier', jaya.id);
  await click('Add item');
  expect(await screen.findByText('20,000 / pcs')).toBeTruthy();
  await click('Deactivate Kopi');
  expect(await screen.findByRole('button', { name: 'Activate Kopi' })).toBeTruthy();

  const fields = {
    sku: 'KOPI',
    barcode: '899',
    name: 'Kopi',
    unitId: pcs.id,
    categoryId: null,
    price: '20000',
    taxCodeId: noTax.id,
    preferredSupplierId: jaya.id,
  };
  expect(requests(fetch).map(({ body }) => body)).toEqual([
    { ...fields, reorderPoint: '5', reorderQty: null, kind: 'stock' },
    { ...fields, reorderPoint: '5.0000', reorderQty: null, preferredSupplierId: null, active: false, version: 1 },
  ]);
});

test('a service has no reorder fields, and searching asks the server', async () => {
  const lists = (...items: object[]) => [list(...items), list(), list(), list(noTax), list()];
  const fetch = open('/items', Response.json(ready), ...lists(), ...lists(coffee));
  await screen.findByLabelText('Reorder at');
  type('Kind', 'service');
  expect(screen.queryByLabelText('Reorder at')).toBeNull();
  type('Find by name, SKU or barcode', 'kopi & teh');
  await click('Find');
  expect(await screen.findByText('20,000')).toBeTruthy();
  expect(fetch.mock.calls[6]?.[0]).toBe('/api/v1/items?q=kopi%20%26%20teh&limit=50');
});

test('a cashier sees items but cannot change them', async () => {
  const tenant = { ...shop, role: 'cashier' as const };
  open('/items', Response.json({ ...ready, tenant }), list(coffee), list(pcs), list(), list(noTax));
  expect(await screen.findByText('20,000 / pcs')).toBeTruthy();
  expect(screen.queryByLabelText('SKU')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Edit Kopi' })).toBeNull();
  expect(screen.queryByRole('link', { name: 'Warehouses' })).toBeNull();
});

test('moves a register to another warehouse', async () => {
  const [main, second, closed] = [named('Main'), named('Gudang 2'), named('Old', { active: false })];
  const register = named('Register 1', { warehouseId: main.id });
  const moved = { ...register, warehouseId: second.id, version: 2 };
  const fetch = open(
    '/warehouses',
    Response.json(ready),
    list(main, second, closed),
    list(register),
    Response.json(moved),
    list(main, second, closed),
    list(moved),
  );
  const select = await screen.findByLabelText<HTMLSelectElement>('Warehouse of Register 1');
  expect([...select.options].map(({ text }) => text)).toEqual(['Main', 'Gudang 2']);
  type('Warehouse of Register 1', second.id);
  await click('Save Register 1');
  expect(await screen.findByText('Saved Register 1')).toBeTruthy();
  const body = { name: 'Register 1', warehouseId: second.id, active: true, version: 1 };
  expect(requests(fetch)[0]?.body).toEqual(body);
});

test('adds a customer, edits the credit limit and deactivates them', async () => {
  const budi = { ...jaya, name: 'Budi', code: 'C1', creditLimit: '5000000.0000', paymentTermsDays: 0 };
  const strict = { ...budi, creditLimit: '0.0000', version: 2 };
  const off = { ...strict, active: false, version: 3 };
  const fetch = open(
    '/customers',
    Response.json(ready),
    list(),
    Response.json(budi, { status: 201 }),
    list(budi),
    Response.json(strict),
    list(strict),
    Response.json(off),
    list(off),
  );
  await screen.findByText('There are no customers yet.');
  type('Code', 'C1');
  type('Name', 'Budi');
  type('Credit limit', '5000000');
  await click('Add customer');
  expect(await screen.findByText('pays at once, credit up to 5,000,000')).toBeTruthy();
  await click('Edit Budi');
  expect(screen.getByLabelText<HTMLInputElement>('Credit limit').value).toBe('5000000');
  type('Credit limit', '0');
  await click('Save customer');
  expect(await screen.findByText('pays at once, no credit')).toBeTruthy();
  await click('Deactivate Budi');
  expect(await screen.findByText('pays at once, no credit')).toBeTruthy();
  expect(screen.getByText('inactive')).toBeTruthy();

  const fields = {
    code: 'C1',
    name: 'Budi',
    phone: null,
    email: null,
    taxNumber: null,
    paymentTermsDays: 0,
  };
  expect(requests(fetch).map(({ body }) => body)).toEqual([
    { ...fields, creditLimit: '5000000' },
    { ...fields, creditLimit: '0', active: true, version: 1 },
    { ...fields, creditLimit: '0', active: false, version: 2 },
  ]);
});

test('suppliers have no credit limit, and an accountant only looks', async () => {
  const tenant = { ...shop, role: 'accountant' as const };
  open('/suppliers', Response.json({ ...ready, tenant }), list(jaya));
  expect(await screen.findByText('14 days to pay')).toBeTruthy();
  expect(screen.queryByLabelText('Code')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Edit PT Jaya' })).toBeNull();
  cleanup();
  open('/suppliers', Response.json(ready), list(jaya));
  expect(await screen.findByLabelText('Days to pay')).toBeTruthy();
  expect(screen.queryByLabelText('Credit limit')).toBeNull();
});

test('lists stock per warehouse, and opens the stock card', async () => {
  const stock = {
    itemId: coffee.id,
    sku: 'KOPI',
    name: 'Kopi',
    unit: 'pcs',
    active: true,
    quantity: '12.5000',
    value: '125000.0000',
    averageCost: '10000.0000',
    warehouses: [
      { id: crypto.randomUUID(), name: 'Gudang', quantity: '10.0000', value: '100000.0000' },
      { id: crypto.randomUUID(), name: 'Toko', quantity: '2.5000', value: '25000.0000' },
    ],
  };
  const empty = {
    ...stock,
    itemId: crypto.randomUUID(),
    name: 'Teh',
    quantity: '0.0000',
    averageCost: null,
    warehouses: [],
  };
  const sold = {
    id: crypto.randomUUID(),
    date: '2026-12-31',
    warehouse: 'Toko',
    sourceType: 'sale_return',
    quantity: '-1.5000',
    value: '-15000.0000',
    balanceQuantity: '2.5000',
    balanceValue: '25000.0000',
  };
  const fetch = open('/stock', Response.json(ready), list(stock, empty), list(sold));
  expect(await screen.findByText('12.5 pcs')).toBeTruthy();
  expect(screen.getByText('worth 125,000, average cost 10,000')).toBeTruthy();
  expect(screen.getByText('none in stock')).toBeTruthy();
  expect(screen.getByRole('row', { name: 'Toko 2.5 25,000' })).toBeTruthy();
  fireEvent.click(screen.getByRole('link', { name: 'Stock card of Kopi' }));
  expect(await screen.findByRole('heading', { name: 'Stock card of Kopi' })).toBeTruthy();
  const row = 'Dec 31, 2026 Sale return Toko -1.5 -15,000 2.5 25,000';
  expect(await screen.findByRole('row', { name: row })).toBeTruthy();
  expect(fetch.mock.calls[2]?.[0]).toBe(`/api/v1/stock/${coffee.id}/movements?limit=50`);
});

const toko = named('Toko');
const gudang = named('Gudang');
const inStock = (name: string, sku: string) => ({
  itemId: crypto.randomUUID(),
  sku,
  name,
  unit: null,
  active: true,
  quantity: '10.0000',
  value: '1000.0000',
  averageCost: '100.0000',
  warehouses: [],
});
const stockDocument = (extra: object) => ({
  id: crypto.randomUUID(),
  number: null,
  status: 'draft',
  docDate: '2026-12-31',
  note: null,
  reversesId: null,
  reversedById: null,
  version: 1,
  ...extra,
});

test('counts items found by scanning or searching, shows the difference and posts', async () => {
  const kopi = inStock('Kopi', 'KOPI');
  const kopiSusu = inStock('Kopi susu', 'KOPI-S');
  const teh = inStock('Teh', 'TEH');
  const line = ({ itemId, sku, name }: typeof kopi, countedQty: string) => ({
    itemId,
    sku,
    name,
    expectedQty: '10.0000',
    countedQty,
  });
  const draft = stockDocument({
    warehouseId: toko.id,
    lines: [line(teh, '8.5000'), line(kopiSusu, '12.0000')],
  });
  const done = { ...draft, status: 'posted', number: 'CNT-2026-000001', version: 2 };
  const fetch = open(
    '/stock-counts',
    Response.json(ready),
    list(),
    list(toko),
    list(teh),
    list(kopiSusu, inStock('Kopi hitam', 'HITAM')),
    list(kopi, kopiSusu),
    Response.json(draft, { status: 201 }),
    list(draft),
    list(toko),
    Response.json(done),
    list(done),
    list(toko),
  );
  const search = await screen.findByLabelText('Add an item by SKU, barcode or name');
  // The only warehouse is chosen already.
  expect(screen.getByLabelText<HTMLSelectElement>('Warehouse').value).toBe(toko.id);
  const scan = (value: string) => {
    fireEvent.change(search, { target: { value } });
    fireEvent.keyDown(search, { key: 'Enter' });
  };
  scan('899123');
  expect(await screen.findByLabelText('Counted of Teh')).toBeTruthy();
  scan('kopi');
  await click('KOPI-S Kopi susu');
  scan('kopi');
  expect(await screen.findByLabelText('Counted of Kopi')).toBeTruthy();
  await click('Remove Kopi');
  type('Counted of Teh', '8,5');
  type('Counted of Kopi susu', '12');
  await click('Save draft');
  expect(await screen.findByRole('row', { name: 'TEH Teh 10 8.5 -1.5' })).toBeTruthy();
  expect(screen.getByRole('row', { name: 'KOPI-S Kopi susu 10 12 +2' })).toBeTruthy();
  await click('Post draft of Dec 31, 2026');
  expect(await screen.findByText('Posted CNT-2026-000001')).toBeTruthy();
  expect(await screen.findByRole('button', { name: 'Reverse CNT-2026-000001' })).toBeTruthy();
  expect(requests(fetch)).toMatchObject([
    {
      url: '/api/v1/stock-counts',
      body: {
        warehouseId: toko.id,
        note: '',
        lines: [
          { itemId: teh.itemId, countedQty: '8.5' },
          { itemId: kopiSusu.itemId, countedQty: '12' },
        ],
      },
    },
    { url: `/api/v1/stock-counts/${draft.id}/post`, body: { version: 1 } },
  ]);
});

test('edits a transfer between two warehouses, and an accountant only looks', async () => {
  const { itemId, sku, name } = inStock('Kopi', 'KOPI');
  const draft = stockDocument({
    fromWarehouseId: gudang.id,
    toWarehouseId: toko.id,
    lines: [{ itemId, sku, name, qty: '2.0000' }],
  });
  const fetch = open(
    '/transfers',
    Response.json(ready),
    list(draft),
    list(gudang, toko),
    Response.json({ ...draft, version: 2 }),
    list({ ...draft, version: 2 }),
    list(gudang, toko),
  );
  expect(await screen.findByText('Gudang → Toko', { exact: false })).toBeTruthy();
  await click('Edit draft of Dec 31, 2026');
  type('Quantity of Kopi', '3');
  await click('Save draft');
  expect(await screen.findByText(/^Draft saved/)).toBeTruthy();
  expect(requests(fetch)[0]?.body).toEqual({
    fromWarehouseId: gudang.id,
    toWarehouseId: toko.id,
    note: '',
    lines: [{ itemId, qty: '3' }],
    version: 1,
  });
  cleanup();
  const tenant = { ...shop, role: 'accountant' as const };
  open('/transfers', Response.json({ ...ready, tenant }), list(draft), list(gudang, toko));
  expect(await screen.findByRole('row', { name: 'KOPI Kopi 2' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Save draft' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Post draft of Dec 31, 2026' })).toBeNull();
});

const chooseFile = (csv: string) => {
  const file = new File([csv], 'items.csv', { type: 'text/csv' });
  fireEvent.change(screen.getByLabelText('CSV file'), { target: { files: [file] } });
  // jsdom does not submit a form whose required file was set by a script.
  const form = screen.getByRole('button', { name: 'Import file' }).closest('form');
  if (form) fireEvent.submit(form);
};

test('an import lists the rows with errors, then imports the corrected file', async () => {
  const details = { total: 2, errors: [{ line: 3, column: 'price', message: 'Fill this in' }] };
  const message = 'Nothing was imported, because 2 rows have errors';
  const fetch = open(
    '/import',
    Response.json(ready),
    list(toko),
    Response.json({ code: 'invalid_file', message, details }, { status: 422 }),
    list(toko),
    Response.json({ rows: 2 }, { status: 201 }),
    list(toko),
  );
  await screen.findByText(/^The first line names the columns/);
  chooseFile('sku,name\nA,B');
  expect((await screen.findByRole('alert')).textContent).toBe(message);
  expect(screen.getByRole('row', { name: '3 price Fill this in' })).toBeTruthy();
  expect(screen.getByText('These are the first 1 of 2 errors.')).toBeTruthy();
  chooseFile('sku,name\nA,C');
  expect(await screen.findByText('Imported 2 items')).toBeTruthy();
  expect(screen.queryByRole('row', { name: '3 price Fill this in' })).toBeNull();
  const [first, second] = requests(fetch);
  expect(first?.body).toEqual({ kind: 'items', csv: 'sku,name\nA,B' });
  expect(second?.body).toEqual({ kind: 'items', csv: 'sku,name\nA,C' });
  expect(second?.key).not.toBe(first?.key);
});

test('sets the go-live date and enters opening stock with its cost', async () => {
  const { itemId, sku, name } = inStock('Kopi', 'KOPI');
  const saved = stockDocument({
    warehouseId: toko.id,
    lines: [{ itemId, sku, name, qty: '3.0000', unitCost: '12500.0000' }],
  });
  const goLive = { date: '2026-01-01', version: 2 };
  // Both parts of the screen load at the same time, so answers go by address.
  const answers: Record<string, () => Response> = {
    'GET /session': () => Response.json(ready),
    'GET /go-live': () => Response.json(requests(fetch).length ? goLive : { date: null, version: 1 }),
    'PUT /go-live': () => Response.json(goLive),
    'GET /warehouses': () => list(toko),
    'GET /stock': () => list(inStockOnly),
    'GET /opening-stock': () => (requests(fetch).length > 1 ? list(saved) : list()),
    'POST /opening-stock': () => Response.json(saved, { status: 201 }),
  };
  const inStockOnly = { ...inStock(name, sku), itemId };
  const fetch = open('/opening-balances');
  fetch.mockImplementation((url, init) => {
    const path = url.replace('/api/v1', '').split('?')[0] ?? '';
    const answer = answers[`${init.method ?? 'GET'} ${path}`];
    return Promise.resolve(answer?.() ?? failure(404, path));
  });
  cleanup();
  render(<MemoryRouter initialEntries={['/opening-balances']}><App /></MemoryRouter>);
  await screen.findByText(/^Choose the day you start/);
  await screen.findByText('There is no opening stock yet.');
  type('Go-live date', '2026-01-01');
  await click('Save date');
  expect(await screen.findByText(/^The books start on Jan 1, 2026/)).toBeTruthy();
  type('Add an item by SKU, barcode or name', 'kopi');
  await click('Add item');
  await screen.findByLabelText('Unit cost of Kopi');
  type('Quantity of Kopi', '3');
  type('Unit cost of Kopi', '12500');
  await click('Save draft');
  expect(await screen.findByRole('row', { name: 'KOPI Kopi 3 12,500' })).toBeTruthy();
  expect(requests(fetch).map(({ body }) => body)).toEqual([
    { date: '2026-01-01', version: 1 },
    { warehouseId: toko.id, note: '', lines: [{ itemId, qty: '3', unitCost: '12500' }] },
  ]);
});

test('an opening balance has no date field, because it is dated at go-live', async () => {
  open('/money-entries', Response.json(ready), list(), list(cash, bank));
  await screen.findByLabelText('Amount');
  type('Kind', 'opening_balance');
  expect(screen.queryByLabelText('Date')).toBeNull();
  expect(optionsOf('Balance of')).toEqual(['1100 Account 1100', '1110 Account 1110']);
});

/** Answers by method and address, for screens that load several things at once. */
function openWith(path: string, answers: Record<string, () => Response>) {
  const fetch = vi.fn((url: string, init: RequestInit) => {
    const [address = ''] = url.replace('/api/v1', '').split('?');
    const answer = answers[`${init.method ?? 'GET'} ${address}`];
    return Promise.resolve(answer?.() ?? failure(404, `No answer for ${address}`));
  });
  vi.stubGlobal('fetch', fetch);
  render(<MemoryRouter initialEntries={[path]}><App /></MemoryRouter>);
  return fetch;
}
const orderOf = (extra: object = {}) => {
  const { itemId, sku, name } = inStock('Kopi', 'KOPI');
  return {
    id: crypto.randomUUID(),
    number: null as string | null,
    status: 'draft',
    docDate: '2026-12-31',
    supplierId: jaya.id,
    supplierName: 'PT Jaya',
    note: null,
    version: 1,
    lines: [{ itemId, sku, name, qty: '10.0000', price: '1.1250', receivedQty: '0' }],
    ...extra,
  };
};

test('drafts an order and approves it', async () => {
  const draft = orderOf();
  const approved = { ...draft, status: 'approved', number: 'PO-2026-000001', version: 2 };
  let current: object[] = [];
  const [line] = draft.lines;
  const fetch = openWith('/purchase-orders', {
    'GET /session': () => Response.json(ready),
    'GET /suppliers': () => list(jaya),
    'GET /purchase-orders': () => list(...current),
    'GET /stock': () => list({ ...inStock('Kopi', 'KOPI'), itemId: line?.itemId }),
    'POST /purchase-orders': () => {
      current = [draft];
      return Response.json(draft, { status: 201 });
    },
    [`POST /purchase-orders/${draft.id}/approve`]: () => {
      current = [approved];
      return Response.json(approved);
    },
  });
  await screen.findByRole('option', { name: 'S1 PT Jaya' });
  type('Supplier', jaya.id);
  type('Add an item by SKU, barcode or name', 'kopi');
  await click('Add item');
  await screen.findByLabelText('Unit price of Kopi');
  type('Quantity of Kopi', '10');
  type('Unit price of Kopi', '1,1250');
  await click('Save draft');
  expect(await screen.findByRole('row', { name: 'KOPI Kopi 10 1.125' })).toBeTruthy();
  // A price that could be read as 1125 keeps its last zero in the form.
  await click('Edit draft for PT Jaya');
  expect(screen.getByLabelText<HTMLInputElement>('Unit price of Kopi').value).toBe('1.1250');
  await click('Approve: draft for PT Jaya');
  expect(await screen.findByText('Approved PO-2026-000001')).toBeTruthy();
  expect(await screen.findByRole('link', { name: 'Receive goods of PO-2026-000001' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Edit PO-2026-000001' })).toBeNull();
  expect(requests(fetch)[0]?.body).toEqual({
    supplierId: jaya.id,
    note: '',
    lines: [{ itemId: line?.itemId, qty: '10', price: '1.1250' }],
  });
});

test('receives what is still open on an order', async () => {
  const order = orderOf({ status: 'partial', number: 'PO-2026-000001', version: 3 });
  const [line] = order.lines;
  const open = { ...order, lines: [{ ...line, receivedQty: '4.0000' }] };
  const receipt = stockDocument({
    poId: order.id,
    poNumber: order.number,
    supplierId: jaya.id,
    supplierName: 'PT Jaya',
    warehouseId: toko.id,
    lines: [{ itemId: line?.itemId, sku: 'KOPI', name: 'Kopi', qty: '5.0000', cost: '1.1250' }],
  });
  let saved: object[] = [];
  const fetch = openWith(`/goods-receipts?order=${order.id}`, {
    'GET /session': () => Response.json(ready),
    'GET /suppliers': () => list(jaya),
    'GET /warehouses': () => list(toko),
    'GET /goods-receipts': () => list(...saved),
    [`GET /purchase-orders/${order.id}`]: () => Response.json(open),
    'POST /goods-receipts': () => {
      saved = [receipt];
      return Response.json(receipt, { status: 201 });
    },
  });
  await screen.findByText('For order PO-2026-000001 from PT Jaya');
  expect(screen.getByLabelText<HTMLInputElement>('Received of Kopi').value).toBe('6');
  // Only ordered items can be received on an order.
  expect(screen.queryByRole('button', { name: 'Add item' })).toBeNull();
  type('Received of Kopi', '5');
  await click('Save draft');
  expect(await screen.findByText(/PT Jaya, order PO-2026-000001, into Toko/)).toBeTruthy();
  expect(requests(fetch)[0]?.body).toEqual({
    poId: order.id,
    supplierId: jaya.id,
    warehouseId: toko.id,
    note: '',
    lines: [{ itemId: line?.itemId, qty: '5', cost: '1.1250' }],
  });
  // Afterwards the form is empty, for goods without an order.
  expect(await screen.findByLabelText('Supplier')).toBeTruthy();
  expect(screen.queryByLabelText('Received of Kopi')).toBeNull();
});

test('bills received goods, corrects the price and posts', async () => {
  const receiptLineId = crypto.randomUUID();
  const goods = {
    receiptLineId,
    receiptNumber: 'GR-2026-000001',
    itemId: crypto.randomUUID(),
    sku: 'KOPI',
    name: 'Kopi',
    taxCodeId: noTax.id,
  };
  const draft = stockDocument({
    docDate: '2026-12-31',
    supplierId: jaya.id,
    supplierName: 'PT Jaya',
    supplierRef: 'INV-7',
    dueDate: '2027-01-14',
    taxCreditable: false,
    methodId: null,
    warehouseId: null,
    total: '133200.0000',
    openAmount: '133200.0000',
    lines: [
      {
        ...goods,
        kind: 'stock',
        accountId: null,
        qty: '10.0000',
        price: '12000.0000',
        netAmount: '120000.0000',
        taxBase: '110000.0000',
        taxRate: '12.0000',
        taxAmount: '13200.0000',
      },
    ],
  });
  let saved: object[] = [];
  const fetch = openWith('/supplier-bills', {
    'GET /session': () => Response.json(ready),
    'GET /suppliers': () => list(jaya),
    'GET /tax-codes': () => list(noTax),
    'GET /payment-methods': () => list(transfer),
    'GET /warehouses': () => list(toko),
    'GET /accounts': () => list(cash),
    'GET /supplier-bills': () => list(...saved),
    'GET /supplier-bills/unbilled': () =>
      Response.json({
        items: [{ ...goods, receivedOn: '2026-12-30', openQty: '10.0000', cost: '11000.0000' }],
      }),
    'POST /supplier-bills': () => {
      saved = [draft];
      return Response.json(draft, { status: 201 });
    },
    [`POST /supplier-bills/${draft.id}/post`]: () => {
      saved = [{ ...draft, status: 'posted', number: 'BILL-2026-000001', version: 2 }];
      return Response.json(saved[0]);
    },
  });
  await screen.findByRole('option', { name: 'S1 PT Jaya' });
  type('Supplier', jaya.id);
  await click('Add GR-2026-000001 of Dec 30, 2026');
  // Each receipt is added once.
  expect(screen.queryByRole('button', { name: /^Add GR/ })).toBeNull();
  expect(screen.getByLabelText<HTMLInputElement>('Quantity of Kopi on GR-2026-000001').value).toBe('10');
  type('Unit price of Kopi on GR-2026-000001', '12000');
  type('Number on their bill', 'INV-7');
  type('Date', '2026-12-31');
  fireEvent.click(screen.getByRole('checkbox'));
  await click('Save draft');
  expect(await screen.findByText(/the bill also says 133,200/)).toBeTruthy();
  expect(screen.getByRole('row', { name: 'Tax, part of the cost 13,200' })).toBeTruthy();
  expect(screen.getByText('Dec 31, 2026')).toBeTruthy();
  expect(screen.getByText('due Jan 14, 2027')).toBeTruthy();
  await click('Post draft for PT Jaya');
  expect(await screen.findByText('Posted BILL-2026-000001')).toBeTruthy();
  const [create, post] = requests(fetch);
  expect(create?.body).toEqual({
    supplierId: jaya.id,
    supplierRef: 'INV-7',
    docDate: '2026-12-31',
    dueDate: null,
    taxCreditable: false,
    methodId: null,
    warehouseId: null,
    note: '',
    lines: [
      { receiptLineId, itemId: null, accountId: null, qty: '10', price: '12000', taxCodeId: noTax.id },
    ],
  });
  expect(post).toMatchObject({ body: { version: 1 }, key: `post-${draft.id}-1` });
});

const transfer = {
  id: crypto.randomUUID(),
  name: 'Transfer',
  kind: 'bank',
  accountId: crypto.randomUUID(),
  active: true,
  version: 1,
};

test('pays a bill with supplier credit and money', async () => {
  const billId = crypto.randomUUID();
  const payment = stockDocument({
    docDate: '2026-12-31',
    supplierId: jaya.id,
    supplierName: 'PT Jaya',
    methodId: transfer.id,
    amount: '70000.0000',
    allocations: [{ billId, billNumber: 'BILL-2026-000001', supplierRef: 'INV-7', amount: '100000.0000' }],
  });
  let saved: object[] = [];
  const fetch = openWith('/supplier-payments', {
    'GET /session': () => Response.json(ready),
    'GET /suppliers': () => list(jaya),
    'GET /payment-methods': () => list(transfer, { ...transfer, id: crypto.randomUUID(), name: 'QRIS', kind: 'clearing' }),
    'GET /supplier-payments': () => list(...saved),
    'GET /supplier-payments/open': () =>
      Response.json({
        credit: '30000.0000',
        bills: [
          {
            id: billId,
            number: 'BILL-2026-000001',
            supplierRef: 'INV-7',
            docDate: '2026-12-30',
            dueDate: '2027-01-14',
            total: '100000.0000',
            openAmount: '100000.0000',
          },
        ],
      }),
    'POST /supplier-payments': () => {
      saved = [payment];
      return Response.json(payment, { status: 201 });
    },
  });
  await screen.findByRole('option', { name: 'S1 PT Jaya' });
  // Suppliers are not paid through card or QRIS clearing.
  expect(screen.queryByRole('option', { name: 'QRIS' })).toBeNull();
  type('Supplier', jaya.id);
  await click('Pay BILL-2026-000001 in full');
  type('Supplier credit used', '100000');
  // Nothing is left to pay with money.
  expect(screen.queryByLabelText('Paid from')).toBeNull();
  type('Supplier credit used', '30000');
  type('Paid from', transfer.id);
  type('Date', '2026-12-31');
  await click('Save draft');
  expect(await screen.findByRole('row', { name: 'Supplier credit used -30,000' })).toBeTruthy();
  expect(requests(fetch)[0]?.body).toEqual({
    supplierId: jaya.id,
    docDate: '2026-12-31',
    methodId: transfer.id,
    amount: '70000',
    note: '',
    allocations: [{ billId, amount: '100000' }],
  });
});

test('returns some goods of a bill', async () => {
  const billId = crypto.randomUUID();
  const goods = (name: string) => ({
    receiptLineId: crypto.randomUUID(),
    receiptNumber: 'GR-2026-000001',
    itemId: crypto.randomUUID(),
    sku: name.toUpperCase(),
    name,
    openQty: '10.0000',
    price: '10000.0000',
  });
  const [kopi, teh] = [goods('Kopi'), goods('Teh')];
  const fetch = openWith(`/purchase-returns?bill=${billId}`, {
    'GET /session': () => Response.json(ready),
    'GET /suppliers': () => list(jaya),
    'GET /purchase-returns': () => list(),
    'GET /purchase-returns/returnable': () =>
      Response.json({
        supplierId: jaya.id,
        supplierName: 'PT Jaya',
        billNumber: 'BILL-2026-000001',
        items: [kopi, teh],
      }),
    'POST /purchase-returns': () => failure(422, 'Only 1 of Kopi can go back'),
  });
  await screen.findByText('Goods of BILL-2026-000001 from PT Jaya');
  type('Return of Kopi on GR-2026-000001', '2');
  type('Credit for Kopi on GR-2026-000001', '9000');
  await click('Save draft');
  expect(await screen.findByText('Only 1 of Kopi can go back')).toBeTruthy();
  // What was typed is still there.
  expect(screen.getByLabelText<HTMLInputElement>('Return of Kopi on GR-2026-000001').value).toBe('2');
  expect(requests(fetch)[0]?.body).toEqual({
    supplierId: jaya.id,
    billId,
    note: '',
    lines: [{ receiptLineId: kopi.receiptLineId, qty: '2', creditPrice: '9000' }],
  });
});

test('buys goods and a service that are paid at once', async () => {
  const rent = { ...cash, id: crypto.randomUUID(), code: '6100', name: 'Rent', type: 'expense', role: null, parentId: null };
  const cleaning = { ...coffee, id: crypto.randomUUID(), sku: 'BERSIH', name: 'Kebersihan', kind: 'service' };
  const fetch = openWith('/supplier-bills', {
    'GET /session': () => Response.json(ready),
    'GET /suppliers': () => list(jaya),
    'GET /tax-codes': () => list(noTax),
    'GET /payment-methods': () => list(transfer),
    'GET /warehouses': () => list(toko),
    'GET /accounts': () => list(cash, rent),
    'GET /supplier-bills': () => list(),
    'GET /supplier-bills/unbilled': () => Response.json({ items: [] }),
    'GET /items': () => list(coffee, cleaning),
    'POST /supplier-bills': () => failure(422, 'Not today'),
  });
  await screen.findByRole('option', { name: 'S1 PT Jaya' });
  type('Supplier', jaya.id);
  type('Date', '2026-12-31');
  // To pay later, only the service fits. Goods come from a receipt.
  type('Add an item by SKU, barcode or name', 'k');
  await click('Add item');
  await screen.findByLabelText('Unit price of Kebersihan');
  expect(screen.queryByLabelText('Unit price of Kopi')).toBeNull();
  type('Payment', transfer.id);
  expect(screen.queryByLabelText(/^Due date/)).toBeNull();
  type('Add an item by SKU, barcode or name', 'KOPI');
  await click('Add item');
  await screen.findByLabelText('Unit price of Kopi');
  expect(screen.queryByLabelText('Expense account of Kopi')).toBeNull();
  type('Unit price of Kopi', '12000');
  type('Unit price of Kebersihan', '50000');
  type('Expense account of Kebersihan', rent.id);
  await click('Save draft');
  await screen.findByText('Not today');
  const line = { receiptLineId: null, taxCodeId: noTax.id, qty: '1' };
  expect(requests(fetch)[0]?.body).toMatchObject({
    methodId: transfer.id,
    warehouseId: toko.id,
    dueDate: null,
    lines: [
      { ...line, itemId: cleaning.id, accountId: rent.id, price: '50000' },
      { ...line, itemId: coffee.id, accountId: null, price: '12000' },
    ],
  });
});

test('the owner sets the cash rounding, and others only read it', async () => {
  const settings = (cashRoundingStep: string, version: number) =>
    Response.json({
      name: 'Shop A', currency: 'IDR', timezone: 'Asia/Jakarta', decimals: 0, cashRoundingStep, periodLockDays: null,
      language: 'en', address: null, phone: null, taxNumber: null, receiptNote: null, version,
    });
  const fetch = open(
    '/company-settings',
    Response.json(ready), settings('0.0000', 1), settings('100.0000', 2), settings('100.0000', 2),
  );
  await screen.findByText(/^Cash totals are not rounded/);
  type('Round cash to the nearest (0 for no rounding)', '100');
  await click('Save');
  expect(await screen.findByText(/^Cash totals are rounded to the nearest 100\./)).toBeTruthy();
  expect(requests(fetch).map(({ body }) => body)).toEqual([{ cashRoundingStep: '100', version: 1 }]);
  cleanup();
  const tenant = { ...shop, role: 'cashier' as const };
  open('/company-settings', Response.json({ ...ready, tenant }), settings('100.0000', 2));
  await screen.findByText(/^Cash totals are rounded/);
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
});

test('the owner chooses the language of emails and receipts', async () => {
  const settings = (language: string, version: number) =>
    Response.json({
      name: 'Shop A', currency: 'IDR', timezone: 'Asia/Jakarta', decimals: 0, cashRoundingStep: '0', periodLockDays: null,
      language, address: null, phone: null, taxNumber: null, receiptNote: null, version,
    });
  const fetch = open('/company-settings', Response.json(ready), settings('id', 1), settings('en', 2), settings('en', 2));
  expect((await screen.findByLabelText<HTMLSelectElement>('Language')).value).toBe('id');
  type('Language', 'en');
  await click('Save language');
  expect(await screen.findByText('Saved the language')).toBeTruthy();
  expect(requests(fetch).map(({ body }) => body)).toEqual([{ language: 'en', version: 1 }]);
});

test('the owner sets what is on receipts', async () => {
  const settings = (version: number, change: object = {}) =>
    Response.json({
      name: 'Shop A', currency: 'IDR', timezone: 'Asia/Jakarta', decimals: 0, cashRoundingStep: '0', periodLockDays: null,
      language: 'en', address: null, phone: '022-123', taxNumber: null, receiptNote: null, version, ...change,
    });
  const fetch = open('/company-settings', Response.json(ready), settings(1), settings(2), settings(2));
  await screen.findByLabelText('Address');
  type('Address', ' Jl. Merdeka 1\nBandung ');
  type('Phone', '');
  type('Tax number (NPWP)', '01.234.567.8-901.000');
  await click('Save receipts');
  expect(await screen.findByText('Saved what is on receipts')).toBeTruthy();
  expect(requests(fetch).map(({ body }) => body)).toEqual([
    { address: 'Jl. Merdeka 1\nBandung', phone: null, taxNumber: '01.234.567.8-901.000', receiptNote: null, version: 1 },
  ]);
  cleanup();
  const tenant = { ...shop, role: 'cashier' as const };
  open('/company-settings', Response.json({ ...ready, tenant }), settings(2, { taxNumber: '01.234' }));
  expect((await screen.findByText(/022-123/)).textContent).toBe('022-123\nNPWP 01.234');
  expect(screen.queryByRole('button', { name: 'Save receipts' })).toBeNull();
});
