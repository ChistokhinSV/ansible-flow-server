// Home (AFS-64), an inbox since AFS-212, with the server played by the test: the greeting, the day
// in a sentence and four numbers, what needs this person with what they may do about it (from
// every workspace, each named), what runs now, what they may launch again and the latest runs;
// the workspace filter kept in the address; and the side menu.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../src/web/app';

const dana = { id: 'u1', login: 'dana', name: 'Dana Whitfield', admin: false, groups: [] };
const now = new Date();
const minutesAgo = (n: number) => new Date(now.getTime() - n * 60_000).toISOString();
const run = (n: number, state: string, by = 'dana', project = 'p1') => ({
  id: `r${n}`,
  number: n,
  project,
  commit: '9f2c1e7ab3d45c60e8a1f2b3c4d5e6f708192a3b',
  flow: { file: 'flows/fw.flow.yaml', key: 'fw', name: 'Firewall firmware upgrade', version: 4 },
  mode: 'real',
  inputs: {},
  targets: [],
  credentials: [],
  state,
  requestedBy: { id: 'u9', login: by },
  createdAt: minutesAgo(3),
  attempts: 1,
  cancelRequested: false,
});
const net = { id: 'w1', key: 'net', name: 'Network team' };
const lab = { id: 'w2', key: 'lab', name: 'Lab' };
const flow = { file: 'flows/fw.flow.yaml', name: 'Firewall firmware upgrade' };
const day = (more: object = {}) => ({
  runs: 0,
  real: 0,
  check: 0,
  succeeded: 0,
  failed: 0,
  rejected: 0,
  cancelled: 0,
  going: 0,
  waiting: 0,
  paused: 0,
  pausedDebug: 0,
  ...more,
});
const inbox = (items: object[], more: object = {}) => ({
  count: items.filter((i) => (i as { kind: string }).kind !== 'request').length,
  items,
  today: day(),
  week: { ended: 0, succeeded: 0 },
  runners: { busy: 0, slots: 4, queued: 0 },
  ...more,
});
const ITEMS = [
  {
    kind: 'approval',
    id: 'g1',
    workspace: net,
    project: { id: 'p1', key: 'edge', name: 'Edge' },
    title: 'Change approval: Firewall firmware upgrade #3 waits for your decision',
    since: minutesAgo(22),
    verbs: ['review'],
    run: { id: 'r3', number: 3, flow, mode: 'real' },
    approval: { gate: 'g1', step: 'Change approval', requestedBy: 'Omar Haddad' },
  },
  {
    kind: 'paused',
    id: 'r5',
    workspace: lab,
    project: { id: 'p2', key: 'core', name: 'Core' },
    title: 'Your run Firewall firmware upgrade #5 is paused before Push baseline',
    since: minutesAgo(10),
    verbs: ['open', 'step', 'continue'],
    run: { id: 'r5', number: 5, flow, mode: 'check' },
    pause: {
      id: 'p-1',
      before: 'Push baseline',
      stopsAt: new Date(now.getTime() + 59 * 60_000).toISOString(),
    },
  },
  {
    kind: 'failed',
    id: 'r7',
    workspace: lab,
    project: { id: 'p2', key: 'core', name: 'Core' },
    title: 'Your run Firewall firmware upgrade #7 failed',
    since: minutesAgo(25),
    verbs: ['open', 'runAgain'],
    run: { id: 'r7', number: 7, flow, mode: 'real' },
    failure: { error: 'sw-edge-01: connection timed out', hosts: { total: 2, failed: 1 } },
  },
  {
    kind: 'certificate',
    id: 'cert-end',
    title: 'The server certificate ends in 12 days',
    since: minutesAgo(60),
    verbs: ['replace'],
    certificate: { notAfter: minutesAgo(-12 * 1440), daysLeft: 12, names: ['flows.example.com'] },
  },
  {
    kind: 'draft',
    id: 'd1',
    workspace: lab,
    project: { id: 'p2', key: 'core', name: 'Core' },
    title: 'Your draft of Firewall firmware upgrade is not saved',
    since: minutesAgo(60),
    verbs: ['openDraft'],
    draft: {
      id: 'd1',
      file: 'flows/fw.flow.yaml',
      flow: 'Firewall firmware upgrade',
      others: ['Mia Ortega'],
      behind: true,
    },
  },
  {
    kind: 'request',
    id: 'r8',
    workspace: net,
    project: { id: 'p1', key: 'edge', name: 'Edge' },
    title: 'Your run Firewall firmware upgrade #8 waits for a decision by omar',
    since: minutesAgo(5),
    verbs: ['open'],
    run: { id: 'r8', number: 8, flow, mode: 'real' },
    approval: { gate: 'g2', step: 'Change approval', requestedBy: 'dana', deciders: ['omar'] },
  },
];
const PROJECTS = {
  'GET /workspaces': () => ({
    body: [
      { ...net, projects: 1 },
      { ...lab, projects: 1 },
    ],
  }),
  'GET /workspaces/net/projects': () => ({
    body: [{ id: 'p1', workspace: 'w1', key: 'edge', name: 'Edge' }],
  }),
  'GET /workspaces/lab/projects': () => ({
    body: [{ id: 'p2', workspace: 'w2', key: 'core', name: 'Core' }],
  }),
};

let routes: Record<string, (body?: unknown) => { status?: number; body?: unknown }>;
let asked: string[];
beforeEach(() => {
  window.history.replaceState(null, '', '/');
  window.localStorage.clear();
  window.scrollTo = () => undefined;
  asked = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    // The inbox is asked from the start of the browser's day, a time the test does not fix.
    const path = url
      .replace('/api/v2', '')
      .replace(/([?&])since=[^&]*&?/, '$1')
      .replace(/[?&]$/, '');
    const key = `${init.method ?? 'GET'} ${path}`;
    asked.push(key);
    const answer = routes[key]?.(init.body ? JSON.parse(String(init.body)) : undefined) ?? {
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
});

describe('home, the inbox', () => {
  it('one not decided in time is not said to be rejected (AFS-575)', async () => {
    routes = {
      ...PROJECTS,
      'GET /session': () => ({ body: dana }),
      'GET /runs?limit=100': () => ({ body: [run(1, 'failed')] }),
      'GET /approvals': () => ({ body: [] }),
      'GET /inbox': () => ({ body: inbox([], { today: day({ runs: 1, real: 1, rejected: 1 }) }) }),
    };
    render(<App />);
    expect(
      (await screen.findByRole('link', { name: '1 not approved' })).getAttribute('href'),
    ).toContain('rejected');
  });

  it('greets, says the day in a sentence and four numbers, and lists what needs you with what you may do', async () => {
    const stepped: unknown[] = [];
    routes = {
      ...PROJECTS,
      'GET /session': () => ({ body: dana }),
      'GET /runs?limit=100': () => ({
        body: [run(3, 'waiting', 'omar'), run(2, 'succeeded', 'dana', 'p2'), run(1, 'running')],
      }),
      'GET /approvals': () => ({ body: [] }),
      'GET /inbox': () => ({
        body: inbox(ITEMS, {
          today: day({
            runs: 5,
            real: 3,
            check: 2,
            succeeded: 2,
            failed: 1,
            waiting: 1,
            paused: 1,
            since: '2026-12-08T00:00:00.000Z',
          }),
          week: { ended: 50, succeeded: 47 },
          runners: { busy: 1, slots: 4, queued: 0 },
        }),
      }),
      'POST /runs/r5/step': (body) => {
        stepped.push(body);
        return { body: run(5, 'running') };
      },
    };
    render(<App />);
    await screen.findByRole('heading', { name: /, Dana$/ });
    const lead = await screen.findByText(
      (_, el) => el?.tagName === 'P' && !!el.textContent?.startsWith('Today:'),
    );
    expect(lead.textContent).toBe(
      'Today: 2 went well · 1 failed · 2 not ended (1 waits for a decision, 1 paused step by step)',
    );
    // AFS-208: each count is a link to those runs.
    // AFS-356 (R1E1-7): of today only, as the count is.
    expect(within(lead).getByRole('link', { name: '1 failed' }).getAttribute('href')).toBe(
      '/runs?state=failed&since=2026-12-08T00%3A00%3A00.000Z',
    );
    const numbers = screen.getByRole('list', { name: 'The day in numbers' });
    expect([...numbers.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
      'Runs today53 real · 2 check',
      'Went well, 7 days94%47 of 50 runs',
      'Needs you5oldest 25 min',
      'Runners1 of 4busy · nothing queued',
    ]);
    const needs = screen
      .getByRole('heading', { name: /^Needs you/ })
      .closest('section') as HTMLElement;
    const rows = [...needs.querySelectorAll('.inbox-items:not(.quiet) > li')];
    // A decision first, then one's own runs, then the rest.
    expect(rows.map((li) => li.getAttribute('data-kind'))).toEqual([
      'approval',
      'paused',
      'failed',
      'certificate',
      'draft',
    ]);
    // Each names its workspace (the certificate is the server's), and what may be done there.
    expect(
      rows.map((li) => li.querySelector('.inbox-facts')?.textContent?.split(' · ')[0]),
    ).toEqual(['Network team', 'Lab', 'Lab', 'This server', 'Lab']);
    const link = (name: RegExp) => within(needs).getByRole('link', { name }).getAttribute('href');
    expect(link(/^Review: Firewall firmware upgrade #3/)).toBe('/runs/r3');
    // Run again opens the run's own Run again menu, with its choices and questions.
    expect(link(/^Run again: Firewall firmware upgrade #7/)).toBe('/runs/r7?again=1');
    expect(link(/^Open draft/)).toBe('/w/lab/core/flow/flows/fw.flow.yaml?edit=1');
    expect(link(/^Replace/)).toBe('/admin/certificate');
    expect(rows[2]?.textContent).toContain('sw-edge-01: connection timed out');
    expect(rows[4]?.textContent).toContain('the flow changed since it began');
    expect(rows[4]?.textContent).toContain('Mia Ortega edited it too');
    expect(rows[1]?.textContent).toContain('stops by itself in 59 min');
    // A paused run goes on from here: Continue first.
    const paused = rows[1] as HTMLElement;
    expect(
      within(paused)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Continue', 'Step']);
    const stepButton = within(paused).getByRole('button', { name: /^Step:/ });
    stepButton.focus();
    fireEvent.click(stepButton);
    await vi.waitFor(() => expect(stepped).toEqual([{ command: 'step', pause: 'p-1' }]));
    // AFS-356 (R1E1-2): the run takes a moment to move on: the row says it was asked, and the
    // button keeps the keyboard's focus.
    expect(stepButton.textContent).toBe('Stepping…');
    expect(document.activeElement).toBe(stepButton);
    // One's own run waiting for someone else's decision is said, apart, and not counted.
    const others = within(needs).getByRole('heading', { name: 'Waiting for others' });
    expect(others.nextElementSibling?.textContent).toContain('by omar');
    // The latest runs name their workspace.
    const recent = screen
      .getByRole('heading', { name: 'Latest runs' })
      .closest('section') as HTMLElement;
    await vi.waitFor(() =>
      expect(
        [...recent.querySelectorAll('li:not(.runs-head)')].map(
          (li) => li.querySelector('.c-fact')?.textContent,
        ),
      ).toEqual(['Network team', 'Lab', 'Network team']),
    );
    expect(recent.querySelector('.runs-head')?.textContent).toContain('Workspace');
    // What runs now, beside.
    const running = screen
      .getByRole('heading', { name: 'Running now' })
      .closest('section') as HTMLElement;
    expect(within(running).getByRole('link', { name: /#1/ }).textContent).toContain('Network team');
    // AFS-274: the menu's Inbox is current here, with the inbox's count; Build's switcher shows
    // the first workspace, and its Projects.
    const work = screen.getByRole('navigation', { name: 'Work' });
    const inboxLink = within(work).getByRole('link', { name: /^Inbox/ });
    expect(inboxLink.getAttribute('aria-current')).toBe('page');
    await waitFor(() => expect(inboxLink.textContent).toBe('Inbox5'));
    const build = screen.getByRole('navigation', { name: 'Build' });
    expect(
      within(build).getByRole('button', { name: 'Workspace: Network team, change' }),
    ).toBeTruthy();
    expect(within(build).getByRole('link', { name: 'Projects' }).getAttribute('href')).toBe(
      '/w/net',
    );
  });

  // AFS-299 (ADR-0040 §8): checkboxes on what waits for no one, one Mark read above the list.
  it('marks the items that wait for no one read: a checkbox each, one Mark read with select all', async () => {
    const marked: unknown[] = [];
    const unread: unknown[] = [];
    let shown = ITEMS;
    routes = {
      ...PROJECTS,
      'GET /session': () => ({ body: dana }),
      'GET /runs?limit=100': () => ({ body: [] }),
      'GET /approvals': () => ({ body: [] }),
      'GET /inbox': () => ({ body: inbox(shown) }),
      'POST /inbox/read': (body) => {
        marked.push(body);
        const gone = new Set(
          (body as { items: { kind: string; id: string }[] }).items.map((i) => `${i.kind} ${i.id}`),
        );
        shown = ITEMS.filter((i) => !gone.has(`${i.kind} ${i.id}`));
        return { body: { read: gone.size, ignored: 0 } };
      },
      'POST /inbox/unread': (body) => {
        unread.push(body);
        shown = ITEMS;
        return { body: { unread: 3 } };
      },
    };
    render(<App />);
    const needs = (await screen.findByRole('heading', { name: /^Needs you/ })).closest(
      'section',
    ) as HTMLElement;
    await within(needs).findByRole('checkbox', { name: ITEMS[2]?.title as string });
    // An approval and a paused run need an action: no checkbox; the others are labelled by title.
    const boxes = within(needs)
      .getAllByRole('checkbox')
      .map((b) => b.getAttribute('aria-label') ?? b.parentElement?.textContent);
    expect(boxes).toEqual([
      'Select all',
      'Your run Firewall firmware upgrade #7 failed',
      'The server certificate ends in 12 days',
      'Your draft of Firewall firmware upgrade is not saved',
    ]);
    // No buttons on the rows for it: one above the list, which says how many.
    const mark = within(needs).getByRole('button', { name: 'Mark read' }) as HTMLButtonElement;
    expect(mark.disabled).toBe(true);
    fireEvent.click(within(needs).getByRole('checkbox', { name: ITEMS[2]?.title as string }));
    expect(mark.textContent).toBe('Mark 1 read');
    fireEvent.click(within(needs).getByRole('checkbox', { name: 'Select all' }));
    expect(mark.textContent).toBe('Mark 3 read');
    fireEvent.click(mark);
    await vi.waitFor(() =>
      expect(marked).toEqual([
        {
          items: [
            { kind: 'failed', id: 'r7' },
            { kind: 'certificate', id: 'cert-end' },
            { kind: 'draft', id: 'd1' },
          ],
        },
      ]),
    );
    // The list and the menu's count go down at once.
    await vi.waitFor(() =>
      expect(
        [...needs.querySelectorAll('.inbox-items:not(.quiet) > li')].map((li) =>
          li.getAttribute('data-kind'),
        ),
      ).toEqual(['approval', 'paused']),
    );
    expect(within(needs).queryByRole('button', { name: /^Mark/ })).toBeNull();
    const work = screen.getByRole('navigation', { name: 'Work' });
    await waitFor(() =>
      expect(within(work).getByRole('link', { name: /^Inbox/ }).textContent).toBe('Inbox2'),
    );
    // AFS-305: what was marked is said where the focus goes, and Undo brings the items back.
    const said = await within(needs).findByRole('status');
    expect(said.textContent).toMatch(/^3 items marked read\./);
    expect(document.activeElement).toBe(said);
    const undo = within(said).getByRole('button', { name: 'Undo' });
    undo.focus();
    fireEvent.click(undo);
    await vi.waitFor(() => expect(unread).toEqual([marked[0]]));
    await vi.waitFor(() =>
      expect(needs.querySelectorAll('.inbox-items:not(.quiet) > li')).toHaveLength(
        ITEMS.filter((i) => i.kind !== 'request').length,
      ),
    );
    expect(within(needs).queryByRole('status')).toBeNull();
    // AFS-307: Undo is gone with its note: the focus stays in the list, not on the page's body.
    await vi.waitFor(() => {
      expect(document.activeElement).not.toBe(document.body);
      expect(needs.contains(document.activeElement)).toBe(true);
    });
  });

  it('AFS-307: the note of what was marked read gives the focus back to the list when its time is up', async () => {
    let shown = ITEMS;
    routes = {
      ...PROJECTS,
      'GET /session': () => ({ body: dana }),
      'GET /runs?limit=100': () => ({ body: [] }),
      'GET /approvals': () => ({ body: [] }),
      'GET /inbox': () => ({ body: inbox(shown) }),
      'POST /inbox/read': () => {
        shown = ITEMS.filter((i) => i.kind !== 'draft');
        return { body: { read: 1, ignored: 0 } };
      },
    };
    render(<App />);
    const needs = (await screen.findByRole('heading', { name: /^Needs you/ })).closest(
      'section',
    ) as HTMLElement;
    fireEvent.click(
      await within(needs).findByRole('checkbox', { name: ITEMS[4]?.title as string }),
    );
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireEvent.click(within(needs).getByRole('button', { name: 'Mark 1 read' }));
      const said = await within(needs).findByRole('status');
      await vi.waitFor(() => expect(document.activeElement).toBe(said));
      await vi.advanceTimersByTimeAsync(10_500);
      await vi.waitFor(() => expect(within(needs).queryByRole('status')).toBeNull());
      await vi.waitFor(() => expect(needs.contains(document.activeElement)).toBe(true));
    } finally {
      vi.useRealTimers();
    }
  });

  it('AFD-559: Step answers the pause the row shows; refused at another, the row is read again', async () => {
    const item = ITEMS.find((i) => i.kind === 'paused') as (typeof ITEMS)[number];
    let shown: object[] = [item];
    const stepped: unknown[] = [];
    routes = {
      ...PROJECTS,
      'GET /session': () => ({ body: dana }),
      'GET /runs?limit=100': () => ({ body: [] }),
      'GET /approvals': () => ({ body: [] }),
      'GET /inbox': () => ({ body: inbox(shown) }),
      'POST /runs/r5/step': (body) => {
        stepped.push(body);
        shown = [{ ...item, pause: { before: 'Reload the firewall', id: 'p-2' } }];
        return {
          status: 409,
          body: {
            error: 'conflict',
            message: 'Nothing was sent: the run waits at another pause now',
          },
        };
      },
    };
    render(<App />);
    const go = await screen.findByRole('button', { name: /^Step:/ });
    go.focus();
    fireEvent.click(go);
    expect((await screen.findByText(/another pause now/)).getAttribute('role')).toBe('alert');
    expect(stepped).toEqual([{ command: 'step', pause: 'p-1' }]);
    await screen.findByText(/Reload the firewall/);
    // A row that cannot name its pause offers its page only.
    cleanup();
    shown = [{ ...item, pause: { before: 'Push baseline' } }];
    render(<App />);
    await screen.findByText(/Push baseline/);
    expect(screen.queryByRole('button', { name: /^(Step|Continue):/ })).toBeNull();
  });

  it('AFS-572: a schedule and a signed link that launched nothing say why, and open their page', async () => {
    const place = { workspace: lab, project: { id: 'p2', key: 'core', name: 'Core' } };
    const of = (by: 'schedule' | 'link', name: string, times: number) => ({
      kind: 'not-launched',
      id: `${name}.1`,
      ...place,
      title: `${name} did not run`,
      since: minutesAgo(180),
      verbs: ['open'],
      notLaunched: {
        by,
        id: name,
        name,
        operation: { id: 'op1', name: 'Nightly backup' },
        why: 'The flow has 1 error',
        times,
      },
    });
    routes = {
      ...PROJECTS,
      'GET /session': () => ({ body: dana }),
      'GET /runs?limit=100': () => ({ body: [] }),
      'GET /approvals': () => ({ body: [] }),
      'GET /inbox': () => ({
        body: inbox([of('schedule', 'At three', 4), of('link', 'Zabbix', 1)]),
      }),
    };
    render(<App />);
    const row = async (name: string) =>
      (await screen.findByRole('link', { name: `Open: ${name} did not run` })).closest(
        'li',
      ) as HTMLElement;
    const schedule = await row('At three');
    // AFS-575: "nothing waits" is not said beside two that do.
    const needs = screen.getByText('Needs you', { selector: '.label' }).closest('li');
    expect(needs?.textContent).toMatch(/oldest 3 h/);
    expect(schedule.textContent).toMatch(
      /schedule of Nightly backup · The flow has 1 error · refused 4 times, first /,
    );
    expect(within(schedule).getByRole('link').getAttribute('href')).toBe(
      '/w/lab/core/launch/op1/schedules',
    );
    expect(within(schedule).getByRole('checkbox')).toBeTruthy();
    const link = await row('Zabbix');
    expect(link.textContent).toMatch(/signed link of Nightly backup/);
    expect(within(link).getByRole('link').getAttribute('href')).toBe(
      '/w/lab/core/launch/op1/settings',
    );
  });

  it('AFS-363: a paused run whose row leaves Needs you after Continue leaves the focus in the list', async () => {
    let shown = ITEMS;
    let continued = false;
    routes = {
      ...PROJECTS,
      'GET /session': () => ({ body: dana }),
      'GET /runs?limit=100': () => ({ body: [] }),
      'GET /approvals': () => ({ body: [] }),
      'GET /inbox': () => ({ body: inbox(shown) }),
      'POST /runs/r5/step': () => {
        continued = true;
        return { body: run(5, 'running') };
      },
    };
    vi.useFakeTimers({
      shouldAdvanceTime: true,
      // Date too: the first landing (right after Continue) waits 5 s at most.
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
    try {
      render(<App />);
      const needs = (await screen.findByRole('heading', { name: /^Needs you/ })).closest(
        'section',
      ) as HTMLElement;
      const go = await within(needs).findByRole('button', { name: /^Continue:/ });
      go.focus();
      fireEvent.click(go);
      await vi.waitFor(() => expect(continued).toBe(true));
      // The run goes to its end some seconds later: the next look at the inbox has no row.
      await vi.advanceTimersByTimeAsync(6_000);
      shown = ITEMS.filter((i) => i.kind !== 'paused');
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.waitFor(() =>
        expect(within(needs).queryByRole('button', { name: /^Continue:/ })).toBeNull(),
      );
      await vi.waitFor(() => expect(document.activeElement).not.toBe(document.body));
      expect(needs.contains(document.activeElement)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('AFS-307: in one column, Running now comes before Latest runs in the page itself', async () => {
    routes = {
      ...PROJECTS,
      'GET /session': () => ({ body: dana }),
      'GET /runs?limit=100': () => ({ body: [run(2, 'succeeded'), run(1, 'running')] }),
      'GET /approvals': () => ({ body: [] }),
      'GET /inbox': () => ({ body: inbox(ITEMS) }),
    };
    // jsdom lays nothing out: the page is said to be as wide as a phone's.
    const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList.contains('home') ? 358 : 0;
      },
    });
    try {
      render(<App />);
      await screen.findByRole('heading', { name: 'Running now' });
      const order = () => [...document.querySelectorAll('.home-split h2')].map((h) => h.id);
      await vi.waitFor(() => expect(order()).toEqual(['needs', 'running', 'recent']));
    } finally {
      if (width) Object.defineProperty(HTMLElement.prototype, 'clientWidth', width);
    }
  });

  it('AFS-575: says what is not listed, with where it is', async () => {
    routes = {
      ...PROJECTS,
      'GET /session': () => ({ body: dana }),
      'GET /runs?limit=8': () => ({ body: [] }),
      'GET /inbox': () => ({
        body: inbox(ITEMS, { unlisted: { failed: 3, draft: 1, request: 2 } }),
      }),
    };
    render(<App />);
    const failed = await screen.findByRole('link', { name: '3 older failed or lost runs' });
    expect(failed.getAttribute('href')).toBe('/runs?state=failed');
    expect(failed.closest('p')?.textContent).toBe(
      'Not listed here: 3 older failed or lost runs, 1 older draft. They come up as those above are done.',
    );
    expect(screen.getByRole('link', { name: '2 newer runs' }).getAttribute('href')).toBe(
      '/runs?state=waiting',
    );
  });

  it('narrows to one workspace, kept in the address', async () => {
    routes = {
      ...PROJECTS,
      'GET /session': () => ({ body: dana }),
      'GET /runs?limit=100': () => ({
        body: [run(3, 'succeeded'), run(2, 'succeeded', 'dana', 'p2')],
      }),
      'GET /approvals': () => ({ body: [] }),
      'GET /inbox': () => ({ body: inbox(ITEMS) }),
      'GET /inbox?workspace=lab': () => ({
        body: inbox(
          ITEMS.filter((i) => i.workspace === lab),
          { today: day({ runs: 1, succeeded: 1 }) },
        ),
      }),
    };
    render(<App />);
    const filter = (await screen.findByRole('combobox', {
      name: 'Workspace',
    })) as HTMLSelectElement;
    expect(filter.value).toBe('');
    await screen.findByText(
      (_, el) => el?.tagName === 'P' && el.textContent === 'No run yet today.',
    );
    fireEvent.change(filter, { target: { value: 'lab' } });
    expect(window.location.pathname + window.location.search).toBe('/?workspace=lab');
    await screen.findByText(
      (_, el) => el?.tagName === 'P' && el.textContent === 'Today in Lab: 1 went well',
    );
    expect(asked).toContain('GET /inbox?workspace=lab');
    // AFS-366 (R3E1-4): the runners are the server's, said so on a narrowed page.
    const tiles = screen.getByRole('list', { name: 'The day in numbers' });
    expect(within(tiles).getByText(/busy · nothing queued · whole server/)).toBeTruthy();
    const recent = screen
      .getByRole('heading', { name: 'Latest runs' })
      .closest('section') as HTMLElement;
    await vi.waitFor(() =>
      expect(
        [...recent.querySelectorAll('li:not(.runs-head) .title')].map((t) => t.textContent),
      ).toEqual(['Firewall firmware upgrade #2']),
    );
  });

  it('AFS-366: queued runs under what runs now are said queued, the count named in full', async () => {
    routes = {
      ...PROJECTS,
      'GET /session': () => ({ body: dana }),
      'GET /runs?limit=100': () => ({ body: [run(5, 'queued'), run(4, 'queued')] }),
      'GET /approvals': () => ({ body: [] }),
      'GET /inbox': () => ({ body: inbox([]) }),
    };
    render(<App />);
    const head = await screen.findByRole('heading', { name: 'Queued now' });
    const section = head.closest('section') as HTMLElement;
    expect(
      within(section).getByRole('link', { name: '2 queued: show them in Runs' }).textContent,
    ).toBe('2');
    // No workspace chosen: the runners tile says nothing of the server.
    expect(screen.queryByText(/whole server/)).toBeNull();
  });

  it('AFS-305: says a workspace in the address is not one of yours, not an empty inbox', async () => {
    routes = {
      ...PROJECTS,
      'GET /session': () => ({ body: dana }),
      'GET /runs?limit=100': () => ({ body: [] }),
      'GET /approvals': () => ({ body: [] }),
      'GET /inbox': () => ({ body: inbox(ITEMS) }),
    };
    window.history.replaceState(null, '', '/?workspace=nope');
    render(<App />);
    const said = await screen.findByRole('status');
    expect(said.textContent).toMatch(/^There is no workspace nope that you may see\./);
    expect(
      within(said).getByRole('link', { name: 'Show every workspace' }).getAttribute('href'),
    ).toBe('/');
    expect(screen.queryByRole('heading', { name: /^Needs you/ })).toBeNull();
    expect(screen.queryByText('No run yet.')).toBeNull();
  });

  it('offers to launch again what this person launched, newest first (AFS-85)', async () => {
    const of = (n: number, id: string, more: object = {}) => ({
      ...run(n, 'succeeded'),
      operation: { id, name: `Configuration ${id}` },
      ...more,
    });
    routes = {
      'GET /session': () => ({ body: dana }),
      'GET /runs?limit=100': () => ({
        body: [
          // Someone else's, a schedule's, and one whose configuration is gone: not offered.
          of(9, 'c3', { requestedBy: { id: 'u2', login: 'omar' } }),
          of(8, 'c4', { schedule: 's1' }),
          of(7, 'c2'),
          of(6, 'c1', { createdAt: minutesAgo(40) }),
          of(5, 'c1', { createdAt: minutesAgo(90) }),
          of(4, 'c5', { project: 'p7' }),
          run(3, 'succeeded'),
        ],
      }),
      'GET /approvals': () => ({ body: [] }),
      'GET /inbox': () => ({ body: inbox([ITEMS[0] as object]) }),
      'GET /workspaces': () => ({
        body: [{ id: 'w1', key: 'network', name: 'Network', projects: 1 }],
      }),
      'GET /workspaces/network/projects': () => ({
        body: [{ id: 'p1', workspace: 'w1', key: 'core', name: 'Core' }],
      }),
      'GET /projects/p1/operations': () => ({
        body: [
          { id: 'c1', project: 'p1', name: 'Nightly check' },
          { id: 'c3', project: 'p1', name: 'Weekly real' },
          { id: 'c4', project: 'p1', name: 'By the clock' },
          // AFS-187: its flow is gone: it cannot be launched again.
          { id: 'c2', project: 'p1', name: 'Gone', flowGone: 'There is no flow x.flow.yaml' },
        ],
      }),
    };
    render(<App />);
    const again = (await screen.findByRole('heading', { name: 'Launch again' })).closest(
      'section',
    ) as HTMLElement;
    const links = within(again).getAllByRole('link');
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['/w/network/core/launch/c1']);
    // The configuration as it is named now, whether it is real, its flow and workspace, when.
    expect(links[0]?.textContent).toContain('Nightly check');
    // AFS-366 (R3E1-2): and its project, so two of one name in two projects read apart.
    expect(links[0]?.textContent).toContain('Firewall firmware upgrade · Network / Core');
    expect(links[0]?.querySelector('.mode-badge')?.textContent).toContain('real');
    expect(links[0]?.textContent).toContain('last run 40 min ago');
    // Beside what needs you.
    const precedes = (a: Element, b: Element) =>
      !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(precedes(screen.getByRole('heading', { name: /^Needs you/ }), again)).toBe(true);
  });

  it('a quiet day says so', async () => {
    routes = {
      ...PROJECTS,
      'GET /session': () => ({ body: dana }),
      'GET /runs?limit=100': () => ({ body: [] }),
      'GET /approvals': () => ({ body: [] }),
      'GET /inbox': () => ({ body: inbox([]) }),
    };
    render(<App />);
    await screen.findByText('No run yet today.');
    expect(await screen.findByText('Nothing needs you.')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Launch again' })).toBeNull();

    cleanup();
    routes = {
      'GET /session': () => ({ body: dana }),
      'GET /runs?limit=100': () => ({ body: [] }),
      'GET /approvals': () => ({ body: [] }),
      'GET /inbox': () => ({ body: inbox([]) }),
      'GET /workspaces': () => ({ body: [] }),
    };
    render(<App />);
    await screen.findByText('No run yet today.');
    expect(screen.queryByRole('combobox', { name: 'Workspace' })).toBeNull();
    // AFS-135: workspaces may exist that this person has no access to.
    expect(
      screen.getByText(/You have no access to a workspace yet: ask an administrator/),
    ).toBeTruthy();
  });

  it('counts paused runs as paused, not as going (AFS-205), and debug runs as debug runs (AFS-249)', async () => {
    routes = {
      'GET /session': () => ({ body: dana }),
      'GET /runs?limit=100': () => ({ body: [] }),
      'GET /approvals': () => ({ body: [] }),
      'GET /inbox': () => ({
        body: inbox([], { today: day({ runs: 3, going: 1, paused: 2, pausedDebug: 2 }) }),
      }),
      'GET /workspaces': () => ({ body: [] }),
    };
    render(<App />);
    const line = await screen.findByText(
      (_, el) => el?.tagName === 'P' && !!el.textContent?.includes('debug runs paused'),
    );
    expect(line.textContent).toBe('Today: 0 went well · 3 not ended (2 debug runs paused)');
    // AFS-417: the count is of every run not ended, as the Runs page's Not ended lists them.
    expect(within(line).getByRole('link', { name: '3 not ended' }).getAttribute('href')).toBe(
      '/runs?state=going',
    );
    expect(
      within(line).getByRole('link', { name: '2 debug runs paused' }).getAttribute('href'),
    ).toBe('/runs?state=paused');
  });
});

describe('the sign-in page', () => {
  it('shows a picture with no words in it, and the card', async () => {
    routes = {
      'GET /session': () => ({ status: 401, body: { error: 'unauthorized', message: 'Sign in' } }),
      'GET /setup': () => ({ body: { needed: false } }),
      'GET /auth/methods': () => ({ body: { providers: [], local: 'all' } }),
    };
    render(<App />);
    await screen.findByRole('heading', { name: 'Sign in to Ansible Flow Server' });
    const picture = document.querySelector('.entry-picture') as SVGElement;
    expect(picture.getAttribute('aria-hidden')).toBe('true');
    // The page is public: the picture says nothing about this server.
    expect(picture.textContent).toBe('');
    expect(picture.querySelector('text')).toBeNull();
    expect(screen.getByText('No account yet? Ask your administrator.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign in' }).className).toBe('primary');
  });
});
