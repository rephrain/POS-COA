import {
  invitationSchema,
  listResponseSchema,
  memberSchema,
  roleSchema,
  type Member,
  type Role,
} from '@pos/shared';
import { useCallback, useEffect, useState } from 'react';
import { z } from 'zod';
import { api } from './api.ts';
import { useAction } from './form.tsx';

const members = listResponseSchema(memberSchema);
const invitations = listResponseSchema(invitationSchema);
type Invitation = z.infer<typeof invitationSchema>;

/** Loads every page of a list of people. A company has few enough to show at once. */
async function loadAll<T>(
  path: string,
  schema: z.ZodType<{ items: T[]; nextCursor: string | null }>,
): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | null = null;
  do {
    const query: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
    const page: { items: T[]; nextCursor: string | null } = await api(
      `${path}?limit=200${query}`,
      schema,
    );
    all.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return all;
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
  const { busy, error, run } = useAction();
  const [people, setPeople] = useState<{ users: Member[]; invited: Invitation[] } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [users, invited] = await Promise.all([
      loadAll('/users', members),
      loadAll('/invitations', invitations),
    ]);
    setPeople({ users, invited });
  }, []);
  useEffect(() => {
    void run(load);
    // `run` only reports progress and errors, so it does not decide when to load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load]);

  /** Makes a change, then shows the current state, also when the change was refused. */
  const change = (work: () => Promise<string>) => {
    setNotice(null);
    void run(async () => {
      try {
        setNotice(await work());
      } finally {
        await load();
      }
    });
  };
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
      <ul className="people" aria-busy={!people}>
        {people?.users.map((user) => (
          <li key={user.id}>
            <span className="email">{user.email}{!user.active && ' (deactivated)'}</span>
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
          <ul className="people">
            {people.invited.map((invitation) => {
              const { id, email, role, expiresAt } = invitation;
              return (
                <li key={id}>
                  <span className="email">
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
