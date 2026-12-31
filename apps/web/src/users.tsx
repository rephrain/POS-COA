import {
  invitationSchema,
  listResponseSchema,
  memberSchema,
  roleSchema,
  type Member,
  type Role,
} from '@pos/shared';
import { z } from 'zod';
import { api } from './api.ts';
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
        <option key={role} value={role}>{role.charAt(0).toUpperCase() + role.slice(1)}</option>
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
      return `Saved ${email}`;
    });
  };
  const invite = (email: string, role: string) => {
    change(async () => {
      await api('/invitations', z.undefined(), { method: 'POST', body: { email, role } });
      return `Invitation sent to ${email}`;
    });
  };
  const cancel = ({ id, email }: Invitation) => {
    change(async () => {
      await api(`/invitations/${id}/cancel`, z.undefined(), { method: 'POST' });
      return `Cancelled the invitation of ${email}`;
    });
  };

  return (
    <>
      <h1>Users</h1>
      <h2>Invite someone</h2>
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
          Email
          <input name="email" type="email" autoComplete="off" required />
        </label>
        <RoleSelect label="Role" name="role" />
        <button disabled={busy}>Send invitation</button>
      </form>
      <p role="status">{notice}</p>
      {error && <p role="alert">{error}</p>}

      <h2>People</h2>
      <ul className="records" aria-busy={!people}>
        {people?.users.map((user) => (
          <li key={user.id}>
            <span className="grow">{user.email}{!user.active && ' (deactivated)'}</span>
            <RoleSelect
              label={`Role of ${user.email}`}
              value={user.role}
              disabled={busy}
              onChange={(role) => { update(user, { role }); }}
            />
            <button
              type="button"
              disabled={busy}
              aria-label={`${user.active ? 'Deactivate' : 'Activate'} ${user.email}`}
              onClick={() => { update(user, { active: !user.active }); }}
            >
              {user.active ? 'Deactivate' : 'Activate'}
            </button>
          </li>
        ))}
      </ul>

      {people && people.invited.length > 0 && (
        <>
          <h2>Waiting to join</h2>
          <ul className="records">
            {people.invited.map((invitation) => {
              const { id, email, role, expiresAt } = invitation;
              return (
                <li key={id}>
                  <span className="grow">
                    {email} as {role}, until {new Date(expiresAt).toLocaleDateString()}
                  </span>
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={`Send again to ${email}`}
                    onClick={() => { invite(email, role); }}
                  >
                    Send again
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={`Cancel ${email}`}
                    onClick={() => { cancel(invitation); }}
                  >
                    Cancel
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
