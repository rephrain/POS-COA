import { sessionSchema, totpSetupSchema, type SessionState } from '@pos/shared';
import { useState, type ReactNode } from 'react';
import { encode } from 'uqr';
import type { z } from 'zod';
import { api, ApiRequestError } from './api.ts';

interface Step {
  onDone: (session: SessionState) => void;
  onSignOut: () => Promise<void>;
}

/** Runs one request at a time and keeps its error message. */
function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (cause) {
      setError(
        cause instanceof ApiRequestError ? cause.message : 'Cannot reach the server. Try again.',
      );
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

function Page({ title, error, children }: { title: string; error: string | null; children: ReactNode }) {
  return (
    <main className="narrow">
      <h1>{title}</h1>
      {children}
      {error && <p role="alert">{error}</p>}
    </main>
  );
}

function SignOutButton({ onSignOut }: Pick<Step, 'onSignOut'>) {
  const { busy, error, run } = useAction();
  return (
    <>
      <button type="button" className="plain" disabled={busy} onClick={() => void run(onSignOut)}>
        Use another account
      </button>
      {error && <p role="alert">{error}</p>}
    </>
  );
}

export function Login({ onDone }: Pick<Step, 'onDone'>) {
  const { busy, error, run } = useAction();
  const submit = (form: FormData) =>
    run(async () => {
      const body = { email: form.get('email'), password: form.get('password') };
      onDone(await api('/login', sessionSchema, { method: 'POST', body }));
    });
  return (
    <Page title="Sign in" error={error}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit(new FormData(event.currentTarget));
        }}
      >
        <label>
          Email
          <input name="email" type="email" autoComplete="username" required autoFocus />
        </label>
        <label>
          Password
          <input name="password" type="password" autoComplete="current-password" required />
        </label>
        <button disabled={busy}>Sign in</button>
      </form>
    </Page>
  );
}

function CodeForm({ label, onDone }: { label: string } & Pick<Step, 'onDone'>) {
  const { busy, error, run } = useAction();
  const submit = (form: FormData) =>
    run(async () => {
      const body = { code: form.get('code') };
      onDone(await api('/totp/verify', sessionSchema, { method: 'POST', body }));
    });
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void submit(new FormData(event.currentTarget));
      }}
    >
      <label>
        6-digit code
        <input
          name="code"
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="[0-9 ]{6,7}"
          title="6 digits"
          required
          autoFocus
        />
      </label>
      <button disabled={busy}>{label}</button>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}

function RecoveryForm({ onDone }: Pick<Step, 'onDone'>) {
  const { busy, error, run } = useAction();
  const submit = (form: FormData) =>
    run(async () => {
      const body = { code: form.get('code') };
      onDone(await api('/totp/recover', sessionSchema, { method: 'POST', body }));
    });
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void submit(new FormData(event.currentTarget));
      }}
    >
      <label>
        Recovery code
        <input name="code" autoComplete="off" autoCapitalize="characters" required autoFocus />
      </label>
      <button disabled={busy}>Continue</button>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}

export function TwoFactor({ onDone, onSignOut }: Step) {
  const [recovering, setRecovering] = useState(false);
  return (
    <Page title="Two-factor sign-in" error={null}>
      {recovering ? (
        <>
          <p>Enter one of your saved recovery codes. You will then set up a new authenticator.</p>
          <RecoveryForm onDone={onDone} />
        </>
      ) : (
        <>
          <p>Enter the current code from your authenticator app.</p>
          <CodeForm label="Continue" onDone={onDone} />
        </>
      )}
      <button type="button" className="plain" onClick={() => { setRecovering(!recovering); }}>
        {recovering ? 'Use the authenticator app' : 'Lost your authenticator?'}
      </button>
      <SignOutButton onSignOut={onSignOut} />
    </Page>
  );
}

function QrCode({ text }: { text: string }) {
  const { data, size } = encode(text, { border: 2 });
  const path = data
    .flatMap((row, y) => row.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : '')))
    .join('');
  return (
    <svg className="qr" viewBox={`0 0 ${size} ${size}`} role="img" aria-label="QR code for setup">
      <path d={path} />
    </svg>
  );
}

export function SetUpTwoFactor({ onDone, onSignOut }: Step) {
  const { busy, error, run } = useAction();
  const [setup, setSetup] = useState<z.infer<typeof totpSetupSchema> | null>(null);
  const [saved, setSaved] = useState(false);
  const start = () =>
    run(async () => {
      setSetup(await api('/totp', totpSetupSchema, { method: 'POST' }));
    });
  return (
    <Page title="Set up two-factor sign-in" error={error}>
      {setup && !saved && (
        <>
          <p>
            Save these recovery codes somewhere safe. If you lose your phone, each one lets you in
            once. They are not shown again.
          </p>
          <ul className="codes">
            {setup.recoveryCodes.map((code) => (
              <li key={code}>
                <code>{code}</code>
              </li>
            ))}
          </ul>
          <button type="button" onClick={() => { setSaved(true); }}>I have saved them</button>
        </>
      )}
      {setup && saved && (
        <>
          <p>Scan this with your authenticator app, then enter the code it shows.</p>
          <QrCode text={setup.uri} />
          <p>
            Cannot scan? Enter this key: <code>{setup.secret.match(/.{1,4}/g)?.join(' ')}</code>
          </p>
          <CodeForm label="Turn on" onDone={onDone} />
        </>
      )}
      {!setup && (
        <>
          <p>Your account needs a second step at sign-in. You need an authenticator app on your phone.</p>
          <button type="button" disabled={busy} onClick={() => void start()}>Start setup</button>
        </>
      )}
      <SignOutButton onSignOut={onSignOut} />
    </Page>
  );
}

export function ChooseCompany({
  tenants,
  onDone,
  onSignOut,
}: Step & { tenants: SessionState['tenants'] }) {
  const { busy, error, run } = useAction();
  const choose = (tenantId: string) =>
    run(async () => {
      onDone(await api('/session/tenant', sessionSchema, { method: 'PUT', body: { tenantId } }));
    });
  return (
    <Page title="Choose a company" error={error}>
      {tenants.length === 0 && <p>Your account has no company. Ask an owner to invite you.</p>}
      {tenants.map(({ id, name }) => (
        <button key={id} type="button" disabled={busy} onClick={() => void choose(id)}>
          {name}
        </button>
      ))}
      <SignOutButton onSignOut={onSignOut} />
    </Page>
  );
}
