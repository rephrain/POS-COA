import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';
import { App } from './app.tsx';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function open(path: string, response: Response) {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
  render(<MemoryRouter initialEntries={[path]}><App /></MemoryRouter>);
}

test('shows when the server is reachable', async () => {
  open('/', Response.json({ status: 'ok' }));
  expect(await screen.findByText('Connected to the server')).toBeTruthy();
});

test('shows when the server is failing', async () => {
  open('/', new Response('Bad gateway', { status: 502 }));
  expect(await screen.findByText(/Cannot reach the server/)).toBeTruthy();
});

test('unknown pages offer a way back', () => {
  open('/nope', Response.json({ status: 'ok' }));
  expect(screen.getByRole('heading', { name: 'Page not found' })).toBeTruthy();
});
