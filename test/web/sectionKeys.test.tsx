// R5T8-3: a section whose page goes on to another person starts anew: nothing
// typed, ticked or said for the first is shown, sent or saved for the second.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { User } from '../../src/web/api';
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
