import { can } from '@pos/shared';
import { useState } from 'react';
import { Link, Outlet, Route, Routes } from 'react-router';
import { AcceptInvitation, ForgotPassword, ResetPassword } from './email-links.tsx';
import { SessionGate, useSession } from './session.tsx';
import { Users } from './users.tsx';

function Layout() {
  const { email, tenant, signOut } = useSession();
  const [failed, setFailed] = useState(false);
  return (
    <>
      <header>
        <Link to="/" className="brand">{tenant.name}</Link>
        {can(tenant.role, 'administer') && <Link to="/users">Users</Link>}
        <span>{email}</span>
        <button type="button" onClick={() => { signOut().catch(() => { setFailed(true); }); }}>
          Sign out
        </button>
      </header>
      {failed && <p role="alert">Could not sign out. Try again.</p>}
      <main>
        <Outlet />
      </main>
    </>
  );
}

function Home() {
  const { tenant } = useSession();
  return (
    <>
      <h1>{tenant.name}</h1>
      <p>You are signed in as {tenant.role}.</p>
    </>
  );
}

function NotFound() {
  return (
    <>
      <h1>Page not found</h1>
      <Link to="/">Go to the start page</Link>
    </>
  );
}

export function App() {
  return (
    <Routes>
      <Route path="forgot-password" element={<ForgotPassword />} />
      <Route path="reset-password" element={<ResetPassword />} />
      <Route path="accept-invitation" element={<AcceptInvitation />} />
      <Route element={<SessionGate><Layout /></SessionGate>}>
        <Route index element={<Home />} />
        <Route path="users" element={<Users />} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
