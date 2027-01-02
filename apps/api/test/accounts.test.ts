import { randomUUID } from 'node:crypto';
import { accountRoles, accounts, auditLog, withTenant } from '@pos/db';
import { createTenant, createTestDatabase } from '@pos/db/testing';
import {
  accountRoleSchema,
  accountSchema,
  listResponseSchema,
  type Account,
  type AccountRole,
  type PaymentMethod,
  type TaxCode,
} from '@pos/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import type { Auth } from '../src/app.ts';
import { createAccountingSetup } from '../src/modules/accounting/template.ts';
import { createApp } from './helpers.ts';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Awaited<ReturnType<typeof createApp>>;
let auth: Auth;
let chart: Map<AccountRole | null, Account>;

beforeAll(async () => {
  database = await createTestDatabase();
  app = await createApp(database.db);
  // Stands in for the session lookup, which identity.test.ts covers.
  app.addHook('onRequest', (request, _reply, done) => {
    request.auth = auth;
    done();
  });
});
afterAll(async () => {
  await app.close();
  await database.close();
});

async function newCompany(): Promise<Auth> {
  const company: Auth = { ...(await createTenant(database.db)), role: 'owner' };
  await withTenant(database.db, company.tenantId, (tx) => createAccountingSetup(tx, company, 'en'));
  return company;
}
const send = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: object) =>
  app.inject({ method, url: `/api/v1${path}`, ...(body && { body }) });
const listAccounts = async () =>
  listResponseSchema(accountSchema).parse((await send('GET', '/accounts')).json()).items;
const system = (role: AccountRole): Account => {
  const account = chart.get(role);
  if (!account) throw new Error(`No ${role} account`);
  return account;
};

beforeEach(async () => {
  auth = await newCompany();
  chart = new Map((await listAccounts()).map((account) => [account.role, account]));
});

const add = (code: string, parent: Account | null, extra: object = {}) =>
  send('POST', '/accounts', {
    code,
    name: `Account ${code}`,
    type: parent?.type ?? 'asset',
    parentId: parent?.id ?? null,
    ...extra,
  });
const created = async (...input: Parameters<typeof add>) => {
  const response = await add(...input);
  expect(response.statusCode).toBe(201);
  return response.json<Account>();
};
const edit = ({ id, code, name, active, version }: Account, change: object) =>
  send('PATCH', `/accounts/${id}`, { code, name, active, version, ...change });

// Typed by hand from the table in docs/architecture.md. Do not derive it from the code.
const CHART = `
1100 asset CASH
1110 asset BANK
1120 asset CLEARING
1200 asset AR control
1300 asset INVENTORY control
1400 asset TAX_IN control
1410 asset -
1420 asset -
1500 asset -
1590 asset -
2100 liability AP control
2110 liability GRNI control
2120 liability -
2130 liability -
2200 liability TAX_OUT control
2210 liability TAX_DUE control
2300 liability -
3100 equity CAPITAL
3150 equity DRAWINGS
3200 equity RETAINED
3900 equity OPENING
4100 revenue SALES
4200 revenue SALES_RETURN
4300 revenue SALES_DISCOUNT
4900 revenue OTHER_INCOME
5100 expense COGS
5200 expense PPV
5300 expense SHRINKAGE
6100 expense OPEX
6200 expense BAD_DEBT
6500 expense -
6900 expense FEES
6980 expense CASH_DIFF
6990 expense ROUNDING
7100 expense -
8100 expense -`;

test('a new company gets the documented chart of accounts', async () => {
  const lines = (await listAccounts()).map(
    ({ code, type, role, isControl }) =>
      `${code} ${type} ${role ?? '-'}${isControl ? ' control' : ''}`,
  );
  expect(lines.join('\n')).toBe(CHART.trim());
  const all = await listAccounts();
  const roles = all.flatMap(({ role }) => role ?? []);
  expect(roles.sort()).toEqual([...accountRoleSchema.options].sort());
  expect(all.every(({ role, isSystem, active }) => active && isSystem === (role !== null))).toBe(true);
});

test('a new company gets a zero tax code and a payment method of each kind', async () => {
  const taxes = (await send('GET', '/tax-codes')).json<{ items: TaxCode[] }>().items;
  expect(taxes).toMatchObject([{ name: 'No tax', rate: '0.0000', inclusive: false }]);
  const methods = (await send('GET', '/payment-methods')).json<{ items: PaymentMethod[] }>().items;
  expect(methods.map(({ kind, accountId }) => [kind, accountId]).sort()).toEqual([
    ['bank', system('BANK').id],
    ['cash', system('CASH').id],
    ['clearing', system('CLEARING').id],
  ]);
});

test('system accounts cannot be deactivated or deleted through the API', async () => {
  for (const role of accountRoleSchema.options) {
    const account = system(role);
    const response = await edit(account, { active: false });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ code: 'system_account' });
    expect((await send('DELETE', `/accounts/${account.id}`)).statusCode).toBe(404);
  }
});

test('the database refuses to delete a system account, even for the table owner', async () => {
  await expect(
    withTenant(database.db, auth.tenantId, (tx) => tx.delete(accounts)),
  ).rejects.toMatchObject({ cause: { message: 'permission denied for table accounts' } });
  const client = await database.owner.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [auth.tenantId]);
    await expect(
      client.query('DELETE FROM accounts WHERE id = $1', [system('CASH').id]),
    ).rejects.toThrow('violates foreign key constraint');
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});

test.each([
  ['accounts', 'is_system = false'],
  ['accounts', 'is_control = false'],
  ['accounts', "type = 'expense'"],
  ['accounts', 'parent_id = NULL'],
  ['account_roles', "role = 'BANK'"],
  ['tax_codes', 'rate = 5'],
  ['payment_methods', "kind = 'cash'"],
])('the app role cannot run UPDATE %s SET %s', async (table, change) => {
  await expect(
    withTenant(database.db, auth.tenantId, (tx) => tx.execute(`UPDATE ${table} SET ${change}`)),
  ).rejects.toMatchObject({ cause: { message: `permission denied for table ${table}` } });
});

test('renaming and renumbering a system account keeps its role', async () => {
  const response = await edit(system('SALES'), { code: '4001', name: 'Penjualan' });
  expect(response.json()).toMatchObject({
    code: '4001',
    name: 'Penjualan',
    role: 'SALES',
    version: 2,
  });
  const [row] = await withTenant(database.db, auth.tenantId, (tx) =>
    tx.select().from(accountRoles).where(eq(accountRoles.role, 'SALES')),
  );
  expect(row?.accountId).toBe(system('SALES').id);
});

test('sub-accounts take the type of their parent and are never system accounts', async () => {
  const child = await created('1111', system('BANK'), { isSystem: true, role: 'CASH' });
  expect(child).toMatchObject({
    parentId: system('BANK').id,
    type: 'asset',
    role: null,
    isSystem: false,
    isControl: false,
  });
  expect((await add('1112', system('BANK'), { type: 'expense' })).statusCode).toBe(422);
  expect((await add('1113', null, { parentId: randomUUID() })).statusCode).toBe(422);
});

test.each(['AR', 'AP', 'INVENTORY', 'GRNI', 'TAX_IN', 'TAX_OUT', 'TAX_DUE'] as const)(
  'the control account %s takes no sub-accounts',
  async (role) => {
    expect((await add('9999', system(role))).json()).toMatchObject({ code: 'invalid_parent' });
  },
);

test('codes are unique per company, and stale edits are refused', async () => {
  expect((await add('1100', null)).json()).toMatchObject({ code: 'duplicate' });
  const account = await created('7000', null);
  expect((await edit(account, { code: '1100' })).statusCode).toBe(409);
  expect((await edit(account, { name: 'New name' })).statusCode).toBe(200);
  expect((await edit(account, { name: 'Late' })).json()).toMatchObject({ code: 'stale_version' });
  auth = await newCompany();
  await created('7000', null);
});

test('an account in use cannot be deactivated', async () => {
  const parent = await created('1115', system('BANK'));
  const child = await created('1116', parent);
  expect((await edit(parent, { active: false })).json()).toMatchObject({ code: 'account_in_use' });
  const method = await send('POST', '/payment-methods', {
    name: 'Transfer BCA',
    kind: 'bank',
    accountId: child.id,
  });
  expect(method.statusCode).toBe(201);
  expect((await edit(child, { active: false })).json()).toMatchObject({ code: 'account_in_use' });

  const { id, name, version } = method.json<PaymentMethod>();
  const editMethod = (active: boolean, from: number) =>
    send('PATCH', `/payment-methods/${id}`, { name, active, version: from });
  expect((await editMethod(false, version)).statusCode).toBe(200);
  expect((await edit(child, { active: false })).statusCode).toBe(200);
  expect((await edit(parent, { active: false })).statusCode).toBe(200);

  // Nothing can start using an inactive account again.
  expect((await editMethod(true, version + 1)).json()).toMatchObject({ code: 'invalid_account' });
  expect((await add('1117', parent)).json()).toMatchObject({ code: 'invalid_parent' });
  const revived = await edit({ ...child, version: 2 }, { active: true });
  expect(revived.json()).toMatchObject({ code: 'invalid_parent' });
});

test('an account cannot be deactivated while a sub-account is being added', async () => {
  for (let i = 0; i < 10; i++) {
    const parent = await created(`80${i}`, null);
    await Promise.all([add(`80${i}.1`, parent), edit(parent, { active: false })]);
    const [after, child] = (await listAccounts()).filter(({ code }) => code.startsWith(`80${i}`));
    expect(after?.active === false && child?.active === true).toBe(false);
  }
});

test('a payment method must use an account of its own kind', async () => {
  const pay = (name: string, kind: string, accountId: string) =>
    send('POST', '/payment-methods', { name, kind, accountId });
  expect((await pay('A', 'cash', system('BANK').id)).json()).toMatchObject({
    code: 'invalid_account',
  });
  expect((await pay('A', 'clearing', system('AR').id)).statusCode).toBe(422);
  const deep = await created('1100.1.1', await created('1100.1', system('CASH')));
  expect((await pay('Till', 'cash', deep.id)).statusCode).toBe(201);
  expect((await pay('TILL', 'cash', deep.id)).json()).toMatchObject({ code: 'duplicate' });
});

test('tax codes keep their exact rate and fix it once created', async () => {
  const response = await send('POST', '/tax-codes', { name: 'PPN', rate: '11.5', inclusive: true });
  expect(response.statusCode).toBe(201);
  const tax = response.json<TaxCode>();
  expect(tax).toMatchObject({ rate: '11.5000', inclusive: true });
  const change = { name: 'PPN lama', active: false, version: 1, rate: '99', inclusive: false };
  expect((await send('PATCH', `/tax-codes/${tax.id}`, change)).json()).toMatchObject({
    name: 'PPN lama',
    active: false,
    rate: '11.5000',
    inclusive: true,
  });
  for (const rate of ['-1', '100.01', '101', '1.00001', '1e1', 11]) {
    const invalid = { name: 'X', rate, inclusive: false };
    expect((await send('POST', '/tax-codes', invalid)).statusCode).toBe(400);
  }
  expect(
    (await send('POST', '/tax-codes', { name: 'ppn LAMA', rate: '1', inclusive: false })).statusCode,
  ).toBe(409);
});

test('a tax code can apply to part of the price, fixed once created', async () => {
  const add12 = (extra: object) =>
    send('POST', '/tax-codes', { name: randomUUID(), rate: '12', inclusive: false, ...extra });
  const base = { baseNumerator: 11, baseDenominator: 12 };
  const tax = (await add12(base)).json<TaxCode>();
  expect(tax).toMatchObject({ rate: '12.0000', ...base });
  expect((await add12({})).json()).toMatchObject({ baseNumerator: 1, baseDenominator: 1 });
  const change = { name: 'PPN', active: true, version: 1, baseNumerator: 1 };
  expect((await send('PATCH', `/tax-codes/${tax.id}`, change)).json()).toMatchObject(base);
  for (const [baseNumerator, baseDenominator] of [[13, 12], [0, 12], [1.5, 2], [1, 1001]]) {
    expect((await add12({ baseNumerator, baseDenominator })).statusCode).toBe(400);
  }
});

test('the owner sets the PPN registration, and others can read it', async () => {
  const get = async () => (await send('GET', '/tax-registration')).json<object>();
  const put = (body: object) => send('PUT', '/tax-registration', body);
  expect(await get()).toEqual({ from: null, until: null, version: 1 });
  const saved = await put({ from: '2027-01-01', until: null, version: 1 });
  expect(saved.json()).toEqual({ from: '2027-01-01', until: null, version: 2 });
  expect((await put({ from: null, until: null, version: 1 })).json()).toMatchObject({
    code: 'stale_version',
  });
  for (const dates of [
    { from: null, until: '2027-01-01' },
    { from: '2027-02-01', until: '2027-01-31' },
    { from: '2027-02-30', until: null },
  ]) {
    expect((await put({ ...dates, version: 2 })).statusCode).toBe(400);
  }
  const [log] = await withTenant(database.db, auth.tenantId, (tx) => tx.select().from(auditLog));
  expect(log).toMatchObject({
    entity: 'tenants',
    before: { taxRegisteredFrom: null },
    after: { taxRegisteredFrom: '2027-01-01' },
  });
  const owner = auth;
  for (const role of ['accountant', 'manager', 'cashier'] as const) {
    auth = { ...owner, role };
    expect(await get()).toMatchObject({ from: '2027-01-01' });
    expect((await put({ from: null, until: null, version: 2 })).statusCode).toBe(403);
  }
  // Another company is not affected.
  auth = await newCompany();
  expect(await get()).toEqual({ from: null, until: null, version: 1 });
});

test('another company’s records are out of reach', async () => {
  const mine = await created('1111', system('BANK'));
  const tax = (await send('GET', '/tax-codes')).json<{ items: TaxCode[] }>().items[0];
  auth = await newCompany();
  expect((await edit(mine, { name: 'Taken' })).statusCode).toBe(404);
  expect((await add('1112', mine)).statusCode).toBe(422);
  const method = { name: 'X', kind: 'bank', accountId: mine.id };
  expect((await send('POST', '/payment-methods', method)).statusCode).toBe(422);
  const change = { name: 'Taken', active: true, version: 1 };
  expect((await send('PATCH', `/tax-codes/${tax?.id ?? ''}`, change)).statusCode).toBe(404);
  expect((await listAccounts()).map(({ id }) => id)).not.toContain(mine.id);
});

test('managers and cashiers read tax codes and payment methods but change nothing', async () => {
  const cash = system('CASH');
  for (const role of ['manager', 'cashier'] as const) {
    auth = { ...auth, role };
    expect((await send('GET', '/tax-codes')).statusCode).toBe(200);
    expect((await send('GET', '/payment-methods')).statusCode).toBe(200);
    expect((await send('GET', '/accounts')).statusCode).toBe(403);
    expect((await add('7000', null)).statusCode).toBe(403);
    expect((await edit(cash, { name: 'X' })).statusCode).toBe(403);
    const tax = { name: 'X', rate: '1', inclusive: false };
    expect((await send('POST', '/tax-codes', tax)).statusCode).toBe(403);
    const method = { name: 'X', kind: 'cash', accountId: cash.id };
    expect((await send('POST', '/payment-methods', method)).statusCode).toBe(403);
  }
  auth = { ...auth, role: 'accountant' };
  await created('7000', null);
});

test('changes are audited with their values before and after', async () => {
  const account = await created('7000', null);
  await edit(account, { name: 'Renamed' });
  const log = await withTenant(database.db, auth.tenantId, (tx) =>
    tx.select().from(auditLog).where(eq(auditLog.entityId, account.id)).orderBy(auditLog.id),
  );
  expect(log).toMatchObject([
    { action: 'create', entity: 'accounts', after: { code: '7000' } },
    { action: 'update', before: { name: 'Account 7000' }, after: { name: 'Renamed' } },
  ]);
});

test('the account list is searched and paged by code', async () => {
  const search = await send('GET', '/accounts?q=tax');
  expect(search.json<{ items: Account[] }>().items.map(({ role }) => role)).toEqual([
    'TAX_IN',
    'TAX_OUT',
    'TAX_DUE',
    null, // Income Tax
  ]);
  const codes: string[] = [];
  let cursor: string | null = null;
  do {
    const query: string = cursor ? `&cursor=${cursor}` : '';
    const page = listResponseSchema(accountSchema).parse(
      (await send('GET', `/accounts?limit=7${query}`)).json(),
    );
    codes.push(...page.items.map(({ code }) => code));
    cursor = page.nextCursor;
  } while (cursor);
  expect(codes).toHaveLength(36);
  expect(codes).toEqual((await listAccounts()).map(({ code }) => code));
});
