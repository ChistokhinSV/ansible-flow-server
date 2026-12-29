// R6T6-1, R6T6-5: a page is one person's. Leaving it while a run is asked for asks first; somebody
// else signing in in another tab ends it.

import { readdirSync, readFileSync } from 'node:fs';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '../../src/web/app';
import { showPerson } from '../../src/web/person';

const person = (id: string, name: string) => ({ id, login: id, name, admin: true, groups: [] });
const run = {
  id: 'r1',
  number: 7,
  project: 'p1',
  flow: { file: 'flows/ntp.flow.yaml', name: 'NTP servers', key: 'ntp', version: 1 },
  commit: '9f2c1e7ab3d45c60e8a1f2b3c4d5e6f708192a3b',
  state: 'succeeded',
};
/** Who the browser is signed in as: one for all its tabs. */
let session: ReturnType<typeof person> | undefined;
let changes: { key: string; as: string | undefined }[];
let questions: string[];
let yes: boolean;

beforeEach(() => {
  session = person('dana', 'Dana Whitfield');
  changes = [];
  questions = [];
  yes = false;
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.scrollTo = () => undefined;
  vi.stubGlobal('confirm', (question: string) => {
    questions.push(question);
    return yes;
  });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${url.replace('/api/v2', '')}`;
    const as = (init.headers as Record<string, string> | undefined)?.['x-afs-person'];
    const reply = (status: number, body: unknown, headers = {}) =>
      new Response(status === 204 ? null : JSON.stringify(body), { status, headers });
    if (as && session && as !== session.id)
      return reply(409, { error: 'other_person', message: 'No' }, { 'x-afs-person': 'other' });
    if (!key.startsWith('GET')) changes.push({ key, as });
    if (key === 'POST /operations/published/c1/run') throw new TypeError('Failed to fetch');
    if (key === 'DELETE /session') {
      session = undefined;
      return reply(204, null);
    }
    if (key === 'GET /session') return session ? reply(200, session) : reply(204, null);
    if (key === 'GET /setup') return reply(200, { needed: false });
    if (key === 'GET /runs/r1') return reply(200, run);
    if (key === 'GET /operations/published/c1')
      return reply(200, {
        id: 'c1',
        title: 'Edge restart',
        fields: [],
        happens: [],
        ask: [],
        mode: 'check',
      });
    if (/^GET \/(workspaces|operations\/published|approvals|runs)(\?|$)/.test(key))
      return reply(200, []);
    return reply(404, { error: 'not_found', message: 'No' });
  });
});
afterEach(() => {
  cleanup();
  showPerson(undefined);
  vi.unstubAllGlobals();
});
const launches = () => changes.filter((c) => c.key.endsWith('/run')).length;
const pressRun = async () => {
  window.history.replaceState(null, '', '/operations/c1');
  render(<App />);
  yes = true;
  fireEvent.click(await screen.findByRole('button', { name: 'Run' }));
  await waitFor(() => expect(launches()).toBe(1));
  yes = false;
  questions = [];
};

it('leaving while a run is asked for asks; left, nothing more is sent and that is said', async () => {
  await pressRun();
  const runs = () => screen.getAllByRole('link', { name: 'Approvals' })[0] as HTMLElement;
  fireEvent.click(runs());
  await waitFor(() =>
    expect(questions).toEqual([expect.stringMatching(/not known whether the run started/)]),
  );
  expect(window.location.pathname).toBe('/operations/c1');
  yes = true;
  fireEvent.click(runs());
  const said = await screen.findByText(/You left before the server answered/);
  expect(said.querySelector('a')?.getAttribute('href')).toBe('/runs');
  const before = launches();
  await new Promise((go) => setTimeout(go, 3_500));
  expect(launches()).toBe(before);
}, 15_000);

it('Sign out asks too, and nothing is sent after it', async () => {
  await pressRun();
  const out = async () => {
    const button = screen.queryByRole('menuitem', { name: 'Sign out' });
    if (!button) fireEvent.click(screen.getByRole('button', { name: /Dana Whitfield/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
  };
  await out();
  await waitFor(() => expect(questions).toHaveLength(1));
  expect(session).toBeTruthy();
  yes = true;
  await out();
  await waitFor(() => expect(session).toBeUndefined());
  const before = launches();
  session = person('olga', 'Olga Novak');
  await new Promise((go) => setTimeout(go, 3_500));
  expect(launches()).toBe(before);
}, 15_000);

it('somebody else signs in in another tab: this one says so and does nothing more', async () => {
  window.history.replaceState(null, '', '/approvals');
  render(<App />);
  await screen.findAllByRole('link', { name: 'Approvals' });
  session = person('olga', 'Olga Novak');
  window.dispatchEvent(new StorageEvent('storage', { key: 'afs.person', newValue: 'olga' }));
  expect(await screen.findByText(/This page was Dana Whitfield’s/)).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Approvals' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Go on as who is signed in now' }));
  expect(await screen.findByRole('button', { name: /Olga Novak/ })).toBeTruthy();
  expect(window.location.pathname).toBe('/');
});

it('every request of the pages names the person: none goes past personFetch', () => {
  // apidocs.ts names them itself: a request with a pasted token is the token's.
  const bare = readdirSync('src/web')
    .filter((f) => /\.tsx?$/.test(f) && !['person.ts', 'apidocs.ts'].includes(f))
    .filter((f) => /(^|[^\w.])fetch\(/m.test(readFileSync(`src/web/${f}`, 'utf8')));
  expect(bare).toEqual([]);
});
