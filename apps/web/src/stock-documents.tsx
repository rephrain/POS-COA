import {
  can,
  Decimal,
  listResponseSchema,
  namedSchema,
  openingStockSchema,
  stockCountSchema,
  stockSchema,
  transferSchema,
  type GoodsReceipt,
  type Named,
  type OpeningStock,
  type StockCount,
  type Transfer,
} from '@pos/shared';
import { useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { z } from 'zod';
import { Messages, text } from './accounting-setup.tsx';
import { api } from './api.ts';
import {
  AMOUNT_PATTERN,
  AMOUNT_TITLE,
  confirmReversal,
  showAmount,
  showDate,
  toAmount,
  trimAmount,
} from './entries.tsx';
import { useAction } from './form.tsx';
import { loadAll, loadFirst, useRecords } from './records.ts';
import { useSession } from './session.tsx';

const warehouseList = listResponseSchema(namedSchema);
const stockList = listResponseSchema(stockSchema);
const PAGE = 50;
const MATCHES = 10;

export interface Item {
  itemId: string;
  sku: string;
  name: string;
}
export interface Line extends Item {
  quantity: string;
  /** Per unit. Not used for counts and transfers. */
  cost: string;
}
export type Entered = Pick<Line, 'itemId' | 'quantity' | 'cost'>;
type Document = StockCount | Transfer | OpeningStock | GoodsReceipt;

/** Such as 1.1250 for 1.125, which the server refuses because it can also mean 1125. */
export function showCost(cost: string): string {
  const trimmed = trimAmount(cost);
  return /\.\d{3}$/.test(trimmed) ? `${trimmed}0` : trimmed;
}

const findStock = async (path: string) => (await loadFirst(path, stockList, MATCHES)).items;

/** Finds an item by scanning or typing. One match, or the exact SKU, is added at once. */
export function AddItem<T extends Item>(props: {
  onAdd: (item: T) => void;
  /** Loads the matches, at most ten. */
  find: (wanted: string) => Promise<T[]>;
}) {
  const { onAdd } = props;
  const { busy, error, run } = useAction();
  const [q, setQ] = useState('');
  const [found, setFound] = useState<T[] | null>(null);
  const add = (item: T) => {
    onAdd(item);
    setQ('');
    setFound(null);
  };
  const find = () => {
    const wanted = q.trim();
    if (!wanted || busy) return;
    void run(async () => {
      const items = await props.find(wanted);
      const exact = items.find(({ sku }) => sku.toLowerCase() === wanted.toLowerCase());
      const only = exact ?? (items.length === 1 ? items[0] : undefined);
      if (only) add(only);
      else setFound(items);
    });
  };
  return (
    <>
      <div className="row">
        <label>
          Add an item by SKU, barcode or name
          <input
            type="search"
            value={q}
            onChange={(event) => { setQ(event.target.value); }}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return;
              // A scanner ends with Enter, which must not save the draft.
              event.preventDefault();
              find();
            }}
          />
        </label>
        <button type="button" disabled={busy} onClick={find}>Add item</button>
      </div>
      {error && <p role="alert">{error}</p>}
      {found?.length === 0 && <p role="status">No item found.</p>}
      {found && found.length > 0 && (
        <div className="row" role="group" aria-label="Items found">
          {found.map((item) => (
            <button key={item.itemId} type="button" onClick={() => { add(item); }}>
              {item.sku} {item.name}
            </button>
          ))}
          {found.length === MATCHES && <small>Type more to narrow this down.</small>}
        </div>
      )}
    </>
  );
}

export function WarehouseSelect(props: {
  label: string;
  name: string;
  warehouses: Named[];
  selected: string | undefined;
}) {
  const { label, name, warehouses, selected } = props;
  const open = warehouses.filter(({ id, active }) => active || id === selected);
  // With one warehouse there is nothing to choose.
  const only = open.length === 1 ? open[0]?.id : undefined;
  return (
    <label>
      {label}
      <select name={name} defaultValue={selected ?? only ?? ''} required>
        <option value="">Choose a warehouse</option>
        {open.map((warehouse) => (
          <option key={warehouse.id} value={warehouse.id}>{warehouse.name}</option>
        ))}
      </select>
    </label>
  );
}

export function DocumentForm(props: {
  /** What the form starts with. */
  draft: { note: string | null; lines: Line[] } | null;
  isNew: boolean;
  /** The lines come from another document, so none can be added. */
  fixedItems?: boolean;
  quantityLabel: string;
  costLabel: string | undefined;
  busy: boolean;
  /** The other fields of the document. */
  children: ReactNode;
  onSave: (form: FormData, lines: Entered[]) => void;
  onCancel: () => void;
}) {
  const { draft, isNew, fixedItems, quantityLabel, costLabel, busy, children, onSave, onCancel } =
    props;
  const [lines, setLines] = useState<Line[]>(draft?.lines ?? []);
  const columns = [
    { field: 'quantity' as const, label: quantityLabel },
    ...(costLabel ? [{ field: 'cost' as const, label: costLabel }] : []),
  ];
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onSave(
          new FormData(event.currentTarget),
          lines.map(({ itemId, quantity, cost }) => ({
            itemId,
            quantity: toAmount(quantity),
            cost: toAmount(cost),
          })),
        );
      }}
    >
      <div className="row">
        {children}
        <label>
          Note
          <input name="note" maxLength={500} defaultValue={draft?.note ?? ''} />
        </label>
      </div>
      {!fixedItems && (
        <AddItem
          find={(wanted) => findStock(`/stock?q=${encodeURIComponent(wanted)}`)}
          onAdd={({ itemId, sku, name }) => {
            setLines((now) =>
              now.some((line) => line.itemId === itemId)
                ? now
                : [...now, { itemId, sku, name, quantity: '', cost: '' }],
            );
          }}
        />
      )}
      {lines.length > 0 && (
        <table className="lines">
          <thead>
            <tr>
              <th>Item</th>
              {columns.map(({ label }) => <th key={label}>{label}</th>)}
              <td />
            </tr>
          </thead>
          <tbody>
            {lines.map(({ itemId, sku, name, ...entered }) => (
              <tr key={itemId}>
                <td>{sku} {name}</td>
                {columns.map(({ field, label }) => (
                  <td key={field}>
                    <input
                      aria-label={`${label} of ${name}`}
                      inputMode="decimal"
                      pattern={AMOUNT_PATTERN}
                      title={AMOUNT_TITLE}
                      value={entered[field]}
                      required
                      onChange={({ target }) => {
                        setLines(lines.map((line) =>
                          line.itemId === itemId ? { ...line, [field]: target.value } : line));
                      }}
                    />
                  </td>
                ))}
                <td>
                  <button
                    type="button"
                    aria-label={`Remove ${name}`}
                    onClick={() => { setLines(lines.filter((line) => line.itemId !== itemId)); }}
                  >
                    Remove
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="row">
        <button disabled={busy || lines.length === 0}>Save draft</button>
        {!isNew && <button type="button" onClick={onCancel}>Cancel editing</button>}
      </div>
    </form>
  );
}

/** What differs between the screens. */
export interface StockDocumentKind<T extends Document> {
  title: string;
  intro: string;
  label: string;
  path: string;
  schema: z.ZodType<T>;
  list: z.ZodType<{ items: T[]; nextCursor: string | null }>;
  quantityLabel: string;
  costLabel?: string;
  none: string;
  linesOf: (document: T) => Line[];
  /** Whether its lines come from another document. */
  fixedItems?: (document: T) => boolean;
  toBody: (form: FormData, lines: Entered[]) => object;
  fields: (warehouses: Named[], draft: T | null) => ReactNode;
  describe: (document: T, warehouseName: (id: string) => string) => string;
  table: (document: T) => ReactNode;
}

export function StockDocuments<T extends Document>(props: {
  kind: StockDocumentKind<T>;
  /** What a new document starts with, such as what is still open on an order. */
  start?: T | null;
  onSaved?: () => void;
}) {
  const { kind, start = null, onSaved } = props;
  const { path, schema, list, label } = kind;
  const { tenant } = useSession();
  const canEdit = can(tenant.role, 'manage_operations');
  const [count, setCount] = useState(PAGE);
  const load = useMemo(
    () => async () => {
      const [documents, warehouses] = await Promise.all([
        loadFirst(path, list, count),
        loadAll('/warehouses', warehouseList),
      ]);
      return { ...documents, warehouses };
    },
    [path, list, count],
  );
  const { busy, error, notice, data, change } = useRecords(load);
  const [draft, setDraft] = useState<T | null>(null);
  // Changes after each save, which empties the form.
  const [saves, setSaves] = useState(0);
  const names = new Map(data?.warehouses.map(({ id, name }) => [id, name]));
  const shown = draft ?? start;
  const startOver = () => {
    setDraft(null);
    setSaves((n) => n + 1);
  };
  // The key stays the same when the same action is retried, so nothing is posted twice.
  const act = ({ id, version }: T, action: 'post' | 'reverse') => {
    change(async () => {
      const { number } = await api(`${path}/${id}/${action}`, schema, {
        method: 'POST',
        body: action === 'post' ? { version } : {},
        idempotencyKey: `${action}-${id}-${version}`,
      });
      return `Posted ${number ?? ''}`;
    }, () => { if (draft?.id === id) startOver(); });
  };

  return (
    <>
      {canEdit && <p>{kind.intro}</p>}
      {canEdit && data && (
        <>
          <h2>{draft ? 'Edit the draft' : `New ${label}`}</h2>
          <DocumentForm
            key={`${shown?.id ?? 'new'} ${shown?.version ?? 0} ${saves}`}
            draft={shown && { note: shown.note, lines: kind.linesOf(shown) }}
            isNew={!draft}
            fixedItems={(shown && kind.fixedItems?.(shown)) ?? false}
            quantityLabel={kind.quantityLabel}
            costLabel={kind.costLabel}
            busy={busy}
            onCancel={startOver}
            onSave={(form, lines) => {
              const body = { ...kind.toBody(form, lines), note: text(form, 'note') };
              change(async () => {
                await (draft
                  ? api(`${path}/${draft.id}`, schema, {
                      method: 'PATCH',
                      body: { ...body, version: draft.version },
                    })
                  : api(path, schema, { method: 'POST', body }));
                return 'Draft saved. Check it below, then post it';
              }, () => {
                startOver();
                onSaved?.();
              });
            }}
          >
            {kind.fields(data.warehouses, shown)}
          </DocumentForm>
        </>
      )}
      <Messages notice={notice} error={error} />
      {data?.items.length === 0 && <p>{kind.none}</p>}
      <ul className="records" aria-busy={!data}>
        {data?.items.map((document) => {
          const { id, number, status, docDate, note, reversesId } = document;
          const name = number ?? `draft of ${showDate(docDate)}`;
          return (
            <li key={id}>
              <span className="grow">
                <strong>{number ?? 'Draft'}</strong>{' '}
                {[kind.describe(document, (warehouse) => names.get(warehouse) ?? ''), note]
                  .filter(Boolean)
                  .join(', ')}
              </span>
              <small>{showDate(docDate)}{status === 'reversed' && ', reversed'}</small>
              {canEdit && status === 'draft' && (
                <>
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={`Edit ${name}`}
                    onClick={() => { setDraft(document); }}
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={`Post ${name}`}
                    onClick={() => { act(document, 'post'); }}
                  >
                    Post
                  </button>
                </>
              )}
              {canEdit && status === 'posted' && !reversesId && (
                <button
                  type="button"
                  disabled={busy}
                  aria-label={`Reverse ${name}`}
                  onClick={() => { if (confirmReversal()) act(document, 'reverse'); }}
                >
                  Reverse
                </button>
              )}
              {document.lines.length > 0 && kind.table(document)}
            </li>
          );
        })}
      </ul>
      {data?.hasMore && (
        <button type="button" disabled={busy} onClick={() => { setCount(count + PAGE); }}>
          Show more
        </button>
      )}
    </>
  );
}

function showDifference(expected: string, counted: string): string {
  const difference = new Decimal(counted).minus(expected);
  return `${difference.gt(0) ? '+' : ''}${showAmount(difference.toFixed())}`;
}

export const oneWarehouse = (warehouses: Named[], draft: { warehouseId: string } | null) => (
  <WarehouseSelect
    label="Warehouse"
    name="warehouse"
    warehouses={warehouses}
    selected={draft?.warehouseId}
  />
);

const COUNTS: StockDocumentKind<StockCount> = {
  title: 'Stock counts',
  intro:
    'Enter what is really there, for all items or only the ones that are wrong. Save right after counting: the count is compared with the stock at that moment, so later sales are not undone.',
  label: 'stock count',
  path: '/stock-counts',
  schema: stockCountSchema,
  list: listResponseSchema(stockCountSchema),
  quantityLabel: 'Counted',
  none: 'There are no stock counts yet.',
  linesOf: ({ lines }) =>
    lines.map(({ itemId, sku, name, countedQty }) => ({
      itemId,
      sku,
      name,
      quantity: trimAmount(countedQty),
      cost: '',
    })),
  toBody: (form, lines) => ({
    warehouseId: text(form, 'warehouse'),
    lines: lines.map(({ itemId, quantity }) => ({ itemId, countedQty: quantity })),
  }),
  fields: oneWarehouse,
  describe: ({ warehouseId }, warehouseName) => warehouseName(warehouseId),
  table: ({ lines }) => (
    <table className="lines">
      <thead>
        <tr><th>Item</th><th>Expected</th><th>Counted</th><th>Difference</th></tr>
      </thead>
      <tbody>
        {lines.map(({ itemId, sku, name, expectedQty, countedQty }) => (
          <tr key={itemId}>
            <td>{sku} {name}</td>
            <td>{showAmount(expectedQty)}</td>
            <td>{showAmount(countedQty)}</td>
            <td>{showDifference(expectedQty, countedQty)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  ),
};

const TRANSFERS: StockDocumentKind<Transfer> = {
  title: 'Transfers',
  intro: 'Move stock from one warehouse to another. It keeps its cost.',
  label: 'transfer',
  path: '/transfers',
  schema: transferSchema,
  list: listResponseSchema(transferSchema),
  quantityLabel: 'Quantity',
  none: 'There are no transfers yet.',
  linesOf: ({ lines }) =>
    lines.map(({ itemId, sku, name, qty }) => ({ itemId, sku, name, quantity: trimAmount(qty), cost: '' })),
  toBody: (form, lines) => ({
    fromWarehouseId: text(form, 'from'),
    toWarehouseId: text(form, 'to'),
    lines: lines.map(({ itemId, quantity }) => ({ itemId, qty: quantity })),
  }),
  fields: (warehouses, draft) => (
    <>
      <WarehouseSelect
        label="From"
        name="from"
        warehouses={warehouses}
        selected={draft?.fromWarehouseId}
      />
      <WarehouseSelect label="To" name="to" warehouses={warehouses} selected={draft?.toWarehouseId} />
    </>
  ),
  describe: ({ fromWarehouseId, toWarehouseId }, warehouseName) =>
    `${warehouseName(fromWarehouseId)} → ${warehouseName(toWarehouseId)}`,
  table: ({ lines }) => (
    <table className="lines">
      <thead>
        <tr><th>Item</th><th>Quantity</th></tr>
      </thead>
      <tbody>
        {lines.map(({ itemId, sku, name, qty }) => (
          <tr key={itemId}>
            <td>{sku} {name}</td>
            <td>{showAmount(qty)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  ),
};

const OPENING: StockDocumentKind<OpeningStock> = {
  title: 'Opening stock',
  intro: 'Enter what you had on the go-live date and what each unit cost, or import a file.',
  label: 'opening stock',
  path: '/opening-stock',
  schema: openingStockSchema,
  list: listResponseSchema(openingStockSchema),
  quantityLabel: 'Quantity',
  costLabel: 'Unit cost',
  none: 'There is no opening stock yet.',
  linesOf: ({ lines }) =>
    lines.map(({ itemId, sku, name, qty, unitCost }) => ({
      itemId,
      sku,
      name,
      quantity: trimAmount(qty),
      cost: showCost(unitCost),
    })),
  toBody: (form, lines) => ({
    warehouseId: text(form, 'warehouse'),
    lines: lines.map(({ itemId, quantity, cost }) => ({ itemId, qty: quantity, unitCost: cost })),
  }),
  fields: oneWarehouse,
  describe: ({ warehouseId }, warehouseName) => warehouseName(warehouseId),
  table: ({ lines }) => (
    <table className="lines">
      <thead>
        <tr><th>Item</th><th>Quantity</th><th>Unit cost</th></tr>
      </thead>
      <tbody>
        {lines.map(({ itemId, sku, name, qty, unitCost }) => (
          <tr key={itemId}>
            <td>{sku} {name}</td>
            <td>{showAmount(qty)}</td>
            <td>{showAmount(unitCost)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  ),
};

function StockScreen<T extends Document>({ kind }: { kind: StockDocumentKind<T> }) {
  return (
    <>
      <h1>{kind.title}</h1>
      <p><Link to="/stock">Back to stock</Link></p>
      <StockDocuments kind={kind} />
    </>
  );
}
export const StockCounts = () => <StockScreen key="counts" kind={COUNTS} />;
export const Transfers = () => <StockScreen key="transfers" kind={TRANSFERS} />;
/** Part of the Opening balances screen. */
export const OpeningStockDocuments = () => <StockDocuments kind={OPENING} />;
