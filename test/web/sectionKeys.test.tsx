// R5T8-1, -3, -4: a section whose page goes on to another person or workspace starts anew: nothing
// typed, ticked or said for the first is shown, sent or saved for the second.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { User } from '../../src/web/api';
import { Workspace } from '../../src/web/pages';
import { UserPage } from '../../src/web/people';

const dana = { id: 'u1', login: 'dana', name: 'Dana Whitfield', admin: true, groups: [] };
const person = (id: string, login: string, name: string) => ({
  ...dana,
  id,
  login,
  name,
  admin: false,
});
let spaces: Record<string, Record<string, unknown>>;
let sent: { key: string; body: unknown }[];
beforeEach(() => {
  sent = [];
  spaces = {
    network: { id: 'w1', key: 'network', name: 'Network team', level: 'admin', selfApprove: true },
    datacentre: { id: 'w2', key: 'datacentre', name: 'Datacentre', level: 'admin' },
  };
  window.scrollTo = () => undefined;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const path = url.replace('/api/v2', '');
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const space = /^\/workspaces\/(\w+)$/.exec(path)?.[1];
    if (init.method) sent.push({ key: `${init.method} ${path}`, body });
    if (space && init.method === 'PATCH') spaces[space] = { ...spaces[space], ...body };
    const people = {
      '/users/u2': person('u2', 'olga', 'Olga Novak'),
      '/users/u3': person('u3', 'nina', 'Nina Petrov'),
      '/users/u2/access': { workspaces: [] },
      '/users/u3/access': { workspaces: [] },
    } as Record<string, unknown>;
    const answer = space ? spaces[space] : (people[path] ?? []);
    return { ok: true, status: 200, json: async () => answer } as Response;
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const me = dana as unknown as User;

it('R5T8-3: a password typed for one person is not there for the next', async () => {
  const { rerender } = render(<UserPage id="u2" me={me} />);
  const box = () => screen.findByLabelText('New password') as Promise<HTMLInputElement>;
  fireEvent.change(await box(), { target: { value: 'typed-for-olga-42' } });
  rerender(<UserPage id="u3" me={me} />);
  await screen.findByRole('heading', { name: 'Nina Petrov' });
  expect((await box()).value).toBe('');
});

it('R5T8-1: the access switches are the workspace on show', async () => {
  const { rerender } = render(<Workspace me={me} workspace="network" tab="-/access" />);
  const box = () =>
    screen.findByRole('checkbox', {
      name: 'Who launched a run may decide its approvals',
    }) as Promise<HTMLInputElement>;
  expect((await box()).checked).toBe(true);
  rerender(<Workspace me={me} workspace="datacentre" tab="-/access" />);
  await screen.findByRole('heading', { name: 'Datacentre' });
  expect((await box()).checked).toBe(false);
});

it('R5T8-1: a switch saved is still on after another tab', async () => {
  const page = (tab: '' | '-/access') => <Workspace me={me} workspace="datacentre" tab={tab} />;
  const { rerender } = render(page('-/access'));
  const box = () =>
    screen.findByRole('checkbox', {
      name: 'Who launched a run may decide its approvals',
    }) as Promise<HTMLInputElement>;
  fireEvent.click(await box());
  await screen.findByText(/^Saved: .* on\.$/);
  rerender(page(''));
  await waitFor(() => expect(screen.queryByRole('checkbox')).toBeNull());
  rerender(page('-/access'));
  expect((await box()).checked).toBe(true);
});

it.each([
  ['credentials', 'Add credential'],
  ['environments', 'Add environment'],
  ['inventories', 'Add inventory'],
] as const)('R5T8-4: the open form of %s does not move to another workspace', async (tab, add) => {
  const { rerender } = render(<Workspace me={me} workspace="network" tab={`-/${tab}`} />);
  fireEvent.click(await screen.findByRole('button', { name: add }));
  const name = await screen.findByLabelText('Name');
  fireEvent.change(name, { target: { value: 'net-admin' } });
  rerender(<Workspace me={me} workspace="datacentre" tab={`-/${tab}`} />);
  await screen.findByRole('heading', { name: 'Datacentre' });
  expect(screen.queryByLabelText('Name')).toBeNull();
});
