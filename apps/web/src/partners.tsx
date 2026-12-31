import {
  can,
  customerSchema,
  listResponseSchema,
  supplierSchema,
  type Customer,
  type Supplier,
} from '@pos/shared';
import { useMemo, useState } from 'react';
import { Messages, text } from './accounting-setup.tsx';
import { api } from './api.ts';
import { AMOUNT_PATTERN, AMOUNT_TITLE, showAmount, toAmount, trimAmount } from './entries.tsx';
import { loadFirst, useRecords } from './records.ts';
import { useSession } from './session.tsx';

type Partner = Supplier & { creditLimit?: Customer['creditLimit'] };
/** The API checks the fields. The name is also shown once saved. */
type PartnerBody = { name: string } & Record<string, unknown>;

const KINDS = {
  customers: { title: 'Customers', label: 'customer', schema: customerSchema },
  suppliers: { title: 'Suppliers', label: 'supplier', schema: supplierSchema },
};
type Kind = keyof typeof KINDS;
const lists = {
  customers: listResponseSchema(customerSchema),
  suppliers: listResponseSchema(supplierSchema),
};
const PAGE = 50;

const showTerms = (days: number) =>
  days === 0 ? 'pays at once' : `${days} ${days === 1 ? 'day' : 'days'} to pay`;
function showLimit(limit: string | null): string {
  if (limit === null) return 'no credit limit';
  return /[1-9]/.test(limit) ? `credit up to ${showAmount(limit)}` : 'no credit';
}

function PartnerForm(props: {
  kind: Kind;
  /** The record to edit, or null for a new one. */
  partner: Partner | null;
  busy: boolean;
  onSave: (body: PartnerBody) => void;
  onCancel: () => void;
}) {
  const { kind, partner, busy, onSave, onCancel } = props;
  const { label } = KINDS[kind];
  const limit = partner?.creditLimit;
  return (
    <form
      className="row"
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const optional = (name: string) => text(form, name).trim() || null;
        const typedLimit = kind === 'customers' ? optional('creditLimit') : null;
        onSave({
          code: text(form, 'code'),
          name: text(form, 'name'),
          phone: optional('phone'),
          email: optional('email'),
          taxNumber: optional('taxNumber'),
          paymentTermsDays: Number(text(form, 'paymentTermsDays')),
          ...(kind === 'customers' && { creditLimit: typedLimit && toAmount(typedLimit) }),
          ...(partner && { active: partner.active, version: partner.version }),
        });
      }}
    >
      <label>
        Code
        <input name="code" maxLength={20} pattern="\s*[!-~]+\s*" title="No spaces" defaultValue={partner?.code} required />
      </label>
      <label>
        Name
        <input name="name" maxLength={100} defaultValue={partner?.name} required />
      </label>
      <label>
        Phone
        <input
          name="phone"
          type="tel"
          maxLength={30}
          pattern="\s*\+?[0-9][0-9 \(\).\-]{2,28}\s*"
          title="Use digits, with an optional + in front"
          defaultValue={partner?.phone ?? ''}
        />
      </label>
      <label>
        Email
        <input name="email" type="email" maxLength={254} defaultValue={partner?.email ?? ''} />
      </label>
      <label>
        Tax number (NPWP)
        <input
          name="taxNumber"
          maxLength={40}
          pattern="\s*[A-Za-z0-9][A-Za-z0-9 .\/\-]*\s*"
          title="Use letters, digits, dots, dashes or slashes"
          defaultValue={partner?.taxNumber ?? ''}
        />
      </label>
      <label>
        Days to pay
        <input
          name="paymentTermsDays"
          type="number"
          min={0}
          max={365}
          defaultValue={partner?.paymentTermsDays ?? 0}
          required
        />
      </label>
      {kind === 'customers' && (
        <label>
          Credit limit
          <input
            name="creditLimit"
            inputMode="decimal"
            pattern={AMOUNT_PATTERN}
            title={AMOUNT_TITLE}
            aria-describedby="limit-rule"
            defaultValue={limit ? trimAmount(limit) : ''}
          />
        </label>
      )}
      <button disabled={busy}>{partner ? `Save ${label}` : `Add ${label}`}</button>
      {partner && <button type="button" onClick={onCancel}>Cancel editing</button>}
      {kind === 'customers' && (
        <small id="limit-rule">Leave the credit limit empty for no limit. Enter 0 for no credit.</small>
      )}
    </form>
  );
}

function Partners({ kind }: { kind: Kind }) {
  const { title, label, schema } = KINDS[kind];
  const { tenant } = useSession();
  const canEdit = can(tenant.role, 'manage_operations');
  const [q, setQ] = useState('');
  const [count, setCount] = useState(PAGE);
  const load = useMemo(() => {
    const path = q ? `/${kind}?q=${encodeURIComponent(q)}` : `/${kind}`;
    return () => loadFirst<Partner>(path, lists[kind], count);
  }, [kind, q, count]);
  const { busy, error, notice, data, change } = useRecords(load);
  const [editing, setEditing] = useState<Partner | null>(null);
  // Changes after each save, which empties the form.
  const [saves, setSaves] = useState(0);
  const startOver = () => {
    setEditing(null);
    setSaves((n) => n + 1);
  };
  const save = (partner: Partner | null, body: PartnerBody, onSuccess?: () => void) => {
    change(async () => {
      await (partner
        ? api(`/${kind}/${partner.id}`, schema, { method: 'PATCH', body })
        : api(`/${kind}`, schema, { method: 'POST', body }));
      return `Saved ${body.name}`;
    }, onSuccess);
  };

  return (
    <>
      <h1>{title}</h1>
      {canEdit && (
        <>
          <h2>{editing ? `Edit ${editing.name}` : `New ${label}`}</h2>
          <PartnerForm
            key={`${editing?.id ?? 'new'} ${editing?.version ?? 0} ${saves}`}
            kind={kind}
            partner={editing}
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
          Find by code, name, phone or email
          <input name="q" type="search" />
        </label>
        <button>Find</button>
      </form>
      {data?.items.length === 0 && <p>{q ? `Nothing found for “${q}”.` : `There are no ${kind} yet.`}</p>}
      <ul className="records" aria-busy={!data}>
        {data?.items.map((partner) => {
          const { id, version, active, ...fields } = partner;
          const { code, name, phone, email, creditLimit, paymentTermsDays } = fields;
          const details = [
            phone,
            email,
            showTerms(paymentTermsDays),
            creditLimit !== undefined && showLimit(creditLimit),
            !active && 'inactive',
          ];
          return (
            <li key={id}>
              <span className="grow"><strong>{code}</strong> {name}</span>
              <small>{details.filter(Boolean).join(', ')}</small>
              {canEdit && (
                <>
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={`Edit ${name}`}
                    onClick={() => { setEditing(partner); }}
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={`${active ? 'Deactivate' : 'Activate'} ${name}`}
                    onClick={() => {
                      const body = {
                        ...fields,
                        // Without trailing zeros, which count as more decimals than the company uses.
                        ...(creditLimit && { creditLimit: trimAmount(creditLimit) }),
                        active: !active,
                        version,
                      };
                      save(partner, body, () => { if (editing?.id === id) startOver(); });
                    }}
                  >
                    {active ? 'Deactivate' : 'Activate'}
                  </button>
                </>
              )}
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

// Keyed, so nothing typed for a customer carries over to a supplier.
export const Customers = () => <Partners key="customers" kind="customers" />;
export const Suppliers = () => <Partners key="suppliers" kind="suppliers" />;
