// The side menu (AFS-274, ADR-0039 §10) with the server played by the test: Work, Build and Govern;
// the workspace Build shows (the page's, else the one last picked, else the first); Govern's
// Access in that workspace; the Server page; and an action-only person's menu.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../src/web/api';
import { App } from '../../src/web/app';
import { APPROVALS_CHANGED } from '../../src/web/approvals';
import { navigate } from '../../src/web/router';

const dana = { id: 'u1', login: 'dana', name: 'Dana Whitfield', admin: true, groups: [] };
const omar = { id: 'u2', login: 'omar', name: 'Omar Haddad', admin: false, groups: [] };
const net = { id: 'w1', key: 'net', name: 'Network team', projects: 2 };
const lab = { id: 'w2', key: 'lab', name: 'Lab', projects: 1 };

type Answer = { status?: number; body?: unknown };
// An answer may be a promise, one that never settles for a call still on its way.
let routes: Record<string, () => Answer | Promise<Answer>>;
beforeEach(() => {
  window.history.replaceState(null, '', '/');
  window.localStorage.clear();
  window.scrollTo = () => undefined;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${url.replace('/api/v2', '').replace(/\?since=[^&]*$/, '')}`;
    const answer = (await routes[key]?.()) ?? {
      status: 404,
      body: { error: 'not_found', message: `Nothing at ${key}` },
    };
    const status = answer.status ?? 200;
    return { ok: status < 300, status, json: async () => answer.body } as Response;
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const as = (user: typeof dana) => ({
  'GET /session': () => ({ body: user }),
  'GET /workspaces': () => ({ body: [net, lab] }),
  'GET /approvals': () => ({ body: [] }),
  'GET /operations/published': () => ({ body: [] }),
  'GET /library/subflows': () => ({ body: [] }),
});
const links = (nav: string) =>
  within(screen.getByRole('navigation', { name: nav }))
    .getAllByRole('link')
    .map((l) => [l.textContent, l.getAttribute('href')]);

describe('the side menu', () => {
  it('has Work, Build headed by its workspace, and Govern for administrators', async () => {
    routes = as(dana);
    window.history.replaceState(null, '', '/library');
    render(<App />);
    await screen.findByRole('button', { name: 'Workspace: Network team, change' });
    expect(links('Work')).toEqual([
      ['Inbox', '/'],
      ['Runs', '/runs'],
      ['Approvals', '/approvals'],
      // AFS-620: also while nothing is published: the page lists what one may launch.
      ['Operations', '/operations'],
    ]);
    // Build is of the workspace its switcher shows; Library is every project's.
    expect(links('Build')).toEqual([
      ['Projects', '/w/net'],
      // AFS-424: the workspace's inventories.
      ['Inventories', '/w/net/-/inventories'],
      ['Library', '/library'],
    ]);
    // AFS-409: what keeps the workspace and the server running.
    expect(links('Administration')).toEqual([
      ['Environments', '/w/net/-/environments'],
      ['Credentials', '/w/net/-/credentials'],
      ['Workers', '/admin/workers'],
      ['Secret providers', '/admin/secret-providers'],
    ]);
    expect(
      within(screen.getByRole('navigation', { name: 'Build' }))
        .getByRole('link', { name: 'Library' })
        .getAttribute('aria-current'),
    ).toBe('page');
    // Access is a workspace's: the switcher's.
    expect(links('Govern')).toEqual([
      ['Access', '/w/net/-/access'],
      ['Audit log', '/admin/audit'],
      ['People', '/admin/people'],
      ['Settings', '/admin/settings'],
    ]);
  });

  it('Build shows the workspace last picked off its pages, and the first when storage is closed', async () => {
    routes = as(omar);
    window.localStorage.setItem('afs.workspace', 'lab');
    window.history.replaceState(null, '', '/runs');
    routes['GET /runs?limit=100'] = () => ({ body: [] });
    const first = render(<App />);
    await screen.findByRole('button', { name: 'Workspace: Lab, change' });
    expect(links('Build')[0]).toEqual(['Projects', '/w/lab']);
    // Not an administrator: no Govern.
    expect(screen.queryByRole('navigation', { name: 'Govern' })).toBeNull();
    first.unmount();

    // A browser that keeps nothing: the first workspace, and nothing breaks.
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage closed');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage closed');
    });
    render(<App />);
    expect(
      await screen.findByRole('button', { name: 'Workspace: Network team, change' }),
    ).toBeTruthy();
  });

  it('AFS-289: a workspace deleted leaves the switcher at once', async () => {
    let list = [net, lab];
    routes = {
      ...as(dana),
      'GET /workspaces': () => ({ body: list }),
      'DELETE /workspaces/w2': () => {
        list = [net];
        return { status: 204 };
      },
    };
    window.localStorage.setItem('afs.workspace', 'lab');
    window.history.replaceState(null, '', '/workspaces');
    render(<App />);
    await screen.findByRole('button', { name: 'Workspace: Lab, change' });
    await act(async () => {
      await api.deleteWorkspace('w2');
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Workspace: Network team, change' }));
    const items = within(await screen.findByRole('menu')).getAllByRole('menuitemradio');
    expect(items.map((i) => i.textContent)).not.toContain('Lab');
    expect(items.some((i) => /Lab/.test(i.textContent ?? ''))).toBe(false);
  });

  it('a workspace page sets the switcher, and Govern’s Access follows it', async () => {
    routes = {
      ...as(dana),
      'GET /workspaces/lab': () => ({ body: { ...lab, level: 'rw' } }),
      'GET /workspaces/lab/projects': () => ({ body: [] }),
    };
    window.history.replaceState(null, '', '/w/lab');
    render(<App />);
    await screen.findByRole('button', { name: 'Workspace: Lab, change' });
    await waitFor(() => expect(window.localStorage.getItem('afs.workspace')).toBe('lab'));
    expect(
      within(screen.getByRole('navigation', { name: 'Govern' }))
        .getByRole('link', { name: 'Access' })
        .getAttribute('href'),
    ).toBe('/w/lab/-/access');
    expect(
      within(screen.getByRole('navigation', { name: 'Build' }))
        .getByRole('link', { name: 'Projects' })
        .getAttribute('aria-current'),
    ).toBe('page');
  });

  it('AFS-397: one workspace and no right to add another: its name is a heading, not a switcher', async () => {
    routes = { ...as(omar), 'GET /workspaces': () => ({ body: [net] }) };
    render(<App />);
    const build = await screen.findByRole('navigation', { name: 'Build' });
    await within(build).findByText('Network team');
    expect(screen.queryByRole('button', { name: /^Workspace: / })).toBeNull();
    expect(links('Build')[0]).toEqual(['Projects', '/w/net']);
    // An administrator keeps the menu: All workspaces is where another is added.
    cleanup();
    routes = { ...as(dana), 'GET /workspaces': () => ({ body: [net] }) };
    render(<App />);
    await screen.findByRole('button', { name: 'Workspace: Network team, change' });
  });

  it('who has no workspace yet is told so in Build; an administrator may add one', async () => {
    routes = { ...as(dana), 'GET /workspaces': () => ({ body: [] }) };
    render(<App />);
    const build = await screen.findByRole('navigation', { name: 'Build' });
    await waitFor(() => expect(build.textContent).toContain('No workspace yet'));
    expect(within(build).getByRole('link', { name: 'Add a workspace' }).getAttribute('href')).toBe(
      '/workspaces',
    );
    expect(links('Govern').map(([label]) => label)).toEqual(['Audit log', 'People', 'Settings']);
  });

  it('folded to a rail with no workspace yet, an administrator’s Build still offers to add one', async () => {
    let read = false;
    const none = () => {
      read = true;
      return { body: [] };
    };
    window.localStorage.setItem('afs.menu.folded', '1');
    window.history.replaceState(null, '', '/library');
    routes = { ...as(dana), 'GET /workspaces': none };
    const first = render(<App />);
    const build = await screen.findByRole('navigation', { name: 'Build' });
    const add = await within(build).findByRole('link', { name: 'Add a workspace' });
    expect(add.getAttribute('href')).toBe('/workspaces');
    expect(add.getAttribute('title')).toBe('Add a workspace');
    first.unmount();

    read = false;
    routes = { ...as(omar), 'GET /workspaces': none };
    render(<App />);
    const theirs = await screen.findByRole('navigation', { name: 'Build' });
    await waitFor(() => expect(read).toBe(true));
    await act(async () => undefined);
    expect(within(theirs).queryByRole('link', { name: 'Add a workspace' })).toBeNull();
  });

  it('AFS-307: Fold and Unfold give the focus to the button that takes their place', async () => {
    window.history.replaceState(null, '', '/library');
    routes = { ...as(dana), 'GET /workspaces': () => ({ body: [net, lab] }) };
    render(<App />);
    const fold = await screen.findByRole('button', { name: 'Fold the menu' });
    fold.focus();
    fireEvent.click(fold);
    const unfold = await screen.findByRole('button', { name: 'Unfold the menu' });
    await waitFor(() => expect(document.activeElement).toBe(unfold));
    fireEvent.click(unfold);
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Fold the menu' })),
    );
  });

  it('two workspaces of one name are two choices in the switcher, each going to its own', async () => {
    const twin = { id: 'w3', key: 'lab-2', name: 'Lab', projects: 0 };
    routes = {
      ...as(dana),
      'GET /workspaces': () => ({ body: [net, lab, twin] }),
      'GET /workspaces/lab-2': () => ({ body: { ...twin, level: 'rw' } }),
      'GET /workspaces/lab-2/projects': () => ({ body: [] }),
    };
    const said = vi.spyOn(console, 'error');
    window.history.replaceState(null, '', '/library');
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Workspace: Network team, change' }));
    const labs = within(await screen.findByRole('menu')).getAllByRole('menuitemradio', {
      name: 'Lab',
    });
    expect(labs).toHaveLength(2);
    // React says so when two items share a key: they would be one element to it.
    expect(said.mock.calls.flat().join(' ')).not.toMatch(/same key/);
    fireEvent.click(labs[1] as HTMLElement);
    await waitFor(() => expect(window.location.pathname).toBe('/w/lab-2'));
  });
});

describe('the menu’s counts', () => {
  it('a burst of page changes and decisions reads them at most twice, and the count follows', async () => {
    const reads = { approvals: 0, inbox: 0 };
    let waiting: unknown[] = [];
    routes = {
      ...as(dana),
      'GET /approvals': () => {
        reads.approvals++;
        return { body: waiting };
      },
      'GET /inbox': () => {
        reads.inbox++;
        return { body: { count: 0 } };
      },
    };
    window.history.replaceState(null, '', '/library');
    render(<App />);
    const work = await screen.findByRole('navigation', { name: 'Work' });
    await waitFor(() => expect(reads).toEqual({ approvals: 1, inbox: 1 }));

    // Decided elsewhere: one now waits for Dana. Five pages and three decisions in 240 ms, on a
    // clock the test moves (only while nothing of the testing library's waits on it).
    waiting = [{ gate: { id: 'g1' }, run: { id: 'r1' }, mayDecide: true }];
    reads.approvals = 0;
    reads.inbox = 0;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: Date.now() });
    for (const to of ['/workspaces', '/library', '/workspaces', '/library', '/workspaces'])
      await act(async () => {
        navigate(to);
        vi.advanceTimersByTime(30);
      });
    for (let i = 0; i < 3; i++)
      await act(async () => {
        window.dispatchEvent(new Event(APPROVALS_CHANGED));
        vi.advanceTimersByTime(30);
      });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    vi.useRealTimers();
    expect(reads.approvals).toBeGreaterThanOrEqual(1);
    expect(reads.approvals).toBeLessThanOrEqual(2);
    expect(reads.inbox).toBeLessThanOrEqual(2);
    await waitFor(() =>
      expect(within(work).getByRole('link', { name: /^Approvals/ }).textContent).toBe('Approvals1'),
    );
  });
});

// AFS-226 (ADR-0040 §4): the dot where something waits for you.
describe('the menu’s dot', () => {
  it('marks what waits for you, still until something new comes, and says ", new" while it ripples', async () => {
    const t0 = '2026-11-29T08:00:00.000Z';
    const t1 = '2026-11-29T09:00:00.000Z';
    let inbox: object = {
      count: 3,
      counts: { approval: 1, failed: 2 },
      newest: { approval: t0, failed: t1 },
      items: [],
    };
    let waiting: unknown[] = [{ gate: { id: 'g1' }, run: { id: 'r1' }, mayDecide: true }];
    routes = {
      ...as(dana),
      'GET /approvals': () => ({ body: waiting }),
      'GET /inbox': () => ({ body: inbox }),
    };
    window.history.replaceState(null, '', '/library');
    render(<App />);
    const work = await screen.findByRole('navigation', { name: 'Work' });
    const dotOf = (name: RegExp) =>
      within(work).getByRole('link', { name }).querySelector('.menu-dot')?.getAttribute('data-dot');
    // Never looked at Inbox or Approvals in this browser: the dots are there, still.
    await waitFor(() => expect(dotOf(/^Approvals/)).toBe('still'));
    expect(dotOf(/^Inbox/)).toBe('still');
    expect(within(work).getByRole('link', { name: 'Approvals, 1 waiting for you' })).toBeTruthy();
    expect(within(work).getByRole('link', { name: 'Inbox, 3 need you' })).toBeTruthy();
    // The dot is not read out: the link's name says it.
    expect(work.querySelector('.menu-dot')?.getAttribute('aria-hidden')).toBe('true');
    // On a phone the menu button carries it while the menu is closed.
    const toggle = screen.getByRole('button', { name: 'Menu' });
    expect(toggle.querySelector('.menu-dot')).not.toBeNull();
    // AFS-305: and says it to screen readers.
    expect(toggle.getAttribute('aria-describedby')).toBe('menu-waits');
    expect(document.getElementById('menu-waits')?.textContent).toBe('Something waits for you');

    // Inbox opened (or Approvals): what waits is seen.
    await act(async () => navigate('/'));
    await waitFor(() => expect(window.localStorage.getItem('afs.menu.seen.dana')).toBe(t0));
    await act(async () => navigate('/library'));
    // A new approval comes: the dots ripple, and the links say so.
    waiting = [...waiting, { gate: { id: 'g2' }, run: { id: 'r2' }, mayDecide: true }];
    inbox = { ...inbox, count: 4, counts: { approval: 2, failed: 2 }, newest: { approval: t1 } };
    await act(async () => window.dispatchEvent(new Event(APPROVALS_CHANGED)));
    await waitFor(() => expect(dotOf(/^Approvals/)).toBe('new'));
    expect(dotOf(/^Inbox/)).toBe('new');
    expect(
      within(work).getByRole('link', { name: 'Approvals, 2 waiting for you, new' }),
    ).toBeTruthy();
    expect(toggle.querySelector('.menu-dot')?.getAttribute('data-dot')).toBe('new');

    // Failed runs, drafts and the certificate count, but wait for no one: no dot.
    waiting = [];
    inbox = { count: 2, counts: { failed: 2 }, newest: { failed: t1 }, items: [] };
    await act(async () => window.dispatchEvent(new Event(APPROVALS_CHANGED)));
    await waitFor(() =>
      expect(within(work).getByRole('link', { name: /^Inbox/ }).textContent).toBe('Inbox2'),
    );
    expect(work.querySelector('.menu-dot')).toBeNull();
    expect(toggle.querySelector('.menu-dot')).toBeNull();
    expect(toggle.getAttribute('aria-describedby')).toBeNull();
  });

  it('is still without storage, and never there for a paused run of someone else', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('closed');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('closed');
    });
    routes = {
      ...as(dana),
      'GET /inbox': () => ({
        body: {
          count: 1,
          counts: { paused: 1 },
          newest: { paused: '2099-01-01T00:00:00.000Z' },
          items: [],
        },
      }),
    };
    render(<App />);
    const work = await screen.findByRole('navigation', { name: 'Work' });
    await waitFor(() =>
      expect(
        within(work)
          .getByRole('link', { name: /^Inbox/ })
          .querySelector('.menu-dot')
          ?.getAttribute('data-dot'),
      ).toBe('still'),
    );
    expect(
      within(work)
        .getByRole('link', { name: /^Approvals/ })
        .querySelector('.menu-dot'),
    ).toBeNull();
  });
});

describe('Settings: the parts with their own page', () => {
  it('says how each part of the server stands, with its page; for administrators only', async () => {
    routes = {
      ...as(dana),
      'GET /admin/oidc-providers': () => ({ body: [{ id: 'o1', enabled: true }] }),
      // AFS-305: one that is off is said so.
      'GET /admin/ldap-directories': () => ({ body: [{ id: 'd1', enabled: false }] }),
      'GET /admin/secret-providers': () => ({ body: [{ id: 's1' }, { id: 's2' }] }),
      'GET /admin/certificate': () => ({
        body: {
          tls: 'on',
          defaultNames: [],
          current: { source: 'uploaded', info: { daysLeft: 12 } },
        },
      }),
      'GET /notifications/settings': () => ({ body: { webhookKey: true, smtp: { host: 'x' } } }),
      'GET /admin/streams': () => ({ body: [] }),
      'GET /upgrade-report': () => ({
        body: {
          publications: [
            {
              operation: 'c1',
              operationName: 'Upgrade',
              workspaceKey: 'net',
              projectKey: 'core',
              branch: 'main',
              title: 'Upgrade a switch',
              chosen: false,
            },
          ],
          schedules: [],
        },
      }),
      'GET /default-environment': () => ({
        body: {
          image: 'registry.example.com/ee:1',
          configured: 'registry.example.com/ee:0',
          environment: { id: 'e1', name: 'net-tools', workspace: 'w1', workspaceKey: 'net' },
        },
      }),
    };
    window.history.replaceState(null, '', '/admin/certificate');
    const first = render(<App />);
    // AFS-200: the certificate's page is one of Settings' parts: the menu's Settings is current there.
    await waitFor(() =>
      expect(
        within(screen.getByRole('navigation', { name: 'Govern' }))
          .getByRole('link', { name: 'Settings' })
          .getAttribute('aria-current'),
      ).toBe('page'),
    );
    first.unmount();

    window.history.replaceState(null, '', '/admin/server');
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Settings' });
    const table = screen.getByRole('table');
    await waitFor(() => expect(table.textContent).toContain('ends in 12 days'));
    const rows = [...table.querySelectorAll('tbody tr')].map((r) => [
      r.querySelector('td')?.textContent,
      r.querySelector('a')?.getAttribute('href'),
      r.querySelectorAll('td')[2]?.textContent,
    ]);
    expect(rows).toEqual([
      ['Sign-in', '/admin/sign-in', '1 single sign-on provider, 1 directory (1 off)'],
      ['Secret providers', '/admin/secret-providers', '2 providers'],
      ['Server certificate', '/admin/certificate', 'ends in 12 days'],
      ['Notifications', '/admin/notifications', 'email on, webhooks signed'],
      ['Event streaming', '/admin/streams', 'no streams'],
      ['Default image', '/w/net/environments/e1', 'net-tools: registry.example.com/ee:1'],
      ['Upgrade report', '/admin/upgrade-report', '1 publication, no schedules to pin'],
    ]);
  });

  it('AFS-289: a default image no environment gives links to the guide and says how to choose one', async () => {
    routes = {
      ...as(dana),
      'GET /default-environment': () => ({
        body: { image: 'registry.example.com/ee:0', configured: 'registry.example.com/ee:0' },
      }),
    };
    window.history.replaceState(null, '', '/admin/server');
    render(<App />);
    const table = await screen.findByRole('table');
    const row = [...table.querySelectorAll('tbody tr')].find(
      (r) => r.querySelector('td')?.textContent === 'Default image',
    ) as HTMLElement;
    expect(within(row).getByRole('link', { name: 'Default image' }).getAttribute('href')).toBe(
      '/help/guide/environments.md#default-image-and-awx-export',
    );
    await waitFor(() => expect(row.querySelector('[data-default-image-hint]')).not.toBeNull());
    expect(row.textContent).toMatch(
      /registry\.example\.com\/ee:0 \(the server's setting AFS_EE_IMAGE/,
    );
  });

  it('tells a part still read from one whose call failed', async () => {
    routes = {
      ...as(dana),
      'GET /admin/oidc-providers': () => ({ body: [] }),
      'GET /admin/ldap-directories': () => ({ body: [] }),
      'GET /admin/secret-providers': () => ({
        status: 500,
        body: { error: 'internal', message: 'The secret store did not answer' },
      }),
      // Still on its way.
      'GET /admin/certificate': () => new Promise<Answer>(() => undefined),
    };
    window.history.replaceState(null, '', '/admin/server');
    render(<App />);
    const table = await screen.findByRole('table');
    const now = (part: string) =>
      [...table.querySelectorAll('tbody tr')]
        .find((r) => r.querySelector('td')?.textContent === part)
        ?.querySelectorAll('td')[2]?.textContent;
    await waitFor(() => expect(now('Secret providers')).toBe('could not read'));
    expect(now('Sign-in')).toBe('no single sign-on providers, no directories');
    expect(now('Server certificate')).toBe('…');
  });

  it('is not there for someone who is not an administrator', async () => {
    routes = as(omar);
    window.history.replaceState(null, '', '/admin/server');
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'For administrators' })).toBeTruthy();
  });
});

describe('Event streaming form fold', () => {
  it('opens More options when a save fails on a field inside it', async () => {
    routes = {
      ...as(dana),
      'GET /admin/streams': () => ({ body: [] }),
      'POST /admin/streams': () => ({
        status: 422,
        body: {
          error: 'invalid',
          message: 'Most rows waiting must be at least 100',
          field: 'maxBacklog',
        },
      }),
    };
    window.history.replaceState(null, '', '/admin/streams');
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add a destination' }));
    const backlog = screen.getByLabelText('Most rows waiting');
    const fold = backlog.closest('details') as HTMLDetailsElement;
    expect(fold.open).toBe(false);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'SIEM' } });
    fireEvent.change(screen.getByLabelText('Receiver'), {
      target: { value: 'siem.example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add the destination' }));
    expect(await screen.findByText('Most rows waiting must be at least 100')).toBeTruthy();
    expect(fold.open).toBe(true);
    // Editing the field clears the refusal without closing the fold.
    fireEvent.change(backlog, { target: { value: '500' } });
    expect(fold.open).toBe(true);
  });
});

describe('Event streaming Test', () => {
  it('AFS-289: says it is testing, takes no second press, and reads the destination again after', async () => {
    const sink = (status: object) => ({
      id: 's1',
      name: 'SIEM',
      type: 'syslog',
      enabled: true,
      audit: true,
      runs: true,
      syslog: { host: 'siem.example.com', port: 6514, transport: 'tls' },
      maxBacklog: 100000,
      maxAgeDays: 7,
      status: { backlog: 0, dropped: 0, ...status },
      createdAt: '2026-11-13T10:00:00.000Z',
      updatedAt: '2026-11-13T10:00:00.000Z',
    });
    let failed = false;
    let tests = 0;
    let answer: (a: Answer) => void = () => undefined;
    routes = {
      ...as(dana),
      'GET /admin/streams': () => ({
        body: [
          sink(
            failed
              ? {
                  failingSince: '2026-11-13T10:05:00.000Z',
                  lastError: 'Test: Nothing listens at siem.example.com:6514',
                  lastErrorAt: '2026-11-13T10:05:00.000Z',
                }
              : {},
          ),
        ],
      }),
      'POST /admin/streams/s1/test': () => {
        tests += 1;
        return new Promise<Answer>((done) => {
          answer = done;
        });
      },
    };
    window.history.replaceState(null, '', '/admin/streams');
    render(<App />);
    // AFS-312: each row's buttons name their destination.
    const test = await screen.findByRole('button', { name: 'Test SIEM' });
    fireEvent.click(test);
    const busy = await screen.findByRole('button', { name: 'Testing SIEM…' });
    expect((busy as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(busy);
    expect(tests).toBe(1);
    failed = true;
    await act(async () => {
      answer({
        body: { ok: false, message: 'Not sent: Nothing listens at siem.example.com:6514' },
      });
    });
    await screen.findByText(/Test: Not sent: Nothing listens/);
    await screen.findByText('failing');
    expect(screen.getByText('Test: Nothing listens at siem.example.com:6514')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Test SIEM' }) as HTMLButtonElement).disabled).toBe(
      false,
    );

    // AFS-307: the test said how the old settings went: once they are changed, it is not shown.
    routes['PATCH /admin/streams/s1'] = () => ({ body: sink({}) });
    fireEvent.click(screen.getByRole('button', { name: 'Change SIEM' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByText(/Test: Not sent: Nothing listens/)).toBeNull());
  });
});

describe('AFS-409: the menu and the home follow rights', () => {
  const op = (id: string, title: string) => ({
    id,
    title,
    summary: 'Restarts one switch.',
    mode: 'real',
    workspace: { key: 'net', name: 'Network team' },
    project: { key: 'edge', name: 'Edge' },
  });
  const operator = () => ({
    ...as(omar),
    'GET /workspaces': () => ({ body: [net] }),
    'GET /operations/published': () => ({
      body: [op('c1', 'Restart the edge switch'), op('c2', 'Back up the firewall')],
    }),
    'GET /session/access': () => ({
      body: {
        admin: false,
        administrators: ['Dana Whitfield'],
        workspaces: [
          {
            workspace: { id: 'w1', key: 'net', name: 'Network team' },
            level: 'ro',
            approve: false,
            flows: [],
            published: [],
            through: [],
          },
        ],
      },
    }),
    'GET /session/preferences': () => ({ body: { favourites: [] } }),
  });

  it('an operator given read keeps Operations as home, gains Inbox and Runs, not Build', async () => {
    const sent: unknown[] = [];
    routes = {
      ...operator(),
      'PATCH /session/preferences': () => ({ body: { home: 'inbox', favourites: [] } }),
    };
    const fetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      if (init.method === 'PATCH') sent.push(JSON.parse(String(init.body)));
      return fetch(url, init);
    });
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Operations' })).toBeTruthy();
    await waitFor(() =>
      expect(links('Work')).toEqual([
        ['Inbox', '/inbox'],
        ['Runs', '/runs'],
        ['Approvals', '/approvals'],
        ['Operations', '/operations'],
      ]),
    );
    expect(screen.queryByRole('navigation', { name: 'Build' })).toBeNull();
    expect(screen.queryByRole('navigation', { name: 'Administration' })).toBeNull();
    // The home is theirs to choose, in the account menu.
    fireEvent.click(screen.getByRole('button', { name: 'Account: Omar Haddad' }));
    const menu = screen.getByRole('menu', { name: 'Account: Omar Haddad' });
    const homes = within(menu).getAllByRole('menuitemradio');
    expect(homes.map((h) => [h.textContent, h.getAttribute('aria-checked')])).toEqual([
      ['Home: Inbox', 'false'],
      ['Home: Operations', 'true'],
    ]);
    fireEvent.click(within(menu).getByRole('menuitemradio', { name: 'Home: Inbox' }));
    await waitFor(() => expect(sent).toEqual([{ home: 'inbox' }]));
    expect(links('Work')[0]).toEqual(['Inbox', '/']);
  });
});
