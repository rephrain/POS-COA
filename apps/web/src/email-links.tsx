import { invitationDetailsSchema } from '@pos/shared';
import { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router';
import { z } from 'zod';
import { api, ApiRequestError } from './api.ts';
import { Page, useAction } from './form.tsx';

// Pages opened from an email. The token is in the URL fragment, which browsers never send.
const useLinkToken = () => useLocation().hash.slice(1);
const noContent = z.undefined();

export function ForgotPassword() {
  const { busy, error, run } = useAction();
  const [sentTo, setSentTo] = useState<string | null>(null);
  if (sentTo) {
    return (
      <Page title="Check your email" error={null}>
        <p>If {sentTo} has an account, a link to reset the password is on its way.</p>
        <Link to="/">Back to sign in</Link>
      </Page>
    );
  }
  return (
    <Page title="Reset your password" error={error}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const email = z.string().parse(new FormData(event.currentTarget).get('email'));
          void run(async () => {
            await api('/password-reset', noContent, { method: 'POST', body: { email } });
            setSentTo(email);
          });
        }}
      >
        <label>
          Email
          <input name="email" type="email" autoComplete="username" required autoFocus />
        </label>
        <button disabled={busy}>Send link</button>
      </form>
      <Link to="/">Back to sign in</Link>
    </Page>
  );
}

function NewPassword({ label, busy, onSubmit }: {
  label: string;
  busy: boolean;
  onSubmit: (password: string) => void;
}) {
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit(z.string().parse(new FormData(event.currentTarget).get('password')));
      }}
    >
      <label>
        New password
        <input
          name="password"
          type="password"
          autoComplete="new-password"
          minLength={12}
          maxLength={200}
          aria-describedby="password-rule"
          required
          autoFocus
        />
      </label>
      <small id="password-rule">At least 12 characters</small>
      <button disabled={busy}>{label}</button>
    </form>
  );
}

export function ResetPassword() {
  const token = useLinkToken();
  const { busy, error, run } = useAction();
  const [done, setDone] = useState(false);
  if (done) {
    return (
      <Page title="Password changed" error={null}>
        <p>You are signed out on all devices.</p>
        <Link to="/">Sign in</Link>
      </Page>
    );
  }
  const submit = (password: string) =>
    void run(async () => {
      const body = { token, password };
      await api('/password-reset/confirm', noContent, { method: 'POST', body });
      setDone(true);
    });
  return (
    <Page title="Choose a new password" error={error}>
      <NewPassword label="Change password" busy={busy} onSubmit={submit} />
      <Link to="/forgot-password">Send a new link</Link>
    </Page>
  );
}

export function AcceptInvitation() {
  const token = useLinkToken();
  const { busy, error, run } = useAction();
  const [invitation, setInvitation] = useState<z.infer<typeof invitationDetailsSchema> | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  useEffect(() => {
    const options = { method: 'POST', body: { token } } as const;
    api('/invitations/lookup', invitationDetailsSchema, options).then(
      setInvitation,
      (cause: unknown) => {
        const invalid = cause instanceof ApiRequestError && cause.error.code === 'invalid_link';
        setProblem(
          invalid
            ? 'This invitation has expired or was already used. Ask for a new one.'
            : 'Cannot open the invitation. Reload to try again.',
        );
      },
    );
  }, [token]);

  if (problem) return <Page title="Invitation" error={problem}><Link to="/">Sign in</Link></Page>;
  if (!invitation) return <main aria-busy="true" />;
  const { company, email, needsPassword } = invitation;
  if (done) {
    return (
      <Page title={`You joined ${company}`} error={null}>
        <Link to="/">Sign in as {email}</Link>
      </Page>
    );
  }
  const accept = (password?: string) =>
    void run(async () => {
      const body = { token, password };
      await api('/invitations/accept', noContent, { method: 'POST', body });
      setDone(true);
    });
  return (
    <Page title={`Join ${company}`} error={error}>
      {needsPassword ? (
        <>
          <p>Choose a password for {email}.</p>
          <NewPassword label="Join" busy={busy} onSubmit={accept} />
        </>
      ) : (
        <>
          <p>You will join with your existing account, {email}.</p>
          <button type="button" disabled={busy} onClick={() => { accept(); }}>Join</button>
        </>
      )}
    </Page>
  );
}
