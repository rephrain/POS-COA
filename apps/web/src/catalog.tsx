import {
  can,
  Decimal,
  itemKindSchema,
  itemSchema,
  listResponseSchema,
  namedSchema,
  registerSchema,
  supplierSchema,
  taxCodeSchema,
  type Item,
  type ItemKind,
  type Named,
  type Register,
  type TaxCode,
} from '@pos/shared';
import { useMemo, useState } from 'react';
import { Messages, Row, rowKey, text } from './accounting-setup.tsx';
import { AMOUNT_PATTERN, AMOUNT_TITLE, showAmount, toAmount, trimAmount } from './amounts.ts';
import { api } from './api.ts';
import { t, term } from './language.ts';
import { loadAll, loadFirst, useRecords } from './records.ts';
import { useSession } from './session.tsx';

const namedList = listResponseSchema(namedSchema);
const registerList = listResponseSchema(registerSchema);
const itemList = listResponseSchema(itemSchema);
const taxCodeList = listResponseSchema(taxCodeSchema);
const supplierList = listResponseSchema(supplierSchema);

// --- Units, categories, warehouses and registers

type Change = ReturnType<typeof useRecords>['change'];

/** Adds, renames and deactivates records that have only a name. */
function NamedRecords(props: {
  path: 'units' | 'categories' | 'warehouses';
  title: string;
  label: string;
  records: Named[];
  busy: boolean;
  change: Change;
}) {
  const { path, title, label, records, busy, change } = props;
  return (
    <section>
      <h2>{title}</h2>
      <form
        className="row"
        onSubmit={(event) => {
          event.preventDefault();
          const { currentTarget } = event;
          const name = text(new FormData(currentTarget), 'name');
          change(async () => {
            await api(`/${path}`, namedSchema, { method: 'POST', body: { name } });
            return t`Added ${name}`;
          }, () => { currentTarget.reset(); });
        }}
      >
        <label>
          {t`New ${label}`}
          <input name="name" maxLength={100} required />
        </label>
        <button disabled={busy}>{t`Add ${label}`}</button>
      </form>
      <ul className="records">
        {records.map((record) => (
          <Row
            key={rowKey(record)}
            record={record}
            busy={busy}
            details=""
            onSave={(form, active) => {
              const body = { name: text(form, 'name'), active, version: record.version };
              change(async () => {
                await api(`/${path}/${record.id}`, namedSchema, { method: 'PATCH', body });
                return t`Saved ${body.name}`;
              });
            }}
          />
        ))}
      </ul>
    </section>
  );
}

const loadGroups = async () => {
  const [units, categories] = await Promise.all([
    loadAll('/units', namedList),
    loadAll('/categories', namedList),
  ]);
  return { units, categories };
};

export function UnitsAndCategories() {
  const { busy, error, notice, data, change } = useRecords(loadGroups);
  return (
    <>
      <h1>{t`Units and categories`}</h1>
      <Messages notice={notice} error={error} />
      {data && (
        <>
          <NamedRecords
            path="units"
            title={t`Units`}
            label={t`unit`}
            records={data.units}
            busy={busy}
            change={change}
          />
          <NamedRecords
            path="categories"
            title={t`Categories`}
            label={t`category`}
            records={data.categories}
            busy={busy}
            change={change}
          />
        </>
      )}
    </>
  );
}

const loadPlaces = async () => {
  const [warehouses, registers] = await Promise.all([
    loadAll('/warehouses', namedList),
    loadAll('/registers', registerList),
  ]);
  return { warehouses, registers };
};

/** The active records, and the one that is chosen already even if it is not active. */
const choices = <T extends { id: string; active: boolean }>(records: T[], chosen?: string | null) =>
  records.filter(({ id, active }) => active || id === chosen);

function NameOptions({ records }: { records: Named[] }) {
  return records.map(({ id, name }) => <option key={id} value={id}>{name}</option>);
}

export function Warehouses() {
  const { busy, error, notice, data, change } = useRecords(loadPlaces);
  const saveRegister = ({ id, version }: Register, form: FormData, active: boolean) => {
    const name = text(form, 'name');
    const body = { name, warehouseId: text(form, 'warehouseId'), active, version };
    change(async () => {
      await api(`/registers/${id}`, registerSchema, { method: 'PATCH', body });
      return t`Saved ${name}`;
    });
  };
  return (
    <>
      <h1>{t`Warehouses and registers`}</h1>
      <p>{t`Sales at a register take stock from its warehouse.`}</p>
      <Messages notice={notice} error={error} />
      {data && (
        <>
          <NamedRecords
            path="warehouses"
            title={t`Warehouses`}
            label={t`warehouse`}
            records={data.warehouses}
            busy={busy}
            change={change}
          />
          <h2>{t`Registers`}</h2>
          <form
            className="row"
            onSubmit={(event) => {
              event.preventDefault();
              const { currentTarget } = event;
              const form = new FormData(currentTarget);
              const body = { name: text(form, 'name'), warehouseId: text(form, 'warehouseId') };
              change(async () => {
                await api('/registers', registerSchema, { method: 'POST', body });
                return t`Added ${body.name}`;
              }, () => { currentTarget.reset(); });
            }}
          >
            <label>
              {t`New register`}
              <input name="name" maxLength={100} required />
            </label>
            <label>
              {t`Warehouse`}
              <select name="warehouseId" required>
                <NameOptions records={choices(data.warehouses)} />
              </select>
            </label>
            <button disabled={busy}>{t`Add register`}</button>
          </form>
          <ul className="records">
            {data.registers.map((register) => (
              <Row
                key={rowKey(register)}
                record={register}
                busy={busy}
                details=""
                before={
                  <select
                    name="warehouseId"
                    aria-label={t`Warehouse of ${register.name}`}
                    defaultValue={register.warehouseId}
                  >
                    <NameOptions records={choices(data.warehouses, register.warehouseId)} />
                  </select>
                }
                onSave={(form, active) => { saveRegister(register, form, active); }}
              />
            ))}
          </ul>
        </>
      )}
    </>
  );
}

// --- Items

const PAGE = 50;
const KIND: Record<ItemKind, string> = {
  stock: t`Stock, counted in the warehouse`,
  service: t`Service`,
  non_stock: t`Not counted in stock`,
};
const KIND_SHORT: Record<ItemKind, string> = {
  stock: t`Stock`,
  service: t`Service`,
  non_stock: t`Not in stock`,
};

async function loadItems(q: string, count: number, canEdit: boolean) {
  const path = q ? `/items?q=${encodeURIComponent(q)}` : '/items';
  const [{ items, hasMore }, units, categories, taxCodes, suppliers] = await Promise.all([
    loadFirst(path, itemList, count),
    loadAll('/units', namedList),
    loadAll('/categories', namedList),
    loadAll('/tax-codes', taxCodeList),
    // Only the form needs them, and cashiers may not read them.
    canEdit ? loadAll('/suppliers', supplierList) : [],
  ]);
  return { items, hasMore, units, categories, taxCodes, suppliers };
}

/** The API checks the fields. The name is also shown once saved. */
type ItemBody = { name: string } & Record<string, unknown>;

/** What the API needs to change an item, from an item as it was loaded. */
const editable = (item: Item) => ({
  sku: item.sku,
  barcode: item.barcode,
  name: item.name,
  unitId: item.unitId,
  categoryId: item.categoryId,
  // Without trailing zeros, which count as more decimals than the company uses.
  price: new Decimal(item.price).toFixed(),
  taxCodeId: item.taxCodeId,
  reorderPoint: item.reorderPoint,
  reorderQty: item.reorderQty,
  preferredSupplierId: item.preferredSupplierId,
  active: item.active,
  version: item.version,
});

function ItemForm(props: {
  /** The item to edit, or null for a new one. */
  item: Item | null;
  units: Named[];
  categories: Named[];
  taxCodes: TaxCode[];
  suppliers: Named[];
  busy: boolean;
  onSave: (body: ItemBody) => void;
  onCancel: () => void;
}) {
  const { item, units, categories, taxCodes, suppliers, busy, onSave, onCancel } = props;
  const [kind, setKind] = useState<ItemKind>(item?.kind ?? 'stock');
  const quantity = { inputMode: 'decimal', pattern: AMOUNT_PATTERN, title: AMOUNT_TITLE } as const;
  return (
    <form
      className="row"
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const optional = (name: string) => (form.has(name) ? text(form, name).trim() || null : null);
        const amount = (name: string) => {
          const typed = optional(name);
          return typed && toAmount(typed);
        };
        onSave({
          sku: text(form, 'sku'),
          barcode: optional('barcode'),
          name: text(form, 'name'),
          unitId: optional('unitId'),
          categoryId: optional('categoryId'),
          price: amount('price'),
          taxCodeId: text(form, 'taxCodeId'),
          reorderPoint: amount('reorderPoint'),
          reorderQty: amount('reorderQty'),
          preferredSupplierId: optional('preferredSupplierId'),
          ...(item ? { active: item.active, version: item.version } : { kind }),
        });
      }}
    >
      <label>
        {t`SKU`}
        <input name="sku" maxLength={40} pattern="\s*[!-~]+\s*" title={t`No spaces`} defaultValue={item?.sku} required />
      </label>
      <label>
        {t`Barcode`}
        <input
          name="barcode"
          maxLength={64}
          pattern="\s*[!-~]*\s*"
          title={t`No spaces`}
          defaultValue={item?.barcode ?? ''}
          // Scanners press Enter after a code, which would save the form too early.
          onKeyDown={(event) => { if (event.key === 'Enter') event.preventDefault(); }}
        />
      </label>
      <label>
        {t`Name`}
        <input name="name" maxLength={100} defaultValue={item?.name} required />
      </label>
      {!item && (
        <label>
          {t`Kind`}
          <select value={kind} onChange={(event) => { setKind(itemKindSchema.parse(event.target.value)); }}>
            {itemKindSchema.options.map((option) => (
              <option key={option} value={option}>{KIND[option]}</option>
            ))}
          </select>
        </label>
      )}
      <label>
        {t`Price`}
        <input name="price" {...quantity} defaultValue={item ? trimAmount(item.price) : ''} required />
      </label>
      <label>
        {t`Tax code`}
        <select name="taxCodeId" defaultValue={item?.taxCodeId} required>
          <NameOptions records={choices(taxCodes, item?.taxCodeId)} />
        </select>
      </label>
      <label>
        {t`Unit`}
        <select name="unitId" defaultValue={item?.unitId ?? ''}>
          <option value="">{t`None`}</option>
          <NameOptions records={choices(units, item?.unitId)} />
        </select>
      </label>
      <label>
        {t`Category`}
        <select name="categoryId" defaultValue={item?.categoryId ?? ''}>
          <option value="">{t`None`}</option>
          <NameOptions records={choices(categories, item?.categoryId)} />
        </select>
      </label>
      <label>
        {t`Preferred supplier`}
        <select name="preferredSupplierId" defaultValue={item?.preferredSupplierId ?? ''}>
          <option value="">{t`None`}</option>
          <NameOptions records={choices(suppliers, item?.preferredSupplierId)} />
        </select>
      </label>
      {kind === 'stock' && (
        <>
          <label>
            {t`Reorder at`}
            <input
              name="reorderPoint"
              {...quantity}
              defaultValue={item?.reorderPoint ? trimAmount(item.reorderPoint) : ''}
            />
          </label>
          <label>
            {t`Quantity to order`}
            <input
              name="reorderQty"
              {...quantity}
              defaultValue={item?.reorderQty ? trimAmount(item.reorderQty) : ''}
            />
          </label>
        </>
      )}
      <button disabled={busy}>{item ? t`Save item` : t`Add item`}</button>
      {item && <button type="button" onClick={onCancel}>{t`Cancel editing`}</button>}
    </form>
  );
}

export function Items() {
  const { tenant } = useSession();
  const canEdit = can(tenant.role, 'manage_operations');
  const [q, setQ] = useState('');
  const [count, setCount] = useState(PAGE);
  const load = useMemo(() => () => loadItems(q, count, canEdit), [q, count, canEdit]);
  const { busy, error, notice, data, change } = useRecords(load);
  const [editing, setEditing] = useState<Item | null>(null);
  // Changes after each save, which empties the form.
  const [saves, setSaves] = useState(0);
  const startOver = () => {
    setEditing(null);
    setSaves((n) => n + 1);
  };
  const nameIn = (records: Named[] | undefined, id: string | null) =>
    records?.find((record) => record.id === id)?.name;

  const save = (item: Item | null, body: ItemBody, onSuccess?: () => void) => {
    change(async () => {
      await (item
        ? api(`/items/${item.id}`, itemSchema, { method: 'PATCH', body })
        : api('/items', itemSchema, { method: 'POST', body }));
      return t`Saved ${body.name}`;
    }, onSuccess);
  };

  return (
    <>
      <h1>{t`Items`}</h1>
      {canEdit && data && (
        <>
          <h2>{editing ? t`Edit ${editing.name}` : t`New item`}</h2>
          <ItemForm
            key={`${editing?.id ?? 'new'} ${editing?.version ?? 0} ${saves}`}
            item={editing}
            units={data.units}
            categories={data.categories}
            taxCodes={data.taxCodes}
            suppliers={data.suppliers}
            busy={busy}
            onSave={(body) => { save(editing, body, startOver); }}
            onCancel={startOver}
          />
        </>
      )}
      <Messages notice={notice} error={error} />
      <form
        className="row"
        role="search"
        onSubmit={(event) => {
          event.preventDefault();
          setCount(PAGE);
          setQ(text(new FormData(event.currentTarget), 'q').trim());
        }}
      >
        <label>
          {t`Find by name, SKU or barcode`}
          <input name="q" type="search" />
        </label>
        <button>{t`Find`}</button>
      </form>
      {data?.items.length === 0 && <p>{q ? t`Nothing found for “${q}”.` : t`There are no items yet.`}</p>}
      <ul className="records" aria-busy={!data}>
        {data?.items.map((item) => {
          const { id, sku, barcode, name, kind, price, active } = item;
          const details = [
            KIND_SHORT[kind],
            nameIn(data.categories, item.categoryId),
            nameIn(data.taxCodes, item.taxCodeId),
            barcode,
            !active && term('inactive'),
          ];
          const unit = nameIn(data.units, item.unitId);
          return (
            <li key={id}>
              <span className="grow"><strong>{sku}</strong> {name}</span>
              <small>{details.filter(Boolean).join(', ')}</small>
              <strong>{showAmount(price)}{unit && ` / ${unit}`}</strong>
              {canEdit && (
                <>
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={t`Edit ${name}`}
                    onClick={() => { setEditing(item); }}
                  >
                    {t`Edit`}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={active ? t`Deactivate ${name}` : t`Activate ${name}`}
                    onClick={() => {
                      save(item, { ...editable(item), active: !active }, () => {
                        if (editing?.id === id) startOver();
                      });
                    }}
                  >
                    {active ? t`Deactivate` : t`Activate`}
                  </button>
                </>
              )}
            </li>
          );
        })}
      </ul>
      {data?.hasMore && (
        <button type="button" disabled={busy} onClick={() => { setCount(count + PAGE); }}>
          {t`Show more`}
        </button>
      )}
    </>
  );
}
