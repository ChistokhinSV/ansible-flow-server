// The launch pages with the server played by the test: a project's configurations, the launch
// form (secret inputs hidden, what would run, problems at their fields, Launch, start values),
// and adding one. AFS-85: the configuration's page in tabs (Launch, Runs, Schedules, Settings).
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { givenTexts, runsWhenEmpty } from '../../src/server/launch/values';
import { valueWords } from '../../src/web/actions';
import type { Project, Run, User } from '../../src/web/api';
import { App } from '../../src/web/app';
import {
  inventoryGuess,
  LaunchConfigPage,
  LaunchConfigsSection,
  type LaunchTab,
  listSuggestions,
  toggleName,
} from '../../src/web/launch';
import { navigate } from '../../src/web/router';

/** AFS-272: Launch names the run it starts. */
const LAUNCH = /^(Check|Run on) (the devices|\d+ devices?)$/;

const dana = { id: 'u1', login: 'dana', name: 'Dana Whitfield', admin: true, groups: [] };
const omar = { id: 'u2', login: 'omar', name: 'Omar Haddad', admin: false, groups: [] };
const COMMIT = '9f2c1e7ab3d45c60e8a1f2b3c4d5e6f708192a3b';
const project = {
  id: 'p1',
  workspace: 'w1',
  key: 'core',
  name: 'Core',
  hosted: true,
  gitPath: '/git/net/core.git',
  gitRef: 'main',
  commit: COMMIT,
  pollSeconds: 0,
  sync: { state: 'ok', at: '2026-11-13T12:00:00.000Z' },
};
const config = {
  id: 'c1',
  project: 'p1',
  name: 'Nightly check',
  flowFile: 'flows/upgrade.flow.yaml',
  mode: 'check',
  inventory: 'inventory/hosts.yaml',
  inputs: { devices: ['fw-edge-01'] },
  credentials: ['k1'],
  notify: { to: ['ops'], when: 'failed' },
  createdAt: '2026-11-13T10:00:00.000Z',
  updatedAt: '2026-11-13T10:00:00.000Z',
};
const flow = {
  file: 'flows/upgrade.flow.yaml',
  key: 'upgrade',
  name: 'Firewall upgrade',
  version: 3,
};
const form = {
  commit: COMMIT,
  ref: 'main',
  flow,
  mode: 'check',
  inventory: 'inventory/hosts.yaml',
  fields: [
    {
      name: 'devices',
      type: 'host_list',
      required: true,
      secret: false,
      text: 'fw-edge-01',
      targets: true,
    },
    { name: 'api_password', type: 'string', required: true, secret: true, text: '' },
    { name: 'retries', type: 'integer', required: false, secret: false, text: '3' },
  ],
};

/** A run of the flow, as the server lists it. */
const run = (n: number, state: string, of?: string, at = '2026-11-13T12:00:00.000Z') =>
  ({
    id: `r${n}`,
    number: n,
    project: 'p1',
    ...(of ? { operation: { id: of, name: of === 'c1' ? 'Nightly check' : 'Another' } } : {}),
    commit: COMMIT,
    flow,
    mode: 'check',
    inputs: {},
    targets: [],
    credentials: [],
    state,
    requestedBy: { id: 'u1', login: 'dana' },
    createdAt: at,
    attempts: 1,
    cancelRequested: false,
  }) as Run;

let asked: { key: string; body?: unknown }[];
let routes: Record<string, (body?: unknown) => { status?: number; body?: unknown }>;
beforeEach(() => {
  asked = [];
  window.localStorage.clear();
  window.scrollTo = () => undefined;
  // AFS-134: a real launch asks first; the tests say yes.
  window.confirm = () => true;
  // Launch opens the run's page, which follows the run's stream: here it says nothing.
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
    const answer = routes[key]?.(body) ?? {
      status: 404,
      body: { error: 'not_found', message: `Nothing at ${key}` },
    };
    const status = answer.status ?? 200;
    return { ok: status < 300, status, json: async () => answer.body } as Response;
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  // AFS-403: an address with a draft in it is that test's own.
  window.history.replaceState(null, '', '/');
});

const EXPECT = `sha256:${'a'.repeat(64)}`;
/** What the server's check answers for a form: the plan that form shows. */
const checkOf = (f: typeof form, plan: object = {}, expect = EXPECT) => ({
  body: {
    launch: { flow, commit: f.commit, mode: f.mode, inputs: {}, targets: [], credentials: ['k1'] },
    form: f,
    plan: {
      commit: f.commit,
      flow: { file: flow.file, key: flow.key, version: flow.version },
      mode: f.mode,
      targets: ['fw-edge-01'],
      inventory: { file: f.inventory },
      inputs: {},
      credentials: ['k1'],
      approvals: [],
      realInCheck: [],
      ...plan,
    },
    expect,
  },
});
const common = (me: object) => ({
  'POST /operations/c1/check': (body?: unknown) =>
    checkOf({ ...form, mode: (body as { mode?: string }).mode ?? 'check' }),
  'GET /session': () => ({ body: me }),
  'GET /workspaces/net/projects': () => ({ body: [project] }),
  'GET /projects/p1/branches': () => ({ body: { branches: ['main', 'try/idea'] } }),
  'GET /operations/c1': () => ({ body: config }),
  'GET /operations/c1/form?': () => ({ body: form }),
  'GET /operations/c1/form?mode=real': () => ({ body: { ...form, mode: 'real' } }),
});

describe("a project's operations", () => {
  it('are listed on the project page, and an administrator can add one', async () => {
    routes = {
      ...common(dana),
      'GET /projects/p1/flows': () => ({ body: { flows: [] } }),
      'GET /projects/p1/pushes?limit=20': () => ({ body: [] }),
      'GET /runs?project=p1&limit=10': () => ({ body: [] }),
      'GET /projects/p1/operations': () => ({ body: [config] }),
    };
    window.history.replaceState(null, '', '/w/net/core');
    render(<App />);
    const link = await screen.findByRole('link', { name: 'Nightly check' });
    expect(link.getAttribute('href')).toBe('/w/net/core/launch/c1');
    expect(screen.getByRole('link', { name: 'Add an operation' }).getAttribute('href')).toBe(
      '/w/net/core/launch/new',
    );
    // AFS-85: launching is one step from the project's page.
    const launch = screen.getByRole('link', { name: 'Launch Nightly check' });
    expect(launch.getAttribute('href')).toBe('/w/net/core/launch/c1');
    expect(launch.className).toBe('button');
  });

  it('say how the newest run of each went, and offer Launch to who may launch (AFS-85)', async () => {
    const other = { ...config, id: 'c2', name: 'Weekly real', flowFile: 'flows/other.flow.yaml' };
    // The server says each configuration's newest run; one that never ran has none.
    const lastRun = {
      id: 'r8',
      number: 8,
      state: 'succeeded',
      createdAt: '2026-11-13T12:00:00.000Z',
      endedAt: '2026-11-13T12:02:00.000Z',
    };
    routes = {
      'GET /projects/p1/operations': () => ({ body: [{ ...config, lastRun }, other] }),
      'GET /projects/p1/access': () => ({
        body: { admin: false, workspace: 'ro', approve: false, flows: { [flow.file]: 'operator' } },
      }),
    };
    render(
      <LaunchConfigsSection
        me={omar as unknown as User}
        workspace="net"
        project={project as unknown as Project}
      />,
    );
    const row = (await screen.findByRole('link', { name: 'Nightly check' })).closest(
      'tr',
    ) as HTMLElement;
    const last = within(row).getByRole('link', { name: /went well/ });
    expect(last.getAttribute('href')).toBe('/runs/r8');
    expect(await within(row).findByRole('link', { name: 'Launch Nightly check' })).toBeTruthy();
    // ro on the other flow: its page still opens, there is no Launch.
    const quiet = screen.getByRole('link', { name: 'Weekly real' }).closest('tr') as HTMLElement;
    expect(within(quiet).getByText('none yet')).toBeTruthy();
    expect(within(quiet).queryByRole('link', { name: /^Launch/ })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Add an operation' })).toBeNull();
  });
});

describe("a flow's draft checked before it is saved (AFS-403)", () => {
  it("the form is the draft's, the run a check run of its kept commit, and no real run is offered", async () => {
    const KEPT = 'b7d1c2a4e5f60718293a4b5c6d7e8f9012345678';
    routes = {
      ...common(dana),
      // AFS-404: the form names the kept draft too (a role's draft runs a flow of its own).
      [`GET /operations/c1/form?mode=check&commit=${KEPT}&dev=b1`]: () => ({
        body: { ...form, commit: KEPT },
      }),
      'POST /operations/c1/check': () => checkOf({ ...form, commit: KEPT }),
      'POST /operations/c1/launch': () => ({
        status: 201,
        body: { id: 'r9', number: 9, state: 'queued' },
      }),
      'GET /runs/r9': () => ({ status: 404, body: { error: 'not_found', message: 'gone' } }),
    };
    vi.stubGlobal('confirm', () => true);
    window.history.replaceState(null, '', `/w/net/core/launch/c1?draft=b1&commit=${KEPT}`);
    render(<App />);
    const launch = await screen.findByRole('button', { name: LAUNCH });
    expect(document.querySelector('[data-draft-run]')?.textContent).toMatch(
      /This runs the flow's draft .* nothing reaches the branch/,
    );
    const modes = [...document.querySelectorAll<HTMLInputElement>('input[name="mode"]')];
    expect(modes.map((m) => [m.value, m.checked, m.disabled])).toEqual([
      ['check', true, false],
      ['real', false, true],
    ]);
    expect(launch.textContent).toMatch(/^Check /);
    await screen.findByLabelText(/^devices/);
    await waitFor(() => expect((launch as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(launch);
    await waitFor(() => expect(window.location.pathname).toBe('/runs/r9'));
    const sent = asked.find((a) => a.key === 'POST /operations/c1/launch')?.body;
    expect(sent).toMatchObject({ dev: 'b1', mode: 'check' });
    expect(sent).not.toHaveProperty('commit');
    expect(sent).not.toHaveProperty('ref');
  });
});

describe("an operation's tabs (AFS-85)", () => {
  const page = (tab: LaunchTab, me = dana) =>
    render(
      <LaunchConfigPage
        me={me as unknown as User}
        workspace="net"
        project="core"
        id="c1"
        tab={tab}
      />,
    );
  const RUNS = 'GET /runs?operation=c1&limit=100';

  it('Launch: the form first, the rare fields folded, the settings in one line', async () => {
    routes = common(dana);
    page('launch');
    const launch = await screen.findByRole('button', { name: LAUNCH });
    // AFS-152: the form is read once the configuration is there.
    await screen.findByLabelText(/^devices/);
    // The inputs come before the button; AFS-138: the branch and limit too, folded, before the
    // mode, so a limit is seen before Launch.
    const precedes = (a: Element, b: Element) =>
      !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(precedes(screen.getByLabelText(/^devices/), launch)).toBe(true);
    expect(precedes(screen.getByLabelText(/^real run/i), launch)).toBe(true);
    const fold = screen.getByLabelText(/^Branch/).closest('details') as HTMLDetailsElement;
    expect(precedes(screen.getByLabelText(/^devices/), fold)).toBe(true);
    expect(precedes(fold, screen.getByLabelText(/^real run/i))).toBe(true);
    expect(fold.open).toBe(false);
    expect(fold.contains(screen.getByLabelText('Limit'))).toBe(true);
    // No settings section or duplicate statusline over the form: What will run holds the summary and flow link.
    expect(screen.queryByRole('heading', { name: 'Settings' })).toBeNull();
    expect(document.querySelector('.statusline')).toBeNull();
    const aside = screen
      .getByRole('heading', { name: 'What will happen' })
      .closest('aside') as HTMLElement;
    expect(within(aside).getByRole('link', { name: 'Firewall upgrade' }).getAttribute('href')).toBe(
      '/w/net/core/flow/flows/upgrade.flow.yaml',
    );
    expect(aside.textContent).toContain('newest of main');
    expect(aside.textContent).toContain('inventory/hosts.yaml');
    expect(aside.textContent).toContain("the server's default");
    expect(aside.textContent).toContain('k1');
    // AFS-169: whom its runs tell too.
    expect(aside.textContent).toContain('ops, when a run fails');
    // The tabs are addresses; Change is one of them now.
    const tabs = screen.getByRole('navigation', { name: 'Operation' });
    expect(
      within(tabs)
        .getAllByRole('link')
        .map((a) => [a.textContent, a.getAttribute('href'), a.getAttribute('aria-current')]),
    ).toEqual([
      ['Launch', '/w/net/core/launch/c1', 'page'],
      ['Runs', '/w/net/core/launch/c1/runs', null],
      ['Schedules', '/w/net/core/launch/c1/schedules', null],
      ['Settings', '/w/net/core/launch/c1/settings', null],
    ]);
    expect(screen.queryByRole('link', { name: 'Change' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Delete/ })).toBeNull();
    expect(screen.getByRole('heading', { name: 'What the flow needs' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Schedules' })).toBeNull();
    expect(asked.some((a) => a.key.startsWith('GET /runs'))).toBe(false);
  });

  it('Launch: each input says where it goes, under its hint (AFS-183)', async () => {
    const said =
      'Read by Upgrade (as target); wins over group_vars of edge (inventory/group_vars/edge.yml:3).';
    routes = {
      ...common(dana),
      'GET /operations/c1/form?': () => ({ body: { ...form, origins: { retries: said } } }),
    };
    page('launch');
    const retries = await screen.findByLabelText(/^retries/);
    const hint = document.getElementById(retries.getAttribute('aria-describedby') ?? '');
    expect(hint?.querySelector('[data-origin="retries"]')?.textContent).toBe(said);
    // An input without one says nothing more.
    expect(document.querySelector('[data-origin="devices"]')).toBeNull();
  });

  it('Launch: the host list says what it is once, also as the designer words it (AFS-253)', async () => {
    routes = {
      ...common(dana),
      'GET /operations/c1/form?': () => ({
        body: {
          ...form,
          origins: { devices: 'The hosts the run starts on.' },
        },
      }),
    };
    page('launch');
    await screen.findByLabelText(/^devices/);
    expect(document.querySelector('[data-origin="devices"]')).toBeNull();
    expect(document.body.textContent?.match(/the run starts on/g) ?? []).toEqual([]);
  });

  it('Launch: a flow with errors names them, each a link to its step (AFS-164)', async () => {
    const errors = [
      { node: 'n1', step: 'Ping', message: 'No module is bound' },
      { node: 'n2', step: 'Backup', message: 'The fail port is not handled' },
      { message: 'The flow has no title' },
      ...['n4', 'n5', 'n6'].map((n) => ({ node: n, step: n, message: 'Wrong' })),
    ];
    routes = {
      ...common(dana),
      'GET /operations/c1/form?': () => ({
        status: 422,
        body: {
          error: 'not_ready',
          message: 'The flow has 6 errors, so it cannot run until they are fixed: …',
          problems: [{ field: 'flowFile', message: 'The flow has 6 errors…', errors }],
        },
      }),
    };
    page('launch');
    const note = (await screen.findAllByRole('alert')).find((a) =>
      a.textContent?.startsWith('The flow has'),
    ) as HTMLElement;
    expect(note.textContent).toContain(
      'The flow has 6 errors, so it cannot run until they are fixed:',
    );
    const links = within(note).getAllByRole('link');
    // Five, then how many more; an administrator may edit: the flow opens for editing there.
    expect(links.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Ping', '/w/net/core/flow/flows/upgrade.flow.yaml?step=n1&edit=1'],
      ['Backup', '/w/net/core/flow/flows/upgrade.flow.yaml?step=n2&edit=1'],
      ['The flow', '/w/net/core/flow/flows/upgrade.flow.yaml?edit=1'],
      ['n4', '/w/net/core/flow/flows/upgrade.flow.yaml?step=n4&edit=1'],
      ['n5', '/w/net/core/flow/flows/upgrade.flow.yaml?step=n5&edit=1'],
      ['and 1 more', '/w/net/core/flow/flows/upgrade.flow.yaml?edit=1'],
    ]);
    expect(note.textContent).toContain('Ping: No module is bound');
    // AFS-187: said once: What the flow needs reads the flow too, and is not shown.
    expect(screen.queryByRole('heading', { name: 'What the flow needs' })).toBeNull();
  });

  it('Launch: a configuration whose flow is gone says so once, in the banner (AFS-187)', async () => {
    const gone = "There is no flow flows/upgrade.flow.yaml on the project's branch";
    routes = {
      ...common(dana),
      'GET /operations/c1': () => ({ body: { ...config, flowGone: gone } }),
      'GET /operations/c1/form?': () => ({
        status: 422,
        body: {
          error: 'not_ready',
          message: 'There is no flow flows/upgrade.flow.yaml at commit 9f2c1e7ab3d4',
          problems: [
            {
              field: 'flowFile',
              message: 'There is no flow flows/upgrade.flow.yaml at commit 9f2c1e7ab3d4',
            },
          ],
        },
      }),
    };
    page('launch');
    await screen.findByText(/it cannot be launched until the flow is back/);
    await waitFor(() =>
      expect(asked.some((x) => x.key.startsWith('GET /operations/c1/form'))).toBe(true),
    );
    expect(screen.queryAllByText(/There is no flow/)).toHaveLength(1);
    expect(screen.queryByRole('heading', { name: 'What the flow needs' })).toBeNull();
  });

  it('Launch: says that nobody is told by mail without a mail server (AFS-572)', async () => {
    routes = {
      ...common(dana),
      'GET /operations/c1': () => ({ body: { ...config, noMail: true } }),
    };
    page('launch');
    expect((await screen.findByText(/No mail server is set/)).closest('dd')?.textContent).toContain(
      'ops, when a run fails',
    );
  });

  it('Launch: says who of those it tells is gone, and who is told instead (AFS-572)', async () => {
    const untold = [{ name: 'ops', why: 'has nobody in it who can be told' }];
    routes = {
      ...common(dana),
      'GET /operations/c1': () => ({ body: { ...config, untold } }),
    };
    page('launch');
    const tells = (await screen.findAllByText(/ops has nobody in it who can be told/))[0];
    expect(tells?.textContent).toContain(
      "instead, whose the run is is told, else the flow's operators, else the administrators",
    );
    cleanup();
    const to = [...config.notify.to, 'dana'];
    routes['GET /operations/c1'] = () => ({
      body: { ...config, notify: { when: 'failed', to }, untold },
    });
    page('launch');
    expect(
      (await screen.findAllByText(/ops has nobody in it who can be told: not told/))[0],
    ).toBeTruthy();
  });

  it('Launch: a configuration with a limit shows it, the fold open', async () => {
    routes = {
      ...common(dana),
      'GET /operations/c1/form?': () => ({ body: { ...form, limit: 'edge' } }),
    };
    page('launch');
    const limit = (await screen.findByDisplayValue('edge')) as HTMLInputElement;
    expect((limit.closest('details') as HTMLDetailsElement).open).toBe(true);
  });

  it('an older operation whose limit no launch takes says so (AFS-573)', async () => {
    const message =
      'A limit cannot take its hosts from a file (@): name the hosts or groups in the limit';
    routes = {
      ...common(dana),
      'GET /operations/c1': () => ({ body: { ...config, limit: '@limits.txt' } }),
      'GET /operations/c1/form?': () => ({
        status: 422,
        body: { error: 'not_ready', message, problems: [{ field: 'limit', message }] },
      }),
    };
    const { unmount } = page('settings');
    await waitFor(() =>
      expect(document.querySelector('[data-limit-problem]')?.textContent).toMatch(
        /^A limit cannot take its hosts from a file .*Nothing starts with the limit @limits.txt/,
      ),
    );
    unmount();
    // Said once there, in place of the form.
    page('launch');
    expect(await screen.findByText(/A limit cannot take its hosts from a file/)).toBeTruthy();
    expect(document.querySelector('[data-limit-problem]')).toBeNull();
  });

  it('Runs: the runs of this configuration, asked of the server', async () => {
    routes = {
      ...common(dana),
      [RUNS]: () => ({
        body: [
          run(12, 'running', 'c1', '2026-11-13T12:00:00.000Z'),
          run(10, 'failed', 'c1', '2026-11-13T10:00:00.000Z'),
        ],
      }),
    };
    page('runs');
    const list = (await screen.findByRole('region', { name: 'Runs' })) as HTMLElement;
    await within(list).findByText('#12');
    const line = document.querySelector('.statusline') as HTMLElement;
    expect(within(line).getByRole('link', { name: flow.file }).getAttribute('href')).toBe(
      '/w/net/core/flow/flows/upgrade.flow.yaml',
    );
    expect(
      within(list)
        .getAllByRole('link')
        .map((a) => a.getAttribute('href')),
    ).toEqual(['/runs/r12', '/runs/r10']);
    // The server filters: nothing says the list is a part of something.
    expect(within(list).queryByText(/Looks among/)).toBeNull();
    expect(within(list).queryByRole('button', { name: 'Older runs' })).toBeNull();
    expect(
      within(screen.getByRole('navigation', { name: 'Operation' }))
        .getByRole('link', { name: 'Runs' })
        .getAttribute('aria-current'),
    ).toBe('page');
    // The launch form is on its own tab.
    expect(screen.queryByRole('button', { name: LAUNCH })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'What the flow needs' })).toBeNull();
  });

  it('Runs: says when there is none', async () => {
    routes = { ...common(dana), [RUNS]: () => ({ body: [] }) };
    page('runs');
    expect(await screen.findByText('No run of this operation yet.')).toBeTruthy();
  });

  it('Runs: older runs are a page further, from where the last one ended', async () => {
    const newest = Array.from({ length: 100 }, (_, i) =>
      run(300 - i, 'succeeded', 'c1', new Date(Date.UTC(2026, 10, 13, 12, 0, -i)).toISOString()),
    );
    const last = newest[99] as { createdAt: string; number: number; id: string };
    const cursor = encodeURIComponent(`${last.createdAt},${last.number},${last.id}`);
    routes = {
      ...common(dana),
      [RUNS]: () => ({ body: newest }),
      [`GET /runs?operation=c1&limit=100&before=${cursor}`]: () => ({
        body: [run(42, 'failed', 'c1', '2026-11-12T08:00:00.000Z')],
      }),
    };
    page('runs');
    const list = (await screen.findByRole('region', { name: 'Runs' })) as HTMLElement;
    fireEvent.click(await within(list).findByRole('button', { name: 'Older runs' }));
    await within(list).findByText('#42');
    expect(within(list).getByText('#300')).toBeTruthy();
    expect(within(list).getByText('No older runs.')).toBeTruthy();
  });

  it('Schedules: the schedules, and nothing of the other tabs', async () => {
    routes = { ...common(dana), 'GET /operations/c1/schedules': () => ({ body: [] }) };
    page('schedules');
    await screen.findByRole('heading', { name: 'Schedules' });
    expect(await screen.findByText('No schedule.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: LAUNCH })).toBeNull();
  });

  it('Settings: the form is changed in place and says Saved; Delete is under it', async () => {
    let now = config;
    routes = {
      ...common(dana),
      'GET /operations/c1': () => ({ body: now }),
      'GET /projects/p1/flows': () => ({ body: { flows: [{ ...flow, problems: [] }] } }),
      'GET /workspaces/net/credentials': () => ({
        body: [{ id: 'k1', name: 'lab key', kind: 'ssh_key' }],
      }),
      'GET /workspaces/net/environments': () => ({ body: [] }),
      'PATCH /operations/c1': (body) => {
        now = { ...config, ...(body as object), inventory: 'inventory/lab.yaml' };
        return { body: now };
      },
      'DELETE /operations/c1': () => ({ status: 204 }),
    };
    vi.stubGlobal('confirm', () => true);
    window.history.replaceState(null, '', '/w/net/core/launch/c1/settings');
    const view = page('settings');
    const name = (await screen.findByLabelText('Name')) as HTMLInputElement;
    expect(name.value).toBe('Nightly check');
    expect(screen.queryByRole('button', { name: LAUNCH })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    fireEvent.change(screen.getByLabelText(/^Inventory/), {
      target: { value: 'inventory/lab.yaml' },
    });
    // AFS-45: real runs refused unless the flow's scenarios passed.
    const needs = screen.getByLabelText(/^Real runs need passing scenarios/) as HTMLInputElement;
    expect(needs.checked).toBe(false);
    fireEvent.click(needs);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('status')).textContent).toBe('Saved.');
    expect(asked.find((a) => a.key === 'PATCH /operations/c1')?.body).toMatchObject({
      name: 'Nightly check',
      flowFile: 'flows/upgrade.flow.yaml',
      inventory: 'inventory/lab.yaml',
      credentials: ['k1'],
      requireScenarios: true,
    });
    // It stays on the tab and shows the new inventory (and in the statusline on Runs).
    expect(window.location.pathname).toBe('/w/net/core/launch/c1/settings');
    expect(document.querySelector('.statusline')).toBeNull();
    await waitFor(() =>
      expect(asked.filter((a) => a.key === 'GET /operations/c1').length).toBeGreaterThan(1),
    );
    expect((screen.getByLabelText(/^Inventory/) as HTMLInputElement).value).toBe(
      'inventory/lab.yaml',
    );
    // Typing again takes the word back.
    fireEvent.change(name, { target: { value: 'Nightly' } });
    expect(screen.queryByRole('status')).toBeNull();

    // Switching to Runs shows the reloaded inventory in the statusline, then back to Settings.
    routes[RUNS] = () => ({ body: [] });
    view.rerender(
      <LaunchConfigPage
        me={dana as unknown as User}
        workspace="net"
        project="core"
        id="c1"
        tab="runs"
      />,
    );
    expect(document.querySelector('.statusline')?.textContent).toContain('inventory/lab.yaml');
    view.rerender(
      <LaunchConfigPage
        me={dana as unknown as User}
        workspace="net"
        project="core"
        id="c1"
        tab="settings"
      />,
    );
    await screen.findByLabelText('Name');

    fireEvent.click(screen.getByRole('button', { name: 'Delete this operation' }));
    await waitFor(() => expect(window.location.pathname).toBe('/w/net/core'));
    expect(asked.some((a) => a.key === 'DELETE /operations/c1')).toBe(true);
  });

  it('AFS-575: Settings saved over somebody else keeps the typing and their limit', async () => {
    let now: Record<string, unknown> = { ...config, limit: undefined };
    routes = {
      ...common(dana),
      'GET /operations/c1': () => ({ body: now }),
      'GET /projects/p1/flows': () => ({ body: { flows: [{ ...flow, problems: [] }] } }),
      'GET /workspaces/net/credentials': () => ({
        body: [{ id: 'k1', name: 'lab key', kind: 'ssh_key' }],
      }),
      'GET /workspaces/net/environments': () => ({ body: [] }),
      'PATCH /operations/c1': (body) => {
        const { was, ...sent } = body as { was: Record<string, unknown> };
        if ((was.limit ?? undefined) !== now.limit)
          return {
            status: 409,
            body: {
              error: 'changed_since',
              message: 'The operation was changed by someone else',
              now: { limit: now.limit, credentials: [] },
            },
          };
        now = { ...now, ...sent };
        return { body: now };
      },
    };
    page('settings');
    const name = () => screen.getByLabelText('Name') as HTMLInputElement;
    await screen.findByLabelText('Name');
    fireEvent.change(name(), { target: { value: 'Nightly' } });
    now = { ...now, limit: 'fw-edge-01', credentials: [] };
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(document.querySelector('[data-changed-since]')?.textContent).toMatch(
        /Credentials: lab key before, none now.*Limit: none before, fw-edge-01 now|Limit: none before, fw-edge-01 now.*Credentials: lab key before, none now/,
      ),
    );
    expect(name().value).toBe('Nightly');
    fireEvent.click(screen.getByRole('button', { name: 'Keep their changes and save mine' }));
    expect((await screen.findByRole('status')).textContent).toBe('Saved.');
    expect(now).toMatchObject({ name: 'Nightly', limit: 'fw-edge-01', credentials: [] });
    // The form shows theirs now: a second save does not send the old limit again.
    expect((screen.getByLabelText(/^Limit/) as HTMLInputElement).value).toBe('fw-edge-01');
    fireEvent.change(name(), { target: { value: 'Nightly check' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(now.name).toBe('Nightly check'));
    expect(now).toMatchObject({ limit: 'fw-edge-01', credentials: [] });
  });

  it('Settings: who may not change them reads them', async () => {
    routes = common(omar);
    page('settings', omar);
    expect(await screen.findByText(/Changing them needs read and write/)).toBeTruthy();
    expect(screen.getByText('Tells')).toBeTruthy();
    expect(screen.getByText('ops, when a run fails')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Delete/ })).toBeNull();
  });
});

describe('the launch form', () => {
  it('hides secret inputs, says what would run, and shows a problem at its field', async () => {
    let refuse = true;
    routes = {
      ...common(omar),
      'POST /operations/c1/check': () =>
        refuse
          ? {
              status: 422,
              body: {
                error: 'not_ready',
                message: 'api_password is required',
                problems: [{ field: 'api_password', message: 'api_password is required' }],
              },
            }
          : {
              body: {
                launch: {
                  operation: 'c1',
                  project: 'p1',
                  commit: COMMIT,
                  ref: 'main',
                  flow,
                  mode: 'check',
                  inputs: { devices: ['fw-edge-01'], api_password: '***', retries: 3 },
                  targets: ['fw-edge-01'],
                  credentials: ['k1'],
                },
                form,
              },
            },
    };
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    const secret = (await screen.findByLabelText(/api_password/)) as HTMLInputElement;
    expect(secret.type).toBe('password');
    expect((screen.getByLabelText(/^devices/) as HTMLInputElement).value).toBe('fw-edge-01');
    // Someone who is not an administrator asks, and does not launch.
    expect(screen.queryByRole('button', { name: LAUNCH })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'What would run' }));
    await waitFor(() => expect(secret.getAttribute('aria-invalid')).toBe('true'));
    expect(screen.getByText('api_password is required')).toBeTruthy();

    refuse = false;
    fireEvent.change(secret, { target: { value: 's3cret-value' } });
    // AFS-140: the problem goes once its field is changed, not at the next question.
    expect(secret.getAttribute('aria-invalid')).toBeNull();
    expect(screen.queryByText('api_password is required')).toBeNull();
    expect(screen.queryByText(/Some fields need a look/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'What would run' }));
    await screen.findByRole('heading', { name: 'What would run' });
    expect(secret.getAttribute('aria-invalid')).toBeNull();
    expect(screen.getByText('***')).toBeTruthy();
    const sent = asked.filter((a) => a.key === 'POST /operations/c1/check').at(-1);
    expect(sent?.body).toEqual({
      inputs: { devices: 'fw-edge-01', api_password: 's3cret-value', retries: '3' },
    });
    // AFS-67: reading the hosts starts a container: ro does not ask.
    expect(screen.queryByRole('heading', { name: 'Hosts in the inventory' })).toBeNull();
    expect(asked.some((a) => a.key === 'POST /operations/c1/facts')).toBe(false);
  });

  it('who may launch sees the hosts the inventory resolves the targets to (AFS-67)', async () => {
    routes = {
      ...common(dana),
      'POST /operations/c1/check': () => ({
        body: {
          launch: {
            operation: 'c1',
            project: 'p1',
            commit: COMMIT,
            flow,
            mode: 'check',
            inputs: { devices: ['edge', 'fw-lab-09'] },
            targets: ['edge', 'fw-lab-09'],
            credentials: [],
          },
          form,
        },
      }),
      'POST /operations/c1/facts': () => ({
        body: {
          facts: {
            sources: ['inventory/prod/hosts.yaml'],
            count: 2,
            hosts: ['fw-edge-01', 'fw-edge-02'],
            unknown: ['fw-lab-09'],
            uses: [],
            prod: ['prod'],
            vault: false,
            environment: 'ee:1 (docker)',
          },
          environment: 'ee:1 (docker)',
          commit: COMMIT,
        },
      }),
    };
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    fireEvent.change(await screen.findByLabelText(/api_password/), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'What would run' }));
    await screen.findByRole('heading', { name: 'Hosts in the inventory' });
    expect(await screen.findByText('Hosts: 2 (fw-edge-01, fw-edge-02)')).toBeTruthy();
    expect(screen.getByText('Not in the inventory: fw-lab-09')).toBeTruthy();
    expect(screen.getByText('Production-looking: prod')).toBeTruthy();
    // The same request as the check.
    const check = asked.find((a) => a.key === 'POST /operations/c1/check');
    // The one for the check (the groups were asked for when the tab opened, AFS-99).
    const facts = asked.find(
      (a) => a.key === 'POST /operations/c1/facts' && !(a.body as { groups?: boolean }).groups,
    );
    expect(facts?.body).toEqual(check?.body);
  });

  it('a host list offers the inventory groups as buttons and while typing, read once (AFS-97, AFS-99)', async () => {
    routes = {
      ...common(dana),
      'POST /operations/c1/facts': () => ({
        body: { groups: ['edge', 'lab', 'prod'], environment: 'ee:1 (docker)', commit: COMMIT },
      }),
    };
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    const devices = (await screen.findByLabelText(/devices/)) as HTMLInputElement;
    // Read when the tab opens, as the canvas's dialog reads them when it opens.
    const groups = await screen.findByRole('group', { name: 'Groups for devices' });
    expect(asked.find((a) => a.key === 'POST /operations/c1/facts')?.body).toMatchObject({
      groups: true,
    });
    // A button adds its group to what is there, and takes it out again.
    expect(devices.value).toBe('fw-edge-01');
    fireEvent.click(within(groups).getByRole('button', { name: 'lab' }));
    expect(devices.value).toBe('fw-edge-01, lab');
    expect(within(groups).getByRole('button', { name: 'lab' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    fireEvent.click(within(groups).getByRole('button', { name: 'lab' }));
    expect(devices.value).toBe('fw-edge-01');
    // Suggestions start with what is typed (a browser shows only those).
    const options = () =>
      [...(document.getElementById(devices.getAttribute('list') ?? '')?.children ?? [])].map(
        (o) => (o as HTMLOptionElement).value,
      );
    expect(options()).toEqual(['fw-edge-01, edge', 'fw-edge-01, lab', 'fw-edge-01, prod']);
    fireEvent.change(devices, { target: { value: 'edge, l' } });
    expect(options()).toEqual(['edge, lab']);
    expect(asked.filter((a) => a.key === 'POST /operations/c1/facts')).toHaveLength(1);
  });

  it('AFS-402: a kept answer says when it was read; Read again asks for a new one', async () => {
    let reads = 0;
    routes = {
      ...common(dana),
      'POST /operations/c1/facts': (body) => {
        reads += 1;
        const fresh = (body as { fresh?: boolean }).fresh;
        return {
          body: {
            groups: fresh ? ['edge', 'lab'] : ['edge'],
            environment: 'ee:1 (docker)',
            commit: COMMIT,
            ...(fresh ? {} : { readAt: '2026-11-13T12:00:00.000Z' }),
          },
        };
      },
    };
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    await screen.findByRole('group', { name: 'Groups for devices' });
    expect(document.querySelector('[data-inventory-read]')?.textContent).toMatch(/^Read at \S+/);
    fireEvent.click(screen.getByRole('button', { name: 'Read the inventory again' }));
    await waitFor(() =>
      expect(
        within(screen.getByRole('group', { name: 'Groups for devices' })).queryByRole('button', {
          name: 'lab',
        }),
      ).toBeTruthy(),
    );
    const facts = asked.filter((a) => a.key === 'POST /operations/c1/facts');
    expect(facts.at(-1)?.body).toMatchObject({ groups: true, fresh: true });
    expect(reads).toBe(2);
    // A new answer is not said to be an old one.
    expect(document.querySelector('[data-inventory-read]')?.textContent).toBe(
      'Read the inventory again',
    );
  });

  it('AFS-261: groups that cannot be read say why, once, instead of "No groups to pick"', async () => {
    const why =
      'The hosts could not be read from the inventory: Cannot read the credential "NetBox token" (NETBOX_TOKEN): HashiCorp Vault "Lab Vault" refused the read (403)';
    routes = {
      ...common(dana),
      'POST /operations/c1/facts': () => ({
        body: {
          groups: [],
          groupHosts: {},
          groupsError: why,
          factsError: why,
          environment: 'ee:1 (docker)',
          commit: COMMIT,
        },
      }),
    };
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    expect(await screen.findByText(why)).toBeTruthy();
    expect(screen.getAllByText(why)).toHaveLength(1);
    expect(screen.queryByText('No groups to pick from the inventory.')).toBeNull();
  });

  it('targets the inventory lacks and a limit that leaves none are said at the field (AFS-147)', async () => {
    routes = {
      ...common(dana),
      'POST /operations/c1/facts': (body) => {
        const typed = (body as { inputs?: { devices?: string }; limit?: string }) ?? {};
        const unknown = /nosuchhost/.test(typed.inputs?.devices ?? '') ? ['nosuchhost'] : [];
        return {
          body: {
            groups: ['edge'],
            groupHosts: { edge: { count: 2, hosts: ['fw-edge-01', 'fw-edge-02'] } },
            facts: {
              sources: ['inventory/hosts.yaml'],
              count: 1,
              hosts: ['fw-edge-01'],
              unknown,
              uses: [],
              prod: [],
              vault: false,
              environment: 'ee:1 (docker)',
            },
            ...(typed.limit ? { limited: { pattern: typed.limit, hosts: [], count: 0 } } : {}),
            environment: 'ee:1 (docker)',
            commit: COMMIT,
          },
        };
      },
    };
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    const devices = (await screen.findByLabelText(/devices/)) as HTMLInputElement;
    // A group's button says how many hosts it adds.
    const groups = await screen.findByRole('group', { name: 'Groups for devices' });
    expect(within(groups).getByRole('button', { name: /edge/ }).textContent).toBe('edge · 2');
    fireEvent.change(devices, { target: { value: 'fw-edge-01, nosuchhost' } });
    expect(
      await screen.findByText(
        /Not in the inventory, so nothing runs there: nosuchhost/,
        undefined,
        {
          timeout: 3000,
        },
      ),
    ).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Limit'), { target: { value: 'sw-edge-01' } });
    expect(
      await screen.findByText(/leaves none of the targets' hosts/, undefined, { timeout: 3000 }),
    ).toBeTruthy();
  });

  it('a limit emptied runs without one; a launch where no device would run is off (AFS-191, AFS-410)', async () => {
    routes = {
      ...common(dana),
      'GET /operations/c1/form?': () => ({ body: { ...form, limit: 'nosuchhost' } }),
      'POST /operations/c1/facts': (body) => {
        const typed = (body as { limit?: string }) ?? {};
        const limit = typed.limit ?? 'nosuchhost';
        return {
          body: {
            groups: [],
            facts: {
              sources: ['inventory/hosts.yaml'],
              count: 1,
              hosts: ['fw-edge-01'],
              unknown: [],
              uses: [],
              prod: [],
              vault: false,
              environment: 'ee:1 (docker)',
            },
            ...(limit ? { limited: { pattern: limit, hosts: [], count: 0 } } : {}),
            environment: 'ee:1 (docker)',
            commit: COMMIT,
          },
        };
      },
      'POST /operations/c1/launch': () => ({
        status: 201,
        body: { id: 'r9', number: 9, state: 'queued' },
      }),
      'GET /runs/r9': () => ({ status: 404, body: { error: 'not_found', message: 'gone' } }),
    };
    const questions: string[] = [];
    let yes = false;
    vi.stubGlobal('confirm', (text: string) => {
      questions.push(text);
      return yes;
    });
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    const limit = (await screen.findByDisplayValue('nosuchhost')) as HTMLInputElement;
    expect(screen.getByText(/Empty: no limit/)).toBeTruthy();
    await screen.findByText(/leaves none of the targets' hosts/, undefined, { timeout: 3000 });
    // AFS-410: no device to run on: Launch is off and says why; Enter starts nothing either.
    await waitFor(() =>
      expect((screen.getByRole('button', { name: LAUNCH }) as HTMLButtonElement).disabled).toBe(
        true,
      ),
    );
    expect(document.querySelector('[data-launch-off-why]')?.textContent).toBe(
      'No device to run on: see the targets and the limit.',
    );
    fireEvent.submit(limit.closest('form') as HTMLFormElement);
    expect(questions).toHaveLength(0);
    expect(asked.some((a) => a.key === 'POST /operations/c1/launch')).toBe(false);
    // Emptied: no limit, said at the field, and the run is asked for without one.
    fireEvent.change(limit, { target: { value: '' } });
    await waitFor(
      () => expect(screen.queryByText(/leaves none of the targets' hosts/)).toBeNull(),
      {
        timeout: 3000,
      },
    );
    yes = true;
    fireEvent.click(screen.getByRole('button', { name: LAUNCH }));
    await waitFor(() => expect(window.location.pathname).toBe('/runs/r9'));
    expect(questions).toHaveLength(0);
    const launched = asked.find((a) => a.key === 'POST /operations/c1/launch');
    expect(launched?.body).toMatchObject({ limit: '' });
  });

  it('the groups keep one place while they are read, so the buttons do not move (AFS-138)', async () => {
    let answer: (v: unknown) => void = () => undefined;
    routes = {
      ...common(dana),
      // The answer's body comes when the test says.
      'POST /operations/c1/facts': () => ({
        body: new Promise((r) => {
          answer = r;
        }),
      }),
    };
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    const reading = await screen.findByText("Reading the inventory's groups…");
    const slot = reading.closest('.group-slot');
    expect(slot).toBeTruthy();
    // None found: the same place says so, rather than closing up under the buttons.
    answer({ groups: [], environment: 'ee:1 (docker)', commit: COMMIT });
    const none = await screen.findByText('No groups to pick from the inventory.');
    expect(none.closest('.group-slot')).toBe(slot);
  });

  it('Recipients suggests the people and groups of the server (AFS-97)', async () => {
    routes = {
      ...common(dana),
      'GET /projects/p1/flows': () => ({ body: { flows: [{ ...flow, problems: [] }] } }),
      'GET /workspaces/net/credentials': () => ({ body: [] }),
      'GET /workspaces/net/environments': () => ({ body: [] }),
      'GET /workspaces/net/recipients': () => ({
        body: [
          { name: 'network-oncall', kind: 'group' },
          { name: 'dana', kind: 'user', label: 'Dana Admin' },
          { name: 'omar', kind: 'user', label: 'Omar Operator' },
        ],
      }),
    };
    window.history.replaceState(null, '', '/w/net/core/launch/c1/settings');
    render(<App />);
    fireEvent.change(await screen.findByLabelText('Notify when'), { target: { value: 'failed' } });
    const whom = screen.getByLabelText(/^Recipients/) as HTMLInputElement;
    fireEvent.change(whom, { target: { value: 'dana, ' } });
    await waitFor(() => expect(whom.getAttribute('list')).toBeTruthy());
    const options = [...(document.getElementById(whom.getAttribute('list') ?? '')?.children ?? [])];
    expect(options.map((o) => (o as HTMLOptionElement).value)).toEqual([
      'dana, network-oncall',
      'dana, omar',
    ]);
  });

  it('an administrator launches (and goes to the run), and keeps start values without secrets', async () => {
    routes = {
      ...common(dana),
      'POST /operations/c1/launch': () => ({
        status: 201,
        body: { id: 'r9', number: 9, state: 'queued' },
      }),
      'PATCH /operations/c1': (body) => ({
        body: { ...config, inputs: (body as { inputs: object }).inputs },
      }),
      'GET /runs/r9': () => ({ status: 404, body: { error: 'not_found', message: 'gone' } }),
    };
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    const secret = await screen.findByLabelText(/api_password/);
    fireEvent.change(secret, { target: { value: 's3cret-value' } });
    fireEvent.change(screen.getByLabelText(/^retries/), { target: { value: '5' } });
    fireEvent.click(screen.getByLabelText(/^real run/i));

    const keep = screen.getByRole('button', { name: 'Keep as start values' });
    keep.focus();
    fireEvent.click(keep);
    // AFS-485: off while it saves, and a browser takes the focus off it then.
    keep.blur();
    await screen.findByText(/Start values kept: devices, retries/);
    await waitFor(() => expect(document.activeElement).toBe(keep));
    const patch = asked.find((a) => a.key === 'PATCH /operations/c1');
    expect(patch?.body).toEqual({
      inputs: { devices: ['fw-edge-01'], retries: 5 },
      was: { inputs: { devices: ['fw-edge-01'] } },
    });

    fireEvent.click(screen.getByRole('button', { name: LAUNCH }));
    await waitFor(() => expect(window.location.pathname).toBe('/runs/r9'));
    const launched = asked.find((a) => a.key === 'POST /operations/c1/launch');
    expect(launched?.body).toMatchObject({
      inputs: { api_password: 's3cret-value', retries: '5' },
    });
  });
});

// AFS-400: a secret input is stored with the configuration by a button of its own (write-only),
// replaced or forgotten the same way; who may only launch sees no such button.
describe('a stored secret input', () => {
  const withStored = (stored: boolean) => ({
    ...form,
    fields: form.fields.map((f) =>
      f.name === 'api_password' ? { ...f, ...(stored ? { stored: true } : {}) } : f,
    ),
  });

  it('is stored by its own button, not shown again, and forgotten on request', async () => {
    let stored = false;
    routes = {
      ...common(dana),
      'GET /operations/c1/form?': () => ({ body: withStored(stored) }),
      'PATCH /operations/c1': (body) => {
        const value = (body as { storedInputs: Record<string, string | null> }).storedInputs
          .api_password;
        stored = !!value;
        return { body: config };
      },
    };
    vi.spyOn(window, 'confirm').mockImplementation(() => true);
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    const secret = (await screen.findByLabelText(/api_password/)) as HTMLInputElement;
    const store = screen.getByRole('button', { name: 'Store this value' }) as HTMLButtonElement;
    // Nothing typed: nothing to store.
    expect(store.disabled).toBe(true);
    expect(secret.required).toBe(true);
    fireEvent.change(secret, { target: { value: 's3cret-value' } });
    fireEvent.click(store);
    await screen.findByText(/api_password is stored, never to be shown again/);
    expect(asked.find((a) => a.key === 'PATCH /operations/c1')?.body).toEqual({
      storedInputs: { api_password: 's3cret-value' },
    });
    // The page forgets it too, and a launch need not give it any more.
    await screen.findByRole('button', { name: 'Forget the stored value' });
    const after = screen.getByLabelText(/api_password/) as HTMLInputElement;
    expect(after.value).toBe('');
    expect(after.required).toBe(false);
    expect(after.placeholder).toBe('stored');
    expect(document.body.textContent).not.toContain('s3cret-value');
    expect(screen.getByRole('button', { name: 'Replace the stored value' })).toBeTruthy();

    const forget = screen.getByRole('button', { name: 'Forget the stored value' });
    forget.focus();
    fireEvent.click(forget);
    await screen.findByText('The stored value of api_password is forgotten.');
    expect(asked.filter((a) => a.key === 'PATCH /operations/c1').at(-1)?.body).toEqual({
      storedInputs: { api_password: null },
    });
    await screen.findByRole('button', { name: 'Store this value' });
    // AFS-485: Forget is gone: the focus is on its input, not on the page's body.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText(/api_password/)));
  });

  it('who may only launch sees that it is stored, with no button to change it', async () => {
    routes = {
      ...common(omar),
      'GET /operations/c1/form?': () => ({ body: withStored(true) }),
    };
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    const secret = (await screen.findByLabelText(/api_password/)) as HTMLInputElement;
    expect(secret.required).toBe(false);
    expect(screen.getByText(/a value is stored with this operation/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /stored value|Store this value/ })).toBeNull();
  });
});

// AFS-368 (R3E3-2): Launch is disabled while it asks; refused, the focus is on it again, not on
// the page's body.
describe('a refused launch', () => {
  it('leaves the focus on Launch, the refusal said', async () => {
    routes = {
      ...common(dana),
      'POST /operations/c1/launch': () => ({
        status: 409,
        body: { error: 'busy', message: 'The runner is full: try again in a minute' },
      }),
    };
    vi.stubGlobal('confirm', () => true);
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    await screen.findByLabelText(/^retries/);
    const launch = screen.getByRole('button', { name: LAUNCH });
    // A browser drops the focus of a button disabled under it; jsdom does not, so the test does.
    const drop = new MutationObserver(() => {
      if ((document.activeElement as HTMLButtonElement | null)?.disabled)
        (document.activeElement as HTMLElement).blur();
    });
    drop.observe(document.body, { attributes: true, subtree: true, attributeFilter: ['disabled'] });
    launch.focus();
    fireEvent.click(launch);
    expect(await screen.findByText(/The runner is full/)).toBeTruthy();
    drop.disconnect();
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: LAUNCH })),
    );
  });
});

// AFS-177: Step by step on the launch form: the run pauses before each step, at the person's
// pause points too after Continue.
describe('a step-by-step launch', () => {
  it('asks for every step, with the pause points the person keeps on the flow', async () => {
    routes = {
      ...common(dana),
      'GET /projects/p1/pause-points?path=flows%2Fupgrade.flow.yaml': () => ({
        body: { points: ['01M6GPM99KC9TX091MCH61REQV'] },
      }),
      'POST /operations/c1/launch': () => ({
        status: 201,
        body: { id: 'r9', number: 9, state: 'queued' },
      }),
      'GET /runs/r9': () => ({ status: 404, body: { error: 'not_found', message: 'gone' } }),
    };
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    fireEvent.change(await screen.findByLabelText(/api_password/), {
      target: { value: 's3cret-value' },
    });
    const tick = screen.getByLabelText(/^Step by step/) as HTMLInputElement;
    expect(tick.checked).toBe(false);
    fireEvent.click(tick);
    fireEvent.click(screen.getByRole('button', { name: LAUNCH }));
    await waitFor(() => expect(window.location.pathname).toBe('/runs/r9'));
    const launched = asked.find((a) => a.key === 'POST /operations/c1/launch');
    expect(launched?.body).toMatchObject({
      step: { every: true, points: ['01M6GPM99KC9TX091MCH61REQV'] },
    });
  });

  it('a launch without the tick asks for no step', async () => {
    routes = {
      ...common(dana),
      'POST /operations/c1/launch': () => ({
        status: 201,
        body: { id: 'r9', number: 9, state: 'queued' },
      }),
      'GET /runs/r9': () => ({ status: 404, body: { error: 'not_found', message: 'gone' } }),
    };
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    fireEvent.change(await screen.findByLabelText(/api_password/), {
      target: { value: 's3cret-value' },
    });
    fireEvent.click(screen.getByRole('button', { name: LAUNCH }));
    await waitFor(() => expect(window.location.pathname).toBe('/runs/r9'));
    const launched = asked.find((a) => a.key === 'POST /operations/c1/launch');
    expect((launched?.body as { step?: unknown } | undefined)?.step).toBeUndefined();
    expect(asked.some((a) => a.key.includes('pause-points'))).toBe(false);
  });
});

// AFS-264: Debug with pause points paused only at the first point; "Pause before the first step"
// (ticked at first, as in the designer's Debug dialog) pauses before step 1 too.
describe('a debug launch', () => {
  const POINT = { node: '01M6GPM99KC9TX091MCH61REQV' };
  const debugLaunch = async (untick: boolean) => {
    routes = {
      ...common(dana),
      'GET /projects/p1/pause-points?path=flows%2Fupgrade.flow.yaml': () => ({
        body: { points: [POINT] },
      }),
      'POST /operations/c1/launch': () => ({
        status: 201,
        body: { id: 'r9', number: 9, state: 'queued' },
      }),
      'GET /runs/r9': () => ({ status: 404, body: { error: 'not_found', message: 'gone' } }),
    };
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    fireEvent.change(await screen.findByLabelText(/api_password/), {
      target: { value: 's3cret-value' },
    });
    const tick = screen.getByLabelText(/^Pause before the first step/) as HTMLInputElement;
    expect(tick.checked).toBe(true);
    if (untick) fireEvent.click(tick);
    fireEvent.click(screen.getByRole('button', { name: 'Debug' }));
    await waitFor(() => expect(window.location.pathname).toBe('/runs/r9'));
    return asked.find((a) => a.key === 'POST /operations/c1/launch')?.body;
  };

  it('ticked (as it starts): pauses before the first step and at the pause points', async () => {
    expect(await debugLaunch(false)).toMatchObject({
      step: { every: true, points: [POINT], debug: true },
    });
  });

  it('not ticked: pauses only at the pause points', async () => {
    expect(await debugLaunch(true)).toMatchObject({
      step: { every: false, points: [POINT], debug: true },
    });
  });

  it('unticked with no pause points: ticked again, saying why', async () => {
    routes = {
      ...common(dana),
      'GET /projects/p1/pause-points?path=flows%2Fupgrade.flow.yaml': () => ({
        body: { points: [] },
      }),
    };
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    const tick = (await screen.findByLabelText(/^Pause before the first step/)) as HTMLInputElement;
    fireEvent.click(tick);
    expect(await screen.findByText(/You have no pause points on this flow/)).toBeTruthy();
    expect(tick.checked).toBe(true);
  });

  it('a plain Launch is not changed by the tick', async () => {
    routes = {
      ...common(dana),
      'POST /operations/c1/launch': () => ({
        status: 201,
        body: { id: 'r9', number: 9, state: 'queued' },
      }),
      'GET /runs/r9': () => ({ status: 404, body: { error: 'not_found', message: 'gone' } }),
    };
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    fireEvent.change(await screen.findByLabelText(/api_password/), {
      target: { value: 's3cret-value' },
    });
    expect(
      (screen.getByLabelText(/^Pause before the first step/) as HTMLInputElement).checked,
    ).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: LAUNCH }));
    await waitFor(() => expect(window.location.pathname).toBe('/runs/r9'));
    const launched = asked.find((a) => a.key === 'POST /operations/c1/launch');
    expect((launched?.body as { step?: unknown } | undefined)?.step).toBeUndefined();
  });
});

describe('what a level shows', () => {
  it('an operator on the flow launches as configured: no other branch, no start values, no change', async () => {
    routes = {
      ...common(omar),
      'GET /projects/p1/access': () => ({
        body: { admin: false, workspace: 'ro', approve: false, flows: { [flow.file]: 'operator' } },
      }),
    };
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    expect(await screen.findByRole('button', { name: LAUNCH })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Keep as start values' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Change' })).toBeNull();
    // AFS-264: no Debug here, so no tick of its own either.
    expect(screen.queryByRole('button', { name: 'Debug' })).toBeNull();
    expect(screen.queryByLabelText(/^Pause before the first step/)).toBeNull();
    expect((screen.getByLabelText(/^Branch/) as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText(/another branch or commit needs read/)).toBeTruthy();
    // AFS-191: said once, not again at each field.
    expect(screen.getAllByText(/needs read and write/)).toHaveLength(1);
  });
});

describe('AFS-150: leaving with typing not saved', () => {
  const LEAVE = 'Leave this page? What you typed is not saved.';
  const tab = (name: string) =>
    within(screen.getByRole('navigation', { name: 'Operation' })).getByRole('link', {
      name,
    });
  const settingsRoutes = () => ({
    ...common(dana),
    'GET /projects/p1/access': () => ({
      body: { admin: true, workspace: 'rw', approve: true, flows: {} },
    }),
    'GET /projects/p1/flows': () => ({ body: { flows: [{ ...flow, problems: [] }] } }),
    'GET /workspaces/net/credentials': () => ({ body: [] }),
    'GET /workspaces/net/environments': () => ({ body: [] }),
  });

  it("a configuration's Settings ask before a tab loses the typing; typing it back does not", async () => {
    routes = settingsRoutes();
    const questions: string[] = [];
    let answer = false;
    vi.stubGlobal('confirm', (text: string) => {
      questions.push(text);
      return answer;
    });
    window.history.replaceState(null, '', '/w/net/core/launch/c1/settings');
    render(<App />);
    const name = (await screen.findByLabelText('Name')) as HTMLInputElement;
    fireEvent.change(name, { target: { value: 'a10 lc one' } });
    fireEvent.click(tab('Launch'));
    expect(questions).toEqual([LEAVE]);
    expect(window.location.pathname).toBe('/w/net/core/launch/c1/settings');
    expect(name.value).toBe('a10 lc one');
    // As it was saved: nothing to lose, nothing asked.
    fireEvent.change(name, { target: { value: 'Nightly check' } });
    fireEvent.click(tab('Runs'));
    expect(questions).toHaveLength(1);
    await waitFor(() => expect(window.location.pathname).toBe('/w/net/core/launch/c1/runs'));
    answer = true;
  });

  it('the launch page asks when the configuration is left, not on its own tabs', async () => {
    routes = {
      ...settingsRoutes(),
      'GET /runs?operation=c1&limit=100': () => ({ body: [] }),
    };
    const questions: string[] = [];
    vi.stubGlobal('confirm', (text: string) => {
      questions.push(text);
      return false;
    });
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    fireEvent.change(await screen.findByLabelText(/^retries/), { target: { value: '5' } });
    // Runs is a tab of the same page, which keeps the typing.
    fireEvent.click(tab('Runs'));
    await waitFor(() => expect(window.location.pathname).toBe('/w/net/core/launch/c1/runs'));
    expect(questions).toEqual([]);
    // The project's page does not.
    // AFS-154: the breadcrumb names the project (Core), or its key until the name is read.
    fireEvent.click(screen.getByRole('link', { name: /^(core|Core)$/ }));
    expect(questions).toEqual([LEAVE]);
    expect(window.location.pathname).toBe('/w/net/core/launch/c1/runs');
  });

  it('a new configuration asks before the page is left', async () => {
    routes = settingsRoutes();
    const questions: string[] = [];
    vi.stubGlobal('confirm', (text: string) => {
      questions.push(text);
      return false;
    });
    window.history.replaceState(null, '', '/w/net/core/launch/new');
    render(<App />);
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Upgrade' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(questions).toEqual([LEAVE]);
    expect(window.location.pathname).toBe('/w/net/core/launch/new');
  });

  it('an operator who types the address is told it needs rw, not given the form', async () => {
    routes = {
      ...common(omar),
      'GET /projects/p1/access': () => ({
        body: { admin: false, workspace: 'ro', approve: false, flows: { [flow.file]: 'operator' } },
      }),
    };
    window.history.replaceState(null, '', '/w/net/core/launch/new');
    render(<App />);
    expect(await screen.findByText(/needs read and write on the flow it runs/)).toBeTruthy();
    expect(screen.queryByLabelText('Name')).toBeNull();
    expect(asked.some((a) => a.key.startsWith('GET /workspaces/net/recipients'))).toBe(false);
  });
});

describe('adding an operation', () => {
  it('offers the flows, branches and run credentials, and shows a refusal at its field', async () => {
    routes = {
      ...common(dana),
      'GET /projects/p1/flows': () => ({
        body: { flows: [{ ...flow, file: 'flows/upgrade.flow.yaml', problems: [] }] },
      }),
      'GET /workspaces/net/credentials': () => ({
        body: [
          { id: 'k1', name: 'lab key', kind: 'ssh_key' },
          { id: 'k2', name: 'github', kind: 'git_token' },
        ],
      }),
      'POST /projects/p1/operations': () => ({
        status: 400,
        body: { error: 'invalid', message: 'No inventory/prod at main', field: 'inventory' },
      }),
    };
    window.history.replaceState(null, '', '/w/net/core/launch/new');
    render(<App />);
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Upgrade' } });
    fireEvent.change(screen.getByLabelText(/^Flow/), {
      target: { value: 'flows/upgrade.flow.yaml' },
    });
    // The branches come in their own request: under load, after the flows.
    expect(await screen.findByRole('option', { name: 'try/idea' })).toBeTruthy();
    // A git token is for a repository, not a run.
    expect(screen.queryByText('github')).toBeNull();
    fireEvent.click(await screen.findByRole('checkbox', { name: /lab key/ }));
    fireEvent.change(screen.getByLabelText(/^Inventory/), { target: { value: 'inventory/prod' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() =>
      expect(screen.getByLabelText(/^Inventory/).getAttribute('aria-invalid')).toBe('true'),
    );
    expect(asked.find((a) => a.key === 'POST /projects/p1/operations')?.body).toMatchObject({
      name: 'Upgrade',
      flowFile: 'flows/upgrade.flow.yaml',
      inventory: 'inventory/prod',
      gitRef: null,
      credentials: ['k1'],
      mode: 'check',
    });
  });
});

describe('AFS-140: an operation of a project without flows', () => {
  it('says there is no flow to run instead of an empty list', async () => {
    routes = {
      ...common(dana),
      'GET /projects/p1/flows': () => ({ body: { flows: [] } }),
    };
    window.history.replaceState(null, '', '/w/net/core/launch/new');
    render(<App />);
    expect(await screen.findByText(/The project has no flow yet/)).toBeTruthy();
    expect(screen.queryByLabelText(/^Flow/)).toBeNull();
    expect(screen.getByRole('link', { name: 'Make a flow on the project page' })).toBeTruthy();
  });
});

describe('suggestions for a list of names (AFS-99)', () => {
  const names = ['change-board', 'andre', 'olga'];
  it('start with what is typed: a whole last name gets the others after it, a part is completed', () => {
    expect(listSuggestions('', names)).toEqual(names);
    expect(listSuggestions('olga', names)).toEqual(['olga, change-board', 'olga, andre']);
    expect(listSuggestions('olga, and', names)).toEqual(['olga, andre']);
    expect(listSuggestions('olga, ', names)).toEqual(['olga, change-board', 'olga, andre']);
    expect(listSuggestions('["olga"]', names)).toEqual([]);
  });
  it('a name is added to the list, or taken out of it', () => {
    expect(toggleName('', 'web')).toBe('web');
    expect(toggleName('db,  web', 'web')).toBe('db');
    expect(toggleName('db', 'web')).toBe('db, web');
    // AFD-564: a name with a blank stays one name, picked or taken out.
    expect(toggleName('', 'core 01')).toBe('["core 01"]');
    expect(toggleName('["core 01"]', 'web')).toBe('["core 01","web"]');
    expect(toggleName('["core 01","web"]', 'core 01')).toBe('web');
  });
});

describe('what a form gives a run (AFD-560)', () => {
  it('a field emptied goes empty; one that started empty and stayed so is not given', () => {
    const fields = [
      { name: 'backup', text: '192.0.2.7' },
      { name: 'note', text: '' },
      { name: 'site', text: '' },
    ];
    expect(givenTexts({ backup: '', note: ' ', site: 'ams' }, fields)).toEqual({
      backup: '',
      site: 'ams',
    });
  });

  it('an emptied number or yes or no says the value it runs with (AFS-571)', () => {
    const count = { name: 'count', label: 'Count', type: 'integer', text: '5' };
    expect(runsWhenEmpty(count, '')).toBe('5');
    expect(runsWhenEmpty(count, '3')).toBeUndefined();
    expect(runsWhenEmpty({ ...count, required: true }, '')).toBeUndefined();
    expect(runsWhenEmpty({ ...count, type: 'string' }, '')).toBeUndefined();
    // The question before an operation runs names it as well.
    expect(valueWords(count as never, '')).toBe('5');
    expect(valueWords({ ...count, text: '' } as never, '')).toBe('(none)');
  });
});

describe('AFS-208: launching says what it is about', () => {
  const facts = (count: number) => ({
    body: {
      groups: ['edge'],
      groupHosts: { edge: { count, hosts: [] } },
      facts: {
        sources: ['inventory/hosts.yaml'],
        count,
        hosts: Array.from({ length: count }, (_, i) => `fw-edge-0${i + 1}`),
        unknown: [],
        uses: [],
        prod: [],
        vault: false,
        environment: 'ee:1 (docker)',
      },
      environment: 'ee:1 (docker)',
      commit: COMMIT,
    },
  });

  it('What would run of a check goes when Real is ticked; the real question says how many hosts', async () => {
    routes = {
      ...common(dana),
      'POST /operations/c1/facts': () => facts(2),
      'POST /operations/c1/check': (body) => ({
        body: {
          ...checkOf({ ...form, mode: (body as { mode?: string }).mode ?? 'check' }).body,
          launch: {
            operation: 'c1',
            project: 'p1',
            commit: COMMIT,
            ref: 'main',
            flow,
            mode: 'check',
            inputs: { devices: ['fw-edge-01'], retries: 3 },
            targets: ['fw-edge-01'],
            credentials: ['k1'],
          },
          form,
        },
      }),
    };
    const questions: string[] = [];
    vi.stubGlobal('confirm', (text: string) => {
      questions.push(text);
      return false;
    });
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    await screen.findByRole('group', { name: 'Groups for devices' });
    fireEvent.click(screen.getByRole('button', { name: 'What would run' }));
    expect(await screen.findByText('check (shows what would change)')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: /^real run/i }));
    expect(screen.queryByRole('heading', { name: 'What would run' })).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: LAUNCH }));
    await waitFor(() => expect(questions).toHaveLength(1));
    // AFS-410: the question names the devices.
    expect(questions[0]).toMatch(
      /^Run Firewall upgrade for real on 2 devices \(fw-edge-01 and fw-edge-02\)\? It changes/,
    );
  });

  it('R6T6: a mistyped branch keeps the fields; a real run elsewhere is asked about by branch and commit', async () => {
    const LAB = 'b'.repeat(40);
    const cutShort = ['It can be cut short at Upgrade: Ansible ends the run'];
    const happens = { contact: 'yes', realInCheck: [], unknowable: [], cutShort };
    const lab = { ...form, mode: 'real', commit: LAB, ref: 'lab', happens };
    const questions: string[] = [];
    vi.stubGlobal('confirm', (text: string) => {
      questions.push(text);
      return false;
    });
    routes = {
      ...common(dana),
      'GET /operations/c1/form?mode=real&ref=lab': () => ({ body: lab }),
      'GET /operations/c1/form?mode=real&ref=lba': () => ({
        status: 422,
        body: { error: 'invalid', message: 'The project has no branch lba' },
      }),
      'POST /operations/c1/check': () => checkOf(lab),
    };
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    fireEvent.change(await screen.findByLabelText(/^api_password/), {
      target: { value: 'fictional' },
    });
    fireEvent.click(screen.getByRole('radio', { name: /^real run/i }));
    const branch = screen.getByLabelText(/^Branch/);
    fireEvent.change(branch, { target: { value: 'lba' } });
    fireEvent.blur(branch);
    expect(await screen.findByText(/has no branch lba/)).toBeTruthy();
    // The fields stay, with what was typed, and nothing can run.
    expect((screen.getByLabelText(/^api_password/) as HTMLInputElement).value).toBe('fictional');
    expect(document.querySelector('[data-form-kept]')?.textContent).toContain('commit 9f2c1e7');
    const go = () => document.querySelector('[data-launch]') as HTMLButtonElement;
    expect(go().disabled).toBe(true);
    fireEvent.change(branch, { target: { value: 'lab' } });
    fireEvent.blur(branch);
    await waitFor(() => expect(go().disabled).toBe(false));
    expect(document.querySelector('[data-form-kept]')).toBeNull();
    fireEvent.click(go());
    await waitFor(() => expect(questions).toHaveLength(1));
    expect(questions[0]).toMatch(/^Run Firewall upgrade for real at commit bbbbbbb of branch lab/);
    // AFS-611: and where Ansible can end the run with work left undone.
    expect(questions[0]).toContain(' It can be cut short at Upgrade: Ansible ends the run.');
  });

  it('AFS-575: the Launch tab says that the published form is stopped, though its own commit fits', async () => {
    const OLD = 'c'.repeat(40);
    const pinned = { ...form, published: { title: 'Upgrade', commit: OLD } };
    routes = {
      ...common(dana),
      'GET /operations/c1/form?': () => ({ body: pinned }),
      [`GET /operations/c1/form?commit=${COMMIT}`]: () => ({ body: pinned }),
      [`GET /operations/c1/form?commit=${OLD}`]: () => ({
        body: { ...pinned, commit: OLD, unused: [{ name: 'location', why: 'gone' }] },
      }),
      'GET /operations/c1/publication/update': () => ({
        body: { pinned: OLD, latest: COMMIT, commits: [], files: [] },
      }),
    };
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    expect(await screen.findByText(/^Its published form does not run/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Update to latest' }).getAttribute('href')).toBe(
      '/w/net/core/launch/c1/settings#update-latest',
    );
  });

  it('settings saved read the inventory again on the Launch tab', async () => {
    let now = config;
    routes = {
      ...common(dana),
      'GET /operations/c1': () => ({ body: now }),
      'GET /projects/p1/flows': () => ({ body: { flows: [{ ...flow, problems: [] }] } }),
      'GET /workspaces/net/credentials': () => ({
        body: [{ id: 'k1', name: 'lab key', kind: 'ssh_key' }],
      }),
      'GET /workspaces/net/environments': () => ({ body: [] }),
      'POST /operations/c1/facts': () => facts(now.inventory === 'inventory.ini' ? 3 : 1),
      'PATCH /operations/c1': (body) => {
        now = { ...config, ...(body as object), updatedAt: '2026-11-13T11:00:00.000Z' };
        return { body: now };
      },
    };
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    const groups = await screen.findByRole('group', { name: 'Groups for devices' });
    expect(within(groups).getByRole('button', { name: /edge/ }).textContent).toBe('edge · 1');
    fireEvent.click(within(screen.getByRole('main')).getByRole('link', { name: 'Settings' }));
    fireEvent.change(await screen.findByLabelText(/^Inventory/), {
      target: { value: 'inventory.ini' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('status')).textContent).toBe('Saved.');
    fireEvent.click(screen.getByRole('link', { name: 'Launch' }));
    await waitFor(() =>
      expect(
        within(screen.getByRole('group', { name: 'Groups for devices' })).getByRole('button', {
          name: /edge/,
        }).textContent,
      ).toBe('edge · 3'),
    );
  });

  it('a new configuration starts with the only inventory of a repository without ansible.cfg', async () => {
    routes = {
      ...common(dana),
      'GET /projects/p1/flows': () => ({ body: { flows: [{ ...flow, problems: [] }] } }),
      'GET /workspaces/net/credentials': () => ({ body: [] }),
      'GET /projects/p1/files': () => ({
        body: {
          branch: 'main',
          files: [
            { path: 'inventory.ini', size: 40 },
            { path: 'flows/upgrade.flow.yaml', size: 900 },
          ],
        },
      }),
    };
    const questions: string[] = [];
    vi.stubGlobal('confirm', (text: string) => {
      questions.push(text);
      return false;
    });
    window.history.replaceState(null, '', '/w/net/core/launch/new');
    render(<App />);
    const inventory = (await screen.findByLabelText(/^Inventory/)) as HTMLInputElement;
    await waitFor(() => expect(inventory.value).toBe('inventory.ini'));
    // Nobody typed it: leaving does not ask.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(questions).toEqual([]);
  });

  it('names the inventories when there are several, nothing with an ansible.cfg', () => {
    expect(inventoryGuess(undefined)).toBeUndefined();
    expect(inventoryGuess([{ path: 'ansible.cfg' }, { path: 'inventory.ini' }])).toBeUndefined();
    expect(
      inventoryGuess([
        { path: 'hosts.yml' },
        { path: 'inventory/lab.ini' },
        { path: 'inventory/group_vars/all.yml' },
        { path: 'roles/x/inventory.ini' },
      ]),
    ).toEqual(['hosts.yml', 'inventory/']);
    expect(inventoryGuess([{ path: 'site.yml' }])).toEqual([]);
  });
});

// ADR-0039 §8: beside the form, what will run, kept current; Check or Real as a choice that says
// what it does; the button names the run it starts.
describe('AFS-272: what will run, and the run Launch starts', () => {
  const steps = ['Pre-checks', 'Backup', 'Change approval', 'Upgrade'];
  const approvals = [{ title: 'Change approval', approvers: ['change-board'] }];
  const happens = {
    contact: 'yes',
    realInCheck: ['Backup'],
    unknowable: ['Run vendor script'],
    // AFS-439: the designer's words; the approvals line is said at Approval, not twice.
    codes: { check: ['may-change', 'runs-in-check', 'unknown', 'approvals-skipped'], real: [] },
    lines: {
      check: [
        'It reports what would change',
        'These steps change devices even in a check: Backup',
        'It cannot be known from the flow whether Run vendor script changes anything',
        'No approval wait in a check: its approvals pass by themselves',
      ],
      real: [
        'It may change the devices',
        'It cannot be known from the flow whether Run vendor script changes anything',
      ],
    },
  };
  const facts = {
    facts: {
      sources: ['devices'],
      count: 2,
      hosts: ['fw-01', 'fw-02'],
      unknown: [],
      uses: [],
      prod: [],
      vault: false,
      environment: 'ee:1 (docker)',
    },
    environment: 'ee:1 (docker)',
    commit: COMMIT,
  };

  it('says the flow, its steps, the hosts, the approvals ahead and the last run, as the mode is', async () => {
    routes = {
      ...common(dana),
      'GET /operations/c1': () => ({
        body: {
          ...config,
          credentialNames: ['fw-ssh'],
          lastRun: {
            id: 'r8',
            number: 8,
            state: 'succeeded',
            createdAt: '2026-11-13T12:00:00.000Z',
            endedAt: '2026-11-13T12:02:00.000Z',
          },
        },
      }),
      'GET /operations/c1/form?': () => ({ body: { ...form, steps, approvals, happens } }),
      'GET /operations/c1/form?mode=real': () => ({
        body: {
          ...form,
          mode: 'real',
          steps,
          approvals: approvals.map((a) => ({
            ...a,
            nobodyDecides: { accessPage: '/w/net/-/access' },
          })),
          happens,
        },
      }),
      'POST /operations/c1/facts': () => ({ body: facts }),
    };
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    const summary = async () =>
      (await screen.findByRole('heading', { name: 'What will happen' })).closest(
        'aside',
      ) as HTMLElement;
    const aside = await summary();
    expect(within(aside).getByText('Firewall upgrade')).toBeTruthy();
    expect(within(aside).getByText('Pre-checks › Backup › Change approval › Upgrade')).toBeTruthy();
    // The hosts the targets match, as the inventory says them now.
    await waitFor(() =>
      expect(aside.querySelector('[data-will-hosts]')?.textContent).toBe(
        '2 devices: fw-01 and fw-02',
      ),
    );
    // AFS-410: whether it reaches them, what it changes, who must approve, said for a check.
    expect(aside.querySelector('[data-will-contact]')?.textContent).toBe(
      'It connects to the devices',
    );
    expect(
      [...aside.querySelectorAll('[data-will-changes] .happens-line')].map((l) => l.textContent),
    ).toEqual([
      'It reports what would change',
      'These steps change devices even in a check: Backup',
      'It cannot be known from the flow whether Run vendor script changes anything',
    ]);
    expect(aside.querySelector('[data-will-approvals]')?.textContent).toBe(
      'No approval wait in a check: its approvals pass by themselves',
    );
    expect(aside.textContent).not.toMatch(/simulat/i);
    expect(within(aside).getByText('fw-ssh')).toBeTruthy();
    expect(within(aside).getByRole('link', { name: /#8/ }).getAttribute('href')).toBe('/runs/r8');
    // The choice says what check means, never that nothing changes.
    expect(
      screen.getByRole('radio', { name: /^check run/i }).closest('label')?.textContent,
    ).toMatch(/Ansible's check mode: .*check_mode: false still runs/);
    const check = screen.getByRole('button', { name: 'Check 2 devices' });
    expect(check.className).toBe('primary');
    expect(check.getAttribute('aria-keyshortcuts')).toBe('Control+Enter');

    // Real: the button, the choice and the summary say so.
    fireEvent.click(screen.getByRole('radio', { name: /^real run/i }));
    const real = await screen.findByRole('button', { name: 'Run on 2 devices' });
    expect(real.className).toBe('primary real');
    expect(screen.getByRole('radio', { name: /^real run/i }).closest('label')?.textContent).toMatch(
      /It changes the hosts: 2 hosts\. Approvals wait for a decision\./,
    );
    await waitFor(async () =>
      expect((await summary()).querySelector('[data-will-approvals]')?.textContent).toBe(
        'It waits for change-board at Change approval',
      ),
    );
    // AFS-571: nobody could decide it: said before the launch, with the way to the setting.
    const nobody = (await summary()).querySelector('[data-nobody-decides]') as HTMLElement;
    expect(nobody.textContent).toMatch(/it would wait without an answer/);
    expect(within(nobody).getByRole('link').getAttribute('href')).toBe('/w/net/-/access');
    expect(
      [...(await summary()).querySelectorAll('[data-will-changes] .happens-line')].map(
        (l) => l.textContent,
      ),
    ).toEqual([
      'It may change the devices',
      'It cannot be known from the flow whether Run vendor script changes anything',
    ]);
  });

  it('a warning about the targets is said once, at the field, not again beside it', async () => {
    routes = {
      ...common(dana),
      'POST /operations/c1/facts': () => ({
        body: { ...facts, facts: { ...facts.facts, count: 0, hosts: [] } },
      }),
    };
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    const aside = (await screen.findByRole('heading', { name: 'What will happen' })).closest(
      'aside',
    ) as HTMLElement;
    await waitFor(() =>
      expect(aside.querySelector('[data-will-hosts]')?.textContent).toBe('No device would run'),
    );
  });

  it('AFS-485: who may only look is told the devices are not theirs to read; a failed read says why', async () => {
    routes = {
      ...common(omar),
      'GET /projects/p1/access': () => ({
        body: { admin: false, workspace: 'ro', approve: false, flows: {} },
      }),
    };
    const devices = () => document.querySelector('[data-will-hosts]')?.textContent;
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    await waitFor(() =>
      expect(devices()).toBe('Shown to operators of this flow, who may read its inventory'),
    );
    expect(asked.some((a) => a.key === 'POST /operations/c1/facts')).toBe(false);
    cleanup();
    routes = {
      ...common(dana),
      'POST /operations/c1/facts': () => ({
        status: 502,
        body: { error: 'engine', message: 'The container engine does not answer' },
      }),
    };
    render(<App />);
    await waitFor(() => expect(devices()).toBe('Not known: The container engine does not answer'), {
      timeout: 4000,
    });
  });

  it('AFS-410: an empty required field turns Launch off, saying why; a dynamic inventory decides the devices', async () => {
    routes = {
      ...common(dana),
      'GET /operations/c1/form?': () => ({
        body: { ...form, dynamic: true, happens, inventoryProblem: 'sw-[01-04]: no range' },
      }),
      'POST /operations/c1/facts': () => ({ body: facts }),
    };
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    const aside = (await screen.findByRole('heading', { name: 'What will happen' })).closest(
      'aside',
    ) as HTMLElement;
    expect(aside.querySelector('[data-will-hosts]')?.textContent).toBe(
      'The devices are decided when it runs',
    );
    // AFS-569: said before anything is started.
    expect(aside.querySelector('[data-inventory-problem]')?.textContent).toBe(
      'A run will not start: sw-[01-04]: no range',
    );
    // No number is guessed for a dynamic inventory.
    const launch = await screen.findByRole('button', { name: 'Check the devices' });
    expect((launch as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(await screen.findByLabelText(/^devices/), { target: { value: ' ' } });
    await waitFor(() => expect((launch as HTMLButtonElement).disabled).toBe(true));
    expect(document.querySelector('[data-launch-off-why]')?.textContent).toBe(
      'Fill in devices first.',
    );
    expect(launch.getAttribute('aria-describedby')).toBe('launch-off-why');
  });

  it('Ctrl+Enter launches from any field', async () => {
    routes = {
      ...common(dana),
      'POST /operations/c1/launch': () => ({
        status: 201,
        body: { id: 'r9', number: 9, state: 'queued' },
      }),
      'GET /runs/r9': () => ({ status: 404, body: { error: 'not_found', message: 'gone' } }),
    };
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    const retries = await screen.findByLabelText(/^retries/);
    fireEvent.change(retries, { target: { value: '4' } });
    fireEvent.keyDown(retries, { key: 'Enter' });
    expect(asked.some((a) => a.key === 'POST /operations/c1/launch')).toBe(false);
    fireEvent.keyDown(retries, { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(window.location.pathname).toBe('/runs/r9'));
    expect(asked.find((a) => a.key === 'POST /operations/c1/launch')?.body).toMatchObject({
      inputs: { retries: '4' },
    });
  });

  it('two Ctrl+Enter (or one held down) ask once and launch one real run', async () => {
    routes = {
      ...common(dana),
      // The hosts are known before the keys: nothing is read between a key and its question.
      'POST /operations/c1/facts': () => ({
        body: {
          facts: {
            sources: ['inventory/prod/hosts.yaml'],
            count: 2,
            hosts: ['fw-01', 'sw-edge-01'],
            unknown: [],
            uses: [],
            prod: [],
            vault: false,
          },
          commit: COMMIT,
        },
      }),
      'POST /operations/c1/launch': () => ({
        status: 201,
        body: { id: 'r9', number: 9, state: 'queued' },
      }),
      'GET /runs/r9': () => ({ status: 404, body: { error: 'not_found', message: 'gone' } }),
    };
    const questions: string[] = [];
    vi.stubGlobal('confirm', (text: string) => {
      questions.push(text);
      return true;
    });
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    const retries = await screen.findByLabelText(/^retries/);
    fireEvent.click(screen.getByRole('radio', { name: /^real run/i }));
    await waitFor(() =>
      expect(document.querySelector('[data-will-hosts]')?.textContent).toMatch(/^2 devices/),
    );
    // The second before the first question is answered, and a key repeat.
    fireEvent.keyDown(retries, { key: 'Enter', ctrlKey: true });
    fireEvent.keyDown(retries, { key: 'Enter', ctrlKey: true });
    fireEvent.keyDown(retries, { key: 'Enter', ctrlKey: true, repeat: true });
    await waitFor(() => expect(window.location.pathname).toBe('/runs/r9'));
    expect(questions).toHaveLength(1);
    expect(questions[0]).toMatch(/for real/);
    expect(asked.filter((a) => a.key === 'POST /operations/c1/launch')).toHaveLength(1);
  });
});

describe('the launch form refused for its scenarios (AFS-45)', () => {
  it('AFS-368: a flow with no scenarios says to add some, not to run them', async () => {
    const SCEN = `/projects/p1/scenarios?path=${encodeURIComponent(flow.file)}&commit=${COMMIT}`;
    routes = {
      ...common(dana),
      'GET /operations/c1': () => ({ body: { ...config, requireScenarios: true } }),
      [`GET ${SCEN}`]: () => ({
        body: { flow: flow.file, commit: COMMIT, hasScenarios: false, names: [] },
      }),
    };
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    await screen.findByText(/real runs of this operation are refused/);
    fireEvent.click(screen.getByRole('radio', { name: /^real run/i }));
    fireEvent.click(await screen.findByRole('button', { name: LAUNCH }));
    const said = await screen.findByText(
      /^Firewall upgrade has no scenarios at 9f2c1e7, and real runs of this operation need passing scenarios: add scenarios to the flow/,
    );
    const refusal = said.closest('[data-scenarios-refused]') as HTMLElement;
    expect(within(refusal).queryByRole('button', { name: 'Run scenarios' })).toBeNull();
    expect(asked.some((a) => a.key === 'POST /operations/c1/launch')).toBe(false);
  });

  it('AFS-575: a newer commit refused it: Run scenarios checks that one, and its verdict is said', async () => {
    const NEW = 'a6bb71f'.padEnd(40, '0');
    const at = (commit: string, passed: boolean) => ({
      body: {
        flow: flow.file,
        commit,
        hasScenarios: true,
        verdict: passed ? 'passed' : 'failed',
        words: passed ? 'passed 2 of 2' : '1 of 2 failed',
        names: ['a', 'b'],
        check: { id: commit, commit, state: passed ? 'passed' : 'failed', at: '', scenarios: [] },
      },
    });
    const scen = (commit: string) =>
      `/projects/p1/scenarios?path=${encodeURIComponent(flow.file)}&commit=${commit}`;
    let moved = false;
    const why =
      'Scenarios of Firewall upgrade at a6bb71f: being checked. Real runs of this operation need passing scenarios';
    routes = {
      ...common(dana),
      'GET /operations/c1': () => ({ body: { ...config, requireScenarios: true } }),
      'GET /operations/c1/form?': () => ({ body: moved ? { ...form, commit: NEW } : form }),
      [`GET ${scen(COMMIT)}`]: () => at(COMMIT, true),
      [`GET ${scen(NEW)}`]: () => at(NEW, false),
      'POST /operations/c1/check': () => ({
        status: 409,
        body: {
          error: 'scenarios_not_passed',
          message: why,
          problems: [{ field: 'scenarios', message: why }],
        },
      }),
      'POST /projects/p1/scenarios/checks': (body) => ({
        status: 200,
        body: {
          check: { id: 'k2', commit: (body as { commit: string }).commit, at: '', scenarios: [] },
          words: '1 of 2 failed',
        },
      }),
    };
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    await screen.findByText('Scenarios at 9f2c1e7: passed 2 of 2');
    moved = true;
    fireEvent.click(await screen.findByRole('button', { name: 'What would run' }));
    const refusal = (await screen.findByText(/a6bb71f: being checked/)).closest(
      '[data-scenarios-refused]',
    ) as HTMLElement;
    // The check ended since the refusal: how, without a press.
    expect(
      await within(refusal).findByText('Now: scenarios at a6bb71f: 1 of 2 failed.'),
    ).toBeTruthy();
    expect(document.querySelector('[data-form-moved]')?.textContent).toMatch(
      /^Nothing ran\. The project moved while this form was open: from commit 9f2c1e7 to a6bb71f/,
    );
    fireEvent.click(within(refusal).getByRole('button', { name: 'Run scenarios' }));
    await waitFor(() =>
      expect(asked.find((a) => a.key === 'POST /projects/p1/scenarios/checks')?.body).toEqual({
        path: flow.file,
        commit: NEW,
      }),
    );
  });

  it('AFS-575: an input taken out of the flow meanwhile is said, and the rest of the form stays', async () => {
    const NEW = 'a6bb71f'.padEnd(40, '0');
    let moved = false;
    routes = {
      ...common(dana),
      'GET /operations/c1/form?': () => ({
        body: moved
          ? { ...form, commit: NEW, fields: form.fields.filter((f) => f.name !== 'retries') }
          : form,
      }),
      'POST /operations/c1/check': () => ({
        status: 422,
        body: {
          error: 'invalid',
          message: 'The flow has no input retries',
          problems: [{ field: 'retries', message: 'The flow has no input retries' }],
        },
      }),
    };
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    fireEvent.change(await screen.findByLabelText(/^retries/), { target: { value: '7' } });
    fireEvent.change(screen.getByLabelText(/^api_password/), { target: { value: 'fictional' } });
    moved = true;
    fireEvent.click(screen.getByRole('button', { name: 'What would run' }));
    const said = await waitFor(() => {
      const at = document.querySelector('[data-form-moved]');
      if (!at) throw new Error('not said yet');
      return at.textContent;
    });
    expect(said).toContain(
      'The flow no longer has the input retries: what you typed there is not used.',
    );
    expect(screen.queryByLabelText(/^retries/)).toBeNull();
    expect((screen.getByLabelText(/^api_password/) as HTMLInputElement).value).toBe('fictional');
    // No field is left to correct, so none is said to be marked.
    expect(screen.queryByText(/^Some fields need a look/)).toBeNull();
  });

  it('says why, and Run scenarios checks the commit it would run', async () => {
    const SCEN = `/projects/p1/scenarios?path=${encodeURIComponent(flow.file)}&commit=${COMMIT}`;
    const made = {
      id: 'k1',
      commit: COMMIT,
      state: 'queued',
      at: '2026-12-04T13:30:00.000Z',
      scenarios: [],
    };
    let checked = '';
    routes = {
      ...common(dana),
      'GET /operations/c1': () => ({ body: { ...config, requireScenarios: true } }),
      [`GET ${SCEN}`]: () => ({
        body: {
          flow: flow.file,
          commit: COMMIT,
          hasScenarios: true,
          verdict: 'not-checked',
          words: 'not checked yet',
          names: ['Every host says hello'],
          ...(checked ? { check: { ...made, state: checked } } : {}),
          ...(checked === 'passed' ? { verdict: 'passed', words: 'passed 1 of 1' } : {}),
        },
      }),
      'POST /operations/c1/check': () => ({
        status: 409,
        body: {
          error: 'scenarios_not_passed',
          message:
            'Scenarios of Firewall upgrade at 9f2c1e7: not checked yet. Run scenarios first: real runs of this operation need passing scenarios',
          problems: [
            {
              field: 'scenarios',
              message:
                'Scenarios of Firewall upgrade at 9f2c1e7: not checked yet. Run scenarios first: real runs of this operation need passing scenarios',
            },
          ],
        },
      }),
      'POST /projects/p1/scenarios/checks': () => {
        checked = 'running';
        return {
          status: 201,
          body: { check: made, words: 'simulated only: 1 of 1 passed', job: 'j1' },
        };
      },
    };
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    // What will run says the verdict of the commit, and that real runs are refused.
    const facts = await screen.findByText('Scenarios at 9f2c1e7: not checked yet');
    expect(facts.closest('dd')?.textContent).toContain('real runs are refused');
    fireEvent.click(await screen.findByRole('button', { name: 'What would run' }));
    const refusal = (await screen.findByText(/not checked yet\. Run scenarios first/)).closest(
      '[data-scenarios-refused]',
    ) as HTMLElement;
    fireEvent.click(within(refusal).getByRole('button', { name: 'Run scenarios' }));
    expect(
      await within(refusal).findByText(
        'Scenarios at 9f2c1e7: simulated only: 1 of 1 passed; being checked in Ansible now.',
      ),
    ).toBeTruthy();
    expect(asked.find((a) => a.key === 'POST /projects/p1/scenarios/checks')?.body).toEqual({
      path: flow.file,
      commit: COMMIT,
    });
    // The note under the refusal says how it ended too: the page reads on while it is checked.
    checked = 'passed';
    expect(
      await within(refusal).findByText('Scenarios at 9f2c1e7: passed 1 of 1.', undefined, {
        timeout: 8_000,
      }),
    ).toBeTruthy();
  });
});

// AFS-401 (ADR-0042 §5): the Launch tab shows what the configuration's launch form asks first, in
// the form's words and with its host picker; the rest is behind All inputs for who may change the
// flow, and not offered to who may not. Without a launch form a host list is picked too.
describe('AFS-401: the Launch tab uses the launch form', () => {
  const page = (me: object = dana) =>
    render(
      <LaunchConfigPage
        me={me as unknown as User}
        workspace="net"
        project="core"
        id="c1"
        tab="launch"
      />,
    );
  const launchForm = (limited: boolean) => ({
    limited,
    fields: [
      {
        name: 'devices',
        label: 'Switch',
        help: 'The switch to restart',
        type: 'host_list',
        required: true,
        hosts: true,
        max: 1,
        text: '',
      },
    ],
  });
  const names = { hosts: ['fw-edge-01', 'sw-edge-01'], groups: ['edge'], sizes: { edge: 2 } };
  const started = {
    'POST /operations/c1/launch': () => ({
      status: 201,
      body: { id: 'r9', number: 9, state: 'queued' },
    }),
  };
  const sent = () =>
    (asked.find((a) => a.key === 'POST /operations/c1/launch')?.body as { inputs: object })?.inputs;
  /** Picks a name of the list, once the names are read. */
  const pick = async (name: string) =>
    fireEvent.click(
      await within(await screen.findByRole('list', { name: /^Hosts and groups for/ })).findByRole(
        'button',
        { name },
      ),
    );

  it('shows what the form asks first, in its words; All inputs opens the rest', async () => {
    routes = {
      ...common(dana),
      ...started,
      'GET /operations/c1/form?': () => ({ body: { ...form, launchForm: launchForm(false) } }),
      'GET /operations/c1/hosts': () => ({ body: names }),
    };
    page();
    expect(await screen.findByLabelText('Search the hosts and groups for Switch')).toBeTruthy();
    expect(screen.getByText(/The switch to restart\. It takes one host\./)).toBeTruthy();
    // The inputs it does not ask are not in the way.
    expect(screen.queryByLabelText(/^retries/)).toBeNull();
    const all = screen.getByRole('button', { name: 'All inputs (2 more)' });
    expect(all.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(all);
    fireEvent.change(screen.getByLabelText(/^retries/), { target: { value: '5' } });
    // The asked host list is shown once, as the form has it.
    expect(screen.queryByLabelText(/^devices/)).toBeNull();
    await pick('sw-edge-01');
    fireEvent.click(screen.getByRole('button', { name: LAUNCH }));
    await waitFor(() => expect(sent()).toMatchObject({ devices: 'sw-edge-01', retries: '5' }));
  });

  it('what an asked field shows is what runs: the form starts a host list empty', async () => {
    routes = {
      ...common(dana),
      ...started,
      'GET /operations/c1/form?': () => ({
        body: {
          ...form,
          launchForm: {
            limited: false,
            fields: [{ ...launchForm(false).fields[0], required: false }],
          },
        },
      }),
      'GET /operations/c1/hosts': () => ({ body: names }),
    };
    page();
    await screen.findByLabelText('Search the hosts and groups for Switch');
    fireEvent.click(screen.getByRole('button', { name: LAUNCH }));
    // Not the configuration's fw-edge-01, which the form does not show.
    await waitFor(() => expect(sent()).toMatchObject({ devices: '' }));
  });

  it('who may not change the flow gets the form only, and is told why', async () => {
    routes = {
      ...common(omar),
      ...started,
      'GET /projects/p1/access': () => ({
        body: { admin: false, workspace: 'ro', approve: false, flows: { [flow.file]: 'operator' } },
      }),
      'GET /operations/c1/form?': () => ({ body: { ...form, launchForm: launchForm(true) } }),
      'GET /operations/c1/hosts': () => ({ body: names }),
    };
    page(omar);
    await screen.findByLabelText('Search the hosts and groups for Switch');
    expect(document.querySelector('[data-launch-rest]')?.textContent).toMatch(
      /^The other 2 inputs run with this operation's values: changing them needs read and write/,
    );
    expect(screen.queryByRole('button', { name: /^All inputs/ })).toBeNull();
    expect(screen.queryByLabelText(/^retries/)).toBeNull();
    await pick('fw-edge-01');
    fireEvent.click(screen.getByRole('button', { name: LAUNCH }));
    await waitFor(() => expect(sent()).toEqual({ devices: 'fw-edge-01' }));
  });

  it('without a launch form a host list is picked from the inventory, or typed as a pattern', async () => {
    routes = {
      ...common(dana),
      ...started,
      'GET /operations/c1/hosts': () => ({ body: names }),
    };
    page();
    // By its name: there is no form to give it other words.
    await screen.findByLabelText('Search the hosts and groups for devices');
    expect(document.querySelector('[data-picked="fw-edge-01"]')).toBeTruthy();
    expect(screen.getByLabelText(/^retries/)).toBeTruthy();
    await pick('edge: group of 2 hosts');
    fireEvent.click(screen.getByRole('button', { name: 'Type a pattern for devices instead' }));
    const typed = screen.getByLabelText(/^devices/) as HTMLInputElement;
    expect(typed.value).toBe('fw-edge-01, edge');
    fireEvent.change(typed, { target: { value: 'edge:!sw-edge-01' } });
    // A pattern is not names to pick: the field stays typed.
    expect(screen.queryByRole('button', { name: 'Pick devices from the inventory' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: LAUNCH }));
    await waitFor(() => expect(sent()).toMatchObject({ devices: 'edge:!sw-edge-01' }));
  });

  it('names that cannot be read leave the host list typed, as before', async () => {
    routes = common(dana);
    page();
    expect(await screen.findByLabelText(/^devices/)).toBeTruthy();
    expect(screen.queryByLabelText(/^Search the hosts and groups/)).toBeNull();
  });
});

// AFS-436: the launch runs the plan its check showed, or nothing.
describe('a launch runs the plan it was shown', () => {
  const PLAN = checkOf(form, { targets: ['fw-01'], inputs: { site: 'berlin' } }).body.plan;
  const launchWith = async (launch: () => { status?: number; body?: unknown }) => {
    routes = {
      ...common(dana),
      'POST /operations/c1/check': () => ({
        body: { launch: {}, form, plan: PLAN, expect: EXPECT },
      }),
      'POST /operations/c1/launch': launch,
      'GET /runs/r9': () => ({ status: 404, body: { error: 'not_found', message: 'gone' } }),
    };
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    fireEvent.change(await screen.findByLabelText(/api_password/), {
      target: { value: 's3cret-value' },
    });
    fireEvent.click(screen.getByRole('button', { name: /^(Launch|Check)/ }));
  };

  it('AFS-463: names the devices its steps reach on their own, in the question and in What would run', async () => {
    const confirm = vi.fn((_question: string) => false);
    vi.stubGlobal('confirm', confirm);
    const stepDevices = [
      { steps: ['Keep a copy'], by: 'delegate', to: 'sw-core-01', hosts: ['sw-core-01'] },
    ];
    const real = { ...form, mode: 'real' };
    routes = {
      ...common(dana),
      'GET /operations/c1/form?': () => ({ body: real }),
      'POST /operations/c1/check': () => ({
        body: {
          launch: {
            flow: form.flow,
            commit: form.commit,
            mode: 'real',
            targets: ['fw-01'],
            inputs: {},
            credentials: [],
          },
          form: real,
          plan: { ...PLAN, commit: form.commit, mode: 'real', stepDevices },
          expect: EXPECT,
        },
      }),
    };
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    fireEvent.change(await screen.findByLabelText(/api_password/), {
      target: { value: 's3cret-value' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'What would run' }));
    const row = await waitFor(() => {
      const found = document.querySelector('[data-step-devices]');
      if (!found) throw new Error('not yet');
      return found;
    });
    expect(row.textContent).toBe('Keep a copy: delegates to sw-core-01');
    fireEvent.click(screen.getByRole('button', { name: /^Run on/ }));
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(confirm.mock.calls[0]?.[0]).toMatch(/Also: Keep a copy: delegates to sw-core-01\./);
  });

  // AFS-482 (R1T7-1, R1T7-2): the page read the plan afresh at the press and sent that, so what
  // the person had on the screen was compared with nothing.
  const NEW = 'b'.repeat(40);
  const changing = (first: ReturnType<typeof checkOf> | undefined) => {
    let now = false;
    let checks = 0;
    const fresh = () => ({ ...form, mode: 'real', commit: now ? NEW : COMMIT });
    routes = {
      ...common(dana),
      'GET /operations/c1/form?': () => ({ body: fresh() }),
      'POST /operations/c1/check': () => {
        checks++;
        if (first && checks === 1) return first;
        now = true;
        return checkOf(fresh(), {}, `sha256:${'b'.repeat(64)}`);
      },
      'POST /operations/c1/launch': () => ({ status: 201, body: { id: 'r9', number: 9 } }),
    };
  };
  const launches = () => asked.filter((a) => a.key === 'POST /operations/c1/launch');
  const opened = async () => {
    const confirm = vi.fn((_question: string) => true);
    vi.stubGlobal('confirm', confirm);
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    fireEvent.change(await screen.findByLabelText(/api_password/), {
      target: { value: 's3cret-value' },
    });
    return confirm;
  };

  it.each([true, false])(
    'AFS-482: another commit than on the screen (What would run pressed: %s): nothing starts, it is shown, and the next press asks about it',
    async (pressed) => {
      changing(pressed ? checkOf({ ...form, mode: 'real' }) : undefined);
      const confirm = await opened();
      if (pressed) {
        fireEvent.click(screen.getByRole('button', { name: 'What would run' }));
        await waitFor(() => expect(document.querySelector('#would-run')).toBeTruthy());
      }
      fireEvent.click(screen.getByRole('button', { name: /^Run on/ }));
      expect(
        await screen.findByText(/Nothing ran: the commit changed since this page showed it/),
      ).toBeTruthy();
      expect(screen.getByText(/commit 9f2c1e7 → bbbbbbb/)).toBeTruthy();
      expect(confirm).not.toHaveBeenCalled();
      expect(launches()).toHaveLength(0);
      expect(document.querySelector('#would-run')?.closest('section')?.textContent).toMatch(
        /bbbbbbb/,
      );
      fireEvent.click(await screen.findByRole('button', { name: /^Run on/ }));
      await waitFor(() => expect(launches()).toHaveLength(1));
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(launches()[0]?.body).toMatchObject({ expect: `sha256:${'b'.repeat(64)}` });
    },
  );

  it('AFS-482: a plan that cannot be read starts nothing', async () => {
    changing(undefined);
    routes['POST /operations/c1/check'] = () => ({
      status: 503,
      body: { error: 'busy', message: 'The repository cannot be read now' },
    });
    const confirm = await opened();
    fireEvent.click(screen.getByRole('button', { name: /^Run on/ }));
    expect(await screen.findByText(/The repository cannot be read now/)).toBeTruthy();
    expect([confirm.mock.calls.length, launches().length]).toEqual([0, 0]);
  });

  it('sends the fingerprint of the plan its check answered', async () => {
    await launchWith(() => ({ status: 201, body: { id: 'r9', number: 9, state: 'queued' } }));
    await waitFor(() => expect(window.location.pathname).toBe('/runs/r9'));
    const sent = asked.find((a) => a.key === 'POST /operations/c1/launch')?.body;
    expect(sent).toMatchObject({ expect: EXPECT });
  });

  it('a plan that changed since: nothing ran, and it says what changed', async () => {
    await launchWith(() => ({
      status: 409,
      body: {
        error: 'plan_changed',
        message: 'changed',
        plan: { ...PLAN, targets: ['fw-01', 'sw-edge-01'] },
        expect: `sha256:${'b'.repeat(64)}`,
      },
    }));
    expect(
      await screen.findByText(/Nothing ran: the devices changed since you confirmed/),
    ).toBeTruthy();
    expect(window.location.pathname).toBe('/w/net/core/launch/c1');
  });
});

// Launch acts on what its form shows: the form is one operation's, at one branch or commit.
describe('a launch form is of one operation at one branch', () => {
  const second = {
    ...config,
    id: 'c2',
    name: 'Core reboot',
    inputs: { devices: ['core-sw-01'] },
  };
  const formOf = (devices: string, more: object = {}) => ({
    ...form,
    ...more,
    fields: form.fields.map((f) => (f.name === 'devices' ? { ...f, text: devices } : f)),
  });
  const factsOf = (hosts: string[]) => ({
    body: {
      groups: [],
      facts: {
        sources: ['inventory/hosts.yaml'],
        count: hosts.length,
        hosts,
        unknown: [],
        uses: [],
        prod: [],
        vault: false,
        environment: 'ee:1 (docker)',
      },
      environment: 'ee:1 (docker)',
      commit: COMMIT,
    },
  });
  const textIn = (label: RegExp) => (screen.getByLabelText(label) as HTMLInputElement).value;

  it('another operation opened from one starts with its own values, and sends those', async () => {
    routes = {
      ...common(dana),
      'GET /operations/c2': () => ({ body: second }),
      'GET /operations/c2/form?': () => ({ body: formOf('core-sw-01') }),
      'POST /operations/c2/check': () => checkOf(formOf('core-sw-01')),
      'POST /operations/c2/launch': () => ({
        status: 201,
        body: { id: 'r9', number: 9, state: 'queued' },
      }),
    };
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    fireEvent.change(await screen.findByLabelText(/^devices/), { target: { value: 'fw-edge-02' } });
    fireEvent.change(screen.getByLabelText(/^retries/), { target: { value: '5' } });
    act(() => navigate('/w/net/core/launch/c2'));
    await screen.findByRole('heading', { name: /Core reboot/ });
    await waitFor(() => expect(textIn(/^devices/)).toBe('core-sw-01'));
    expect(textIn(/^retries/)).toBe('3');
    fireEvent.change(screen.getByLabelText(/api_password/), { target: { value: 's3cret-value' } });
    fireEvent.click(screen.getByRole('button', { name: LAUNCH }));
    await waitFor(() => expect(window.location.pathname).toBe('/runs/r9'));
    expect(asked.find((a) => a.key === 'POST /operations/c2/launch')?.body).toMatchObject({
      inputs: { devices: 'core-sw-01', retries: '3' },
    });
  });

  it('a branch typed: its devices are read there, and none is named until then', async () => {
    const elsewhere: string[] = [];
    routes = {
      ...common(dana),
      'GET /operations/c1/form?ref=try%2Fidea': () => ({
        body: formOf('core-sw-01', { ref: 'try/idea' }),
      }),
      'GET /operations/c1/form?mode=real&ref=try%2Fidea': () => ({
        body: formOf('core-sw-01', { ref: 'try/idea', mode: 'real' }),
      }),
      'POST /operations/c1/facts': (body) => {
        const { ref } = body as { ref?: string };
        if (ref) elsewhere.push(ref);
        return ref ? factsOf(['core-sw-01', 'core-sw-02', 'core-sw-03']) : factsOf(['fw-edge-01']);
      },
    };
    const questions: string[] = [];
    vi.stubGlobal('confirm', (text: string) => {
      questions.push(text);
      return false;
    });
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    await screen.findByRole('button', { name: 'Check 1 device' }, { timeout: 4_000 });
    const branch = screen.getByLabelText('Branch');
    fireEvent.change(branch, { target: { value: 'try/idea' } });
    // Not read there yet: the devices of the operation's own branch are not said to be these.
    expect(screen.getByRole('button', { name: LAUNCH }).textContent).toBe('Check the devices');
    expect(elsewhere).toEqual([]);
    fireEvent.blur(branch);
    await screen.findByRole('button', { name: 'Check 3 devices' }, { timeout: 4_000 });
    expect(new Set(elsewhere)).toEqual(new Set(['try/idea']));
    // The branch's own start value, not the one of the branch before.
    expect(textIn(/^devices/)).toBe('core-sw-01');
    expect(asked.map((a) => a.key)).toContain('GET /operations/c1/hosts?ref=try%2Fidea');
    fireEvent.change(screen.getByLabelText(/api_password/), { target: { value: 's3cret-value' } });
    fireEvent.click(screen.getByLabelText(/^real run/i));
    fireEvent.click(await screen.findByRole('button', { name: LAUNCH }));
    await waitFor(() => expect(questions).toHaveLength(1));
    expect(questions[0]).toContain('on 3 devices (core-sw-01, core-sw-02 and core-sw-03)');
  });

  it('devices that cannot be read are said to be not known where a real run is asked for', async () => {
    routes = {
      ...common(dana),
      'POST /operations/c1/facts': () => ({
        status: 503,
        body: { error: 'busy', message: 'The inventory cannot be read now.' },
      }),
    };
    const questions: string[] = [];
    vi.stubGlobal('confirm', (text: string) => {
      questions.push(text);
      return false;
    });
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    fireEvent.change(await screen.findByLabelText(/api_password/), {
      target: { value: 's3cret-value' },
    });
    fireEvent.click(screen.getByLabelText(/^real run/i));
    fireEvent.click(await screen.findByRole('button', { name: LAUNCH }));
    await waitFor(() => expect(questions).toHaveLength(1));
    expect(questions[0]).toContain(
      'On which devices is not known: The inventory cannot be read now.',
    );
  });

  it('a start value saved in Settings is what Launch starts with; typing stays', async () => {
    let now = config;
    let devices = 'fw-edge-01';
    routes = {
      ...common(dana),
      'GET /operations/c1': () => ({ body: now }),
      'GET /operations/c1/form?': () => ({ body: formOf(devices) }),
      'GET /projects/p1/flows': () => ({ body: { flows: [{ ...flow, problems: [] }] } }),
      'GET /workspaces/net/credentials': () => ({ body: [] }),
      'GET /workspaces/net/environments': () => ({ body: [] }),
    };
    window.history.replaceState(null, '', '/w/net/core/launch/c1');
    render(<App />);
    fireEvent.change(await screen.findByLabelText(/^retries/), { target: { value: '5' } });
    fireEvent.click(within(screen.getByRole('main')).getByRole('link', { name: 'Settings' }));
    await screen.findByLabelText('Name');
    now = { ...config, updatedAt: '2026-11-13T11:00:00.000Z' };
    devices = 'fw-edge-07';
    fireEvent.click(within(screen.getByRole('main')).getByRole('link', { name: 'Launch' }));
    await waitFor(() => expect(textIn(/^devices/)).toBe('fw-edge-07'));
    expect(textIn(/^retries/)).toBe('5');
  });
});
