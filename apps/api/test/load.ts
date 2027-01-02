// The load test. deploy/check-load.sh starts a throwaway production stack and runs this inside it.
// Registers of many companies sell at the same time, while owners read reports and one company has
// a long history. Fails if something is slow, if a request fails, or if the books do not agree.
import { randomUUID } from 'node:crypto';
import { createDatabase, databaseUrl, required, withTenant } from '@pos/db';
import { memberships, sessions, users } from '@pos/db/platform';
import { type Item, type PaymentMethod, type Register, type Shift, type TaxCode } from '@pos/shared';
import { eq, sql } from 'drizzle-orm';
import { createSession } from '../src/modules/identity/sessions.ts';
import { findMismatches } from '../src/modules/reporting/reconciliation.ts';
import { provisionTenant } from '../src/modules/tenancy/provision.ts';
import { loadTenantSettings } from '../src/modules/tenancy/settings.ts';

const number = (name: string, otherwise: number) => Number(process.env[name] ?? otherwise);
const COMPANIES = number('COMPANIES', 40);
/** Past days of the large company, with this many sales on each. */
const DAYS = number('DAYS', 60);
const SALES_A_DAY = 500;
const ITEMS = 200;
const STEADY_SECONDS = number('SECONDS', 20);
const PEAK_SECONDS = 15;
/** One customer per register every so many seconds. */
const CUSTOMER_EVERY = 8;
/** What people still find fast, in milliseconds, for 95 of 100 requests. */
const NORMAL_LIMITS: Record<string, number> = {
  scan: 200, sell: 500, receipt: 300, list: 500, report: 1000, 'large report': 5000, download: 20_000,
  // They wait for each other.
  'too many': 60_000,
};
/** How many times as long is fine. Only for CI, whose machines are slow and not equally fast each time. */
const SLACK = number('SLACK', 1);
if (!(SLACK >= 1)) throw new Error('SLACK must be 1 or more');
const LIMITS = Object.fromEntries(Object.entries(NORMAL_LIMITS).map(([kind, limit]) => [kind, limit * SLACK]));

const APP = required('APP_URL');
const { db, pool } = createDatabase(databaseUrl('DATABASE_URL'));
const superuserUrl = Object.assign(new URL(databaseUrl('DATABASE_URL')), { username: 'postgres', password: required('SUPERUSER_PASSWORD') });
const { pool: superuser } = createDatabase(superuserUrl.href);
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
const say = (text: string) => { process.stdout.write(`${text}\n`); };
const pick = <T>(list: T[]): T => {
  const found = list[Math.floor(Math.random() * list.length)];
  if (found === undefined) throw new Error('Nothing to pick from');
  return found;
};

const times = new Map<string, number[]>();
const failures = new Map<string, number>();
let measuring = false;

interface Person { cookie: string }
async function call<T>(who: Person, kind: string, method: 'GET' | 'POST' | 'PUT', path: string, body?: object): Promise<T> {
  const began = performance.now();
  const response = await fetch(`${APP}/api/v1${path}`, {
    method,
    headers: {
      cookie: `__Host-session=${who.cookie}`,
      'idempotency-key': randomUUID(),
      ...(body && { 'content-type': 'application/json' }),
    },
    ...(body && { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (measuring) {
    const all = times.get(kind) ?? [];
    all.push(performance.now() - began);
    times.set(kind, all);
  }
  if (!response.ok) {
    const problem = `${kind}: ${response.status} ${text.slice(0, 200)}`;
    if (!measuring) throw new Error(problem);
    failures.set(problem, (failures.get(problem) ?? 0) + 1);
  }
  return (response.headers.get('content-type')?.startsWith('text/csv') ? text : JSON.parse(text)) as T;
}
const list = async <T>(who: Person, path: string) => (await call<{ items: T[] }>(who, 'setup', 'GET', path)).items;

interface Cashier extends Person { shiftId: string }
interface Company { tenantId: string; owner: Person; cashiers: Cashier[]; items: Item[]; cash: string; today: string }

async function person(): Promise<{ id: string; signIn: () => Promise<Person> }> {
  const id = randomUUID();
  await db.insert(users).values({ id, email: `${id}@example.com`, passwordHash: 'x', totpSecret: Buffer.from('x'), totpEnabledAt: sql`now()` });
  return {
    id,
    signIn: async () => {
      const cookie = await createSession(db, id);
      await db.update(sessions).set({ totpVerifiedAt: sql`now()` }).where(eq(sessions.userId, id));
      return { cookie };
    },
  };
}

/** A company with two registers, where everything but the accounts was entered through the API. */
async function open(index: number): Promise<Company> {
  const [tenantId, boss] = [randomUUID(), await person()];
  await withTenant(db, tenantId, (tx) => provisionTenant(tx, { tenantId, userId: boss.id, role: 'owner' }, {
    name: `Toko ${index}`, timezone: 'Asia/Jakarta', currency: 'IDR', decimals: 0, language: 'en',
  }));
  const owner = await boss.signIn();
  const post = <T>(path: string, body?: object, method: 'POST' | 'PUT' = 'POST') => call<T>(owner, 'setup', method, path, body);
  const today = (await withTenant(db, tenantId, (tx) => loadTenantSettings(tx, tenantId))).today;
  const tax = (await list<TaxCode>(owner, '/tax-codes'))[0] ?? (await post<TaxCode>('/tax-codes', { name: 'None', rate: '0', inclusive: true }));
  await post('/units', { name: 'pcs' });
  const rows = Array.from({ length: ITEMS }, (_, i) => `SKU-${i},Barang nomor ${i},${(i + 1) * 500},${tax.name},${8990000000000 + i},pcs`);
  await post('/imports', { kind: 'items', csv: ['sku,name,price,tax_code,barcode,unit', ...rows].join('\n') });
  await post('/go-live', { date: today, version: (await call<{ version: number }>(owner, 'setup', 'GET', '/go-live')).version }, 'PUT');
  const [till] = await list<Register>(owner, '/registers');
  if (!till) throw new Error('No register');
  const stock = Array.from({ length: ITEMS }, (_, i) => `SKU-${i},1000000,${(i + 1) * 300}`);
  await post('/imports', { kind: 'opening_stock', warehouseId: till.warehouseId, csv: ['sku,quantity,unit_cost', ...stock].join('\n') });
  const [opening] = await list<{ id: string; version: number }>(owner, '/opening-stock');
  await post(`/opening-stock/${opening?.id ?? ''}/post`, { version: opening?.version });

  const cash = (await list<PaymentMethod>(owner, '/payment-methods')).find(({ kind }) => kind === 'cash')?.id ?? '';
  const second = await post<Register>('/registers', { name: 'Register 2', warehouseId: till.warehouseId });
  const cashiers: Cashier[] = [];
  for (const registerId of [till.id, second.id]) {
    const { id, signIn } = await person();
    await withTenant(db, tenantId, (tx) => tx.insert(memberships).values({ tenantId, userId: id, createdBy: boss.id, role: 'cashier' }));
    const who = await signIn();
    const shift = await call<Shift>(who, 'setup', 'POST', '/shifts', { registerId, methodId: cash, openingCash: '0' });
    cashiers.push({ ...who, shiftId: shift.id });
  }
  return { tenantId, owner, cashiers, items: (await list<Item>(owner, '/items?limit=200')), cash, today };
}

/** One customer: three items are scanned, paid in cash, and the receipt is opened again. */
async function serve({ items, cash }: Company, cashier: Cashier): Promise<void> {
  const lines = [];
  let total = 0;
  for (let i = 0; i < 3; i++) {
    const item = pick(items);
    await call(cashier, 'scan', 'GET', `/items?code=${item.barcode ?? ''}`);
    lines.push({ itemId: item.id, qty: '2', price: item.price });
    total += 2 * Number(item.price);
  }
  const sale = await call<{ id?: string }>(cashier, 'sell', 'POST', '/sales', {
    shiftId: cashier.shiftId, lines, payments: [{ methodId: cash, amount: String(total) }],
  });
  if (sale.id) await call(cashier, 'receipt', 'GET', `/sales/${sale.id}`);
}

/**
 * Copies the sales of one day to the days before it. In SQL, because selling them one by one would
 * take an hour. Only ever in this throwaway database: it goes around the rules of posted records.
 */
async function addHistory({ tenantId }: Company): Promise<void> {
  const client = await superuser.connect();
  try {
    await client.query('BEGIN; SET LOCAL session_replication_role = replica; SET LOCAL synchronous_commit = off');
    for (const table of ['sales', 'sale_lines', 'sale_payments', 'stock_movements', 'journal_entries', 'journal_lines']) {
      const { rows } = await client.query<{ name: string }>(
        `SELECT attname AS name FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped AND attgenerated = ''`, [table]);
      const columns = rows.map(({ name }) => {
        if (/^(id|parent_id|entry_id|source_id|source_line_id)$/.test(name)) return `md5(t.${name}::text || day)::uuid`;
        if (/^(doc_date|entry_date|movement_date)$/.test(name)) return `t.${name} - day`;
        if (/^(created_at|posted_at)$/.test(name)) return `t.${name} - day * interval '1 day'`;
        return name === 'number' ? `t.number || '-' || day` : `t.${name}`;
      });
      const only = table === 'stock_movements' ? `AND t.source_type = 'sale'` : table === 'journal_entries' ? `AND t.source_type = 'sale'`
        : table === 'journal_lines' ? `AND EXISTS (SELECT FROM journal_entries e WHERE e.id = t.entry_id AND e.source_type = 'sale')` : '';
      await client.query(
        `INSERT INTO ${table} (${rows.map(({ name }) => name).join(', ')})
         SELECT ${columns.join(', ')} FROM ${table} t, generate_series(1, ${DAYS}) day WHERE t.tenant_id = '${tenantId}' ${only}`);
    }
    await client.query(`UPDATE stock_balances b SET (quantity, total_value) = (
      SELECT sum(qty), sum(value) FROM stock_movements m WHERE m.tenant_id = b.tenant_id AND m.item_id = b.item_id AND m.warehouse_id = b.warehouse_id)
      WHERE tenant_id = '${tenantId}'`);
    await client.query('COMMIT');
  } finally {
    client.release();
  }
  await superuser.query('VACUUM ANALYZE');
}

const REPORTS = ['profit-and-loss', 'balance-sheet', 'trial-balance', 'sales-summary', 'tax-summary', 'cash-flow', 'stock-valuation'];
const reportPath = (name: string, to: string) => {
  const from = `from=${Number(to.slice(0, 4)) - 1}-01-01&`;
  return `/reports/${name}?${/balance|valuation/.test(name) ? '' : from}to=${to}`;
};

/** Measures a part and returns whether everything was fast enough and went well. */
async function measure(title: string, seconds: number, work: (until: number) => Promise<unknown>[]): Promise<boolean> {
  times.clear();
  failures.clear();
  measuring = true;
  await Promise.all(work(Date.now() + seconds * 1000));
  measuring = false;
  let good = failures.size === 0;
  say(title);
  for (const [kind, all] of [...times].sort()) {
    const sorted = all.sort((a, b) => a - b);
    const at = (share: number) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] ?? 0);
    const limit = LIMITS[kind] ?? 0;
    if (at(0.95) > limit) good = false;
    say(`  ${kind.padEnd(13)} ${(all.length / seconds).toFixed(1).padStart(6)} a second, half within ${at(0.5)} ms, 95% within ${at(0.95)} ms${at(0.95) > limit ? `, TOO SLOW (${limit})` : ''}, slowest ${at(1)} ms`);
  }
  for (const [problem, count] of failures) say(`  FAILED ${count} times: ${problem}`);
  return good;
}

const companies: Company[] = [];
for (let i = 0; i < COMPANIES; i += 8) {
  companies.push(...(await Promise.all(Array.from({ length: Math.min(8, COMPANIES - i) }, (_, n) => open(i + n)))));
}
const [large] = companies;
if (!large) throw new Error('No company');
// Within the limit of requests per company.
const { items, cash, cashiers: [first] } = large;
if (!first) throw new Error('No cashier');
for (let sold = 0; sold < SALES_A_DAY; sold++) {
  const lines = [1, 2, 3].map(() => pick(items)).map(({ id, price }) => ({ itemId: id, qty: '2', price }));
  const total = lines.reduce((sum, { price }) => sum + 2 * Number(price), 0);
  await call(first, 'setup', 'POST', '/sales', { shiftId: first.shiftId, lines, payments: [{ methodId: cash, amount: String(total) }] });
  await wait(20);
}
await addHistory(large);
const { rows: [size] } = await superuser.query<{ text: string }>(
  `SELECT pg_size_pretty(pg_database_size(current_database())) || ', ' || (SELECT count(*) FROM sales WHERE tenant_id = $1) || ' sales in the largest company' AS text`, [large.tenantId]);
if (SLACK > 1) say(`The limits on time are ${SLACK} times as long as normal.`);
say(`${COMPANIES} companies, database ${size?.text ?? ''}`);
// The minute of the limit per company starts again.
await wait(1000 * number('PAUSE', 10));

const registers = companies.flatMap((company) => company.cashiers.map((cashier) => ({ company, cashier })));
const sellers = (until: number, every: number) => registers.map(async ({ company, cashier }) => {
  await wait(Math.random() * every * 1000);
  while (Date.now() < until) {
    const began = Date.now();
    await serve(company, cashier);
    await wait(Math.max(0, every * 1000 - (Date.now() - began)));
  }
});
const readers = (until: number) => companies.slice(1).map(async ({ owner, today }) => {
  while (Date.now() < until) {
    await wait(Math.random() * 10_000);
    await call(owner, 'report', 'GET', reportPath(pick(REPORTS), today));
    await call(owner, 'list', 'GET', '/sales?limit=50');
  }
});
const largeReader = async (until: number, kind = 'large report') => {
  for (let i = 0; Date.now() < until; i++) {
    await call(large.owner, kind, 'GET', reportPath(REPORTS[i % REPORTS.length] ?? '', large.today));
  }
};

/** Everything the largest company has in one file, twice at the same time. */
const cashAccount = (await list<PaymentMethod>(large.owner, '/payment-methods')).find(({ id }) => id === cash)?.accountId ?? '';
const downloader = async (until: number) => {
  for (const path of ['journal', `ledger?accountId=${cashAccount}`]) {
    if (Date.now() < until) await call(large.owner, 'download', 'GET', `/reports/${path}${path.includes('?') ? '&' : '?'}from=${Number(large.today.slice(0, 4)) - 2}-01-01&to=${large.today}&format=csv`);
  }
};

const results = [
  await measure(`A busy day: ${registers.length} registers with a customer every ${CUSTOMER_EVERY} seconds, and people reading reports`, STEADY_SECONDS,
    (until) => [...sellers(until, CUSTOMER_EVERY), ...readers(until), largeReader(until), downloader(until), downloader(until)]),
  // Nobody else may notice that one company asks for much more than it should.
  await measure('A rush: a customer every 1.5 seconds at every register, and 30 large reports at once for one company', PEAK_SECONDS,
    (until) => [...sellers(until, 1.5), ...Array.from({ length: 30 }, () => largeReader(until, 'too many'))]),
];
let wrong = 0;
for (const { tenantId } of companies) {
  const found = await withTenant(db, tenantId, async (tx) => findMismatches(tx, (await loadTenantSettings(tx, tenantId)).decimals), { snapshot: true });
  if (found.length > 0) { wrong++; say(`The books do not agree: ${JSON.stringify(found).slice(0, 300)}`); }
}
say(wrong === 0 ? `The books of all ${companies.length} companies agree.` : `${wrong} companies have wrong books.`);
await Promise.all([pool.end(), superuser.end()]);
if (wrong > 0 || results.includes(false)) {
  say('The load test failed.');
  process.exitCode = 1;
} else say('The load test passed.');
