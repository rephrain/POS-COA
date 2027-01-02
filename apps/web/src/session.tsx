import { sessionSchema, type SessionState } from '@pos/shared';
import { createContext, use, useCallback, useEffect, useState, type ReactNode } from 'react';
import { z } from 'zod';
import { api, ApiRequestError } from './api.ts';
import { Page } from './form.tsx';
import { t } from './language.ts';
import { ChooseCompany, Login, SetUpTwoFactor, TwoFactor } from './sign-in.tsx';

interface SignedIn {
  email: string;
  tenant: NonNullable<SessionState['tenant']>;
  signOut: () => Promise<void>;
  platformAdmin: boolean;
}

const SessionContext = createContext<SignedIn | null>(null);

export function useSession(): SignedIn {
  const session = use(SessionContext);
  if (!session) throw new Error('useSession needs a signed-in user');
  return session;
}

type View = 'loading' | 'failed' | 'visitor' | 'signed_out' | SessionState;

/** Kept in the browser while someone is signed in, so that they do not see the public page first. */
const PLACE = 'signed-in';

interface GateProps {
  children: ReactNode;
  /** Shown instead, also to people without a company. For the screens of platform administrators. */
  platform?: (session: Omit<SignedIn, 'tenant'>) => ReactNode;
  /** Shown to people who are not signed in, before they ask to sign in. */
  visitor?: ReactNode;
}

/** Shows the sign-in steps until the session is ready, then the app. */
export function SessionGate({ children, platform, visitor }: GateProps) {
  const [view, setView] = useState<View>('loading');

  const load = useCallback(() => {
    api('/session', sessionSchema).then(setView, (error: unknown) => {
      const signedOut = error instanceof ApiRequestError && error.status === 401;
      if (signedOut) localStorage.removeItem(PLACE);
      setView(signedOut ? 'visitor' : 'failed');
    });
  }, []);
  useEffect(load, [load]);

  const signedIn = typeof view === 'object';
  useEffect(() => {
    if (signedIn) localStorage.setItem(PLACE, 'yes');
  }, [signedIn]);

  const signOut = async () => {
    await api('/logout', z.undefined(), { method: 'POST' });
    localStorage.removeItem(PLACE);
    setView('signed_out');
  };

  if (visitor && (view === 'visitor' || (view === 'loading' && !localStorage.getItem(PLACE)))) return visitor;
  if (view === 'loading') return <div className="app"><main aria-busy="true" /></div>;
  if (view === 'failed') {
    return (
      <Page title={t`Cannot reach the server`} error={null}>
        <p>{t`Check your connection, then try again.`}</p>
        <button type="button" onClick={load}>{t`Try again`}</button>
      </Page>
    );
  }
  if (view === 'visitor' || view === 'signed_out') return <Login onDone={setView} />;
  if (view.status === 'totp_required') return <TwoFactor onDone={setView} onSignOut={signOut} />;
  if (view.status === 'totp_setup_required') {
    return <SetUpTwoFactor onDone={setView} onSignOut={signOut} />;
  }
  const session = { email: view.email, signOut, platformAdmin: view.platformAdmin ?? false };
  if (platform) return platform(session);
  if (!view.tenant) {
    return (
      <ChooseCompany
        tenants={view.tenants}
        platformAdmin={session.platformAdmin}
        onDone={setView}
        onSignOut={signOut}
      />
    );
  }
  return (
    <SessionContext value={{ ...session, tenant: view.tenant }}>
      {children}
    </SessionContext>
  );
}
