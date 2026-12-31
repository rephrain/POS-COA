import { healthSchema } from '@pos/shared';
import { useEffect, useState } from 'react';
import { Link, Outlet, Route, Routes } from 'react-router';
import { api } from './api.ts';

function Layout() {
  return (
    <>
      <header>
        <Link to="/">POS</Link>
      </header>
      <main>
        <Outlet />
      </main>
    </>
  );
}

function Home() {
  const [status, setStatus] = useState('Connecting to the server…');
  useEffect(() => {
    api('/health', healthSchema).then(
      () => { setStatus('Connected to the server'); },
      () => { setStatus('Cannot reach the server. Reload to try again.'); },
    );
  }, []);
  return (
    <>
      <h1>Welcome</h1>
      <p role="status">{status}</p>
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
      <Route element={<Layout />}>
        <Route index element={<Home />} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
