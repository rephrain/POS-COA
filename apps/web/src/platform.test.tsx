import type { PlatformTenant, SessionState } from '@pos/shared';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from './app.tsx';

const uuid = () => crypto.randomUUID();
const signedIn = (change: Partial<SessionState> = {}): SessionState =>
  ({ status: 'tenant_required', email: 'boss@example.com', tenant: null, tenants: [], platformAdmin: true, ...change });
const shop = (change: Partial<PlatformTenant> = {}): PlatformTenant => ({
  id: uuid(), name: 'Toko Maju', owners: ['ani@example.com'], createdAt: '2027-01-02T00:00:00.000Z',
  suspendedAt: null, exportedAt: null, askedAt: null, deletableFrom: null, ...change,
});
const SUSPENDED = { suspendedAt: '2026-10-01T05:00:00.000Z', askedAt: '2026-10-02T05:00:00.000Z' };

let session: SessionState;
let companies: PlatformTenant[];
let sent: { path: string; body: unknown }[];
let refuse: string | null;
beforeEach(() => {
  session = signedIn();
  companies = [shop()];
  sent = [];
  refuse = null;
  vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => {
    const path = url.replace('/api/v1', '').replace(/\?.*/, '');
    if (init.method === 'POST') {
      sent.push({ path: path.replace(companies[0]?.id ?? '', ':id'), body: init.body ? JSON.parse(init.body as string) as unknown : null });
      if (refuse) return Promise.resolve(Response.json({ code: 'x', message: refuse }, { status: 422 }));
      return Promise.resolve(path.endsWith('/delete') ? new Response(null, { status: 204 }) : Response.json(companies[0]));
    }
    return Promise.resolve(Response.json(path === '/session' ? session : { items: companies, nextCursor: null }));
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const open = (path: string) => render(<MemoryRouter initialEntries={[path]}><App /></MemoryRouter>);
const click = async (name: string) => { fireEvent.click(await screen.findByRole('button', { name })); };

test('an administrator without a company gets to the platform and suspends with a reason', async () => {
  open('/');
  fireEvent.click(await screen.findByRole('link', { name: 'Manage all companies' }));
  expect(await screen.findByText(/Active since/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Delete Toko Maju' })).toBeNull();

  const prompt = vi.spyOn(window, 'prompt').mockReturnValueOnce(' ').mockReturnValue('Not paid');
  await click('Suspend Toko Maju');
  expect(sent).toEqual([]);
  await click('Suspend Toko Maju');
  expect(await screen.findByText('Suspended Toko Maju')).toBeTruthy();
  expect(prompt).toHaveBeenCalledTimes(2);
  expect(sent).toEqual([{ path: '/platform/tenants/:id/suspend', body: { reason: 'Not paid' } }]);
});

test('owners are asked to download, and a suspended company can be resumed but not deleted yet', async () => {
  companies = [shop({ ...SUSPENDED, deletableFrom: '2999-01-01T00:00:00.000Z' })];
  open('/platform');
  expect(await screen.findByText(/Suspended on .*data never downloaded, can be deleted from/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Delete Toko Maju' })).toBeNull();
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
  await click('Ask the owners of Toko Maju to download their data');
  expect(sent).toEqual([]);
  await click('Ask the owners of Toko Maju to download their data');
  expect(await screen.findByText(/Asked the owners/)).toBeTruthy();
  expect(confirm).toHaveBeenLastCalledWith('Send an email to ani@example.com?');
  vi.spyOn(window, 'prompt').mockReturnValue('Paid');
  await click('Resume Toko Maju');
  expect(await screen.findByText('Resumed Toko Maju')).toBeTruthy();
  expect(sent.map(({ path }) => path)).toEqual(['/platform/tenants/:id/export', '/platform/tenants/:id/resume']);
});

test('deleting asks for the name and a reason, and keeps the form when it is refused', async () => {
  companies = [shop({ ...SUSPENDED, deletableFrom: '2026-11-01T00:00:00.000Z' })];
  open('/platform');
  await click('Delete Toko Maju');
  expect(screen.getByText(/cannot be undone/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Type the name of the company'), { target: { value: 'Toko Maju' } });
  fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Closed' } });
  refuse = 'Not today';
  await click('Delete for good');
  expect((await screen.findByRole('alert')).textContent).toBe('Not today');
  refuse = null;
  await click('Delete for good');
  expect(await screen.findByText('Deleted Toko Maju')).toBeTruthy();
  expect(sent[1]).toEqual({ path: '/platform/tenants/:id/delete', body: { name: 'Toko Maju', reason: 'Closed' } });
  expect(screen.queryByText(/cannot be undone/)).toBeNull();
});

test('finds companies by owner', async () => {
  companies = [shop(), shop({ name: 'Warung', owners: ['budi@example.com'] })];
  open('/platform');
  await screen.findByText('Warung');
  fireEvent.change(screen.getByLabelText('Find by name or owner'), { target: { value: 'BUDI' } });
  expect(screen.getAllByRole('listitem')).toHaveLength(1);
  expect(screen.getByText('Warung')).toBeTruthy();
});

test('other people get no list and no link', async () => {
  const tenant = { id: uuid(), name: 'Shop', role: 'owner' as const };
  session = signedIn({ status: 'ready', tenant, tenants: [tenant], platformAdmin: false });
  open('/platform');
  expect(await screen.findByText('Only platform administrators can manage companies.')).toBeTruthy();
  cleanup();
  open('/');
  await screen.findByRole('heading', { name: 'Shop' });
  expect(screen.queryByRole('link', { name: 'Platform' })).toBeNull();
  expect(screen.queryByText(/This company is suspended/)).toBeNull();
});

test.each([['owner', true], ['cashier', false]] as const)('a suspended company says so to the %s', async (role, downloads) => {
  const tenant = { id: uuid(), name: 'Shop', role, suspended: true };
  session = signedIn({ status: 'ready', tenant, tenants: [tenant] });
  open('/');
  expect(await screen.findByText(/This company is suspended/)).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Download all data' }) !== null).toBe(downloads);
  expect(screen.getByRole('link', { name: 'Platform' })).toBeTruthy();
});

test('an administrator who suspends their own company sees that at once in the company', async () => {
  const tenant = { id: uuid(), name: 'Shop', role: 'owner' as const };
  session = signedIn({ status: 'ready', tenant, tenants: [tenant] });
  open('/platform');
  await screen.findByText('Toko Maju');
  const suspended = { ...tenant, suspended: true };
  session = { ...session, tenant: suspended, tenants: [suspended] };
  fireEvent.click(screen.getByRole('link', { name: 'My company' }));
  expect(await screen.findByText(/This company is suspended/)).toBeTruthy();
});
