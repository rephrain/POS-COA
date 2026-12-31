import { useState } from 'react';
import { Link, Outlet, Route, Routes } from 'react-router';
import { SessionGate, useSession } from './session.tsx';

function Layout() {
  const { email, tenant, signOut } = useSession();
  const [failed, setFailed] = useState(false);
  return (
    <>
      <header>
        <Link to="/">{tenant.name}</Link>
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
    <SessionGate>
      <Routes>
        <Route element={<Layout />}>
          <Route index element={<Home />} />
          <Route path="*" element={<NotFound />} />
        </Route>
      </Routes>
    </SessionGate>
  );
}
