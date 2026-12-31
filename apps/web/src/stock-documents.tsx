import {
  can,
  Decimal,
  listResponseSchema,
  namedSchema,
  stockCountSchema,
  stockSchema,
  transferSchema,
  type Named,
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

interface Item {
  itemId: string;
  sku: string;
  name: string;
}
interface Line extends Item {
  quantity: string;
}

/** Finds an item by scanning or typing. One match, or the exact SKU, is added at once. */
function AddItem({ onAdd }: { onAdd: (item: Item) => void }) {
  const { busy, error, run } = useAction();
  const [q, setQ] = useState('');
  const [found, setFound] = useState<Item[] | null>(null);
  const add = ({ itemId, sku, name }: Item) => {
    onAdd({ itemId, sku, name });
    setQ('');
    setFound(null);
  };
  const find = () => {
    const wanted = q.trim();
    if (!wanted || busy) return;
    void run(async () => {
      const path = `/stock?q=${encodeURIComponent(wanted)}`;
      const { items } = await loadFirst(path, stockList, MATCHES);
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
      {found?.length === 0 && <p role="status">No stock item found.</p>}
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

function WarehouseSelect(props: {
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

function DocumentForm(props: {
  draft: { note: string | null; lines: Line[] } | null;
  quantityLabel: string;
  busy: boolean;
  /** The warehouse fields. */
  children: ReactNode;
  onSave: (form: FormData, lines: { itemId: string; quantity: string }[]) => void;
  onCancel: () => void;
}) {
  const { draft, quantityLabel, busy, children, onSave, onCancel } = props;
  const [lines, setLines] = useState<Line[]>(draft?.lines ?? []);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onSave(
          new FormData(event.currentTarget),
          lines.map(({ itemId, quantity }) => ({ itemId, quantity: toAmount(quantity) })),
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
      <AddItem
        onAdd={({ itemId, sku, name }) => {
          setLines((now) =>
            now.some((line) => line.itemId === itemId)
              ? now
              : [...now, { itemId, sku, name, quantity: '' }],
          );
        }}
      />
      {lines.length > 0 && (
        <table className="lines">
          <thead>
            <tr><th>Item</th><th>{quantityLabel}</th><td /></tr>
          </thead>
          <tbody>
            {lines.map(({ itemId, sku, name, quantity }) => (
              <tr key={itemId}>
                <td>{sku} {name}</td>
                <td>
                  <input
                    aria-label={`${quantityLabel} of ${name}`}
                    inputMode="decimal"
                    pattern={AMOUNT_PATTERN}
                    title={AMOUNT_TITLE}
                    value={quantity}
                    required
                    onChange={({ target }) => {
                      setLines(lines.map((line) =>
                        line.itemId === itemId ? { ...line, quantity: target.value } : line));
                    }}
                  />
                </td>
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
        {draft && <button type="button" onClick={onCancel}>Cancel editing</button>}
      </div>
    </form>
  );
}

/** What differs between the two screens. */
interface Kind<T extends StockCount | Transfer> {
  title: string;
  intro: string;
  label: string;
  path: string;
  schema: z.ZodType<T>;
  list: z.ZodType<{ items: T[]; nextCursor: string | null }>;
  quantityLabel: string;
  linesOf: (document: T) => Line[];
  toBody: (form: FormData, lines: { itemId: string; quantity: string }[]) => object;
  fields: (warehouses: Named[], draft: T | null) => ReactNode;
  describe: (document: T, warehouseName: (id: string) => string) => string;
  table: (document: T) => ReactNode;
}

function StockDocuments<T extends StockCount | Transfer>({ kind }: { kind: Kind<T> }) {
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
      <h1>{kind.title}</h1>
      <p><Link to="/stock">Back to stock</Link></p>
      {canEdit && <p>{kind.intro}</p>}
      {canEdit && data && (
        <>
          <h2>{draft ? 'Edit the draft' : `New ${label}`}</h2>
          <DocumentForm
            key={`${draft?.id ?? 'new'} ${draft?.version ?? 0} ${saves}`}
            draft={draft && { note: draft.note, lines: kind.linesOf(draft) }}
            quantityLabel={kind.quantityLabel}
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
              }, startOver);
            }}
          >
            {kind.fields(data.warehouses, draft)}
          </DocumentForm>
        </>
      )}
      <Messages notice={notice} error={error} />
      {data?.items.length === 0 && <p>There are no {label}s yet.</p>}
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

const COUNTS: Kind<StockCount> = {
  title: 'Stock counts',
  intro:
    'Enter what is really there, for all items or only the ones that are wrong. Save right after counting: the count is compared with the stock at that moment, so later sales are not undone.',
  label: 'stock count',
  path: '/stock-counts',
  schema: stockCountSchema,
  list: listResponseSchema(stockCountSchema),
  quantityLabel: 'Counted',
  linesOf: ({ lines }) =>
    lines.map(({ itemId, sku, name, countedQty }) => ({
      itemId,
      sku,
      name,
      quantity: trimAmount(countedQty),
    })),
  toBody: (form, lines) => ({
    warehouseId: text(form, 'warehouse'),
    lines: lines.map(({ itemId, quantity }) => ({ itemId, countedQty: quantity })),
  }),
  fields: (warehouses, draft) => (
    <WarehouseSelect
      label="Warehouse"
      name="warehouse"
      warehouses={warehouses}
      selected={draft?.warehouseId}
    />
  ),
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

const TRANSFERS: Kind<Transfer> = {
  title: 'Transfers',
  intro: 'Move stock from one warehouse to another. It keeps its cost.',
  label: 'transfer',
  path: '/transfers',
  schema: transferSchema,
  list: listResponseSchema(transferSchema),
  quantityLabel: 'Quantity',
  linesOf: ({ lines }) =>
    lines.map(({ itemId, sku, name, qty }) => ({ itemId, sku, name, quantity: trimAmount(qty) })),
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

export const StockCounts = () => <StockDocuments key="counts" kind={COUNTS} />;
export const Transfers = () => <StockDocuments key="transfers" kind={TRANSFERS} />;
