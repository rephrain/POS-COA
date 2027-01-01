import type { Transaction } from '@pos/db';
import type { AccountRole, ReportTable } from '@pos/shared';
import { sql, type SQL } from 'drizzle-orm';
import { AppError } from '../../errors.ts';
import type { Page } from './ledger.ts';
import { ROLES } from './statements.ts';
import { add, columns, eventName, heading, line, table, total, type LongReport, type Row } from './table.ts';

/**
 * Every posted document on its own date, and again with the sign -1 on the date it was reversed.
 * Adding these up to any day gives what the ledger had on that day.
 */
const effects = (name: 'sales' | 'sales_returns' | 'customer_receipts' | 'money_entries'
  | 'supplier_bills' | 'supplier_payments' | 'purchase_returns') => sql`(
  SELECT d.id, d.doc_date AS date, 1 AS sign FROM ${sql.identifier(name)} d
  WHERE d.status <> 'draft' AND d.reverses_id IS NULL
  UNION ALL
  SELECT r.reverses_id, r.doc_date, -1 FROM ${sql.identifier(name)} r WHERE r.reverses_id IS NOT NULL
)`;

/** What the ledger has for these roles, positive for debit. */
async function inLedger(tx: Transaction, roles: AccountRole[], where: SQL): Promise<string> {
  const { rows } = await tx.execute<{ amount: string }>(sql`
    WITH RECURSIVE ${ROLES}
    SELECT coalesce(sum(l.debit - l.credit), 0)::numeric(19,4)::text AS amount
    FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id JOIN roles ON roles.id = l.account_id
    WHERE roles.role IN (${sql.join(roles.map((role) => sql`${role}`), sql`, `)}) AND ${where}`);
  return rows[0]?.amount ?? '0';
}
/** Entries of these events, and their reversals. */
const eventIs = (...types: string[]) =>
  sql`regexp_replace(e.source_type, '_reversal$', '') IN (${sql.join(types.map((type) => sql`${type}`), sql`, `)})`;
const within = (from: string, to: string) => sql`e.entry_date BETWEEN ${from} AND ${to}`;
const opposite = (amount: string) => (/[1-9]/.test(amount) ? (amount.startsWith('-') ? amount.slice(1) : `-${amount}`) : amount);

// --- Cash flow

const ACTIVITIES: [title: string, total: string, lines: [name: string, events: string[]][]][] = [
  ['Business', 'Cash from the business', [
    ['Received from customers', ['sale', 'sales_return', 'customer_receipt', 'settlement']],
    ['Paid to suppliers', ['supplier_payment', 'direct_purchase', 'supplier_refund']],
    ['Expenses', ['expense']],
    ['Tax', ['tax_payment']],
    ['Cash over and short', ['shift_difference']],
  ]],
  ['Owner', 'Cash from the owner', [
    ['Put in by the owner', ['capital']],
    ['Taken out by the owner', ['drawings']],
  ]],
];

/**
 * The direct method, from the lines of cash and bank accounts. Money between those accounts is no
 * flow. A manual journal is split over the accounts it was for.
 */
export async function cashFlow(tx: Transaction, from: string, to: string): Promise<ReportTable> {
  const { rows } = await tx.execute<{ kind: 'opening' | 'event' | 'account'; name: string; amount: string }>(sql`
    WITH RECURSIVE ${ROLES}, lines AS MATERIALIZED (
      SELECT e.id AS entry_id, e.entry_date, regexp_replace(e.source_type, '_reversal$', '') AS event,
        l.account_id, l.debit - l.credit AS amount, coalesce(roles.role IN ('CASH', 'BANK'), false) AS is_cash
      FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id LEFT JOIN roles ON roles.id = l.account_id
      WHERE e.entry_date <= ${to}
    )
    SELECT 'opening' AS kind, '' AS name, coalesce(sum(amount), 0)::text AS amount
    FROM lines WHERE is_cash AND entry_date < ${from}
    UNION ALL
    SELECT 'event', event, sum(amount)::text FROM lines
    WHERE is_cash AND entry_date >= ${from} AND event <> 'manual_journal' GROUP BY event
    UNION ALL
    SELECT 'account', a.code || ' ' || a.name, (-sum(l.amount))::text FROM lines l JOIN accounts a ON a.id = l.account_id
    WHERE NOT l.is_cash AND l.entry_date >= ${from} AND l.event = 'manual_journal'
      AND EXISTS (SELECT FROM lines c WHERE c.entry_id = l.entry_id AND c.is_cash)
    GROUP BY a.id, a.code, a.name
    ORDER BY kind, name`);
  const opening = rows.find(({ kind }) => kind === 'opening')?.amount ?? '0';
  const events = new Map(rows.filter(({ kind }) => kind === 'event').map(({ name, amount }) => [name, amount]));
  const isSet = ([, amount]: readonly [string, string]) => /[1-9]/.test(amount);
  const group = (title: string, name: string, lines: (readonly [string, string])[]): Row[] => [
    heading(title, null),
    ...lines.filter(isSet).map(([label, amount]) => line(label, amount)),
    total(name, add(lines.map(([, amount]) => amount))),
  ];
  const known = ACTIVITIES.map(([title, name, lines]) =>
    group(title, name, lines.map(([label, types]) => {
      const amount = add(types.map((type) => events.get(type) ?? '0'));
      for (const type of types) events.delete(type);
      return [label, amount] as const;
    })),
  );
  // Also anything new that no line above names, so nothing is ever left out.
  const other = group('Other', 'Other cash', [
    ...[...events].map(([type, amount]) => [eventName(type), amount] as const),
    ...rows.filter(({ kind }) => kind === 'account').map(({ name, amount }) => [name, amount] as const),
  ]);
  const change = add(rows.filter(({ kind }) => kind !== 'opening').map(({ amount }) => amount));
  return table({ Cash: 'text', Amount: 'number' }, [
    line('Cash and bank at the start', add([opening])),
    ...known.flat(),
    ...other,
    total('Change', change),
    total('Cash and bank at the end', add([opening, change])),
  ]);
}

// --- Aging

const BUCKETS = ['notDue', 'd30', 'd60', 'd90', 'over'] as const;
type Buckets = Record<(typeof BUCKETS)[number], string>;
interface Aged extends Buckets, Record<string, unknown> { name: string; code: string; credit: string }
/** Amounts by days past due. What has no due date is credit. */
const aged = (to: string, dueDate: SQL) => {
  const days = sql`(${to}::date - ${dueDate})`;
  const part = (where: SQL) => sql`coalesce(sum(o.amount) FILTER (WHERE ${where}), 0)::text`;
  return sql`${part(sql`${days} <= 0`)} AS "notDue", ${part(sql`${days} BETWEEN 1 AND 30`)} AS d30,
    ${part(sql`${days} BETWEEN 31 AND 60`)} AS d60, ${part(sql`${days} BETWEEN 61 AND 90`)} AS d90,
    ${part(sql`${days} > 90`)} AS over, ${part(sql`${dueDate} IS NULL`)} AS credit`;
};
function agingTable(who: string, rows: Aged[], ledger: string, account: string, hasCredit: boolean): ReportTable {
  const amounts = (row: Aged) => {
    const parts = [...BUCKETS.map((bucket) => row[bucket]), ...(hasCredit ? [row.credit] : [])].map((amount) => add([amount]));
    return [...parts, add(parts)];
  };
  const all = rows.map(amounts);
  const names = ['Not due', '1–30 days late', '31–60 days', '61–90 days', 'Over 90 days', ...(hasCredit ? ['Unused credit'] : []), 'Total'];
  const sums = names.map((_, index) => add(all.map((cells) => cells[index] ?? '0')));
  return table(
    { Code: 'text', [who]: 'text', ...Object.fromEntries(names.map((name) => [name, 'number' as const])) },
    [...rows.map(({ code, name }, index) => line(code, name, ...(all[index] ?? []))), total(null, 'Total', ...sums)],
    { checks: [{ name: account, report: sums.at(-1) ?? '0', ledger }] },
  );
}

/** What customers owed at the end of a day, by how late it was. */
export async function receivablesAging(tx: Transaction, to: string): Promise<ReportTable> {
  const { rows } = await tx.execute<Aged>(sql`
    WITH changes (sale_id, date, amount) AS (
      SELECT x.id, x.date, x.sign * (s.total
        - coalesce((SELECT sum(p.amount) FROM sale_payments p WHERE p.parent_id = s.id), 0))
      FROM ${effects('sales')} x JOIN sales s ON s.id = x.id WHERE s.customer_id IS NOT NULL
      UNION ALL
      SELECT a.sale_id, x.date, -x.sign * a.amount
      FROM ${effects('customer_receipts')} x JOIN receipt_allocations a ON a.parent_id = x.id
      UNION ALL
      SELECT b.sale_id, x.date, -x.sign * b.applied_amount
      FROM ${effects('sales_returns')} x JOIN sales_returns b ON b.id = x.id
      UNION ALL
      SELECT m.sale_id, x.date, -x.sign * m.amount
      FROM ${effects('money_entries')} x JOIN money_entries m ON m.id = x.id WHERE m.sale_id IS NOT NULL
    ), o AS (
      SELECT sale_id, sum(amount) AS amount FROM changes WHERE date <= ${to}
      GROUP BY sale_id HAVING sum(amount) <> 0
    )
    SELECT c.code, c.name, ${aged(to, sql`s.due_date`)}
    FROM o JOIN sales s ON s.id = o.sale_id JOIN customers c ON c.id = s.customer_id
    GROUP BY c.id, c.code, c.name ORDER BY c.name, c.code`);
  const ledger = await inLedger(tx, ['AR'], sql`e.entry_date <= ${to}`);
  return agingTable('Customer', rows, ledger, 'Accounts Receivable', false);
}

/** What suppliers were owed at the end of a day. Credit that no bill used yet lowers it. */
export async function payablesAging(tx: Transaction, to: string): Promise<ReportTable> {
  const { rows } = await tx.execute<Aged>(sql`
    WITH changes (supplier_id, bill_id, date, amount) AS (
      SELECT b.supplier_id, b.id, x.date, x.sign * b.total
      FROM ${effects('supplier_bills')} x JOIN supplier_bills b ON b.id = x.id WHERE b.method_id IS NULL
      UNION ALL
      SELECT p.supplier_id, NULL, x.date, -x.sign * p.amount
      FROM ${effects('supplier_payments')} x JOIN supplier_payments p ON p.id = x.id
      UNION ALL
      -- A payment is credit until it is used for a bill.
      SELECT p.supplier_id, used.bill_id, x.date, used.amount * x.sign
      FROM ${effects('supplier_payments')} x JOIN supplier_payments p ON p.id = x.id
      JOIN payment_allocations a ON a.parent_id = x.id
      CROSS JOIN LATERAL (VALUES (a.bill_id, -a.amount), (NULL::uuid, a.amount)) used (bill_id, amount)
      UNION ALL
      SELECT r.supplier_id, used.bill_id, x.date, used.amount * x.sign
      FROM ${effects('purchase_returns')} x JOIN purchase_returns r ON r.id = x.id
      CROSS JOIN LATERAL (VALUES (r.bill_id, -r.applied_amount), (NULL::uuid, r.applied_amount - r.total)) used (bill_id, amount)
      WHERE r.bill_id IS NOT NULL
      UNION ALL
      SELECT m.supplier_id, NULL, x.date, x.sign * m.amount
      FROM ${effects('money_entries')} x JOIN money_entries m ON m.id = x.id WHERE m.supplier_id IS NOT NULL
    ), o AS (
      SELECT supplier_id, bill_id, sum(amount) AS amount FROM changes WHERE date <= ${to}
      GROUP BY supplier_id, bill_id HAVING sum(amount) <> 0
    )
    SELECT s.code, s.name, ${aged(to, sql`b.due_date`)}
    FROM o JOIN suppliers s ON s.id = o.supplier_id LEFT JOIN supplier_bills b ON b.id = o.bill_id
    GROUP BY s.id, s.code, s.name ORDER BY s.name, s.code`);
  const ledger = opposite(await inLedger(tx, ['AP'], sql`e.entry_date <= ${to}`));
  return agingTable('Supplier', rows, ledger, 'Accounts Payable', true);
}

// --- Stock

// Movements have the date of their journal entry: a document that moves stock is dated on that day.

export async function stockValuation(tx: Transaction, to: string): Promise<ReportTable> {
  const { rows } = await tx.execute<{ id: string; sku: string; name: string; unit: string | null; qty: string; cost: string | null; value: string }>(sql`
    SELECT i.id, i.sku, i.name, u.name AS unit, sum(m.qty)::text AS qty,
      round(sum(m.value) / nullif(sum(m.qty), 0), 4)::text AS cost, sum(m.value)::text AS value
    FROM stock_movements m JOIN items i ON i.id = m.item_id LEFT JOIN units u ON u.id = i.unit_id
    WHERE m.movement_date <= ${to}
    GROUP BY i.id, i.sku, i.name, u.name HAVING sum(m.qty) <> 0 OR sum(m.value) <> 0
    ORDER BY i.name, i.sku`);
  const value = add(rows.map((row) => row.value));
  return table(
    { SKU: 'text', Item: 'text', Unit: 'text', Quantity: 'number', 'Average cost': 'number', Value: 'number' },
    [
      ...rows.map(({ id, sku, name, unit, qty, cost, value: worth }) => ({ ...line(sku, name, unit, qty, cost, worth), itemId: id })),
      total(null, 'Total', null, null, null, value),
    ],
    { checks: [{ name: 'Inventory', report: value, ledger: await inLedger(tx, ['INVENTORY'], sql`e.entry_date <= ${to}`) }] },
  );
}

/** Every movement of one item in all warehouses. */
const STOCK_CARD_COLUMNS = {
  Date: 'date', Event: 'text', Warehouse: 'text', Quantity: 'number', Value: 'number',
  'Quantity after': 'number', 'Value after': 'number',
} as const;
type Move = Record<'date' | 'event' | 'warehouse' | 'qty' | 'value' | 'balance' | 'worth', string>;
const moveLine = ({ date, event, warehouse, qty, value, balance, worth }: Move) =>
  line(date, eventName(event), warehouse, qty, value, balance, worth);
/** Every movement of an item up to a day, with what was there after it. */
const movesOf = (itemId: string, to: string) => sql`
  SELECT m.id, m.movement_date AS date, m.source_type, w.name AS warehouse, m.qty, m.value,
    sum(m.qty) OVER (ORDER BY m.movement_date, m.id) AS balance, sum(m.value) OVER (ORDER BY m.movement_date, m.id) AS worth
  FROM stock_movements m JOIN warehouses w ON w.id = m.warehouse_id
  WHERE m.item_id = ${itemId} AND m.movement_date <= ${to}`;

export async function stockCard(
  tx: Transaction,
  { itemId, from, to, cursor, limit }: Page & { itemId: string },
): Promise<ReportTable> {
  const { rows: found } = await tx.execute<{ subject: string }>(
    sql`SELECT sku || ' ' || name AS subject FROM items WHERE id = ${itemId}`,
  );
  if (!found[0]) throw new AppError('not_found', 'Item not found');
  const { rows } = await tx.execute<Move & { id: string | null }>(sql`
    WITH moves AS MATERIALIZED (${movesOf(itemId, to)})
    SELECT NULL::uuid AS id, NULL::text AS date, NULL AS event, NULL AS warehouse, NULL AS qty, NULL AS value,
      coalesce(sum(qty) FILTER (WHERE date < ${from}), 0)::text AS balance,
      coalesce(sum(value) FILTER (WHERE date < ${from}), 0)::text AS worth FROM moves
    UNION ALL
    (SELECT id, date::text, source_type, warehouse, qty::text, value::text, balance::text, worth::text FROM moves
      WHERE date >= ${from}
        ${cursor ? sql`AND (date, id) > (SELECT c.date, c.id FROM moves c WHERE c.id = ${cursor})` : sql``}
      ORDER BY date, id LIMIT ${limit + 1})
    ORDER BY date NULLS FIRST, id`);
  const [opening, ...moves] = rows;
  const page = moves.slice(0, limit);
  return table(
    STOCK_CARD_COLUMNS,
    [
      ...(cursor ? [] : [line(from, 'Stock at the start', null, null, null, add([opening?.balance ?? '0']), add([opening?.worth ?? '0']))]),
      ...page.map(moveLine),
    ],
    { subject: found[0].subject, nextCursor: moves.length > limit ? (page.at(-1)?.id ?? null) : null },
  );
}
/** The whole stock card for a download. Needs a transaction that sees one moment. */
export async function wholeStockCard(tx: Transaction, query: Omit<Page, 'limit'> & { itemId: string }): Promise<LongReport> {
  const { rows } = await stockCard(tx, { ...query, cursor: undefined, limit: 1 });
  return {
    columns: columns(STOCK_CARD_COLUMNS),
    first: rows.slice(0, 1),
    query: sql`
      SELECT date::text, source_type AS event, warehouse, qty::text, value::text, balance::text, worth::text
      FROM (${movesOf(query.itemId, query.to)}) moves WHERE date >= ${query.from} ORDER BY moves.date, id`,
    toRow: (row) => moveLine(row as unknown as Move),
    last: [],
  };
}

// --- Summaries

/** Sales less returns, by item. Voided sales are taken off on the day they were voided. */
export async function salesSummary(tx: Transaction, from: string, to: string): Promise<ReportTable> {
  const { rows } = await tx.execute<{ sku: string; name: string; sold: string; returned: string; net: string; cost: string }>(sql`
    WITH changes (item_id, date, sold, returned, net, cost) AS (
      SELECT l.item_id, x.date, x.sign * l.qty, 0, x.sign * l.net_amount, x.sign * -coalesce(m.value, 0)
      FROM ${effects('sales')} x JOIN sale_lines l ON l.parent_id = x.id
      LEFT JOIN stock_movements m ON m.source_type = 'sale' AND m.source_line_id = l.id
      UNION ALL
      SELECT s.item_id, x.date, 0, x.sign * l.qty, -x.sign * l.net_amount, -x.sign * coalesce(l.cost, 0)
      FROM ${effects('sales_returns')} x JOIN sales_return_lines l ON l.parent_id = x.id
      JOIN sale_lines s ON s.id = l.sale_line_id
    )
    SELECT i.sku, i.name, sum(sold)::text AS sold, sum(returned)::text AS returned, sum(net)::text AS net, sum(cost)::text AS cost
    FROM changes JOIN items i ON i.id = item_id WHERE date BETWEEN ${from} AND ${to}
    GROUP BY i.id, i.sku, i.name HAVING sum(sold) <> 0 OR sum(returned) <> 0 OR sum(net) <> 0 OR sum(cost) <> 0
    ORDER BY sum(net) DESC, i.name`);
  const [net, cost] = [add(rows.map((row) => row.net)), add(rows.map((row) => row.cost))];
  const bySales = sql`${within(from, to)} AND ${eventIs('sale', 'sales_return')}`;
  return table(
    {
      SKU: 'text', Item: 'text', Sold: 'number', Returned: 'number', 'Net sales': 'number', Cost: 'number', 'Gross profit': 'number',
    },
    [
      ...rows.map((row) => line(row.sku, row.name, row.sold, row.returned, row.net, row.cost, add([row.net, opposite(row.cost)]))),
      total(null, 'Total', null, null, net, cost, add([net, opposite(cost)])),
    ],
    {
      checks: [
        { name: 'Net sales', report: net, ledger: opposite(await inLedger(tx, ['SALES', 'SALES_RETURN', 'SALES_DISCOUNT'], bySales)) },
        { name: 'Cost of Goods Sold', report: cost, ledger: await inLedger(tx, ['COGS'], bySales) },
      ],
    },
  );
}

/** Bills and direct purchases less what went back, by supplier. */
export async function purchaseSummary(tx: Transaction, from: string, to: string): Promise<ReportTable> {
  const { rows } = await tx.execute<{ code: string; name: string; billed: string; returned: string; tax: string }>(sql`
    WITH changes (supplier_id, date, billed, returned, tax) AS (
      SELECT b.supplier_id, x.date, x.sign * l.net_amount, 0, x.sign * l.tax_amount
      FROM ${effects('supplier_bills')} x JOIN supplier_bills b ON b.id = x.id JOIN bill_lines l ON l.parent_id = x.id
      UNION ALL
      -- Goods that were not billed yet were no purchase, so sending them back is no return here.
      SELECT r.supplier_id, x.date, 0, x.sign * l.net_amount, -x.sign * l.tax_amount
      FROM ${effects('purchase_returns')} x JOIN purchase_returns r ON r.id = x.id
      JOIN purchase_return_lines l ON l.parent_id = x.id WHERE r.bill_id IS NOT NULL
    )
    SELECT s.code, s.name, sum(billed)::text AS billed, sum(returned)::text AS returned, sum(tax)::text AS tax
    FROM changes JOIN suppliers s ON s.id = supplier_id WHERE date BETWEEN ${from} AND ${to}
    GROUP BY s.id, s.code, s.name HAVING sum(billed) <> 0 OR sum(returned) <> 0 OR sum(tax) <> 0
    ORDER BY sum(billed) - sum(returned) DESC, s.name`);
  const amounts = rows.map(({ billed, returned, tax }) => [billed, returned, tax, add([billed, opposite(returned), tax])]);
  const sums = [0, 1, 2, 3].map((index) => add(amounts.map((cells) => cells[index] ?? '0')));
  const onAccount = await inLedger(tx, ['AP'], sql`${within(from, to)} AND ${eventIs('supplier_bill', 'purchase_return')}`);
  const paidAtOnce = await inLedger(tx, ['CASH', 'BANK'], sql`${within(from, to)} AND ${eventIs('direct_purchase')}`);
  return table(
    { Code: 'text', Supplier: 'text', Billed: 'number', Returned: 'number', Tax: 'number', Total: 'number' },
    [...rows.map(({ code, name }, index) => line(code, name, ...(amounts[index] ?? []))), total(null, 'Total', ...sums)],
    { checks: [{ name: 'Accounts Payable, Cash and Bank for purchases', report: sums[3] ?? '0', ledger: opposite(add([onAccount, paidAtOnce])) }] },
  );
}

/** Tax on sales, and the tax on purchases that can be credited, by tax code. */
export async function taxSummary(tx: Transaction, from: string, to: string): Promise<ReportTable> {
  const { rows } = await tx.execute<{ side: 'output' | 'input'; name: string; rate: string; net: string; tax: string }>(sql`
    WITH changes (side, tax_code_id, rate, date, net, tax) AS (
      SELECT 'output', l.tax_code_id, l.tax_rate, x.date, x.sign * l.net_amount, x.sign * l.tax_amount
      FROM ${effects('sales')} x JOIN sale_lines l ON l.parent_id = x.id
      UNION ALL
      SELECT 'output', s.tax_code_id, s.tax_rate, x.date, -x.sign * l.net_amount, -x.sign * l.tax_amount
      FROM ${effects('sales_returns')} x JOIN sales_return_lines l ON l.parent_id = x.id
      JOIN sale_lines s ON s.id = l.sale_line_id
      UNION ALL
      SELECT 'input', l.tax_code_id, l.tax_rate, x.date, x.sign * l.net_amount, x.sign * l.tax_amount
      FROM ${effects('supplier_bills')} x JOIN supplier_bills b ON b.id = x.id JOIN bill_lines l ON l.parent_id = x.id
      WHERE b.tax_creditable
      UNION ALL
      SELECT 'input', bl.tax_code_id, bl.tax_rate, x.date, -x.sign * l.net_amount, -x.sign * l.tax_amount
      FROM ${effects('purchase_returns')} x JOIN purchase_returns r ON r.id = x.id
      JOIN supplier_bills b ON b.id = r.bill_id JOIN purchase_return_lines l ON l.parent_id = x.id
      JOIN bill_lines bl ON bl.parent_id = b.id AND bl.receipt_line_id = l.receipt_line_id
      WHERE b.tax_creditable
    )
    SELECT side, c.name, changes.rate::text, sum(net)::text AS net, sum(tax)::text AS tax
    FROM changes JOIN tax_codes c ON c.id = tax_code_id WHERE date BETWEEN ${from} AND ${to}
    GROUP BY side, c.id, c.name, changes.rate HAVING sum(net) <> 0 OR sum(tax) <> 0
    ORDER BY c.name, changes.rate`);
  const side = (which: 'output' | 'input') => rows.filter((row) => row.side === which);
  const taxOf = (which: 'output' | 'input') => add(side(which).map(({ tax }) => tax));
  const section = (which: 'output' | 'input', title: string, name: string): Row[] => [
    heading(title, null, null, null),
    ...side(which).map((row) => line(row.name, row.rate, row.net, row.tax)),
    total(name, null, add(side(which).map(({ net }) => net)), taxOf(which)),
  ];
  const [output, input] = [taxOf('output'), taxOf('input')];
  const ofDocuments = sql`${within(from, to)} AND ${eventIs('sale', 'sales_return', 'supplier_bill', 'direct_purchase', 'purchase_return')}`;
  return table(
    { Tax: 'text', 'Rate %': 'number', 'Before tax': 'number', 'Tax amount': 'number' },
    [
      ...section('output', 'Sales', 'Output tax'),
      ...section('input', 'Purchases with tax that can be credited', 'Input tax'),
      total('Output tax less input tax', null, null, add([output, opposite(input)])),
    ],
    {
      checks: [
        { name: 'Output Tax', report: output, ledger: opposite(await inLedger(tx, ['TAX_OUT'], ofDocuments)) },
        { name: 'Input Tax', report: input, ledger: await inLedger(tx, ['TAX_IN'], ofDocuments) },
      ],
    },
  );
}

// --- Journal

/** Every line that was posted, by date. */
const JOURNAL_COLUMNS = {
  Date: 'date', Event: 'text', Number: 'text', Memo: 'text', Code: 'text', Account: 'text', Debit: 'number', Credit: 'number',
} as const;
type Posted = Record<'date' | 'event' | 'code' | 'name' | 'debit' | 'credit', string> & Record<'number' | 'memo', string | null>;
const postedLine = (row: Posted) =>
  line(row.date, eventName(row.event), row.number, row.memo, row.code, row.name, row.debit, row.credit);
const postedLines = (from: string, to: string, more = sql``) => sql`
  SELECT l.id, e.entry_date::text AS date, e.source_type AS event, e.number, e.memo, a.code, a.name,
    l.debit::text, l.credit::text
  FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id JOIN accounts a ON a.id = l.account_id
  WHERE ${within(from, to)} ${more}
  ORDER BY e.entry_date, e.id, l.line_no`;

export async function journal(tx: Transaction, { from, to, cursor, limit }: Page): Promise<ReportTable> {
  const after = cursor
    ? sql`AND (e.entry_date, e.id, l.line_no) > (SELECT ce.entry_date, ce.id, c.line_no
        FROM journal_lines c JOIN journal_entries ce ON ce.id = c.entry_id WHERE c.id = ${cursor})`
    : undefined;
  const { rows } = await tx.execute<Posted & { id: string }>(sql`${postedLines(from, to, after)} LIMIT ${limit + 1}`);
  const page = rows.slice(0, limit);
  return table(JOURNAL_COLUMNS, page.map(postedLine), {
    nextCursor: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
  });
}
/** The whole journal for a download. */
export const wholeJournal = (_tx: Transaction, { from, to }: Omit<Page, 'limit'>): Promise<LongReport> =>
  Promise.resolve({
    columns: columns(JOURNAL_COLUMNS),
    first: [],
    query: postedLines(from, to),
    toRow: (row) => postedLine(row as unknown as Posted),
    last: [],
  });
