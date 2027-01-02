import { randomUUID } from 'node:crypto';
import { suppliers, taxCodes, units, warehouses, withTenant } from '@pos/db';
import { createTenant, createTestDatabase } from '@pos/db/testing';
import type { Customer, ImportErrors, Item, OpeningStock, Supplier } from '@pos/shared';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import type { Auth } from '../src/app.ts';
import { parseCsv } from '../src/modules/catalog/csv.ts';
import { createApp } from './helpers.ts';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Awaited<ReturnType<typeof createApp>>;
let auth: Auth;
let warehouseId: string;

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

const inTenant = <T>(work: Parameters<typeof withTenant<T>>[2]) =>
  withTenant(database.db, auth.tenantId, work);

async function newCompany(): Promise<void> {
  auth = { ...(await createTenant(database.db)), role: 'owner' };
  warehouseId = randomUUID();
  const owned = { tenantId: auth.tenantId, createdBy: auth.userId };
  await inTenant(async (tx) => {
    await tx.insert(taxCodes).values({ ...owned, name: 'PPN 12%', rate: '12', inclusive: true });
    await tx.insert(units).values({ ...owned, name: 'pcs' });
    await tx.insert(units).values({ ...owned, name: 'old', active: false });
    await tx.insert(suppliers).values({ ...owned, name: 'PT Jaya', code: 'S-1' });
    await tx.insert(warehouses).values({ ...owned, id: warehouseId, name: 'Toko' });
  });
}
beforeEach(newCompany);

const importFile = (kind: string, csv: string, key: string = randomUUID()) =>
  app.inject({
    method: 'POST',
    url: '/api/v1/imports',
    headers: { 'idempotency-key': key },
    body: { kind, csv, ...(kind === 'opening_stock' && { warehouseId }) },
  });
const list = async <T>(path: string) =>
  (await app.inject({ url: `/api/v1${path}` })).json<{ items: T[] }>().items;
const setGoLive = () =>
  app.inject({ method: 'PUT', url: '/api/v1/go-live', body: { date: '2026-01-01', version: 1 } });

/** Expects a refusal, and returns the problems as `line column: message`. */
async function problems(kind: string, csv: string): Promise<string[]> {
  const response = await importFile(kind, csv);
  expect(response.statusCode, response.body).toBe(422);
  const { code, details } = response.json<{ code: string; details: ImportErrors }>();
  expect(code).toBe('invalid_file');
  return details.errors.map(({ line, column, message }) => `${line} ${column}: ${message}`);
}
const refusal = async (kind: string, csv: string) => {
  const response = await importFile(kind, csv);
  const { code, message } = response.json<{ code: string; message: string }>();
  return `${response.statusCode} ${code}: ${message}`;
};

test.each([
  ['commas and quotes', 'a,b\r\n"x, ""y""",2\r\n', [['a', 'b'], ['x, "y"', '2']]],
  ['semicolons', 'a;b\n1,5;2', [['a', 'b'], ['1,5', '2']]],
  ['tabs', 'a\tb\n1\t2', [['a', 'b'], ['1', '2']]],
  ['a byte order mark and spaces', '\uFEFFa , b\n 1 , "2" ', [['a', 'b'], ['1', '2']]],
  ['empty lines and cells', 'a,b\n\n,\n1,\n', [['a', 'b'], ['1', '']]],
])('reads %s', (_name, text, cells) => {
  expect(parseCsv(text).map((row) => row.cells)).toEqual(cells);
});

test('a row knows its line, also after an empty line and a line break in quotes', () => {
  const rows = parseCsv('a,b\n"1\n2",x\n\n3,y');
  expect(rows).toEqual([
    { line: 1, cells: ['a', 'b'] },
    { line: 2, cells: ['1\n2', 'x'] },
    { line: 5, cells: ['3', 'y'] },
  ]);
  expect(() => parseCsv('a\n"1')).toThrow('line 2 is never closed');
});

const HEADER = 'sku,name,price,tax_code,barcode,kind,unit,reorder_point,reorder_qty,supplier_code';

test('items are imported with their unit, tax code and supplier', async () => {
  const csv = [
    HEADER,
    'KOPI,"Kopi, 250 g",20000,ppn 12%,8991234567890,,PCS,5,20.5,s-1',
    'PASANG,Jasa pasang,50000,PPN 12%,,Service,,,,',
  ].join('\n');
  const response = await importFile('items', csv);
  expect([response.statusCode, response.json()]).toEqual([201, { rows: 2 }]);
  const [kopi, pasang] = await list<Item>('/items');
  const [supplier] = await list<Supplier>('/suppliers');
  expect(kopi).toMatchObject({
    sku: 'KOPI',
    name: 'Kopi, 250 g',
    barcode: '8991234567890',
    kind: 'stock',
    price: '20000.0000',
    reorderPoint: '5.0000',
    reorderQty: '20.5000',
    preferredSupplierId: supplier?.id,
    active: true,
  });
  expect(kopi?.unitId).not.toBeNull();
  expect(pasang).toMatchObject({ kind: 'service', barcode: null, unitId: null, reorderPoint: null });
  const { rows } = await inTenant((tx) =>
    tx.execute(sql`SELECT entity_id, after->>'sku' AS sku FROM audit_log WHERE action = 'import' ORDER BY 2`),
  );
  expect(rows).toEqual([
    { entity_id: kopi?.id, sku: 'KOPI' },
    { entity_id: pasang?.id, sku: 'PASANG' },
  ]);
});

test('one bad row rejects the whole file, and every problem is listed', async () => {
  await importFile('items', `${HEADER}\nLAMA,Lama,1,PPN 12%,111,,,,,`);
  const good = (sku: string) => `${sku},Baik,1000,PPN 12%,,,,,,`;
  const csv = [
    HEADER,
    good('A'),
    ',Tanpa SKU,1000,PPN 12%,,,,,,',
    'C,Harga,12.5,PPN 12%,,,,,,',
    'D,Harga,murah,PPN 12%,,,,,,',
    'E,Pajak,1000,PPN 11%,,,,,,',
    'F,Satuan,1000,PPN 12%,,,old,,,',
    'a,Ganda,1000,PPN 12%,,,,,,',
    'LAMA,Sudah ada,1000,PPN 12%,,,,,,',
    'I,Barcode,1000,PPN 12%,"8,99E+12",,,,,',
    'J,Jenis,1000,PPN 12%,,barang,,,,',
    'K,Jasa,1000,PPN 12%,,service,,5,,',
    'L,Titik,1000,PPN 12%,,,,1.250,,',
    'M,Pemasok,1000,PPN 12%,,,,,,S-9',
    'N N,Spasi,1000,PPN 12%,,,,,,',
    'O,Lebih,1000,PPN 12%,,,,,,,x',
    good('Z'),
  ].join('\n');
  expect(await problems('items', csv)).toEqual([
    '3 sku: Fill this in',
    '4 price: Write amounts as whole numbers, without separators',
    '5 price: Must be a decimal string with up to 4 decimals',
    '6 tax_code: There is no active tax code “PPN 11%”. Add it first',
    '7 unit: There is no active unit “old”. Add it first',
    '8 sku: The same as on line 2',
    '9 sku: Another item has this already',
    '10 barcode: Excel shortened this number. Format the column as text and enter it again',
    expect.stringMatching(/^11 kind: /) as string,
    '12 reorder_point: Only stock items can be reordered',
    '13 reorder_point: Write 1250 or 1.2500, because this can mean both',
    '14 supplier_code: There is no active supplier with the code “S-9”. Add it first',
    '15 sku: Use up to 40 letters, digits or signs, without spaces',
    '16 : This row has more cells than the first line',
  ]);
  // Not even the good rows.
  expect((await list<Item>('/items')).map(({ sku }) => sku)).toEqual(['LAMA']);
});

test('only the first 100 problems are listed, with the total', async () => {
  const rows = Array.from({ length: 150 }, (_, i) => `X${i},Nama,mahal,PPN 12%`);
  const response = await importFile('items', ['sku,name,price,tax_code', ...rows].join('\n'));
  const { message, details } = response.json<{ message: string; details: ImportErrors }>();
  expect(message).toBe('Nothing was imported, because 150 rows have errors');
  expect([details.total, details.errors.length]).toEqual([150, 100]);
});

test.each([
  ['a missing column', 'sku,name,price\nA,A,1', 'lacks the column tax_code'],
  ['an unknown column', 'sku,name,price,tax_code,prise\nA,A,1,x,1', 'not known: prise'],
  ['a repeated column', 'sku,name,price,tax_code,sku\nA,A,1,x,B', 'appears twice'],
  ['no rows', 'sku,name,price,tax_code\n', 'has no rows'],
  ['unreadable letters', 'sku,name,price,tax_code\nA,Caf\uFFFD,1,x', 'CSV UTF-8'],
  ['too many rows', `sku,name,price,tax_code${'\nA,A,1,x'.repeat(5001)}`, 'at most 5000 rows'],
])('a file with %s is refused', async (_name, csv, message) => {
  const refused = await refusal('items', csv);
  expect(refused).toContain('400 invalid_csv');
  expect(refused).toContain(message);
});

test('customers and suppliers are imported from an Indonesian Excel file', async () => {
  const csv = [
    'code;name;Phone;email;tax number;payment terms days;credit limit',
    'C-1;Budi;0812 345;Budi@Example.com;01.234;30;5000000',
    'C-2;Sari;;;;;',
    'C-3;Tono;;;;0;0',
  ].join('\r\n');
  expect((await importFile('customers', csv)).statusCode).toBe(201);
  expect(await list<Customer>('/customers')).toMatchObject([
    { code: 'C-1', phone: '0812 345', email: 'budi@example.com', taxNumber: '01.234', paymentTermsDays: 30, creditLimit: '5000000.0000' },
    { code: 'C-2', phone: null, paymentTermsDays: 0, creditLimit: null },
    { code: 'C-3', creditLimit: '0.0000' },
  ]);
  expect((await importFile('suppliers', 'code,name\nS-2,PT Baru')).statusCode).toBe(201);
  expect((await list<Supplier>('/suppliers')).map(({ code }) => code)).toEqual(['S-1', 'S-2']);

  expect(
    await problems('customers', 'code,name,email,payment_terms_days\nC-9,X,budi@,30\nC-8,Y,,sebulan\nC-7,Z,,400'),
  ).toEqual([
    '2 email: Invalid email address',
    '3 payment_terms_days: Write whole days, up to 365',
    expect.stringMatching(/^4 payment_terms_days: /) as string,
  ]);
  expect(await list('/customers')).toHaveLength(3);
  expect(await refusal('suppliers', 'code,name,credit_limit\nS-3,X,1')).toContain('credit_limit');
});

test('opening stock becomes a draft, and a bad row leaves none', async () => {
  await importFile('items', `${HEADER}\nKOPI,Kopi,1,PPN 12%,,,,,,\nTEH,Teh,1,PPN 12%,,,,,,\nJASA,Jasa,1,PPN 12%,,service,,,,`);
  expect(await refusal('opening_stock', 'sku,quantity,unit_cost\nKOPI,1,1')).toContain('no_go_live');
  expect((await setGoLive()).statusCode).toBe(200);
  expect(
    await problems(
      'opening_stock',
      'sku,quantity,unit_cost\nTEH,10,100\nGULA,1,1\nJASA,1,1\nteh,1,1\nKOPI,0,1\nKOPI,1.500,-1',
    ),
  ).toEqual([
    '3 sku: There is no item with this SKU. Import the items first',
    '4 sku: This item is not kept in stock',
    '5 sku: The same as on line 2',
    '6 quantity: Must be more than zero',
    '7 sku: The same as on line 6',
    '7 quantity: Write 1500 or 1.5000, because this can mean both',
    '7 unit_cost: Must not be negative',
  ]);
  expect(await list('/opening-stock')).toEqual([]);

  const csv = 'unit_cost;sku;quantity\n12.500,5;kopi;2,5\n'.replace('12.500,5', '12500,5');
  expect((await importFile('opening_stock', csv)).json()).toEqual({ rows: 1 });
  expect(await list<OpeningStock>('/opening-stock')).toMatchObject([
    {
      status: 'draft',
      docDate: '2026-01-01',
      warehouseId,
      note: 'Imported',
      lines: [{ sku: 'KOPI', qty: '2.5000', unitCost: '12500.5000' }],
    },
  ]);
});

test('a file of Excel with Indonesian settings has Indonesian numbers and columns', async () => {
  const header = 'SKU;Nama;Harga;Kode pajak;Jenis;Pesan ulang saat sisa;jumlah_pesanan';
  const csv = [
    header, 'KOPI;Kopi;25.000;PPN 12%;stok;1.250;12,5', 'TEH;Teh;1.250.000,00;PPN 12%;;;', 'PASANG;Jasa;50000;PPN 12%;Jasa;;',
    'KANTONG;Kantong;0;PPN 12%;bukan stok;;',
  ].join('\r\n');
  expect((await importFile('items', csv)).json()).toEqual({ rows: 4 });
  const bySku = Object.fromEntries((await list<Item>('/items')).map((item) => [item.sku, item]));
  expect(bySku).toMatchObject({
    KOPI: { price: '25000.0000', kind: 'stock', reorderPoint: '1250.0000', reorderQty: '12.5000' },
    TEH: { price: '1250000.0000', kind: 'stock' },
    PASANG: { price: '50000.0000', kind: 'service' },
    KANTONG: { price: '0.0000', kind: 'non_stock' },
  });
  expect(await problems('items', `${header}\nA;A;25.000,5;PPN 12%;;;\nB;B;murah;PPN 12%;;12.5;\nC;C;1;PPN 12%;;1.25;1.00.000`)).toEqual([
    '2 price: Write amounts as whole numbers, without separators',
    '3 reorder_point: Write decimals with a comma, as in 12,5, because this file uses semicolons',
    '3 price: Must be a decimal string with up to 4 decimals',
    '4 reorder_point: Write decimals with a comma, as in 12,5, because this file uses semicolons',
    '4 reorder_qty: Must be a decimal string with up to 4 decimals',
  ]);
  expect(await refusal('items', 'sku;nama;harga\nA;A;1')).toContain('lacks the column tax_code');
  // The same column in both languages.
  expect(await refusal('items', 'sku;nama;name;harga;kode_pajak\nA;A;A;1;x')).toContain('appears twice');

  await setGoLive();
  expect((await importFile('opening_stock', 'sku;jumlah;harga_pokok\nKOPI;1.500;12.500,25\nTEH;1,125;0,5')).json()).toEqual({ rows: 2 });
  const [draft] = await list<OpeningStock>('/opening-stock');
  expect(draft?.lines.map(({ sku, qty, unitCost }) => [sku, qty, unitCost])).toEqual([
    ['KOPI', '1500.0000', '12500.2500'], ['TEH', '1.1250', '0.5000'],
  ]);
});

test('another file may group thousands either way, unless that could be a decimal', async () => {
  const columns = 'sku,name,price,tax_code,reorder_point';
  // Money of this company has no decimals, so three digits after a separator are always thousands.
  const csv = `${columns}\nA,A,25.000,PPN 12%,12.5\nB,B,"25,000",PPN 12%,"12,5"\nC,C,"1,250,000.00",PPN 12%,"1,250.5"\nD,D,1.250.000,PPN 12%,0.125`;
  expect((await importFile('items', csv)).json()).toEqual({ rows: 4 });
  expect((await list<Item>('/items')).map(({ price, reorderPoint }) => [price, reorderPoint])).toEqual([
    ['25000.0000', '12.5000'], ['25000.0000', '12.5000'], ['1250000.0000', '1250.5000'], ['1250000.0000', '0.1250'],
  ]);
  expect(await problems('items', `${columns}\nE,E,1,PPN 12%,1.250\nF,F,1,PPN 12%,"1,250"`)).toEqual([
    '2 reorder_point: Write 1250 or 1.2500, because this can mean both',
    '3 reorder_point: Write 1250 or 1.2500, because this can mean both',
  ]);
  await database.owner.query('UPDATE tenants SET decimals = 3 WHERE id = $1', [auth.tenantId]);
  expect(await problems('items', `${columns}\nG,G,1.250,PPN 12%,`)).toEqual(['2 price: Write 1250 or 1.2500, because this can mean both']);
});

test('a repeated request imports once', async () => {
  const csv = 'code,name\nS-2,PT Baru';
  const responses = await Promise.all([
    importFile('suppliers', csv, 'same'),
    importFile('suppliers', csv, 'same'),
    importFile('suppliers', csv, 'other'),
  ]);
  expect(responses.map(({ statusCode }) => statusCode).filter((status) => status === 201).length).toBeGreaterThan(0);
  expect((await list<Supplier>('/suppliers')).filter(({ code }) => code === 'S-2')).toHaveLength(1);
});

test('the largest file is imported', async () => {
  const rows = Array.from({ length: 5000 }, (_, i) => `SKU-${i},Barang nomor ${i},1000,PPN 12%`);
  const response = await importFile('items', ['sku,name,price,tax_code', ...rows].join('\n'));
  expect(response.json()).toEqual({ rows: 5000 });
  expect((await setGoLive()).statusCode).toBe(200);
  const stock = Array.from({ length: 5000 }, (_, i) => `SKU-${i},3,100`);
  const imported = await importFile('opening_stock', ['sku,quantity,unit_cost', ...stock].join('\n'));
  expect(imported.json()).toEqual({ rows: 5000 });
});

test('nothing of another company is found, and only owners and managers import', async () => {
  await importFile('items', `${HEADER}\nKOPI,Kopi,1,PPN 12%,,,,,,`);
  const theirs = warehouseId;
  await newCompany();
  await setGoLive();
  expect(await problems('opening_stock', 'sku,quantity,unit_cost\nKOPI,1,1')).toHaveLength(1);
  // The same SKU is free here.
  expect((await importFile('items', `${HEADER}\nKOPI,Kopi,1,PPN 12%,,,,,,`)).statusCode).toBe(201);
  warehouseId = theirs;
  expect(await refusal('opening_stock', 'sku,quantity,unit_cost\nKOPI,1,1')).toContain('invalid_reference');
  const owner = auth;
  for (const [role, status] of [['manager', 201], ['accountant', 403], ['cashier', 403]] as const) {
    auth = { ...owner, role };
    expect((await importFile('suppliers', `code,name\n${role},X`)).statusCode).toBe(status);
  }
});
