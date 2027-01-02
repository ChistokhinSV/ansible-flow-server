// AFS-175: actions on the pages, with the server played by the test: a person whose only access is
// actions lands on them (menu, home), the short form asks only what the action asks and confirms,
// a refusal is said at its field, and the progress view says how it goes in words.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hostsLine, pickedWords } from '../../src/web/actions';
import { App } from '../../src/web/app';

const mia = { id: 'u9', login: 'mia', name: 'Mia Lund', admin: false, groups: [] };
const card = {
  id: 'c1',
  title: 'Restart the edge switch',
  summary: 'Restarts one edge switch and checks it answers again.',
  mode: 'real',
  workspace: { key: 'net', name: 'Network' },
  project: { key: 'edge', name: 'Edge' },
};
const form = {
  id: 'c1',
  title: card.title,
  summary: card.summary,
  mode: 'real',
  confirm: true,
  fields: [
    {
      name: 'devices',
      label: 'Switch',
      help: 'The switch to restart.',
      type: 'host_list',
      required: true,
      choices: ['sw-edge-01', 'sw-edge-02'],
      text: '',
    },
  ],
  happens: [
    'It runs for real: it changes the machines it runs on.',
    'It goes through 2 steps: Restart, Check it answers.',
  ],
  ask: ['Wanda Rossi (who published this operation)', 'the administrator Dana Whitfield'],
};
const progress = (extra: object = {}) => ({
  published: { id: 'c1', title: card.title },
  run: {
    id: 'r1',
    number: 12,
    state: 'running',
    createdAt: new Date().toISOString(),
    words: 'running',
    mode: 'real',
    startedBy: 'Mia Lund',
  },
  headline: 'Running step 2 of 2: Check it answers.',
  steps: [
    { id: 'n1', title: 'Restart', state: 'done' },
    { id: 'n2', title: 'Check it answers', state: 'running' },
  ],
  done: 1,
  total: 2,
  ask: form.ask,
  inputs: [{ label: 'Switch', value: 'sw-edge-02' }],
  ...extra,
});

let asked: { key: string; body?: unknown }[];
let routes: Record<string, (body?: unknown) => { status?: number; body?: unknown }>;
beforeEach(() => {
  asked = [];
  window.scrollTo = () => undefined;
  vi.stubGlobal(
    'EventSource',
    class {
      addEventListener() {}
      close() {}
    },
  );
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${url.replace('/api/v2', '')}`;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    asked.push({ key, body });
    // AFS-620: who has no others to launch gets their published ones, each said to be one.
    const published = (): { status?: number; body?: unknown } | undefined => {
      const got = routes['GET /operations/published']?.();
      return got && { body: (got.body as object[]).map((c) => ({ ...c, published: true })) };
    };
    const answer = routes[key]?.(body) ??
      (key === 'GET /operations' ? published() : undefined) ?? {
        status: 404,
        body: { error: 'not_found', message: key },
      };
    const status = answer.status ?? 200;
    return { ok: status < 300, status, json: async () => answer.body } as Response;
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const actionOnly = () => ({
  'GET /session': () => ({ body: mia }),
  'GET /workspaces': () => ({ body: [] }),
  'GET /session/access': () => ({ body: { admin: false, workspaces: [], administrators: [] } }),
  'GET /operations/published': () => ({
    body: [
      {
        ...card,
        lastRun: {
          id: 'r0',
          number: 11,
          state: 'succeeded',
          createdAt: new Date().toISOString(),
          words: 'went well',
        },
      },
    ],
  }),
  'GET /approvals': () => ({ body: [] }),
});

describe('actions', () => {
  it('one operation shows once, starred or not; a second brings Favourites and Recent back', async () => {
    const ran = (actionOnly()['GET /operations/published']() as { body: object[] }).body[0];
    let all: object[] = [ran as object];
    routes = {
      ...actionOnly(),
      'GET /operations/published': () => ({ body: all }),
      'PUT /operations/published/c1/favourite': () => ({ body: { favourites: ['c1'] } }),
    };
    window.history.replaceState(null, '', '/operations');
    const page = render(<App />);
    const star = await screen.findByRole('button', { name: 'Star Restart the edge switch' });
    star.focus();
    fireEvent.click(star);
    // Starred: still its one card, and the star keeps the focus.
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Unstar Restart the edge switch' }),
    );
    expect(screen.getAllByRole('link', { name: /Restart the edge switch/ })).toHaveLength(1);
    expect(screen.queryByRole('heading', { name: 'Favourites' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Recent' })).toBeNull();
    page.unmount();
    all = [
      { ...ran, favourite: true },
      { ...card, id: 'c3', title: 'Back up the firewall' },
    ];
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Favourites' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Recent' })).toBeTruthy();
  });

  it('AFS-620: lists what one may launch, published or not; the published ones are marked and open their form', async () => {
    const all = [
      { ...card, published: true },
      {
        ...card,
        id: 'c9',
        published: false,
        title: 'Back up the firewalls',
        summary: '',
        project: { key: 'edge', name: 'Edge' },
      },
    ];
    routes = { ...actionOnly(), 'GET /operations': () => ({ body: all }) };
    window.history.replaceState(null, '', '/operations');
    const page = render(<App />);
    const other = await screen.findByRole('link', { name: /Back up the firewalls/ });
    expect(other.getAttribute('href')).toBe('/w/net/edge/launch/c9');
    expect(other.querySelector('[data-published]')).toBeNull();
    const published = screen.getByRole('link', { name: /Restart the edge switch/ });
    expect(published.getAttribute('href')).toBe('/operations/c1');
    expect(published.querySelector('[data-published]')).toBeTruthy();
    // The filter is kept in the address.
    fireEvent.click(screen.getByRole('button', { name: 'Published' }));
    expect(window.location.search).toBe('?show=published');
    expect(screen.queryByRole('link', { name: /Back up the firewalls/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    expect(window.location.search).toBe('');
    expect(screen.getByRole('link', { name: /Back up the firewalls/ })).toBeTruthy();
    // One request for the page's list.
    expect(asked.filter((a) => a.key === 'GET /operations')).toHaveLength(1);
    page.unmount();
    // Who has published ones only has no choice to make, and no mark.
    routes = actionOnly();
    render(<App />);
    await screen.findByRole('link', { name: /Restart the edge switch/ });
    expect(screen.queryByRole('button', { name: 'Published' })).toBeNull();
    expect(document.querySelector('[data-published]')).toBeNull();
  });

  it('who has only actions lands on them: Actions is home and the whole menu', async () => {
    routes = actionOnly();
    window.history.replaceState(null, '', '/');
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Operations' })).toBeTruthy();
    // Run before, and the only one: its card once, not under Recent too.
    const link = await screen.findByRole('link', { name: /Restart the edge switch/ });
    expect(link.getAttribute('href')).toBe('/operations/c1');
    expect(link.textContent).toMatch(/You ran it just now: went well/);
    // AFS-274: their Work group is Actions, and there is no Build or Govern.
    const menu = screen.getByRole('navigation', { name: 'Work' });
    expect(
      within(menu)
        .getAllByRole('link')
        .map((l) => l.textContent),
    ).toEqual(['Operations']);
    expect(screen.queryByRole('navigation', { name: 'Build' })).toBeNull();
    expect(screen.queryByRole('navigation', { name: 'Govern' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Runs' })).toBeNull();
    // AFS-254: Search is there too: it finds the actions they may run.
    expect(screen.getByRole('combobox', { name: 'Search' })).toBeTruthy();
  });

  it('AFS-212: an action-only Home says which of their own runs need a look', async () => {
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    routes = {
      ...actionOnly(),
      [`GET /inbox?${new URLSearchParams({ since: midnight.toISOString() })}`]: () => ({
        body: {
          count: 1,
          items: [
            {
              kind: 'failed',
              workspace: { id: 'w1', key: 'net', name: 'Network team' },
              project: { id: 'p1', key: 'edge', name: 'Edge' },
              title: 'Your run Restart the edge switch #12 failed',
              since: new Date().toISOString(),
              verbs: ['open'],
              run: {
                id: 'r12',
                number: 12,
                flow: { file: 'flows/restart.flow.yaml', name: 'Restart the edge switch' },
                mode: 'real',
                asRunner: true,
              },
              failure: { error: 'sw-edge-01 did not answer' },
            },
          ],
          today: {},
          week: { ended: 0, succeeded: 0 },
          runners: { busy: 0, slots: 4, queued: 0 },
        },
      }),
    };
    window.history.replaceState(null, '', '/');
    render(<App />);
    const mine = (await screen.findByRole('heading', { name: 'Your runs' })).closest(
      'section',
    ) as HTMLElement;
    const link = within(mine).getByRole('link');
    // Opened as the action's progress: the run's own page needs access they do not have.
    expect(link.getAttribute('href')).toBe('/operations/runs/r12');
    expect(link.textContent).toContain('Your run Restart the edge switch #12 failed');
    expect(link.textContent).toContain('Network team · sw-edge-01 did not answer');
  });

  it('AFS-274: each action names its workspace, and narrows to one, from the actions themselves', async () => {
    routes = {
      ...actionOnly(),
      'GET /operations/published': () => ({
        body: [
          card,
          {
            ...card,
            id: 'c2',
            title: 'Check the lab switch',
            mode: 'check',
            workspace: { key: 'lab', name: 'Lab' },
          },
        ],
      }),
    };
    window.history.replaceState(null, '', '/operations');
    render(<App />);
    const restart = await screen.findByRole('link', { name: /Restart the edge switch/ });
    expect(restart.textContent).toMatch(/Network · You have not run it yet/);
    expect(screen.getByRole('link', { name: /Check the lab switch/ }).textContent).toMatch(
      /Lab · You have not run it yet/,
    );
    // AFS-439: a check never promises that nothing changes (check_mode: false steps still run).
    const check = screen.getByRole('link', { name: /Check the lab switch/ });
    expect(check.textContent).toMatch(/Check · shows what would change/);
    expect(check.textContent).not.toMatch(/changes nothing/);
    // An action-only person sees no workspace in /workspaces: the choices are the actions' own.
    const filter = screen.getByRole('combobox', { name: 'Workspace' }) as HTMLSelectElement;
    expect([...filter.options].map((o) => o.textContent)).toEqual([
      'All workspaces',
      'Network',
      'Lab',
    ]);
    fireEvent.change(filter, { target: { value: 'lab' } });
    expect(window.location.pathname + window.location.search).toBe('/operations?workspace=lab');
    await waitFor(() =>
      expect(screen.queryByRole('link', { name: /Restart the edge switch/ })).toBeNull(),
    );
    expect(screen.getByRole('link', { name: /Check the lab switch/ })).toBeTruthy();
  });

  it("AFS-260: a switched-off action stays on its runner's Actions, said to be off", async () => {
    routes = {
      ...actionOnly(),
      'GET /operations/published': () => ({
        body: [
          {
            ...card,
            off: 'Switched off for now: nobody can run it until it is turned on again: ask Dana.',
          },
        ],
      }),
    };
    window.history.replaceState(null, '', '/');
    render(<App />);
    const link = await screen.findByRole('link', { name: /Restart the edge switch/ });
    expect(link.textContent).toMatch(/Switched off for now.*ask Dana/);
    const menu = screen.getByRole('navigation', { name: 'Work' });
    expect(
      within(menu)
        .getAllByRole('link')
        .map((l) => l.textContent),
    ).toEqual(['Operations']);
  });

  it('who has more sees Home, with Actions in the menu', async () => {
    routes = {
      ...actionOnly(),
      'GET /workspaces': () => ({ body: [{ id: 'w1', key: 'net', name: 'Network' }] }),
      'GET /runs?limit=100': () => ({ body: [] }),
      'GET /session/access': () => ({ body: { admin: false, workspaces: [], administrators: [] } }),
    };
    window.history.replaceState(null, '', '/');
    render(<App />);
    const menu = await screen.findByRole('navigation', { name: 'Work' });
    await waitFor(() =>
      expect(
        within(menu)
          .getAllByRole('link')
          .map((l) => l.textContent),
      ).toContain('Operations'),
    );
    expect(
      within(menu)
        .getAllByRole('link')
        .map((l) => l.textContent),
    ).toContain('Runs');
  });

  it('AFS-575: a value picked in the form is asked about before the page is left', async () => {
    const confirm = vi.fn((_question: string) => false);
    vi.stubGlobal('confirm', confirm);
    routes = { ...actionOnly(), 'GET /operations/published/c1': () => ({ body: form }) };
    window.history.replaceState(null, '', '/operations/c1');
    render(<App />);
    const pick = await screen.findByRole('button', { name: 'sw-edge-02' });
    fireEvent.click(pick);
    fireEvent.click(screen.getByRole('link', { name: 'Back to operations' }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(confirm.mock.calls[0]?.[0]).toMatch(/^Leave this page\?/);
    expect(window.location.pathname).toBe('/operations/c1');
  });

  it('the form asks only what the action asks, confirms, and goes to the progress', async () => {
    const confirm = vi.fn((_question: string) => true);
    vi.stubGlobal('confirm', confirm);
    routes = {
      ...actionOnly(),
      'GET /operations/published/c1': () => ({ body: form }),
      'POST /operations/published/c1/run': () => ({
        status: 201,
        body: { id: 'r1', number: 12, state: 'queued', progress: '/operations/runs/r1' },
      }),
      'GET /operations/published/runs/r1': () => ({ body: progress() }),
    };
    window.history.replaceState(null, '', '/operations/c1');
    render(<App />);
    expect(await screen.findByRole('heading', { name: card.title })).toBeTruthy();
    expect(screen.getByText('It goes through 2 steps: Restart, Check it answers.')).toBeTruthy();
    // Nothing of the flow: no YAML, no commit, no inventory.
    expect(document.body.textContent).not.toMatch(/commit|inventory|yaml|devices/i);
    // Empty and required: said at the field, nothing sent.
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(await screen.findByText('Switch is needed')).toBeTruthy();
    expect(asked.some((a) => a.key === 'POST /operations/published/c1/run')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'sw-edge-02' }));
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    await waitFor(() => expect(window.location.pathname).toBe('/operations/runs/r1'));
    // AFS-575: a run started is not typing lost: only Run's own question.
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0]?.[0]).toMatch(
      /Run "Restart the edge switch" for real now\? Switch on 1 host: sw-edge-02/,
    );
    await waitFor(() =>
      expect(asked.find((a) => a.key === 'POST /operations/published/c1/run')?.body).toEqual({
        inputs: { devices: 'sw-edge-02' },
      }),
    );
    expect(await screen.findByText('Running step 2 of 2: Check it answers.')).toBeTruthy();
    expect(window.location.pathname).toBe('/operations/runs/r1');
  });

  it('AFS-481: the operation changed under an open page: says what, asks again, then runs what it shows', async () => {
    const confirm = vi.fn((_question: string) => true);
    vi.stubGlobal('confirm', confirm);
    const [old, now] = ['a', 'b'].map((c) => `sha256:${c.repeat(64)}`);
    const check = { ...form, mode: 'check', happens: ['It runs as a check.'], seen: old };
    routes = {
      ...actionOnly(),
      'GET /operations/published/c1': () => ({ body: check }),
      'POST /operations/published/c1/run': (body) =>
        (body as { seen?: string }).seen === now
          ? { status: 201, body: { id: 'r1', number: 12, progress: '/operations/runs/r1' } }
          : {
              status: 409,
              body: {
                error: 'operation_changed',
                message: 'changed',
                form: { ...form, seen: now },
              },
            },
      'GET /operations/published/runs/r1': () => ({ body: progress() }),
    };
    window.history.replaceState(null, '', '/operations/c1');
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'sw-edge-02' }));
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(
      /Nothing ran: .*It runs for real now; it ran as a check when you opened it/,
    );
    expect(confirm.mock.calls[0]?.[0]).toMatch(/as a check now\?/);
    // The page shows what it is now, and what was picked is kept.
    expect(screen.getByText('It runs for real: it changes the machines it runs on.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(2));
    expect(confirm.mock.calls[1]?.[0]).toMatch(/for real now\? Switch on 1 host: sw-edge-02/);
    await waitFor(() => expect(window.location.pathname).toBe('/operations/runs/r1'));
    expect(
      asked
        .filter((a) => a.key === 'POST /operations/published/c1/run')
        .map((a) => (a.body as { seen: string }).seen),
    ).toEqual([old, now]);
  });

  // AFS-215 (ADR-0040 §5): the host picker.
  const pickerForm = (field: object) => ({
    ...form,
    fields: [
      {
        name: 'devices',
        label: 'Switch',
        type: 'host_list',
        required: true,
        hosts: true,
        text: '',
        ...field,
      },
    ],
  });
  const picker = () => screen.getByRole('group', { name: 'Switch' });

  it('AFS-215: a one-host input is picked from the inventory: groups shown but not taken, 1 of 1, the confirm names it', async () => {
    const confirm = vi.fn((_question: string) => true);
    vi.stubGlobal('confirm', confirm);
    const one = pickerForm({ max: 1 });
    routes = {
      ...actionOnly(),
      'GET /operations/published/c1': () => ({ body: one }),
      'GET /operations/published/c1/hosts': () => ({
        body: {
          hosts: ['sw-edge-01', 'sw-edge-02', 'sw-core-01'],
          groups: ['edge'],
          sizes: { edge: 2 },
        },
      }),
      'GET /operations/published/c1/link?devices=sw-edge-02': () => ({
        body: {
          form: one,
          values: { devices: 'sw-edge-02' },
          given: ['devices'],
          missing: [],
          problems: [],
          ready: true,
          counts: { devices: 1 },
        },
      }),
      'POST /operations/published/c1/run': () => ({
        status: 201,
        body: { id: 'r1', number: 12, state: 'queued', progress: '/operations/runs/r1' },
      }),
      'GET /operations/published/runs/r1': () => ({ body: progress() }),
    };
    window.history.replaceState(null, '', '/operations/c1');
    render(<App />);
    expect(await screen.findByText(/It takes one host\./)).toBeTruthy();
    // It starts empty: nothing picked, and no free text to type a list into.
    expect(within(picker()).getByText('0 of 1')).toBeTruthy();
    expect(within(picker()).queryByRole('textbox')).toBeNull();
    // A group is marked, with its size, and cannot be taken for one host.
    const group = (await within(picker()).findByRole('button', {
      name: 'edge: group of 2 hosts: pick one host',
    })) as HTMLButtonElement;
    expect(group.disabled).toBe(true);
    expect(group.textContent).toContain('a group, 2 hosts: pick one host');
    // A search narrows the list; Enter takes the only match.
    const search = within(picker()).getByRole('searchbox', {
      name: 'Search the hosts and groups for Switch',
    });
    fireEvent.change(search, { target: { value: 'core' } });
    expect(within(picker()).queryByRole('button', { name: 'sw-edge-01' })).toBeNull();
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(within(picker()).getByText('1 of 1')).toBeTruthy();
    expect(picker().querySelector('[data-picked]')?.getAttribute('data-picked')).toBe('sw-core-01');
    // Another pick takes its place; the cross takes it out.
    fireEvent.click(within(picker()).getByRole('button', { name: 'sw-edge-01' }));
    expect(picker().querySelector('[data-picked]')?.getAttribute('data-picked')).toBe('sw-edge-01');
    fireEvent.click(within(picker()).getByRole('button', { name: 'Take out sw-edge-01' }));
    expect(within(picker()).getByText('0 of 1')).toBeTruthy();
    fireEvent.click(within(picker()).getByRole('button', { name: 'sw-edge-02' }));
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(confirm.mock.calls[0]?.[0]).toContain('Switch on 1 host: sw-edge-02.');
    await waitFor(() =>
      expect(asked.find((a) => a.key === 'POST /operations/published/c1/run')?.body).toEqual({
        inputs: { devices: 'sw-edge-02' },
      }),
    );
  });

  it('AFS-215: up to N takes groups and hosts; a name outside the inventory cannot be typed, unless a dynamic source finds hosts', async () => {
    const many = pickerForm({ max: 3 });
    let dynamic = false;
    routes = {
      ...actionOnly(),
      'GET /operations/published/c1': () => ({ body: many }),
      'GET /operations/published/c1/hosts': () => ({
        body: {
          hosts: ['sw-edge-01', 'sw-edge-02'],
          groups: ['edge'],
          sizes: { edge: 2 },
          ...(dynamic ? { dynamic: true } : {}),
        },
      }),
    };
    window.history.replaceState(null, '', '/operations/c1');
    const { unmount } = render(<App />);
    const group = (await within(await screen.findByRole('group', { name: 'Switch' })).findByRole(
      'button',
      { name: 'edge: group of 2 hosts' },
    )) as HTMLButtonElement;
    expect(group.disabled).toBe(false);
    fireEvent.click(group);
    fireEvent.click(within(picker()).getByRole('button', { name: 'sw-edge-01' }));
    expect(within(picker()).getByText('2 of 3')).toBeTruthy();
    const search = within(picker()).getByRole('searchbox');
    fireEvent.change(search, { target: { value: 'fw-99' } });
    expect(within(picker()).getByText('No host or group matches fw-99.')).toBeTruthy();
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(within(picker()).getByText('2 of 3')).toBeTruthy();
    unmount();

    dynamic = true;
    render(<App />);
    const later = within(await screen.findByRole('group', { name: 'Switch' }));
    await later.findByRole('button', { name: 'sw-edge-01' });
    fireEvent.change(later.getByRole('searchbox'), { target: { value: 'fw-99' } });
    fireEvent.click(later.getByRole('button', { name: /^Add fw-99/ }));
    expect(picker().querySelector('[data-picked]')?.getAttribute('data-picked')).toBe('fw-99');
    expect(picker().textContent).toContain('checked when the run starts');
  });

  it('AFS-215: a link that gives a group for a one-host input: the field starts empty, the reason under it', async () => {
    const one = pickerForm({ max: 1 });
    routes = {
      ...actionOnly(),
      'GET /operations/published/c1': () => ({ body: one }),
      'GET /operations/published/c1/hosts': () => ({
        body: { hosts: ['sw-edge-01', 'sw-edge-02'], groups: ['edge'], sizes: { edge: 2 } },
      }),
      'GET /operations/published/c1/link?devices=edge': () => ({
        body: {
          form: one,
          values: { devices: 'edge' },
          given: ['devices'],
          missing: [],
          problems: [{ field: 'devices', message: 'Switch takes one host; edge is a group of 2' }],
          ready: false,
        },
      }),
    };
    window.history.replaceState(null, '', '/a/c1?devices=edge');
    render(<App />);
    expect(await screen.findByText('Switch takes one host; edge is a group of 2')).toBeTruthy();
    expect(within(picker()).getByText('0 of 1')).toBeTruthy();
    expect(picker().querySelector('[data-picked]')).toBeNull();
  });

  it('AFS-207: the same values a moment ago: asked, and No opens that run', async () => {
    vi.stubGlobal('confirm', () => false);
    routes = {
      ...actionOnly(),
      'GET /operations/published/c1': () => ({
        body: { ...form, confirm: false, fields: [{ ...form.fields[0], text: 'sw-edge-01' }] },
      }),
      'POST /operations/published/c1/run': () => ({
        status: 409,
        body: {
          error: 'duplicate',
          message: 'You started "Restart the edge switch" with the same values 5 s ago (run #12)',
          run: { id: 'r1', number: 12, progress: '/operations/runs/r1' },
        },
      }),
      'GET /operations/published/runs/r1': () => ({ body: progress() }),
    };
    window.history.replaceState(null, '', '/operations/c1');
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Run' }));
    expect(await screen.findByText('Running step 2 of 2: Check it answers.')).toBeTruthy();
    expect(window.location.pathname).toBe('/operations/runs/r1');
    expect(asked.filter((a) => a.key === 'POST /operations/published/c1/run')).toHaveLength(1);
  });

  it('a refusal about a field is said at it', async () => {
    vi.stubGlobal('confirm', () => true);
    routes = {
      ...actionOnly(),
      'GET /operations/published/c1': () => ({
        body: { ...form, confirm: false, fields: [{ ...form.fields[0], text: 'sw-edge-01' }] },
      }),
      'POST /operations/published/c1/run': () => ({
        status: 400,
        body: {
          error: 'invalid',
          message: 'Switch: sw-core-01 is not one of the choices',
          field: 'devices',
        },
      }),
    };
    window.history.replaceState(null, '', '/operations/c1');
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Run' }));
    expect(await screen.findByText('Switch: sw-core-01 is not one of the choices')).toBeTruthy();
  });

  it('AFS-411: who may only run reads the same status words as the Report, and nothing more', async () => {
    routes = {
      ...actionOnly(),
      'GET /operations/published/runs/r1': () => ({
        body: progress({
          stepAt: { at: 2, of: 2, title: 'Check it answers' },
          devices: 4,
        }),
      }),
    };
    window.history.replaceState(null, '', '/operations/runs/r1');
    render(<App />);
    expect(await screen.findByText('Step 2 of 2: Check it answers · 4 devices')).toBeTruthy();
    // No export, no output, no run page for who only runs it.
    expect(screen.queryByRole('link', { name: 'Export CSV' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Output' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'The full run page' })).toBeNull();
  });

  it('the progress view: steps in words, waiting for whom, failed and whom to ask', async () => {
    let now = progress();
    routes = { ...actionOnly(), 'GET /operations/published/runs/r1': () => ({ body: now }) };
    window.history.replaceState(null, '', '/operations/runs/r1');
    const { unmount } = render(<App />);
    expect(await screen.findByText('Running step 2 of 2: Check it answers.')).toBeTruthy();
    expect(screen.getByText('1 of 2 steps done')).toBeTruthy();
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('1');
    expect(screen.getByText('sw-edge-02')).toBeTruthy();
    // No link to the run page for who may not see it.
    expect(screen.queryByRole('link', { name: 'The full run page' })).toBeNull();
    unmount();

    now = progress({
      run: { ...progress().run, state: 'failed', words: 'failed' },
      headline: 'Failed: 1 of 1 host failed at Check it answers.',
      failed: '1 of 1 host failed at Check it answers',
      again: '/operations/c1',
      runPage: '/runs/r1',
    });
    render(<App />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(
      /failed at Check it answers\..*Ask Wanda Rossi \(who published this operation\) or the administrator Dana Whitfield/,
    );
    expect(screen.getByRole('link', { name: 'Run it again' }).getAttribute('href')).toBe(
      '/operations/c1',
    );
    expect(screen.getByRole('link', { name: 'The full run page' }).getAttribute('href')).toBe(
      '/runs/r1',
    );
  });
});

// AFS-305: a group is said as a group: a host and the group of one that holds it are not 2 hosts.
describe('picked hosts and groups in words', () => {
  it('counts hosts and groups apart and names a group in the confirm as one', () => {
    const sizes = { local: 1, edge: 4 };
    expect(pickedWords(['localhost', 'local'], sizes)).toBe('1 host and 1 group picked');
    expect(pickedWords(['sw-edge-01', 'sw-edge-02'], sizes)).toBe('2 hosts picked');
    expect(pickedWords(['edge'], sizes)).toBe('1 group picked');
    expect(hostsLine('Device', 'localhost, local', 1, sizes)).toBe(
      'Device on 1 host: localhost, group local',
    );
  });

  it('AFS-409: a first-time operator finds by a description word, tells same-named apart, and stars', async () => {
    const backup = {
      ...card,
      id: 'c3',
      title: 'Back up the firewall',
      summary: 'Saves the running configuration of fw-01.',
      mode: 'check',
      approval: true,
    };
    routes = {
      ...actionOnly(),
      'GET /operations/published': () => ({
        body: [
          card,
          { ...card, id: 'c2', workspace: { key: 'lab', name: 'Lab' }, inventory: 'lab.ini' },
          backup,
        ],
      }),
      'PUT /operations/published/c3/favourite': () => ({ body: { favourites: ['c3'] } }),
    };
    window.history.replaceState(null, '', '/operations');
    render(<App />);
    await screen.findByRole('link', { name: /Back up the firewall/ });
    // Nothing run yet, nothing starred: no Recent, no Favourites, the operations by place.
    expect(screen.queryByRole('heading', { name: 'Recent' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Favourites' })).toBeNull();
    expect(screen.getByRole('region', { name: 'Network' })).toBeTruthy();
    // Two with one title say where each is: workspace, project, inventory and mode.
    const same = screen.getAllByRole('link', { name: /Restart the edge switch/ });
    expect(same.map((l) => l.querySelector('[data-op-where]')?.textContent)).toEqual([
      'Lab · Edge · lab.ini · real run',
      'Network · Edge · real run',
    ]);
    expect(
      screen.getByRole('link', { name: /Back up the firewall/ }).querySelector('[data-op-where]'),
    ).toBeNull();
    expect(screen.getByRole('link', { name: /Back up the firewall/ }).textContent).toMatch(
      /asks for approval/,
    );
    // A word of the description finds it.
    fireEvent.change(screen.getByRole('searchbox', { name: /Search operations/ }), {
      target: { value: 'running CONFIGURATION' },
    });
    await waitFor(() =>
      expect(screen.queryAllByRole('link', { name: /Restart the edge switch/ })).toEqual([]),
    );
    expect(screen.getByRole('heading', { name: '1 found' })).toBeTruthy();
    // Starred, it is a favourite at once and the server keeps it.
    fireEvent.click(screen.getByRole('button', { name: 'Star Back up the firewall' }));
    expect(
      screen
        .getByRole('button', { name: 'Unstar Back up the firewall' })
        .getAttribute('aria-pressed'),
    ).toBe('true');
    expect(asked.map((a) => a.key)).toContain('PUT /operations/published/c3/favourite');
    fireEvent.change(screen.getByRole('searchbox', { name: /Search operations/ }), {
      target: { value: '' },
    });
    const favourites = (await screen.findByRole('heading', { name: 'Favourites' })).closest(
      'section',
    ) as HTMLElement;
    expect(within(favourites).getByRole('link', { name: /Back up the firewall/ })).toBeTruthy();
  });
});
