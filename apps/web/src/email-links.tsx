import { invitationDetailsSchema, signupDetailsSchema } from '@pos/shared';
import { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router';
import { z } from 'zod';
import { api, ApiRequestError } from './api.ts';
import { LanguageSelect, Page, useAction } from './form.tsx';
import { language, locale, t } from './language.ts';

// Pages opened from an email. The token is in the URL fragment, which browsers never send.
const useLinkToken = () => useLocation().hash.slice(1);
const noContent = z.undefined();

/** Asks for an email address and sends a link to it. */
function RequestLink(props: { title: string; path: string; intro?: string; sent: (email: string) => string }) {
  const { title, path, intro, sent } = props;
  const { busy, error, run } = useAction();
  const [sentTo, setSentTo] = useState<string | null>(null);
  if (sentTo) {
    return (
      <Page title={t`Check your email`} error={null}>
        <p>{sent(sentTo)}</p>
        <Link to="/sign-in">{t`Back to sign in`}</Link>
      </Page>
    );
  }
  return (
    <Page title={title} error={error}>
      {intro && <p>{intro}</p>}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const email = z.string().parse(new FormData(event.currentTarget).get('email'));
          void run(async () => {
            await api(path, noContent, { method: 'POST', body: { email, language } });
            setSentTo(email);
          });
        }}
      >
        <label>
          {t`Email`}
          <input name="email" type="email" autoComplete="username" required autoFocus />
        </label>
        <button disabled={busy}>{t`Send link`}</button>
      </form>
      <Link to="/sign-in">{t`Back to sign in`}</Link>
    </Page>
  );
}

export const ForgotPassword = () => (
  <RequestLink
    title={t`Reset your password`}
    path="/password-reset"
    sent={(email) => t`If ${email} has an account, a link to reset the password is on its way.`}
  />
);

export const SignUp = () => (
  <RequestLink
    title={t`Create a company`}
    path="/signup"
    intro={t`First we check your email address.`}
    sent={(email) => t`Open the link we sent to ${email} to continue.`}
  />
);

function PasswordField() {
  return (
    <>
      <label>
        {t`New password`}
        <input
          name="password"
          type="password"
          autoComplete="new-password"
          minLength={12}
          maxLength={200}
          aria-describedby="password-rule"
          required
        />
      </label>
      <small id="password-rule">{t`At least 12 characters`}</small>
    </>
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
      <PasswordField />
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
      <Page title={t`Password changed`} error={null}>
        <p>{t`You are signed out on all devices.`}</p>
        <Link to="/sign-in">{t`Sign in`}</Link>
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
    <Page title={t`Choose a new password`} error={error}>
      <NewPassword label={t`Change password`} busy={busy} onSubmit={submit} />
      <Link to="/forgot-password">{t`Send a new link`}</Link>
    </Page>
  );
}

/** Looks up what a link is for. Returns a page to show instead while there is nothing yet. */
function useLinkDetails<T extends z.ZodType>(path: string, schema: T, invalid: string) {
  const token = useLinkToken();
  const [details, setDetails] = useState<z.infer<T> | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    api(path, schema, { method: 'POST', body: { token } }).then(setDetails, (cause: unknown) => {
      const isInvalid = cause instanceof ApiRequestError && cause.error.code === 'invalid_link';
      setProblem(isInvalid ? invalid : t`Cannot open the link. Reload to try again.`);
    });
  }, [path, schema, token, invalid]);
  return { token, details, problem };
}

export function AcceptInvitation() {
  const { token, details, problem } = useLinkDetails(
    '/invitations/lookup',
    invitationDetailsSchema,
    t`This invitation has expired or was already used. Ask for a new one.`,
  );
  const { busy, error, run } = useAction();
  const [done, setDone] = useState(false);

  if (problem) return <Page title={t`Invitation`} error={problem}><Link to="/sign-in">{t`Sign in`}</Link></Page>;
  if (!details) return <main aria-busy="true" />;
  const { company, email, needsPassword } = details;
  if (done) {
    return (
      <Page title={t`You joined ${company}`} error={null}>
        <Link to="/sign-in">{t`Sign in as ${email}`}</Link>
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
    <Page title={t`Join ${company}`} error={error}>
      {needsPassword ? (
        <>
          <p>{t`Choose a password for ${email}.`}</p>
          <NewPassword label={t`Join`} busy={busy} onSubmit={accept} />
        </>
      ) : (
        <>
          <p>{t`You will join with your existing account, ${email}.`}</p>
          <button type="button" disabled={busy} onClick={() => { accept(); }}>{t`Join`}</button>
        </>
      )}
    </Page>
  );
}

const CURRENCIES = Intl.supportedValuesOf('currency');
const HERE = Intl.DateTimeFormat().resolvedOptions().timeZone;
// Some browsers leave their own zone, such as UTC, out of the list.
const TIME_ZONES = [...new Set([HERE, ...Intl.supportedValuesOf('timeZone')])].sort();
const currencyNames = new Intl.DisplayNames(locale, { type: 'currency' });

/** The usual decimals of a currency. The standard gives rupiah two, but nobody uses them. */
function usualDecimals(currency: string): number {
  if (currency === 'IDR') return 0;
  const format = new Intl.NumberFormat('en', { style: 'currency', currency });
  return format.resolvedOptions().maximumFractionDigits ?? 2;
}

export function CreateCompany() {
  const { token, details, problem } = useLinkDetails(
    '/signup/lookup',
    signupDetailsSchema,
    t`This link has expired or was already used.`,
  );
  const { busy, error, run } = useAction();
  const [currency, setCurrency] = useState('IDR');
  const [decimals, setDecimals] = useState(usualDecimals('IDR'));
  const [created, setCreated] = useState<string | null>(null);

  if (problem) {
    return (
      <Page title={t`Create a company`} error={problem}>
        <Link to="/signup">{t`Send a new link`}</Link>
      </Page>
    );
  }
  if (!details) return <main aria-busy="true" />;
  const { email, needsPassword } = details;
  if (created) {
    return (
      <Page title={t`${created} is ready`} error={null}>
        <p>{t`Owners sign in with a second step. Have an authenticator app ready on your phone.`}</p>
        <Link to="/sign-in">{t`Sign in as ${email}`}</Link>
      </Page>
    );
  }
  return (
    <Page title={t`Create a company`} error={error}>
      <p>{t`You will be the owner, as ${email}.`}</p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          const name = z.string().parse(form.get('name'));
          const company = { name, timezone: form.get('timezone'), currency, decimals, language: form.get('language') };
          const password = form.get('password') ?? undefined;
          void run(async () => {
            const body = { token, password, company };
            await api('/signup/complete', noContent, { method: 'POST', body });
            setCreated(name);
          });
        }}
      >
        <label>
          {t`Company name`}
          <input name="name" autoComplete="organization" maxLength={100} required autoFocus />
        </label>
        <LanguageSelect value={language} />
        <small>{t`For emails, receipts and the names of the first accounts. Everyone chooses the language of the screens on their own device.`}</small>
        <label>
          {t`Time zone`}
          <select name="timezone" defaultValue={HERE}>
            {TIME_ZONES.map((zone) => <option key={zone}>{zone}</option>)}
          </select>
        </label>
        <label>
          {t`Currency`}
          <select
            value={currency}
            onChange={({ target }) => {
              setCurrency(target.value);
              setDecimals(usualDecimals(target.value));
            }}
          >
            {CURRENCIES.map((code) => (
              <option key={code} value={code}>{code} {currencyNames.of(code)}</option>
            ))}
          </select>
        </label>
        <label>
          {t`Amounts look like`}
          <select value={decimals} onChange={({ target }) => { setDecimals(Number(target.value)); }}>
            {[0, 2, 3, 4].map((digits) => (
              <option key={digits} value={digits}>{(1000).toLocaleString(locale, { minimumFractionDigits: digits })}</option>
            ))}
          </select>
        </label>
        <small>{t`Time zone, currency and decimals cannot be changed later.`}</small>
        {needsPassword && <PasswordField />}
        <button disabled={busy}>{t`Create company`}</button>
      </form>
    </Page>
  );
}
