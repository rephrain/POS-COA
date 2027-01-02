import {
  invitationSchema,
  listResponseSchema,
  memberSchema,
  roleSchema,
  type Member,
  type Role,
} from '@pos/shared';
import { z } from 'zod';
import { capitalize, Messages } from './accounting-setup.tsx';
import { api } from './api.ts';
import { locale, t, term } from './language.ts';
import { loadAll, useRecords } from './records.ts';

const members = listResponseSchema(memberSchema);
const invitations = listResponseSchema(invitationSchema);
type Invitation = z.infer<typeof invitationSchema>;

async function loadPeople() {
  const [users, invited] = await Promise.all([
    loadAll('/users', members),
    loadAll('/invitations', invitations),
  ]);
  return { users, invited };
}

function RoleSelect(props: {
  label: string;
  name?: string;
  value?: Role;
  disabled?: boolean;
  onChange?: (role: Role) => void;
}) {
  const { label, name, value, disabled, onChange } = props;
  return (
    <select
      aria-label={label}
      name={name}
      disabled={disabled}
      {...(value ? { value } : { defaultValue: 'cashier' })}
      onChange={(event) => onChange?.(roleSchema.parse(event.target.value))}
    >
      {roleSchema.options.map((role) => (
        <option key={role} value={role}>{capitalize(term(role))}</option>
      ))}
    </select>
  );
}

export function Users() {
  const { busy, error, notice, data: people, change } = useRecords(loadPeople);
  const update = ({ id, email, role, active, version }: Member, next: Partial<Member>) => {
    change(async () => {
      const body = { role, active, version, ...next };
      await api(`/users/${id}`, memberSchema, { method: 'PATCH', body });
      return t`Saved ${email}`;
    });
  };
  const invite = (email: string, role: string) => {
    change(async () => {
      await api('/invitations', z.undefined(), { method: 'POST', body: { email, role } });
      return t`Invitation sent to ${email}`;
    });
  };
  const cancel = ({ id, email }: Invitation) => {
    change(async () => {
      await api(`/invitations/${id}/cancel`, z.undefined(), { method: 'POST' });
      return t`Cancelled the invitation of ${email}`;
    });
  };

  return (
    <>
      <h1>{t`Users`}</h1>
      <h2>{t`Invite someone`}</h2>
      <form
        className="row"
        onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          invite(z.string().parse(form.get('email')), z.string().parse(form.get('role')));
          event.currentTarget.reset();
        }}
      >
        <label>
          {t`Email`}
          <input name="email" type="email" autoComplete="off" required />
        </label>
        <RoleSelect label={t`Role`} name="role" />
        <button disabled={busy}>{t`Send invitation`}</button>
      </form>
      <Messages notice={notice} error={error} />

      <h2>{t`People`}</h2>
      <ul className="records" aria-busy={!people}>
        {people?.users.map((user) => (
          <li key={user.id}>
            <span className="grow">{user.email}{!user.active && t` (deactivated)`}</span>
            <RoleSelect
              label={t`Role of ${user.email}`}
              value={user.role}
              disabled={busy}
              onChange={(role) => { update(user, { role }); }}
            />
            <button
              type="button"
              className="undo"
              disabled={busy}
              aria-label={user.active ? t`Deactivate ${user.email}` : t`Activate ${user.email}`}
              onClick={() => { update(user, { active: !user.active }); }}
            >
              {user.active ? t`Deactivate` : t`Activate`}
            </button>
          </li>
        ))}
      </ul>

      {people && people.invited.length > 0 && (
        <>
          <h2>{t`Waiting to join`}</h2>
          <ul className="records">
            {people.invited.map((invitation) => {
              const { id, email, role, expiresAt } = invitation;
              return (
                <li key={id}>
                  <span className="grow">
                    {t`${email} as ${term(role)}, until ${new Date(expiresAt).toLocaleDateString(locale)}`}
                  </span>
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={t`Send again to ${email}`}
                    onClick={() => { invite(email, role); }}
                  >
                    {t`Send again`}
                  </button>
                  <button
                    type="button"
                    className="undo"
                    disabled={busy}
                    aria-label={t`Cancel ${email}`}
                    onClick={() => { cancel(invitation); }}
                  >
                    {t`Cancel`}
                  </button>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </>
  );
}
