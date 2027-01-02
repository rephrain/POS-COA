import { sessionSchema, totpSetupSchema, type SessionState } from '@pos/shared';
import { useState } from 'react';
import { Link } from 'react-router';
import { encode } from 'uqr';
import type { z } from 'zod';
import { api } from './api.ts';
import { Page, useAction } from './form.tsx';
import { rich, t } from './language.ts';

interface Step {
  onDone: (session: SessionState) => void;
  onSignOut: () => Promise<void>;
}

function SignOutButton({ onSignOut }: Pick<Step, 'onSignOut'>) {
  const { busy, error, run } = useAction();
  return (
    <>
      <button type="button" className="plain" disabled={busy} onClick={() => void run(onSignOut)}>
        {t`Use another account`}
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
    <Page title={t`Sign in`} error={error}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit(new FormData(event.currentTarget));
        }}
      >
        <label>
          {t`Email`}
          <input name="email" type="email" autoComplete="username" required autoFocus />
        </label>
        <label>
          {t`Password`}
          <input name="password" type="password" autoComplete="current-password" required />
        </label>
        <button disabled={busy}>{t`Sign in`}</button>
      </form>
      <Link to="/forgot-password">{t`Forgot your password?`}</Link>
      <Link to="/signup">{t`Create a company`}</Link>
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
        {t`6-digit code`}
        <input
          name="code"
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="[0-9 ]{6,7}"
          title={t`6 digits`}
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
        {t`Recovery code`}
        <input name="code" autoComplete="off" autoCapitalize="characters" required autoFocus />
      </label>
      <button disabled={busy}>{t`Continue`}</button>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}

export function TwoFactor({ onDone, onSignOut }: Step) {
  const [recovering, setRecovering] = useState(false);
  return (
    <Page title={t`Two-factor sign-in`} error={null}>
      {recovering ? (
        <>
          <p>{t`Enter one of your saved recovery codes. You will then set up a new authenticator.`}</p>
          <RecoveryForm onDone={onDone} />
        </>
      ) : (
        <>
          <p>{t`Enter the current code from your authenticator app.`}</p>
          <CodeForm label={t`Continue`} onDone={onDone} />
        </>
      )}
      <button type="button" className="plain" onClick={() => { setRecovering(!recovering); }}>
        {recovering ? t`Use the authenticator app` : t`Lost your authenticator?`}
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
    <svg className="qr" viewBox={`0 0 ${size} ${size}`} role="img" aria-label={t`QR code for setup`}>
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
    <Page title={t`Set up two-factor sign-in`} error={error}>
      {setup && !saved && (
        <>
          <p>
            {t`Save these recovery codes somewhere safe. If you lose your phone, each one lets you in once. They are not shown again.`}
          </p>
          <ul className="codes">
            {setup.recoveryCodes.map((code) => (
              <li key={code}>
                <code>{code}</code>
              </li>
            ))}
          </ul>
          <button type="button" onClick={() => { setSaved(true); }}>{t`I have saved them`}</button>
        </>
      )}
      {setup && saved && (
        <>
          <p>{t`Scan this with your authenticator app, then enter the code it shows.`}</p>
          <QrCode text={setup.uri} />
          <p>
            {rich`Cannot scan? Enter this key: ${<code>{setup.secret.match(/.{1,4}/g)?.join(' ')}</code>}`}
          </p>
          <CodeForm label={t`Turn on`} onDone={onDone} />
        </>
      )}
      {!setup && (
        <>
          <p>{t`Your account needs a second step at sign-in. You need an authenticator app on your phone.`}</p>
          <button type="button" disabled={busy} onClick={() => void start()}>{t`Start setup`}</button>
        </>
      )}
      <SignOutButton onSignOut={onSignOut} />
    </Page>
  );
}

export function ChooseCompany({
  tenants,
  platformAdmin,
  onDone,
  onSignOut,
}: Step & { tenants: SessionState['tenants']; platformAdmin: boolean }) {
  const { busy, error, run } = useAction();
  const choose = (tenantId: string) =>
    run(async () => {
      onDone(await api('/session/tenant', sessionSchema, { method: 'PUT', body: { tenantId } }));
    });
  return (
    <Page title={t`Choose a company`} error={error}>
      {tenants.length === 0 && (
        <p>
          {rich`Your account has no company. Ask an owner to invite you, or ${<Link to="/signup">{t`create a company`}</Link>}.`}
        </p>
      )}
      {tenants.map(({ id, name }) => (
        <button key={id} type="button" disabled={busy} onClick={() => void choose(id)}>
          {name}
        </button>
      ))}
      {platformAdmin && <p><Link to="/platform">{t`Manage all companies`}</Link></p>}
      <SignOutButton onSignOut={onSignOut} />
    </Page>
  );
}
