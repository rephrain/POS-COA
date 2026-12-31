import {
  accountSchema,
  accountTypeSchema,
  can,
  listResponseSchema,
  PAYMENT_KIND_ROLE,
  paymentKindSchema,
  paymentMethodSchema,
  taxCodeSchema,
  taxRegistrationSchema,
  type Account,
  type AccountRole,
  type PaymentKind,
  type TaxCode,
  type TaxRegistration,
} from '@pos/shared';
import { useState, type ReactNode } from 'react';
import { z } from 'zod';
import { api } from './api.ts';
import { loadAll, useRecords } from './records.ts';
import { useSession } from './session.tsx';

const accountList = listResponseSchema(accountSchema);
const taxCodeList = listResponseSchema(taxCodeSchema);
const paymentMethodList = listResponseSchema(paymentMethodSchema);

export const loadAccounts = () => loadAll('/accounts', accountList);
const loadTaxes = async () => {
  const [taxCodes, registration] = await Promise.all([
    loadAll('/tax-codes', taxCodeList),
    api('/tax-registration', taxRegistrationSchema),
  ]);
  return { taxCodes, registration };
};
const loadPaymentMethods = async () => {
  const [methods, accounts] = await Promise.all([
    loadAll('/payment-methods', paymentMethodList),
    loadAccounts(),
  ]);
  return { methods, accounts };
};

export const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
export const text = (form: FormData, name: string) => z.string().parse(form.get(name));
/** Shows 11.5000 as 11.5 without converting it to a number. */
const trimRate = (rate: string) => rate.replace(/\.?0+$/, '') || '0';

export function Messages({ notice, error }: { notice: string | null; error: string | null }) {
  return (
    <>
      <p role="status">{notice}</p>
      {error && <p role="alert">{error}</p>}
    </>
  );
}

interface Editable {
  id: string;
  name: string;
  active: boolean;
  version: number;
}

/** One record with its name in place, ready to change. */
export function Row(props: {
  record: Editable;
  busy: boolean;
  canDeactivate?: boolean;
  before?: ReactNode;
  details: string;
  onSave: (form: FormData, active: boolean) => void;
}) {
  const { record, busy, canDeactivate = true, before, details, onSave } = props;
  const { name, active } = record;
  return (
    <li>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          onSave(new FormData(event.currentTarget), active);
        }}
      >
        {before}
        <input
          className="grow"
          name="name"
          aria-label={`Name of ${name}`}
          defaultValue={name}
          maxLength={100}
          required
        />
        <small>{[details, !active && 'inactive'].filter(Boolean).join(', ')}</small>
        <button disabled={busy} aria-label={`Save ${name}`}>Save</button>
        {canDeactivate && (
          <button
            type="button"
            disabled={busy}
            aria-label={`${active ? 'Deactivate' : 'Activate'} ${name}`}
            onClick={(event) => {
              const { form } = event.currentTarget;
              if (form) onSave(new FormData(form), !active);
            }}
          >
            {active ? 'Deactivate' : 'Activate'}
          </button>
        )}
      </form>
    </li>
  );
}

// Rows are keyed by version, so a saved or reloaded record shows its current values.
export const rowKey = ({ id, version }: Editable) => `${id} ${version}`;

export function Accounts() {
  const { busy, error, notice, data: accounts, change } = useRecords(loadAccounts);
  const [parentId, setParentId] = useState('');
  const parent = accounts?.find(({ id }) => id === parentId);
  const codes = new Map(accounts?.map(({ id, code }) => [id, code]));

  const describe = (account: Account) => {
    const under = account.parentId && codes.get(account.parentId);
    return [
      capitalize(account.type),
      under && `under ${under}`,
      account.isControl ? 'control' : account.isSystem && 'system',
    ]
      .filter(Boolean)
      .join(', ');
  };

  return (
    <>
      <h1>Accounts</h1>
      <p>
        System accounts are used by automatic posting. You can rename and renumber them. Control
        accounts always match their detail records, so they take no manual entries.
      </p>
      <h2>Add an account</h2>
      <form
        className="row"
        onSubmit={(event) => {
          event.preventDefault();
          const { currentTarget } = event;
          const form = new FormData(currentTarget);
          const code = text(form, 'code');
          const body = {
            code,
            name: text(form, 'name'),
            type: parent?.type ?? text(form, 'type'),
            parentId: parent?.id ?? null,
          };
          change(
            async () => {
              await api('/accounts', accountSchema, { method: 'POST', body });
              return `Added ${code}`;
            },
            () => {
              currentTarget.reset();
              setParentId('');
            },
          );
        }}
      >
        <label>
          Code
          <input name="code" maxLength={20} pattern="[A-Za-z0-9][A-Za-z0-9.\-]*" required />
        </label>
        <label>
          Name
          <input name="name" maxLength={100} required />
        </label>
        <label>
          Part of
          <select value={parentId} onChange={(event) => { setParentId(event.target.value); }}>
            <option value="">No parent</option>
            {accounts
              ?.filter(({ active, isControl }) => active && !isControl)
              .map(({ id, code, name }) => (
                <option key={id} value={id}>{code} {name}</option>
              ))}
          </select>
        </label>
        {!parent && (
          <label>
            Type
            <select name="type">
              {accountTypeSchema.options.map((type) => (
                <option key={type} value={type}>{capitalize(type)}</option>
              ))}
            </select>
          </label>
        )}
        <button disabled={busy}>Add account</button>
      </form>
      <Messages notice={notice} error={error} />
      <ul className="records" aria-busy={!accounts}>
        {accounts?.map((account) => (
          <Row
            key={rowKey(account)}
            record={account}
            busy={busy}
            canDeactivate={!account.isSystem}
            details={describe(account)}
            before={
              <input
                name="code"
                aria-label={`Code of ${account.name}`}
                defaultValue={account.code}
                maxLength={20}
                required
              />
            }
            onSave={(form, active) => {
              const { id, version } = account;
              const code = text(form, 'code');
              const body = { code, name: text(form, 'name'), active, version };
              change(async () => {
                await api(`/accounts/${id}`, accountSchema, { method: 'PATCH', body });
                return `Saved ${code}`;
              });
            }}
          />
        ))}
      </ul>
    </>
  );
}

/** The bases PPN uses. The API takes any fraction. */
const BASES = { '1/1': 'The full price', '11/12': '11/12 of the price (ordinary goods under PPN)' };

const describeTax = ({ rate, inclusive, baseNumerator, baseDenominator }: TaxCode) => {
  const base = baseNumerator === baseDenominator ? '' : ` on ${baseNumerator}/${baseDenominator} of the price`;
  return `${trimRate(rate)}%${base}, ${inclusive ? 'included in' : 'added to'} prices`;
};

function describeRegistration({ from, until }: TaxRegistration): string {
  if (!from) return 'This company is not registered for PPN, so sales are not taxed.';
  return `Sales are taxed from ${from}${until ? ` until ${until}, the last day` : ''}.`;
}

function Registration(props: {
  registration: TaxRegistration;
  busy: boolean;
  onSave: (body: object) => void;
}) {
  const { registration, busy, onSave } = props;
  const { from, until, version } = registration;
  return (
    <form
      className="row"
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        onSave({ from: text(form, 'from') || null, until: text(form, 'until') || null, version });
      }}
    >
      <label>
        Registered from
        <input name="from" type="date" defaultValue={from ?? ''} />
      </label>
      <label>
        Last day, if it ended
        <input name="until" type="date" defaultValue={until ?? ''} />
      </label>
      <button disabled={busy}>Save registration</button>
    </form>
  );
}

export function TaxCodes() {
  const { busy, error, notice, data, change } = useRecords(loadTaxes);
  const { tenant } = useSession();
  return (
    <>
      <h1>Tax codes</h1>
      <h2>PPN registration (PKP)</h2>
      {data && <p>{describeRegistration(data.registration)}</p>}
      {data && can(tenant.role, 'administer') && (
        <Registration
          key={data.registration.version}
          registration={data.registration}
          busy={busy}
          onSave={(body) => {
            change(async () => {
              await api('/tax-registration', taxRegistrationSchema, { method: 'PUT', body });
              return 'Saved the registration';
            });
          }}
        />
      )}
      <h2>Add a tax code</h2>
      <p>A rate cannot change once added. When a tax rate changes, add a new code and deactivate the old one.</p>
      <form
        className="row"
        onSubmit={(event) => {
          event.preventDefault();
          const { currentTarget } = event;
          const form = new FormData(currentTarget);
          const name = text(form, 'name');
          const [baseNumerator, baseDenominator] = text(form, 'base').split('/').map(Number);
          const body = {
            name,
            rate: text(form, 'rate').trim().replace(',', '.'),
            inclusive: form.has('inclusive'),
            baseNumerator,
            baseDenominator,
          };
          change(
            async () => {
              await api('/tax-codes', taxCodeSchema, { method: 'POST', body });
              return `Added ${name}`;
            },
            () => { currentTarget.reset(); },
          );
        }}
      >
        <label>
          Name
          <input name="name" maxLength={100} required />
        </label>
        <label>
          Rate in %
          <input
            name="rate"
            inputMode="decimal"
            pattern="\s*(100|\d{1,2}([.,]\d{1,4})?)\s*"
            title="A percentage from 0 to 100"
            required
          />
        </label>
        <label>
          Tax applies to
          <select name="base">
            {Object.entries(BASES).map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </select>
        </label>
        <label className="check">
          <input name="inclusive" type="checkbox" />
          Prices include this tax
        </label>
        <button disabled={busy}>Add tax code</button>
      </form>
      <Messages notice={notice} error={error} />
      <ul className="records" aria-busy={!data}>
        {data?.taxCodes.map((taxCode) => (
          <Row
            key={rowKey(taxCode)}
            record={taxCode}
            busy={busy}
            details={describeTax(taxCode)}
            onSave={(form, active) => {
              const name = text(form, 'name');
              const body = { name, active, version: taxCode.version };
              change(async () => {
                await api(`/tax-codes/${taxCode.id}`, taxCodeSchema, { method: 'PATCH', body });
                return `Saved ${name}`;
              });
            }}
          />
        ))}
      </ul>
    </>
  );
}

const KIND_LABEL: Record<PaymentKind, string> = {
  cash: 'Cash',
  bank: 'Bank',
  clearing: 'Card, e-wallet or QR, settled later',
};

/** The accounts with one of these roles, with everything below them. */
export function accountsUnder(roles: AccountRole[], accounts: Account[]): Account[] {
  const found = accounts.filter(({ role }) => role && roles.includes(role));
  // The list grows while it is read, so each level adds the one below.
  for (const { id } of found) found.push(...accounts.filter(({ parentId }) => parentId === id));
  return found.filter(({ active }) => active);
}

export function PaymentMethods() {
  const { busy, error, notice, data, change } = useRecords(loadPaymentMethods);
  const [kind, setKind] = useState<PaymentKind>('cash');
  const accounts = data?.accounts ?? [];
  const labels = new Map(accounts.map(({ id, code, name }) => [id, `${code} ${name}`]));
  return (
    <>
      <h1>Payment methods</h1>
      <p>Kind and account cannot change once added. Add a new method instead.</p>
      <h2>Add a payment method</h2>
      <form
        className="row"
        onSubmit={(event) => {
          event.preventDefault();
          const { currentTarget } = event;
          const form = new FormData(currentTarget);
          const name = text(form, 'name');
          const body = { name, kind, accountId: text(form, 'accountId') };
          change(
            async () => {
              await api('/payment-methods', paymentMethodSchema, { method: 'POST', body });
              return `Added ${name}`;
            },
            () => {
              currentTarget.reset();
              setKind('cash');
            },
          );
        }}
      >
        <label>
          Name
          <input name="name" maxLength={100} required />
        </label>
        <label>
          Kind
          <select
            value={kind}
            onChange={(event) => { setKind(paymentKindSchema.parse(event.target.value)); }}
          >
            {paymentKindSchema.options.map((option) => (
              <option key={option} value={option}>{KIND_LABEL[option]}</option>
            ))}
          </select>
        </label>
        <label>
          Account
          <select name="accountId" required>
            {accountsUnder([PAYMENT_KIND_ROLE[kind]], accounts).map(({ id }) => (
              <option key={id} value={id}>{labels.get(id)}</option>
            ))}
          </select>
        </label>
        <button disabled={busy}>Add payment method</button>
      </form>
      <Messages notice={notice} error={error} />
      <ul className="records" aria-busy={!data}>
        {data?.methods.map((method) => (
          <Row
            key={rowKey(method)}
            record={method}
            busy={busy}
            details={`${capitalize(method.kind)}, ${labels.get(method.accountId) ?? ''}`}
            onSave={(form, active) => {
              const name = text(form, 'name');
              const body = { name, active, version: method.version };
              change(async () => {
                const path = `/payment-methods/${method.id}`;
                await api(path, paymentMethodSchema, { method: 'PATCH', body });
                return `Saved ${name}`;
              });
            }}
          />
        ))}
      </ul>
    </>
  );
}
