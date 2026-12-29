// AFS-461: what a page follows is taken away from its reader: the page stops asking, says why with
// a Reload button, and a signed-out reader gets the sign-in page then.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../src/web/api';
import { App } from '../../src/web/app';
import { behindSince } from '../../src/web/behind';
import { clearRefused, sayRefused } from '../../src/web/refused';
import { navigate } from '../../src/web/router';
import { useLoad } from '../../src/web/ui';
import { watchRefused } from '../../src/web/viewerRefused';

const dana = { id: 'u1', login: 'dana', name: 'Dana Whitfield', admin: true, groups: [] };
const run = {
  id: 'r1',
  number: 7,
  project: 'p1',
  flow: { file: 'flows/ntp.flow.yaml', name: 'NTP servers', key: 'ntp', version: 1 },
  commit: '9f2c1e7ab3d45c60e8a1f2b3c4d5e6f708192a3b',
  state: 'running',
  mode: 'check',
  options: {},
  inputs: {},
  targets: ['fw-01'],
  credentials: [],
  ref: 'main',
  attempts: 1,
  cancelRequested: false,
  requestedBy: dana,
  createdAt: '2026-11-13T11:00:00.000Z',
  startedAt: '2026-11-13T11:00:01.000Z',
};
let routes: Record<string, { status?: number; body?: unknown }>;
let calls: string[];
let signedIn = true;
class FakeSource {
  static all: FakeSource[] = [];
  readyState = 0;
  on: Record<string, (e: MessageEvent) => void> = {};
  constructor(readonly url: string) {
    FakeSource.all.push(this);
  }
  addEventListener(kind: string, listener: (e: MessageEvent) => void) {
    this.on[kind] = listener;
  }
  close() {
    this.readyState = 2;
  }
}
const say = (kind: string, data: unknown) =>
  act(() => FakeSource.all[0]?.on[kind]?.({ data: JSON.stringify(data) } as MessageEvent));

beforeEach(() => {
  calls = [];
  signedIn = true;
  FakeSource.all = [];
  routes = {
    'GET /session': { body: dana },
    'GET /workspaces': { body: [] },
    'GET /runs/r1': { body: run },
  };
  window.localStorage.clear();
  window.scrollTo = () => undefined;
  vi.stubGlobal('EventSource', FakeSource);
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${url.replace('/api/v2', '')}`;
    calls.push(key);
    const answer = routes[key] ?? {
      status: signedIn ? 404 : 401,
      body: { error: 'not_found', message: 'No' },
    };
    const status = answer.status ?? 200;
    return { ok: status < 300, status, json: async () => answer.body } as Response;
  });
});
afterEach(() => {
  cleanup();
  clearRefused();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('a run followed on its page', () => {
  const open = async () => {
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    await waitFor(() => expect(FakeSource.all).toHaveLength(1), { timeout: 5_000 });
    // Everything the page asks first is answered.
    for (let before = -1; before !== calls.length; ) {
      before = calls.length;
      await act(() => new Promise((done) => setTimeout(done, 100)));
    }
  };

  it('says it is no longer followed, with Reload, and asks no more for it', async () => {
    await open();
    say('refused', { error: 'forbidden', message: 'Your access to this was taken away.' });
    const note = await screen.findByRole('alert');
    expect(note.textContent).toBe('Your access to this was taken away. Reload');
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
    expect(document.documentElement.classList.contains('not-live')).toBe(true);
    // How it goes now is not known, and it is not this person's to stop.
    expect(document.querySelector('.run-head .badge')?.textContent).toBe('was running');
    expect(document.body.textContent).toContain('was running when last seen here');
    expect(screen.queryByRole('button', { name: /Stop/ })).toBeNull();
    const before = calls.filter((c) => c.includes('/runs/r1')).length;
    vi.useFakeTimers();
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(calls.filter((c) => c.includes('/runs/r1'))).toHaveLength(before);
    expect(FakeSource.all).toHaveLength(1);
    vi.useRealTimers();
    // Another page is not that run's.
    act(() => navigate('/help'));
    await waitFor(() => expect(document.querySelector('[data-refused]')).toBeNull());
    expect(document.documentElement.classList.contains('not-live')).toBe(false);
  });

  it('gives a signed-out person the sign-in page when loaded again', async () => {
    await open();
    signedIn = false;
    routes = { 'GET /session': { status: 204 } };
    say('refused', { error: 'unauthorized', message: 'Your sign-in ended.' });
    expect((await screen.findByRole('alert')).textContent).toContain('Your sign-in ended.');
    // Asking for more would have put the sign-in page over what was being read.
    await act(() => new Promise((done) => setTimeout(done, 200)));
    expect(screen.queryByLabelText('Password')).toBeNull();
    cleanup();
    render(<App />);
    expect(await screen.findByLabelText('Password')).toBeTruthy();
    expect(document.querySelector('[data-refused]')).toBeNull();
  });
});

let asked = 0;
let polled: () => void;
function List() {
  const list = useLoad(() => {
    asked++;
    return api.run('r1');
  }, []);
  polled = list.poll;
  return <p>{list.data ? 'read' : list.error}</p>;
}
it.each([403, 404])('a list read on a timer is not asked again after a %i', async (status) => {
  asked = 0;
  render(<List />);
  await screen.findByText('read');
  routes = { 'GET /runs/r1': { status, body: { error: 'x', message: 'Not yours' } } };
  act(() => polled());
  await screen.findByText('Not yours');
  act(() => polled());
  act(() => polled());
  expect(asked).toBe(2);
  expect(document.documentElement.classList.contains('not-live')).toBe(true);
});

describe('a canvas no longer followed', () => {
  const refusal = { error: 'forbidden', message: 'Taken away.' };

  it('says so in its own bar on a page of its own', () => {
    watchRefused();
    sayRefused(refusal);
    const bar = document.querySelector('.viewer-refused');
    expect(bar?.getAttribute('role')).toBe('alert');
    expect(bar?.textContent).toBe('Taken away.Reload');
  });

  it("tells the page around it in a page's frame", () => {
    const told: unknown[] = [];
    const parent = vi
      .spyOn(window, 'parent', 'get')
      .mockReturnValue({ postMessage: (m: unknown) => told.push(m) } as never);
    watchRefused();
    sayRefused(refusal);
    expect(told).toEqual([{ type: 'afs-refused', ...refusal }]);
    parent.mockRestore();
  });
});

// Without an answer about the thing itself (no connection, a server in trouble), what was read
// stays: a page without its data takes down its forms, with what is typed in them.
function Listed({ id }: { id: string }) {
  const list = useLoad(() => api.run(id), [id]);
  polled = list.poll;
  return list.data ? (
    <label>
      Note on {list.data.number}
      <input />
    </label>
  ) : (
    <p>{list.error ?? 'Loading'}</p>
  );
}
it.each([0, 429, 502, 503])(
  'a failed reading again (%i) keeps the page and what is typed',
  async (status) => {
    render(<Listed id="r1" />);
    const note = (await screen.findByLabelText('Note on 7')) as HTMLInputElement;
    fireEvent.change(note, { target: { value: 'ask Dana first' } });
    const good = routes['GET /runs/r1'];
    if (status === 0)
      vi.stubGlobal('fetch', async () => {
        calls.push('GET /runs/r1');
        throw new TypeError('Failed to fetch');
      });
    else routes = { 'GET /runs/r1': { status, body: { error: 'x', message: 'Trouble' } } };
    vi.useFakeTimers();
    const before = calls.length;
    await act(async () => polled());
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(screen.getByLabelText('Note on 7')).toBe(note);
    expect(note.value).toBe('ask Dana first');
    expect(behindSince() !== undefined).toBe(true);
    // It asks again by itself, and says no more of it once it has an answer.
    await act(() => vi.advanceTimersByTimeAsync(16_000));
    expect(calls.length).toBeGreaterThan(before + 1);
    if (status === 0) return;
    routes = { 'GET /runs/r1': good as { body?: unknown } };
    await act(() => vi.advanceTimersByTimeAsync(16_000));
    expect(behindSince() !== undefined).toBe(false);
    expect(note.value).toBe('ask Dana first');
  },
);
it('a failed reading of another thing does not show the one before', async () => {
  const page = render(<Listed id="r1" />);
  await screen.findByLabelText('Note on 7');
  routes = { 'GET /runs/r2': { status: 503, body: { error: 'x', message: 'Trouble' } } };
  page.rerender(<Listed id="r2" />);
  await screen.findByText('Trouble');
  expect(screen.queryByLabelText('Note on 7')).toBeNull();
});
