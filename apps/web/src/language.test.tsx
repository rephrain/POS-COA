import { readFileSync, readdirSync } from 'node:fs';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import ts from 'typescript';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { INDONESIAN } from './indonesian.ts';

beforeEach(() => {
  vi.resetModules();
  localStorage.removeItem('language');
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.setItem('language', 'en');
});
/** The modules as they load on a device where this language was chosen, or none. */
const indonesian = () => import('./language.ts');
const english = () => {
  localStorage.setItem('language', 'en');
  return import('./language.ts');
};

// --- Every text has a translation

const ROOT = `${import.meta.dirname}/../../..`;
const SOURCES = { web: `${ROOT}/apps/web/src`, api: `${ROOT}/apps/api/src`, shared: `${ROOT}/packages/shared/src` };
type Visit = (node: ts.Node, file: string) => void;
/** Shows every part of the source to `visit`, without the tests. */
function read(folder: keyof typeof SOURCES, visit: Visit): void {
  for (const file of readdirSync(SOURCES[folder], { recursive: true, encoding: 'utf8' })) {
    if (!/(?<!\.test|\.setup)\.tsx?$/.test(file) || file.endsWith('indonesian.ts')) continue;
    const source = ts.createSourceFile(file, readFileSync(`${SOURCES[folder]}/${file}`, 'utf8'), ts.ScriptTarget.Latest, true);
    const walk = (node: ts.Node) => {
      visit(node, file);
      ts.forEachChild(node, walk);
    };
    walk(source);
  }
}
/** The text of a string or template, with each value as {0}, {1} and so on. */
function textOf(node: ts.Node): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (!ts.isTemplateExpression(node)) return null;
  return node.templateSpans.reduce((text, span, index) => `${text}{${index}}${span.literal.text}`, node.head.text);
}
const places = (text: string) => (text.match(/\{\d/g) ?? []).sort();

/** Not shown, or the same in both languages. */
const NO_TEXT = ['Bahasa Indonesia', 'Missing #root'];

test('every text on the screens has an Indonesian translation', () => {
  const used = new Set<string>();
  const unmarked: string[] = [];
  read('web', (node, file) => {
    if (ts.isTaggedTemplateExpression(node) && /^(t|rich)$/.test(node.tag.getText())) used.add(textOf(node.template) ?? '');
    if (ts.isJsxText(node) && /[a-z]{2}/i.test(node.text)) unmarked.push(`${file}: ${node.text.trim()}`);
    // Words that are joined to others, such as ", reversed" or `${from} to ${to}`.
    const joined = ts.isTemplateExpression(node) && !ts.isTaggedTemplateExpression(node.parent)
      ? / [a-z]{2,} /.test(textOf(node) ?? '')
      : ts.isStringLiteral(node) && !ts.isImportDeclaration(node.parent) && /^([ ,(]+[a-z]{2}|[A-Z][a-z]+ |(Dea|A)ctivate)/.test(node.text);
    if (joined && !NO_TEXT.includes(textOf(node) ?? '')) unmarked.push(`${file}: ${textOf(node) ?? ''}`);
    const label = ts.isJsxAttribute(node) && /^(aria-label|title|placeholder|label|alt)$/.test(node.name.getText());
    if (label && node.initializer && ts.isStringLiteral(node.initializer) && /[a-z]{2}/i.test(node.initializer.text)) unmarked.push(`${file}: ${node.initializer.text}`);
  });
  expect(used.size).toBeGreaterThan(700);
  expect(unmarked).toEqual([]);
  expect([...used].filter((text) => !(text in INDONESIAN))).toEqual([]);
  expect(Object.keys(INDONESIAN).filter((text) => !used.has(text))).toEqual([]);
  expect(Object.entries(INDONESIAN).filter(([text, said]) => places(text).join() !== places(said).join())).toEqual([]);
});

/**
 * Texts for the people who run the app, and the emails and first names of a company, which have both
 * languages at their place.
 */
const NOT_SHOWN = /^(main|worker|platform-admin|mail-texts|jobs\/(start|monitoring))\.ts$|template\.ts$|tenancy\/monitoring\.ts$/;
/** Put together from parts, so these are tried below as they are in the end. */
const COMPOSED = [
  '{0}: {1} {2}, but {3} {4}.', 'Trial balance', 'Journal entries',
  'Nothing was imported, because {0} errors', '{0} rows have',
];

test('every message of the server has an Indonesian translation', async () => {
  const { serverText } = await indonesian();
  const samples = ['5', '2027-01-01', 'customer', 'cash', 'Kopi', 'Opening new months', 'on BILL-1', 'suspended', 'has no reorder quantity'];
  /** Some values fit what the translation expects. */
  const isTranslated = (text: string): boolean => {
    if (!text.includes('{')) return serverText(text) !== text;
    const place = /\{\d\}/.exec(text)?.[0] ?? '';
    return samples.some((sample) => isTranslated(text.replace(place, sample)));
  };
  const missing = new Set<string>();
  let count = 0;
  const check: Visit = (node, file) => {
    const text = textOf(node);
    if (text === null || NOT_SHOWN.test(file) || COMPOSED.includes(text)) return;
    if (!/^(\{0\}|[A-Z])[^]*[a-z]{2} [^]*[a-z(]/.test(text) || /^(SELECT|INSERT|WITH|SET) |\{API_PREFIX\}/.test(text)) return;
    for (let parent = node.parent; !ts.isSourceFile(parent); parent = parent.parent) {
      // Errors that only a mistake in the app can cause, which people see as "Something went wrong".
      if (ts.isNewExpression(parent) && parent.expression.getText() === 'Error') return;
      if (ts.isTaggedTemplateExpression(parent) || ts.isImportDeclaration(parent)) return;
      if (ts.isCallExpression(parent) && /\blog\b.*\.(error|info|warn)$/.test(parent.expression.getText())) return;
    }
    count += 1;
    if (!isTranslated(text)) missing.add(`${file}: ${text}`);
  };
  read('api', check);
  read('shared', check);
  expect([...missing]).toEqual([]);
  expect(count).toBeGreaterThan(250);
});

test('values in the messages of the server are shown in Indonesian too', async () => {
  const { noteText, serverText, term } = await indonesian();
  const said: [string, string][] = [
    ['Not enough stock of Kopi Susu (1.5 L): 1250.5 left', 'Stok Kopi Susu (1.5 L) tidak cukup: sisa 1.250,5'],
    ['2027-01-31 is not in an open accounting period', '31 Jan 2027 tidak berada di periode yang terbuka'],
    ['This supplier bill is already posted', 'Tagihan pemasok ini sudah diposting'],
    ['Gula is low, with 3 left or on order, but it has an inactive supplier. Change the item, or order it yourself.',
      'Gula menipis, tersisa atau sedang dipesan 3, tetapi pemasoknya nonaktif. Ubah barangnya, atau pesan sendiri.'],
    ['Trial balance: debits are 1000, but credits are 900.', 'Neraca saldo: debit 1.000, tetapi kredit 900.'],
    ['Journal entries: entries that do not balance: 2, but there should be 0.', 'Jurnal: ada 2 entri yang tidak seimbang, seharusnya 0.'],
    ['Accounts Receivable: the ledger has 5, but the documents add up to -4.', 'Piutang Usaha: di buku besar 5, tetapi jumlah dokumennya -4.'],
    ['The check of the books did not finish. Nothing was changed, and it is tried again every hour. If this stays, tell the people who run the app.',
      'Pemeriksaan pembukuan tidak selesai. Tidak ada yang berubah, dan dicoba lagi setiap jam. Jika tetap muncul, beri tahu pengelola aplikasi.'],
    ['Nothing was imported, because 3 rows have errors', 'Tidak ada yang diimpor, karena ada kesalahan di 3 baris'],
    ['Nothing was imported, because one row has errors', 'Tidak ada yang diimpor, karena ada kesalahan di satu baris'],
    ['Goods receipt reversal', 'Pembalikan penerimaan barang'],
    ['kopi is not kept in stock', 'kopi tidak disimpan sebagai stok'],
    // What people wrote stays as it is.
    ['INV_1 dari Budi', 'INV_1 dari Budi'],
  ];
  for (const [text, translation] of said) expect(serverText(text)).toBe(translation);
  expect(['RET-1: Reversal of RET-0', 'Void of INV-1', 'Imported', 'Cash', 'Sale', null].map(noteText))
    .toEqual(['RET-1: Pembalikan RET-0', 'Pembatalan INV-1', 'Diimpor', 'Cash', 'Sale', '']);
  expect(term('purchase_return_reversal')).toBe('pembalikan retur pembelian');

  vi.resetModules();
  const other = await english();
  for (const [text] of said) expect(other.serverText(text)).toBe(text);
  expect(other.term('purchase_return_reversal')).toBe('purchase return reversal');
});

test('the Indonesian guides name every button that the English ones name, as the app does', () => {
  const buttons = new Map(Object.entries(INDONESIAN).map(([text, said]) => [text.replace(/#\w+$/, ''), said]));
  for (const guide of ['user-guide', 'pilot']) {
    const inBold = (file: string) =>
      new Set([...readFileSync(`${ROOT}/docs/${file}`, 'utf8').matchAll(/\*\*([^*]+?)[.:]?\*\*/g)].map(([, name = '']) => name));
    const names = [...inBold(`${guide}.md`)].filter((name) => buttons.has(name));
    expect(names.length).toBeGreaterThan(5);
    const indonesian = inBold(`${guide}.id.md`);
    expect(names.filter((name) => !indonesian.has(buttons.get(name) ?? ''))).toEqual([]);
  }
});

// --- Amounts

test('reads amounts as people write them in Indonesian', async () => {
  const { showAmount, showDate, showMoney, toAmount, toPrice, trimAmount } = await import('./amounts.ts');
  const typed: [string, string][] = [
    ['25000', '25000'], ['25.000', '25000'], [' 1.250.000 ', '1250000'], ['1.000', '1000'], ['12,5', '12.5'],
    ['1.000,25', '1000.25'], ['-5.000', '-5000'], ['0', '0'], ['0,125', '0.125'], ['', ''],
    ['999999999999999,9999', '999999999999999.9999'],
  ];
  for (const [text, amount] of typed) expect(toAmount(text), text).toBe(amount);
  for (const text of ['12.5', '0.500', '25,000.00', '25.00', '1.00.000', '1.0000', 'x', '1e3', '--1', '1,23456', ',5', '5,']) {
    expect(toAmount(text), text).toBe('invalid');
  }
  // The server refuses 1.125, which can also mean 1125.
  expect([toPrice('1,125'), toPrice('1.125'), toPrice('12,5'), toPrice('')]).toEqual(['1.1250', '1125', '12.5', '']);
  expect([showAmount('25000.0000'), showAmount('-1250.5000')]).toEqual(['25.000', '-1.250,5']);
  expect([showMoney('25000', 'IDR'), showMoney('25000', 'USD')]).toEqual(['Rp25.000', '25.000']);
  expect(showDate('2027-01-02')).toBe('2 Jan 2027');
  // What is shown to edit is read back as the same amount.
  for (const amount of ['1000.0000', '1.1250', '0.5000', '1234567.1234']) {
    expect(Number(toAmount(trimAmount(amount)))).toBe(Number(amount));
  }
});

test('reads amounts as people write them in English', async () => {
  localStorage.setItem('language', 'en');
  const { showMoney, toAmount, toPrice, trimAmount } = await import('./amounts.ts');
  const typed: [string, string][] = [
    ['25000', '25000'], ['25,000', '25000'], ['1,250,000.50', '1250000.5'], ['12.5', '12.5'], ['12,5', '12.5'], ['1.1250', '1.125'],
  ];
  for (const [text, amount] of typed) expect(toAmount(text), text).toBe(amount);
  // Both can mean a thousand to someone.
  for (const text of ['1.000', '25.000', '25.000,50', '1,00,000']) expect(toAmount(text), text).toBe('invalid');
  expect([toPrice('1.1250'), toPrice(trimAmount('1.1250')), showMoney('25000', 'IDR')]).toEqual(['1.1250', '1.1250', '25,000']);
});

// --- On the screen

test('is in Indonesian until someone switches to English on this device', async () => {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({ code: 'x', message: 'Sign in to continue' }, { status: 401 }))));
  const { App } = await import('./app.tsx');
  render(<MemoryRouter initialEntries={['/sign-in']}><App /></MemoryRouter>);
  expect(await screen.findByRole('heading', { name: 'Masuk' })).toBeTruthy();
  expect(screen.getByLabelText('Kata sandi')).toBeTruthy();
  const reload = vi.fn();
  vi.stubGlobal('location', { reload });
  fireEvent.click(screen.getByRole('button', { name: 'English' }));
  expect(localStorage.getItem('language')).toBe('en');
  expect(reload).toHaveBeenCalledOnce();
});

const uuid = () => crypto.randomUUID();
test('saves the price and quantities of an item that were typed in Indonesian', async () => {
  const tenant = { id: uuid(), name: 'Toko Maju', role: 'owner' };
  const unit = { id: uuid(), name: 'pcs', active: true, version: 1 };
  const taxCode = {
    id: uuid(), name: 'No tax', rate: '0.0000', inclusive: true, baseNumerator: 1, baseDenominator: 1, active: true, version: 1,
  };
  const answers: Record<string, unknown> = {
    '/session': { status: 'ready', email: 'a@example.com', tenant, tenants: [tenant] },
    '/units': { items: [unit], nextCursor: null },
    '/tax-codes': { items: [taxCode], nextCursor: null },
  };
  let sent: unknown;
  vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => {
    if (init.method === 'POST') {
      sent = JSON.parse(init.body as string);
      const error = { code: 'duplicate', message: 'Another item has this SKU or barcode' };
      return Promise.resolve(Response.json(error, { status: 409 }));
    }
    const path = url.replace('/api/v1', '').split('?')[0] ?? '';
    return Promise.resolve(Response.json(answers[path] ?? { items: [], nextCursor: null }));
  }));
  const { App } = await import('./app.tsx');
  render(<MemoryRouter initialEntries={['/items']}><App /></MemoryRouter>);
  await screen.findByRole('heading', { name: 'Barang baru' });
  const fill = (label: string, value: string) =>
    { fireEvent.change(screen.getByLabelText(label), { target: { value } }); };
  fill('SKU', 'KOPI');
  fill('Nama', 'Kopi');
  fill('Harga', '25.000');
  fill('Pesan ulang saat sisa', '1.000');
  fill('Jumlah pesanan', '12,5');
  expect(screen.getByLabelText<HTMLInputElement>('Harga').checkValidity()).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Tambah barang' }));
  expect((await screen.findByRole('alert')).textContent).toBe('Barang lain sudah memakai SKU atau barcode ini');
  expect(sent).toMatchObject({ price: '25000', reorderPoint: '1000', reorderQty: '12.5' });
});

test('every status of a document has an Indonesian word', async () => {
  const [{ term }, { documentStatusSchema }] = await Promise.all([indonesian(), import('@pos/shared')]);
  expect(documentStatusSchema.options.map(term)).toEqual(['draf', 'diposting', 'dibalik']);
});
