// The run pages with the server played by the test: the list, and one run following its
// stream (record, output, end), with Stop and Run again.
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INBOX_CHANGED, type Run } from '../../src/web/api';
import { App } from '../../src/web/app';
import { navigate } from '../../src/web/router';
import { keepWaits } from '../../src/web/runFeed';
import {
  againWords,
  endedWhy,
  failureWords,
  hostLines,
  limitWords,
  RunStatusWords,
  RunWords,
  StateBadge,
  stoppedWhen,
  useMarkFailedRead,
  WhyList,
} from '../../src/web/runs';
import { formatTime } from '../../src/web/ui';
import { stepTitle, stopQuestion } from '../../src/web/viewerRuns';

const NL = String.fromCharCode(10);
const dana = { id: 'u1', login: 'dana', name: 'Dana Whitfield', admin: true, groups: [] };
const omar = { id: 'u2', login: 'omar', name: 'Omar Haddad', admin: false, groups: [] };
const run = {
  id: 'r1',
  number: 7,
  project: 'p1',
  operation: { id: 'c1', name: 'Nightly check' },
  commit: '9f2c1e7ab3d45c60e8a1f2b3c4d5e6f708192a3b',
  ref: 'main',
  flow: { file: 'flows/hello.flow.yaml', key: 'hello', name: 'Hello, Ansible', version: 3 },
  mode: 'real',
  inputs: {},
  targets: ['fw-edge-01'],
  credentials: [],
  state: 'running',
  requestedBy: { id: 'u1', login: 'dana' },
  createdAt: '2026-11-13T12:00:00.000Z',
  startedAt: '2026-11-13T12:00:02.000Z',
  attempts: 1,
  cancelRequested: false,
};

/** Where the run belongs: a workspace and its project, as the pages look them up. */
const places = {
  'GET /workspaces': () => ({
    body: [{ id: 'w1', key: 'netops', name: 'Network operations', projects: 1 }],
  }),
  'GET /workspaces/netops/projects': () => ({
    body: [{ id: 'p1', workspace: 'w1', key: 'edge', name: 'Edge firewalls' }],
  }),
};

/** AFS-398: Edit on the run's project: the run page opens on the workbench, not as a report. */
const mayEdit = {
  'GET /projects/p1/access': () => ({ body: { admin: false, workspace: 'rw', flows: {} } }),
};

/** A stand-in for the browser's EventSource: the test says what the server sends. */
class FakeStream {
  static last: FakeStream | undefined;
  listeners = new Map<string, ((e: { data: string }) => void)[]>();
  closed = false;
  constructor(readonly url: string) {
    FakeStream.last = this;
  }
  addEventListener(type: string, fn: (e: { data: string }) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  close() {
    this.closed = true;
  }
  emit(type: string, data: unknown) {
    for (const fn of this.listeners.get(type) ?? []) fn({ data: JSON.stringify(data) });
  }
}

let routes: Record<string, () => { status?: number; body?: unknown }>;
beforeEach(() => {
  FakeStream.last = undefined;
  window.localStorage.clear();
  window.scrollTo = () => undefined;
  vi.stubGlobal('EventSource', FakeStream);
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${url.replace('/api/v2', '')}`;
    const answer = routes[key]?.() ?? {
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

describe('the runs list', () => {
  it('lists runs with their state, and filters by state', async () => {
    routes = {
      'GET /session': () => ({ body: omar }),
      'GET /runs?limit=100': () => ({
        body: [run, { ...run, id: 'r0', number: 6, state: 'failed' }],
      }),
      'GET /runs?state=failed&limit=100': () => ({
        body: [{ ...run, id: 'r0', number: 6, state: 'failed' }],
      }),
    };
    window.history.replaceState(null, '', '/runs');
    render(<App />);
    expect((await screen.findByRole('link', { name: /#7/ })).getAttribute('href')).toBe('/runs/r1');
    expect(screen.getByRole('link', { name: /#7/ }).textContent).toContain('running');
    expect(screen.getByRole('link', { name: 'Runs' }).getAttribute('aria-current')).toBe('page');
    fireEvent.click(screen.getByRole('radio', { name: 'Failed' }));
    await waitFor(() => expect(screen.queryByRole('link', { name: /#7/ })).toBeNull());
    expect(screen.getByRole('link', { name: /#6/ }).textContent).toContain('failed');
    // The choice is in the address, so a reload shows the same list.
    expect(window.location.search).toBe('?state=failed');
  });

  it('AFS-363: a list of runs made since a time clears it with Any date', async () => {
    const since = '2026-12-08T00:00:00.000Z';
    routes = {
      'GET /session': () => ({ body: omar }),
      [`GET /runs?since=${encodeURIComponent(since)}&limit=100`]: () => ({ body: [run] }),
      'GET /runs?limit=100': () => ({ body: [run] }),
    };
    window.history.replaceState(null, '', `/runs?since=${encodeURIComponent(since)}`);
    render(<App />);
    const said = await waitFor(() => {
      const p = document.querySelector('[data-runs-since]') as HTMLElement;
      expect(p).not.toBeNull();
      return p;
    });
    // Not "Every day", which sounds like a schedule.
    fireEvent.click(within(said).getByRole('button', { name: 'Any date' }));
    await waitFor(() => expect(document.querySelector('[data-runs-since]')).toBeNull());
  });

  it('AFS-305: says when each run was launched, as the list is ordered', async () => {
    const now = Date.now();
    const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
    routes = {
      'GET /session': () => ({ body: omar }),
      'GET /runs?limit=100': () => ({
        body: [
          // Launched last, still queued behind #6, which waited 40 minutes before it started.
          { ...run, id: 'r1', state: 'queued', createdAt: at(5), startedAt: undefined },
          { ...run, id: 'r0', number: 6, createdAt: at(50), startedAt: at(10) },
        ],
      }),
    };
    window.history.replaceState(null, '', '/runs');
    render(<App />);
    const later = await screen.findByRole('link', { name: /#7/ });
    const earlier = screen.getByRole('link', { name: /#6/ });
    expect(later.querySelector('[data-launched]')?.textContent).toBe('5 min ago');
    expect(earlier.querySelector('[data-launched]')?.textContent).toBe('50 min ago');
  });

  it('filters by project on the server, and keeps the choice in the address (AFS-86)', async () => {
    const asked: string[] = [];
    const other = { ...run, id: 'r9', number: 2, project: 'p2' };
    routes = {
      'GET /session': () => ({ body: omar }),
      ...places,
      'GET /runs?limit=100': () => ({ body: [run, other] }),
      'GET /runs?project=p1&limit=100': () => {
        asked.push('p1');
        return { body: [run] };
      },
    };
    window.history.replaceState(null, '', '/runs');
    render(<App />);
    await screen.findByRole('link', { name: /#2/ });
    const choice = (await screen.findByRole('option', { name: 'Edge firewalls' })).closest(
      'select',
    ) as HTMLSelectElement;
    expect(screen.getByLabelText('Project')).toBe(choice);
    expect(screen.getByRole('group', { name: 'Network operations' })).toBeTruthy();
    fireEvent.change(choice, { target: { value: 'p1' } });
    await waitFor(() => expect(screen.queryByRole('link', { name: /#2/ })).toBeNull());
    expect(screen.getByRole('link', { name: /#7/ })).toBeTruthy();
    expect(asked).toEqual(['p1']);
    expect(window.location.pathname + window.location.search).toBe('/runs?project=p1');

    // Opened again at that address, the list is filtered from the start.
    cleanup();
    render(<App />);
    await screen.findByRole('link', { name: /#7/ });
    expect(asked).toEqual(['p1', 'p1']);
    await waitFor(() =>
      expect((screen.getByLabelText('Project') as HTMLSelectElement).value).toBe('p1'),
    );
  });

  it('AFS-274: names each run’s workspace, and narrows to one, kept in the address', async () => {
    const asked: string[] = [];
    const labRun = { ...run, id: 'r9', number: 2, project: 'p2', operation: undefined };
    routes = {
      'GET /session': () => ({ body: omar }),
      'GET /workspaces': () => ({
        body: [
          { id: 'w1', key: 'netops', name: 'Network operations', projects: 1 },
          { id: 'w2', key: 'lab', name: 'Lab', projects: 1 },
        ],
      }),
      'GET /workspaces/netops/projects': () => ({
        body: [{ id: 'p1', workspace: 'w1', key: 'edge', name: 'Edge firewalls' }],
      }),
      'GET /workspaces/lab/projects': () => ({
        body: [{ id: 'p2', workspace: 'w2', key: 'core', name: 'Core switches' }],
      }),
      'GET /runs?limit=100': () => ({ body: [run, labRun] }),
      'GET /runs?workspace=lab&limit=100': () => {
        asked.push('lab');
        return { body: [labRun] };
      },
    };
    window.history.replaceState(null, '', '/runs?project=p1');
    routes['GET /runs?project=p1&limit=100'] = () => ({ body: [run] });
    render(<App />);
    await screen.findByRole('link', { name: /#7/ });
    // Each run names its workspace, in a column of its own beside its configuration.
    const list = document.querySelector('.list.runs') as HTMLElement;
    await waitFor(() =>
      expect(list.querySelector('li:not(.runs-head) .c-fact')?.textContent).toBe(
        'Network operations',
      ),
    );
    expect(list.querySelector('.runs-head')?.textContent).toContain('WorkspaceOperation');
    // Choosing a workspace drops a project of another one, and asks the server for its runs.
    fireEvent.change(await screen.findByRole('combobox', { name: 'Workspace' }), {
      target: { value: 'lab' },
    });
    await waitFor(() => expect(asked).toEqual(['lab']));
    expect(window.location.pathname + window.location.search).toBe('/runs?workspace=lab');
    expect(await screen.findByRole('link', { name: /#2/ })).toBeTruthy();
    // Its projects are the choices now.
    const projects = screen.getByLabelText('Project') as HTMLSelectElement;
    expect([...projects.options].map((o) => o.textContent)).toEqual([
      'all projects',
      'Core switches',
    ]);
    // A workspace from the address that the person cannot see is no choice.
    cleanup();
    window.history.replaceState(null, '', '/runs?workspace=elsewhere');
    routes['GET /runs?workspace=elsewhere&limit=100'] = () => ({
      status: 404,
      body: { error: 'not_found', message: 'There is no workspace elsewhere' },
    });
    render(<App />);
    await waitFor(() => expect(window.location.search).toBe(''));
    expect(await screen.findByRole('link', { name: /#7/ })).toBeTruthy();
  });

  it('loads older runs after the last one shown (AFS-86)', async () => {
    const page = Array.from({ length: 100 }, (_, i) => ({
      ...run,
      id: `n${i}`,
      number: 200 - i,
      state: 'succeeded',
      createdAt: new Date(Date.parse('2026-11-13T12:00:00.000Z') - i * 60_000).toISOString(),
    }));
    // Where the page ended: its last run's time, number and id, so that runs made in the same
    // moment are not skipped.
    const last = `${page[99]?.createdAt},${page[99]?.number},${page[99]?.id}`;
    routes = {
      'GET /session': () => ({ body: omar }),
      'GET /runs?limit=100': () => ({ body: page }),
      [`GET /runs?limit=100&before=${encodeURIComponent(last)}`]: () => ({
        body: [
          {
            ...run,
            id: 'old',
            number: 100,
            state: 'succeeded',
            createdAt: '2026-11-13T09:00:00.000Z',
          },
        ],
      }),
    };
    window.history.replaceState(null, '', '/runs');
    render(<App />);
    const older = await screen.findByRole('button', { name: 'Older runs' });
    older.focus();
    fireEvent.click(older);
    await screen.findByRole('link', { name: /#100/ });
    expect(screen.getByRole('link', { name: /#200/ })).toBeTruthy();
    // AFS-485: the button is gone: the focus is on the line in its place, not on the page's body.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByText('No older runs.')));
    // A short page was the last one.
    expect(screen.queryByRole('button', { name: 'Older runs' })).toBeNull();
    expect(screen.getByText('No older runs.')).toBeTruthy();
  });

  it('AFS-485: Runs in the menu shows every run again, also from a filtered list', async () => {
    const all = { ...run, id: 'r9', number: 2 };
    routes = {
      'GET /session': () => ({ body: omar }),
      ...places,
      'GET /runs?limit=100': () => ({ body: [all] }),
      'GET /runs?q=hello&state=failed&limit=100': () => ({ body: [] }),
      'GET /runs?by=omar&limit=100': () => ({ body: [] }),
    };
    window.history.replaceState(null, '', '/runs?state=failed&q=hello');
    render(<App />);
    await screen.findByText(/^No run for these choices\./);
    const words = screen.getByRole('searchbox') as HTMLInputElement;
    expect(words.value).toBe('hello');
    act(() => navigate('/runs'));
    await screen.findByRole('link', { name: /#2/ });
    expect(words.value).toBe('');
    expect((screen.getByLabelText('Failed') as HTMLInputElement).checked).toBe(false);
    // What was typed does not come back once typing would have paused.
    await new Promise((r) => setTimeout(r, 400));
    expect(window.location.search).toBe('');
    // The page's own choices still go in the address, and stay.
    fireEvent.click(screen.getByRole('checkbox', { name: 'Mine' }));
    await waitFor(() => expect(window.location.search).toBe('?mine=1'));
    expect((screen.getByRole('checkbox', { name: 'Mine' }) as HTMLInputElement).checked).toBe(true);
  });

  it('Mine asks the server for the runs of the person signed in, and stays in the address', async () => {
    const theirs = { ...run, id: 'r9', number: 2 };
    const mine = { ...run, id: 'r5', number: 5, requestedBy: { id: 'u2', login: 'omar' } };
    routes = {
      'GET /session': () => ({ body: omar }),
      ...places,
      'GET /runs?limit=100': () => ({ body: [theirs, mine] }),
      'GET /runs?by=omar&limit=100': () => ({ body: [mine] }),
      'GET /runs?state=failed&by=omar&limit=100': () => ({ body: [] }),
    };
    window.history.replaceState(null, '', '/runs');
    render(<App />);
    await screen.findByRole('link', { name: /#2/ });
    const choice = screen.getByRole('checkbox', { name: 'Mine' }) as HTMLInputElement;
    expect(choice.checked).toBe(false);
    fireEvent.click(choice);
    await waitFor(() => expect(screen.queryByRole('link', { name: /#2/ })).toBeNull());
    expect(screen.getByRole('link', { name: /#5/ })).toBeTruthy();
    expect(window.location.pathname + window.location.search).toBe('/runs?mine=1');
    // With a state beside it, both are asked for.
    fireEvent.click(screen.getByLabelText('Failed'));
    await screen.findByText(/^No run for these choices\./);
    expect(window.location.search).toBe('?state=failed&mine=1');
    // AFS-144: a way back from choices that leave nothing.
    fireEvent.click(screen.getByRole('button', { name: 'Show all runs' }));
    await screen.findByRole('link', { name: /#2/ });
    expect(window.location.search).toBe('');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Mine' }));
    await waitFor(() => expect(screen.queryByRole('link', { name: /#2/ })).toBeNull());

    // Opened again at that address, the choice is made from the start.
    cleanup();
    window.history.replaceState(null, '', '/runs?mine=1');
    render(<App />);
    await screen.findByRole('link', { name: /#5/ });
    expect(screen.queryByRole('link', { name: /#2/ })).toBeNull();
    expect((screen.getByRole('checkbox', { name: 'Mine' }) as HTMLInputElement).checked).toBe(true);
  });

  it("a project's operations narrow its runs to one", async () => {
    const other = { ...run, id: 'r9', number: 2, operation: { id: 'c2', name: 'Weekly real' } };
    const configs = [
      { id: 'c1', name: 'Nightly check' },
      { id: 'c2', name: 'Weekly real' },
    ];
    routes = {
      'GET /session': () => ({ body: omar }),
      ...places,
      'GET /runs?limit=100': () => ({ body: [run, other] }),
      'GET /runs?project=p1&limit=100': () => ({ body: [run, other] }),
      'GET /runs?project=p1&operation=c2&limit=100': () => ({ body: [other] }),
      'GET /projects/p1/operations': () => ({ body: configs }),
    };
    window.history.replaceState(null, '', '/runs');
    render(<App />);
    await screen.findByRole('link', { name: /#7/ });
    // Configurations are a project's: no project chosen, no choice of one.
    expect(screen.queryByLabelText('Operation')).toBeNull();
    await screen.findByRole('option', { name: 'Edge firewalls' });
    fireEvent.change(screen.getByLabelText('Project'), { target: { value: 'p1' } });
    const choice = (await screen.findByLabelText('Operation')) as HTMLSelectElement;
    await within(choice).findByRole('option', { name: 'Weekly real' });
    expect(within(choice).getAllByRole('option')).toHaveLength(3);
    fireEvent.change(choice, { target: { value: 'c2' } });
    await waitFor(() => expect(screen.queryByRole('link', { name: /#7/ })).toBeNull());
    expect(screen.getByRole('link', { name: /#2/ })).toBeTruthy();
    expect(window.location.search).toBe('?project=p1&operation=c2');

    // Opened again at that address, both choices are made from the start.
    cleanup();
    render(<App />);
    await screen.findByRole('link', { name: /#2/ });
    expect(screen.queryByRole('link', { name: /#7/ })).toBeNull();
    await waitFor(() =>
      expect((screen.getByLabelText('Operation') as HTMLSelectElement).value).toBe('c2'),
    );
    // Another project has other configurations: the choice goes with the project.
    fireEvent.change(screen.getByLabelText('Project'), { target: { value: '' } });
    await screen.findByRole('link', { name: /#7/ });
    expect(screen.queryByLabelText('Operation')).toBeNull();
    expect(window.location.search).toBe('');
  });

  it('AFS-408: a bookmark from before 1.4 (?config=) still narrows, and the address says operation', async () => {
    const other = { ...run, id: 'r9', number: 2, operation: { id: 'c2', name: 'Weekly real' } };
    routes = {
      'GET /session': () => ({ body: omar }),
      ...places,
      'GET /runs?project=p1&operation=c2&limit=100': () => ({ body: [other] }),
      'GET /projects/p1/operations': () => ({
        body: [
          { id: 'c1', name: 'Nightly check' },
          { id: 'c2', name: 'Weekly real' },
        ],
      }),
    };
    window.history.replaceState(null, '', '/runs?project=p1&config=c2');
    render(<App />);
    await screen.findByRole('link', { name: /#2/ });
    expect(window.location.search).toBe('?project=p1&operation=c2');
  });

  it('a configuration in the address that the project does not have is not a choice', async () => {
    routes = {
      'GET /session': () => ({ body: omar }),
      ...places,
      'GET /runs?project=p1&operation=gone&limit=100': () => ({ body: [] }),
      'GET /runs?project=p1&limit=100': () => ({ body: [run] }),
      'GET /projects/p1/operations': () => ({ body: [{ id: 'c1', name: 'Nightly check' }] }),
    };
    window.history.replaceState(null, '', '/runs?project=p1&operation=gone');
    render(<App />);
    await screen.findByRole('link', { name: /#7/ });
    expect(window.location.search).toBe('?project=p1');
  });
});

describe('a run', () => {
  it('follows the run: output as it comes, the state when it changes, the canvas once it started', async () => {
    routes = {
      'GET /session': () => ({ body: omar }),

      'GET /runs/r1': () => ({ body: run }),
    };
    // AFS-398: the workbench, as this reader left the run page (they may not edit the flow).
    window.localStorage.setItem('afs.run.view', 'workbench');
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    await screen.findByRole('heading', { name: 'Hello, Ansible #7' });
    const stream = FakeStream.last as FakeStream;
    expect(stream.url).toBe('/api/v2/runs/r1/events');
    // Someone who is not an administrator sees no Stop.
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
    const frame = (await screen.findByTitle('Run 7 on the canvas')) as HTMLIFrameElement;
    expect(Object.fromEntries(new URL(frame.src).searchParams)).toMatchObject({
      project: 'p1',
      path: 'flows/hello.flow.yaml',
      commit: run.commit,
      run: 'r1',
    });

    stream.emit('output', { text: 'PLAY [hello]\n', next: 13 });
    // Ansible's colours stay: the codes become styled text, not shown as they are.
    const esc = String.fromCharCode(27);
    stream.emit('output', { text: `${esc}[0;32mok: [fw-edge-01]${esc}[0m\n`, next: 30 });
    await waitFor(() =>
      expect(document.querySelector('pre')?.textContent).toBe('PLAY [hello]\nok: [fw-edge-01]\n'),
    );
    expect(document.querySelector('pre .ansi-fg-2')?.textContent).toBe('ok: [fw-edge-01]');
    stream.emit('run', {
      ...run,
      state: 'failed',
      endedAt: '2026-11-13T12:01:00.000Z',
      error: 'ansible-playbook ended with 2; 1 host(s) failed',
    });
    stream.emit('end', { state: 'failed' });
    const why = await screen.findByText('ansible-playbook ended with 2; 1 host(s) failed');
    // AFS-277: said in the head's line of how the run ended, not in a box of its own under it.
    expect(why.closest('.run-head [data-outcome]')).toBeTruthy();
    expect(why.getAttribute('role')).toBe('status');
    expect(why.classList.contains('bad-text')).toBe(true);
    expect(document.querySelector('.run-notes')).toBeNull();
    expect(screen.getByText('failed', { selector: '.badge' })).toBeTruthy();
    expect(stream.closed).toBe(true);
  });

  it('AFS-518: an output box drawn after its output lands on the end too', async () => {
    const tall = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get(this: HTMLElement) {
        return (this.textContent?.split(NL).length ?? 0) * 20;
      },
    });
    try {
      routes = { 'GET /session': () => ({ body: omar }), 'GET /runs/r1': () => ({ body: run }) };
      // What the person may do is read last: the output is there before the page draws its box.
      let allow = () => {};
      const read = new Promise<void>((done) => {
        allow = done;
      });
      const answer = globalThis.fetch;
      vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
        if (!url.endsWith('/projects/p1/access')) return answer(url, init);
        await read;
        const body = { admin: false, workspace: 'rw', flows: {} };
        return { ok: true, status: 200, json: async () => body } as Response;
      });
      window.history.replaceState(null, '', '/runs/r1');
      render(<App />);
      await screen.findByRole('heading', { name: 'Hello, Ansible #7' });
      const text = Array.from({ length: 20 }, (_, i) => `ok ${i}${NL}`).join('');
      act(() => (FakeStream.last as FakeStream).emit('output', { text, next: 1 }));
      expect(document.querySelector('pre.output')).toBeNull();
      allow();
      // AFS-618: a run that goes well leaves the panel folded: the person opens it.
      fireEvent.click(await screen.findByRole('tab', { name: 'Terminal' }));
      const box = async (inside: string) =>
        (await waitFor(() => {
          const found = document.querySelector(`${inside} pre.output`);
          expect(found).toBeTruthy();
          return found;
        })) as HTMLPreElement;
      const terminal = await box('#wb-panel-terminal');
      await waitFor(() => expect(terminal.scrollTop).toBe(terminal.scrollHeight));
      // The other view has a box of its own.
      fireEvent.click(screen.getByText('Report'));
      const report = await box('.run-output');
      expect(report).not.toBe(terminal);
      await waitFor(() => expect(report.scrollTop).toBe(report.scrollHeight));
    } finally {
      if (tall) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', tall);
    }
  });

  it('AFS-284: the Terminal follows the end of a growing output, in the box that scrolls', async () => {
    // jsdom lays nothing out: a box is as tall as its lines say, and shows 100 px of it.
    const tall = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    const shows = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get(this: HTMLElement) {
        return (this.textContent?.split(NL).length ?? 0) * 20;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get: () => 100,
    });
    try {
      routes = {
        'GET /session': () => ({ body: omar }),
        ...mayEdit,
        'GET /runs/r1': () => ({ body: run }),
      };
      window.history.replaceState(null, '', '/runs/r1');
      render(<App />);
      await screen.findByRole('heading', { name: 'Hello, Ansible #7' });
      // AFS-618: a run that goes well leaves the panel folded: the person opens it.
      fireEvent.click(await screen.findByRole('tab', { name: 'Terminal' }));
      const stream = FakeStream.last as FakeStream;
      const lines = (n: number, from: number) =>
        Array.from({ length: n }, (_, i) => `ok ${from + i}${NL}`).join('');
      stream.emit('output', { text: lines(20, 0), next: 1 });
      const pre = (await waitFor(() => {
        const found = document.querySelector('#wb-panel-terminal pre.output');
        expect(found).toBeTruthy();
        return found;
      })) as HTMLPreElement;
      // The panel's body does not scroll: the output does, so the sideways bar stays in sight.
      expect(pre.closest('.wb-panel-body')?.classList.contains('wb-terminal')).toBe(true);
      await waitFor(() => expect(pre.scrollTop).toBe(pre.scrollHeight));
      stream.emit('output', { text: lines(20, 20), next: 2 });
      // AFS-291: the scroll follows in an effect after the text shows: wait for both.
      await waitFor(() => {
        expect(pre.textContent).toContain('ok 39');
        expect(pre.scrollTop).toBe(pre.scrollHeight);
      });
      // Scrolled up, it stays where the reader is; back at the end, it follows again.
      pre.scrollTop = 40;
      fireEvent.scroll(pre);
      stream.emit('output', { text: lines(5, 40), next: 3 });
      await waitFor(() => expect(pre.textContent).toContain('ok 44'));
      expect(pre.scrollTop).toBe(40);
      pre.scrollTop = pre.scrollHeight - 100;
      fireEvent.scroll(pre);
      stream.emit('output', { text: lines(5, 45), next: 4 });
      // AFS-291: the scroll follows in an effect after the text shows: wait for both.
      await waitFor(() => {
        expect(pre.textContent).toContain('ok 49');
        expect(pre.scrollTop).toBe(pre.scrollHeight);
      });
    } finally {
      if (tall) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', tall);
      if (shows) Object.defineProperty(HTMLElement.prototype, 'clientHeight', shows);
    }
  });

  it('AFS-284: an ended failed run opens on Problems, says its outcome once, and its Terminal lands on the end', async () => {
    const tall = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    const shows = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get(this: HTMLElement) {
        return this.textContent ? 800 : 0;
      },
    });
    // A box out of sight has no height; in sight, 100 px.
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get(this: HTMLElement) {
        return this.closest('[hidden]') ? 0 : 100;
      },
    });
    try {
      routes = {
        'GET /session': () => ({ body: omar }),
        ...mayEdit,
        'GET /runs/r1': () => ({
          body: {
            ...run,
            targets: ['fw-01', 'sw-edge-01'],
            hosts: 2,
            failed: 1,
            state: 'failed',
            endedAt: '2026-11-13T12:03:02.000Z',
            error:
              '1 of 2 hosts failed at Push baseline (Ansible ended with code 2: one or more hosts failed)',
          },
        }),
        'GET /runs/r1/relaunch': () => ({
          body: {
            line: '1 of 2 hosts did not go well: 1 failed at Push baseline',
            sets: {
              total: 2,
              failed: [
                {
                  host: 'fw-01',
                  node: 'n1',
                  title: 'Push baseline',
                  task: 'Push baseline',
                  msg: 'Timed out',
                },
              ],
              unreachable: [],
              stopped: [],
              handled: [],
              notOk: ['fw-01'],
            },
            risks: [],
            approvals: [],
          },
        }),
        'GET /runs/r1/view': () => ({
          body: {
            id: 'r1',
            mode: 'real',
            state: 'done',
            startedAt: run.startedAt,
            summary: {
              nodes: {},
              outcome: {},
              failures: [],
              unreachable: ['fw-01'],
              hosts: ['fw-01', 'sw-edge-01'],
              stoppedEarly: false,
              problems: {
                n1: { 'fw-01': { task: 'Push baseline', status: 'unreachable', msg: 'Timed out' } },
              },
            },
          },
        }),
      };
      window.history.replaceState(null, '', '/runs/r1');
      render(<App />);
      const problems = await screen.findByRole('tab', { name: 'Problems 1' });
      await waitFor(() => expect(problems.getAttribute('aria-selected')).toBe('true'));
      expect(screen.getByRole('heading', { name: 'Why fw-01 was not reached' })).toBeTruthy();
      // One line: how the hosts went, then only what it does not say (how Ansible ended).
      await waitFor(() =>
        expect(document.querySelector('[data-outcome]')?.textContent).toBe(
          '1 of 2 hosts did not go well: 1 failed at Push baseline · Ansible ended with code 2: one or more hosts failed',
        ),
      );
      // The hosts are listed once: What ran names no targets that are the same hosts.
      const facts = screen
        .getByRole('heading', { name: 'What ran' })
        .closest('section') as HTMLElement;
      expect(within(facts).queryByText('Targets')).toBeNull();
      expect(within(facts).getByText('Image')).toBeTruthy();
      // The Terminal, shown, is at its end (the recap), not at the playbook's first line.
      (FakeStream.last as FakeStream).emit('output', {
        text: `PLAY [baseline]${NL}PLAY RECAP${NL}`,
        next: 1,
      });
      await waitFor(() =>
        expect(document.querySelector('#wb-panel-terminal pre.output')).toBeTruthy(),
      );
      const pre = document.querySelector('#wb-panel-terminal pre.output') as HTMLPreElement;
      expect(pre.scrollTop).toBe(0);
      fireEvent.click(screen.getByRole('tab', { name: 'Terminal' }));
      await waitFor(() => expect(pre.scrollTop).toBe(800));
    } finally {
      if (tall) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', tall);
      if (shows) Object.defineProperty(HTMLElement.prototype, 'clientHeight', shows);
    }
  });

  it('a run lost out of contact says so once: short above the notice, a cause of its own in full', async () => {
    const at = '2026-11-13T12:20:00.000Z';
    const show = async (lost: object, error: string) => {
      routes = {
        ...places,
        ...mayEdit,
        'GET /session': () => ({ body: dana }),
        'GET /runs/r1': () => ({ body: { ...run, state: 'lost', endedAt: at, lost, error } }),
      };
      window.history.replaceState(null, '', '/runs/r1');
      const page = render(<App />);
      const notice = await waitFor(() => {
        const found = document.querySelector('[data-lost]');
        expect(found).toBeTruthy();
        return found as HTMLElement;
      });
      const said = [document.querySelector('[data-run-error]')?.textContent, notice.textContent];
      page.unmount();
      return said;
    };
    const lost = {
      reason: 'given-up',
      at,
      by: 'Dana Whitfield',
      lastContact: '2026-11-13T12:05:00.000Z',
      worker: 'site-b-1',
    };
    const [short, notice] = await show(
      lost,
      'Dana Whitfield gave up on it: the worker site-b-1 was out of contact since 12:05 UTC, and what it did since is not known',
    );
    expect(short).toBe('Worker out of contact since 12:05 UTC');
    expect(notice).toMatch(
      /Dana Whitfield gave up on it at 12:20 UTC: site-b-1 was out of contact/,
    );
    // The engine did not answer: Ansible may still be running, and the line keeps saying so.
    const engine =
      'Dana Whitfield gave up on it: the container engine on site-b-1 did not answer since 12:05 UTC. Ansible may still be changing hosts';
    expect((await show({ ...lost, engine: true }, engine))[0]).toBe(engine);
  });

  it('AFS-284: why a run ended leaves out what the line of how its hosts went says', () => {
    const line = '2 of 4 hosts did not go well: 2 failed at Push baseline';
    expect(
      endedWhy(
        line,
        '2 of 4 hosts failed at Push baseline (Ansible ended with code 2: one or more hosts failed)',
      ),
    ).toBe('Ansible ended with code 2: one or more hosts failed');
    expect(
      endedWhy(
        line,
        '1 of 4 hosts failed at Push baseline, 1 could not be reached (sw-edge-01) (Ansible ended with code 4: a host could not be reached)',
      ),
    ).toBe('Ansible ended with code 4: a host could not be reached');
    expect(endedWhy(line, '2 of 4 hosts failed at Push baseline')).toBe('');
    expect(endedWhy(line, 'Stopped by Dana Whitfield during Push baseline')).toBe(
      'Stopped by Dana Whitfield during Push baseline',
    );
    expect(endedWhy(undefined, '2 of 4 hosts failed at Push baseline')).toBe(
      '2 of 4 hosts failed at Push baseline',
    );
  });

  it.each([
    [true, /asked to stop/],
    [false, /^The server has no word of your Stop: the run goes on/],
  ])(
    'R6T6: a Stop whose answer is lost reads the run again (heard: %s)',
    async (heard, says) => {
      let stopped = false;
      vi.stubGlobal('confirm', () => true);
      let down = false;
      routes = {
        'GET /session': () => ({ body: dana }),
        'GET /runs/r1': () => {
          if (down) throw new TypeError('Failed to fetch');
          return {
            body: {
              ...run,
              state: 'running',
              ...(stopped ? { cancelRequested: true, cancelledBy: 'dana' } : {}),
            },
          };
        },
        'POST /runs/r1/cancel': () => {
          stopped = heard;
          down = true;
          throw new TypeError('Failed to fetch');
        },
      };
      window.history.replaceState(null, '', '/runs/r1');
      render(<App />);
      fireEvent.click(await screen.findByRole('button', { name: 'Stop' }));
      expect(
        await screen.findByText(/it is not known whether the run is being stopped/),
      ).toBeTruthy();
      down = false;
      expect(await screen.findByText(says, undefined, { timeout: 6_000 })).toBeTruthy();
      expect(screen.queryByText(/it is not known whether the run/)).toBeNull();
      expect(screen.queryByText(/The server does not answer/)).toBeNull();
    },
    12_000,
  );

  it('an administrator stops a run, and runs an ended one again', async () => {
    let state = 'running';
    routes = {
      'GET /session': () => ({ body: dana }),
      'GET /runs/r1': () => ({ body: { ...run, state } }),
      'POST /runs/r1/cancel': () => ({
        status: 202,
        body: { ...run, cancelRequested: true, cancelledBy: 'dana' },
      }),
      'POST /runs/r1/relaunch/check': () => ({
        body: { plan: {}, expect: 'sha256:1', devices: ['fw-01'] },
      }),
      'POST /runs/r1/relaunch': () => ({
        status: 201,
        body: { ...run, id: 'r2', number: 8, state: 'queued', startedAt: undefined },
      }),
      'GET /runs/r2': () => ({
        body: { ...run, id: 'r2', number: 8, state: 'queued', startedAt: undefined },
      }),
    };
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    // AFS-185: Stop of a real run asks first, naming the run; no is no.
    const stopAsked: string[] = [];
    let stop = false;
    const stopConfirm = vi.spyOn(window, 'confirm').mockImplementation((text) => {
      stopAsked.push(String(text));
      return stop;
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(stopAsked).toHaveLength(1));
    expect(stopAsked[0]).toMatch(
      /^Stop real run #\d+ of Hello, Ansible\? The step in progress is cut off/,
    );
    expect(screen.queryByText(/asked to stop/)).toBeNull();
    stop = true;
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await screen.findByText(/asked to stop/);
    stopConfirm.mockRestore();
    // AFS-312: not disabled once pressed (the focus would drop): it says it is stopping.
    const stopping = screen.getByRole('button', { name: 'Stop' });
    expect(stopping.getAttribute('aria-disabled')).toBe('true');
    expect(stopping.getAttribute('title')).toMatch(/^Stopping/);

    cleanup();
    state = 'cancelled';
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    // AFS-147: a real run again is asked about first, with the inputs it reuses; no is no.
    const asked: string[] = [];
    let answer = false;
    const confirm = vi.spyOn(window, 'confirm').mockImplementation((text) => {
      asked.push(String(text));
      return answer;
    });
    // AFS-214: Run again ▾ is a menu; its first item is the run as it was.
    const menu = await screen.findByRole('button', { name: 'Run again ▾' });
    fireEvent.click(menu);
    const again = screen.getByRole('menuitem', { name: 'Run again' });
    expect(again.getAttribute('title')).toMatch(/^A real run again, at the same commit\./);
    fireEvent.click(again);
    await waitFor(() => expect(asked).toHaveLength(1));
    expect(asked[0]).toMatch(
      /^Run Hello, Ansible for real again on 1 device \(fw-01\)\? It changes the hosts it reaches\./,
    );
    expect(window.location.pathname).toBe('/runs/r1');
    answer = true;
    fireEvent.click(menu);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Run again' }));
    await waitFor(() => expect(asked).toHaveLength(2));
    confirm.mockRestore();
    await screen.findByRole('heading', { name: 'Hello, Ansible #8' });
    expect(window.location.pathname).toBe('/runs/r2');
    expect(screen.getByText('The canvas shows the run once it started.')).toBeTruthy();
  });

  // AFS-315: a Stop that ends the run at once takes its button away: the focus is not left on the
  // page's body, it goes to the status line that says how the run ended.
  it('AFS-315: a Stop that ends a check run at once puts the focus on the status line', async () => {
    const check = { ...run, mode: 'check' };
    routes = {
      'GET /session': () => ({ body: dana }),
      'GET /runs/r1': () => ({ body: check }),
      'POST /runs/r1/cancel': () => ({
        status: 202,
        body: {
          ...check,
          state: 'cancelled',
          endedAt: '2026-11-13T12:01:00.000Z',
          error: 'Stopped by Dana Whitfield',
        },
      }),
    };
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    const stop = await screen.findByRole('button', { name: 'Stop' });
    stop.focus();
    fireEvent.click(stop);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull());
    await waitFor(() =>
      expect((document.activeElement as HTMLElement).dataset.debugReason).toBeDefined(),
    );
  });

  it('Run again asks first, naming its action, when the run reached no host (AFS-191)', () => {
    const base = {
      flow: { name: 'Hello' },
      inputs: { devices: ['ghost-01'] },
      error: 'No host ran: none of the targets (ghost-01) is in the inventory',
    } as unknown as Run;
    expect(againWords({ ...base, mode: 'check' } as Run)).toMatchObject({
      confirm:
        'Run Hello again as a check run? No host ran: none of the targets (ghost-01) is in the inventory. It would likely end the same way.',
      yes: 'Run again anyway',
    });
    expect(againWords({ ...base, mode: 'real' } as Run)).toMatchObject({
      confirm: expect.stringMatching(/^Run Hello for real again\? .* It would likely end/),
      yes: 'Run for real',
    });
    expect(againWords({ ...base, mode: 'check', error: undefined } as Run).confirm).toBeUndefined();
    // AFS-251: a real run says its approvals are asked again; a run again of some hosts names them.
    expect(
      againWords({ ...base, mode: 'real', error: undefined } as Run, ['Change board']).confirm,
    ).toBe(
      'Run Hello for real again? It changes the hosts it reaches. It reuses the inputs devices = ["ghost-01"]. Approvals are asked again (Change board).',
    );
    const some = { ...base, mode: 'check', hostLimit: { count: 1, hosts: ['fw-b'] } } as Run;
    expect(againWords(some).title).toBe(
      'A check run again, at the same commit on only fw-b. It reuses the inputs devices = ["ghost-01"].',
    );
    expect(limitWords({ hostLimit: { count: 30, hosts: ['a', 'b'] } })).toBe(
      'only 30 hosts: a, b and 28 more',
    );
  });

  it('What ran names the inputs, limit, credentials, environment and skipped targets (AFS-147)', async () => {
    routes = {
      'GET /session': () => ({ body: dana }),
      'GET /runs/r1': () => ({
        body: {
          ...run,
          state: 'succeeded',
          endedAt: '2026-11-13T12:03:02.000Z',
          inputs: { target_version: '7.6.0', api_token: '***' },
          limit: 'fw-edge-*',
          inventory: 'inventory/hosts.yaml',
          eeImage: 'afs-ee/net-tools:0a1b2c3d4e5f6a7b',
          credentials: ['k1', 'k2'],
          credentialNames: ['netops-key', 'vault'],
          environment: { id: 'e1', name: 'net-tools', workspace: 'w1' },
          skippedTargets: ['nosuchhost'],
        },
      }),
      ...places,
    };
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    const facts = (await screen.findByRole('heading', { name: 'What ran' })).closest(
      'section',
    ) as HTMLElement;
    const inputs = facts.querySelector('[data-run-inputs]') as HTMLElement;
    expect(inputs.textContent).toContain('target_version7.6.0');
    expect(inputs.textContent).toContain('api_token***');
    expect(facts.textContent).toContain('fw-edge-*');
    expect(facts.textContent).toContain('netops-key, vault');
    expect(
      (await within(facts).findByRole('link', { name: 'net-tools' })).getAttribute('href'),
    ).toBe('/w/netops/environments/e1');
    expect(screen.getByRole('heading', { level: 1 }).getAttribute('title')).toBe(
      "Run 7 of the project's runs",
    );
    // Went well, and still not plainly: the target the inventory lacks is counted in the head,
    // named on hover there (AFS-277: not in a block of its own) and in What ran.
    const skipped = document.querySelector('.run-head [data-skipped-targets]') as HTMLElement;
    expect(skipped.textContent).toBe(' · 1 target not in the inventory');
    expect(skipped.title).toBe(
      'Not in the inventory inventory/hosts.yaml, so nothing ran there: nosuchhost',
    );
    expect(facts.textContent).toContain('not in the inventory: nosuchhost');
    expect(document.querySelector('.run-notes')).toBeNull();
  });

  it("AFS-163: What ran says the image came from the server's default", async () => {
    routes = {
      'GET /session': () => ({ body: dana }),
      'GET /runs/r1': () => ({
        body: {
          ...run,
          state: 'succeeded',
          endedAt: '2026-11-13T12:03:02.000Z',
          eeImage: 'afs-ee/net-team:0a1b2c3d4e5f6a7b',
          environment: { id: 'e1', name: 'team', workspace: 'w1' },
          serverDefault: true,
        },
      }),
      ...places,
    };
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    const facts = (await screen.findByRole('heading', { name: 'What ran' })).closest(
      'section',
    ) as HTMLElement;
    expect(facts.textContent).toContain("afs-ee/net-team:0a1b2c3d4e5f6a7b (the server's default)");
  });

  it('lists its hosts, those with a problem first, and says why one failed (AFS-64)', async () => {
    routes = {
      'GET /session': () => ({ body: omar }),
      ...mayEdit,
      'GET /runs/r1': () => ({
        body: { ...run, state: 'failed', endedAt: '2026-11-13T12:03:02.000Z' },
      }),
      'GET /runs/r1/view': () => ({
        body: {
          id: 'r1',
          mode: 'real',
          state: 'done',
          startedAt: run.startedAt,
          summary: {
            nodes: {},
            outcome: {},
            failures: [],
            unreachable: ['fw-edge-17'],
            hosts: ['fw-edge-01', 'fw-edge-17'],
            stoppedEarly: false,
            problems: {
              n1: {
                'fw-edge-17': {
                  task: 'Gather facts',
                  status: 'unreachable',
                  msg: 'ssh: connect to host port 22: Connection timed out',
                },
              },
            },
          },
        },
      }),
    };
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    const hosts = (await screen.findByRole('heading', { name: 'Hosts' })).closest(
      'section',
    ) as HTMLElement;
    const rows = () => [...hosts.querySelectorAll('li')].map((li) => li.textContent);
    // AFS-86: only the hosts with a problem, until all are asked for.
    expect(rows()).toEqual(['fw-edge-17not reachable']);
    expect(within(hosts).getByText('The one with a problem.')).toBeTruthy();
    fireEvent.click(within(hosts).getByRole('button', { name: 'All 2' }));
    expect(rows()).toEqual(['fw-edge-17not reachable', 'fw-edge-01went well']);
    fireEvent.click(within(hosts).getByRole('button', { name: 'Only with a problem' }));
    expect(rows()).toEqual(['fw-edge-17not reachable']);
    // AFS-265: why it failed is in the panel's Problems, counted on its tab.
    fireEvent.click(screen.getByRole('tab', { name: 'Problems 1' }));
    await screen.findByRole('heading', { name: 'Why fw-edge-17 was not reached' });
    expect(screen.getByText(/Connection timed out/)).toBeTruthy();
    expect(screen.getAllByText(/after 3 min/).length).toBeGreaterThan(0);
    expect(screen.getByText(/1 with a problem/)).toBeTruthy();

    // AFS-170: a host's row opens what it did, step by step.
    routes['GET /runs/r1/hosts/fw-edge-17'] = () => ({
      body: {
        steps: [
          {
            node: 'n1',
            step: 'Pre-checks',
            entries: [
              {
                task: 'Gather facts',
                status: 'unreachable',
                msg: 'Connection timed out (port 22)',
              },
            ],
          },
        ],
      },
    });
    const row = within(hosts).getByRole('button', { name: /fw-edge-17/ });
    expect(row.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(row);
    const did = await within(hosts).findByRole('region', { name: 'What fw-edge-17 did' });
    expect(within(did).getByRole('heading', { name: 'Pre-checks' })).toBeTruthy();
    expect(within(did).getByText('Connection timed out (port 22)')).toBeTruthy();
    expect(row.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(row);
    expect(within(hosts).queryByRole('region', { name: 'What fw-edge-17 did' })).toBeNull();
  });

  it('a run its approval rejected reads as rejected; a held run has its hosts waiting (AFS-146)', async () => {
    const view = (outcome: Record<string, string>) => ({
      body: {
        id: 'r1',
        mode: 'real',
        state: 'running',
        startedAt: run.startedAt,
        summary: {
          nodes: {},
          outcome,
          failures: [],
          unreachable: [],
          hosts: ['localhost'],
          stoppedEarly: false,
        },
      },
    });
    routes = {
      'GET /session': () => ({ body: omar }),
      'GET /runs/r1': () => ({
        body: {
          ...run,
          state: 'failed',
          decidedAgainst: 'rejected',
          error: 'Rejected at Change approval by Sam Reyes: no NOC slot',
          endedAt: '2026-11-13T12:03:02.000Z',
          // It ran up to the approval: its record counts its hosts.
          hosts: { total: 1, failed: 1 },
        },
      }),
      'GET /runs/r1/view': () =>
        view({ localhost: 'Ended at [not-approved] Not approved (outcome: failed)' }),
    };
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    const hosts = (await screen.findByRole('heading', { name: 'Hosts' })).closest(
      'section',
    ) as HTMLElement;
    expect(hosts.querySelector('li')?.textContent).toBe(
      'localhostEnded at Not approved (rejected)',
    );
    expect(screen.getByText('rejected', { selector: '.badge' })).toBeTruthy();
    expect(screen.getByText(/1 not approved/)).toBeTruthy();
    cleanup();

    // AFS-575: a host that was not reached did not get to the approval: it is not counted there.
    routes['GET /runs/r1/view'] = () => {
      const seen = view({ localhost: 'Ended at [not-approved] Not approved (outcome: failed)' });
      return {
        body: {
          ...seen.body,
          summary: { ...seen.body.summary, unreachable: ['sw-edge-01'] },
        },
      };
    };
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    expect((await screen.findByText(/not approved, /)).textContent).toMatch(
      /1 not approved, 1 with a problem/,
    );
    cleanup();

    routes['GET /runs/r1'] = () => ({ body: { ...run, state: 'waiting' } });
    routes['GET /runs/r1/view'] = () => view({});
    render(<App />);
    const held = (await screen.findByRole('heading', { name: 'Hosts' })).closest(
      'section',
    ) as HTMLElement;
    expect(held.querySelector('li')?.textContent).toBe('localhostwaiting for a decision');
  });

  it('leads through where the run belongs: workspace, project, configuration (AFS-86)', async () => {
    routes = {
      'GET /session': () => ({ body: omar }),
      ...mayEdit,
      'GET /runs/r1': () => ({ body: run }),
      ...places,
      'GET /projects/p1/flows': () => ({
        body: { flows: [{ file: 'flows/hello.flow.yaml', name: 'Hello, Ansible', ok: true }] },
      }),
      'GET /projects/p1/operations': () => ({ body: [{ id: 'c1', name: 'Nightly check' }] }),
    };
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    const crumbs = await screen.findByRole('navigation', { name: 'Breadcrumb' });
    await within(crumbs).findByRole('link', { name: 'Nightly check' });
    // AFS-144: the workspace by its name, once it is read.
    await within(crumbs).findByRole('link', { name: 'Network operations' });
    expect(
      within(crumbs)
        .getAllByRole('link')
        .map((a) => [a.textContent, a.getAttribute('href')]),
    ).toEqual([
      ['Workspaces', '/workspaces'],
      ['Network operations', '/w/netops'],
      // AFS-146: the project by its name too.
      ['Edge firewalls', '/w/netops/edge'],
      ['Nightly check', '/w/netops/edge/launch/c1'],
    ]);
    // AFS-277: the run itself is the title under them, not a crumb as well.
    expect(crumbs.textContent).toMatch(/ \/ Nightly check$/);
    // Help is a button among the head's, about a run's page.
    const help = screen.getByRole('link', { name: "Help: a run's page" });
    expect(help.getAttribute('href')).toBe('/help/guide/runs.md');
    expect(help.closest('.run-head .actions')).toBeTruthy();
    // What ran: the flow and the configuration are links too.
    const facts = screen.getByRole('heading', { name: 'What ran' }).closest('section');
    const ran = within(facts as HTMLElement);
    expect(ran.getByRole('link', { name: 'Hello, Ansible' }).getAttribute('href')).toBe(
      '/w/netops/edge/flow/flows/hello.flow.yaml',
    );
    expect(ran.getByRole('link', { name: 'Nightly check' }).getAttribute('href')).toBe(
      '/w/netops/edge/launch/c1',
    );
    // AFS-265: All runs and the output as text are in the header's More menu.
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    expect(screen.getByRole('menuitem', { name: 'All runs' }).getAttribute('href')).toBe('/runs');
    expect(screen.getByRole('menuitem', { name: 'The output as text' }).getAttribute('href')).toBe(
      '/api/v2/runs/r1/output',
    );
    // AFS-618: a queued run with nothing to read has its panel folded; the person opens it.
    expect(screen.queryByRole('heading', { name: 'Terminal output' })).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Terminal' }));
    const terminal = screen.getByRole('heading', { name: 'Terminal output' }).closest('section');
    // The Terminal is a tab of the panel under the canvas; another tab is open.
    fireEvent.click(screen.getByRole('tab', { name: /^Problems|^Terminal/ }));
    // Show Terminal on this page's canvas asks the page to go to its output, without loading it
    // again: the panel's Terminal opens and takes the focus.
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'afs-show-output', run: 'r1' },
        origin: window.location.origin,
      }),
    );
    await waitFor(() => expect(terminal?.className).toMatch(/run-output-shown/));
    await waitFor(() => expect(document.activeElement).toBe(terminal));
  });

  it("AFS-296: the menu's workspace switcher shows the run's workspace, not the first", async () => {
    routes = {
      'GET /session': () => ({ body: omar }),
      'GET /runs/r1': () => ({ body: run }),
      ...places,
      // The run's workspace is the second: the switcher showed the first before.
      'GET /workspaces': () => ({
        body: [
          { id: 'w0', key: 'lab', name: 'Lab', projects: 0 },
          { id: 'w1', key: 'netops', name: 'Network operations', projects: 1 },
        ],
      }),
      'GET /workspaces/lab/projects': () => ({ body: [] }),
      'GET /projects/p1/operations': () => ({ body: [] }),
    };
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    const crumbs = await screen.findByRole('navigation', { name: 'Breadcrumb' });
    await within(crumbs).findByRole('link', { name: 'Network operations' });
    await screen.findByRole('button', { name: 'Workspace: Network operations, change' });
    expect(
      within(screen.getByRole('navigation', { name: 'Build' }))
        .getByRole('link', { name: 'Projects' })
        .getAttribute('href'),
    ).toBe('/w/netops');
    // Kept as the one last on, as a workspace's own page keeps it.
    expect(window.localStorage.getItem('afs.workspace')).toBe('netops');
  });

  it('leaves out what it cannot place: a configuration that is gone, a project out of sight', async () => {
    routes = {
      'GET /session': () => ({ body: omar }),
      'GET /runs/r1': () => ({ body: run }),
      ...places,
      'GET /projects/p1/operations': () => ({ body: [] }),
    };
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    const crumbs = await screen.findByRole('navigation', { name: 'Breadcrumb' });
    await within(crumbs).findByRole('link', { name: 'Edge firewalls' });
    expect(within(crumbs).queryByRole('link', { name: 'Nightly check' })).toBeNull();
    expect(screen.getByText(/from “Nightly check”/)).toBeTruthy();
    // The flow is not in the project now: its name stays, without a link.
    expect(screen.queryByRole('link', { name: 'Hello, Ansible' })).toBeNull();

    cleanup();
    routes = { 'GET /session': () => ({ body: omar }), 'GET /runs/r1': () => ({ body: run }) };
    render(<App />);
    const plain = await screen.findByRole('navigation', { name: 'Breadcrumb' });
    expect(
      within(plain)
        .getAllByRole('link')
        .map((a) => a.getAttribute('href')),
    ).toEqual(['/runs']);
  });

  it('says so when there is no such run', async () => {
    routes = { 'GET /session': () => ({ body: omar }) };
    window.history.replaceState(null, '', '/runs/nothing');
    render(<App />);
    // AFS-152: the not-found page of every item, with a way back.
    await screen.findByRole('heading', { name: 'Not found' });
    expect(document.querySelector('main')?.textContent).toContain(
      'The run nothing is not here, or is not shared with you.',
    );
    expect(screen.getByRole('link', { name: 'Back to Runs' })).toBeTruthy();
  });
});

// AFS-177: a step-by-step run's page: paused where, with Step, Continue, Pause, Stop outside the
// canvas, for who may stop it; a reader sees where it waits and no buttons.
// AFS-398: people who run and read flows, and may not edit them, get a run as a report: where it
// stands, its problems, how each host went and the output, on one page with no panels to open.
describe('AFS-398: a run as a report', () => {
  const OUTPUT = [
    'PLAY [Push baseline] ***',
    '',
    'TASK [Push baseline] ***',
    'ok: [sw-edge-01]',
    'fatal: [fw-01]: FAILED! => {"msg": "Timed out"}',
    '',
    'TASK [Verify] ***',
    'ok: [sw-edge-01]',
    '',
    'PLAY RECAP ***',
    'fw-01 : ok=0 changed=0 unreachable=0 failed=1',
    'sw-edge-01 : ok=2 changed=0 unreachable=0 failed=0',
  ].join(NL);
  const failedRun = (access: 'ro' | 'operator' | 'rw') => ({
    'GET /session': () => ({ body: omar }),
    'GET /projects/p1/access': () => ({ body: { admin: false, workspace: access, flows: {} } }),
    'GET /runs/r1': () => ({
      body: {
        ...run,
        targets: ['fw-01', 'sw-edge-01'],
        hosts: 2,
        failed: 1,
        state: 'failed',
        endedAt: '2026-11-13T12:03:02.000Z',
        error: '1 of 2 hosts failed at Push baseline (Ansible ended with code 2)',
      },
    }),
    'GET /runs/r1/relaunch': () => ({
      body: {
        line: '1 of 2 hosts did not go well: 1 failed at Push baseline',
        sets: {
          total: 2,
          failed: [
            {
              host: 'fw-01',
              node: 'n1',
              title: 'Push baseline',
              task: 'Push baseline',
              msg: 'Timed out',
            },
          ],
          unreachable: [],
          stopped: [],
          handled: [],
          notOk: ['fw-01'],
        },
        risks: [],
        approvals: [],
        may: { again: access !== 'ro', change: false, debug: false },
      },
    }),
    'GET /runs/r1/view': () => ({
      body: {
        id: 'r1',
        mode: 'real',
        state: 'done',
        startedAt: run.startedAt,
        summary: {
          nodes: {},
          outcome: {},
          failures: [{ host: 'fw-01', task: 'Push baseline', msg: 'Timed out' }],
          unreachable: [],
          hosts: ['fw-01', 'sw-edge-01'],
          stoppedEarly: false,
          problems: {
            n1: { 'fw-01': { task: 'Push baseline', status: 'failed', msg: 'Timed out' } },
          },
        },
      },
    }),
  });
  const open = async () => {
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    await screen.findByRole('heading', { name: 'Hello, Ansible #7' });
  };

  it('a reader reads a failed run without a panel: problems, hosts, what ran, the output', async () => {
    routes = failedRun('ro');
    await open();
    await screen.findByRole('heading', { name: 'Problems' });
    expect(screen.getByRole('heading', { name: 'Why fw-01 failed' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'What ran' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Output' })).toBeTruthy();
    // No canvas, no panel tabs, nothing to run again for someone who only reads.
    expect(screen.queryByTitle('Run 7 on the canvas')).toBeNull();
    expect(screen.queryAllByRole('tab')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Run failed hosts again' })).toBeNull();
    // The output of one host: its results under their tasks, and its line of the recap.
    (FakeStream.last as FakeStream).emit('output', { text: OUTPUT });
    const host = await waitFor(() => {
      const el = document.querySelector<HTMLSelectElement>('[data-output-host]');
      if (!el) throw new Error('no host choice yet');
      return el;
    });
    const shown = () => document.querySelector('#output pre')?.textContent ?? '';
    expect(shown()).toContain('ok: [sw-edge-01]');
    fireEvent.change(host, { target: { value: 'fw-01' } });
    expect(shown()).toContain('fatal: [fw-01]');
    expect(shown()).toContain('TASK [Push baseline]');
    expect(shown()).not.toContain('sw-edge-01');
    expect(shown()).not.toContain('TASK [Verify]');
    expect(shown()).toContain('fw-01 : ok=0');
  });

  it('Show in the output clears another host picked there, so the error is in sight (AFS-459)', async () => {
    routes = failedRun('ro');
    await open();
    (FakeStream.last as FakeStream).emit('output', { text: OUTPUT });
    const host = await waitFor(() => {
      const el = document.querySelector<HTMLSelectElement>('[data-output-host]');
      if (!el) throw new Error('no host choice yet');
      return el;
    });
    fireEvent.change(host, { target: { value: 'sw-edge-01' } });
    const shown = () => document.querySelector('#output pre')?.textContent ?? '';
    expect(shown()).not.toContain('fatal: [fw-01]');
    fireEvent.click(screen.getByRole('button', { name: 'Show fw-01 in the output' }));
    await waitFor(() => expect(shown()).toContain('fatal: [fw-01]'));
    expect(host.value).toBe('');
  });

  it('a link to #output brings the output back into sight while the page settles (AFS-460)', async () => {
    const scrolled: unknown[] = [];
    const was = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element, o?: unknown) {
      scrolled.push([this.id, o]);
    };
    routes = failedRun('ro');
    window.history.replaceState(null, '', '/runs/r1#output');
    render(<App />);
    await screen.findByRole('heading', { name: 'Hello, Ansible #7' });
    const output = await waitFor(() => {
      const el = document.getElementById('output');
      if (!el) throw new Error('no output yet');
      return el;
    });
    // Something drawn later moved the output down the page and took its focus; the body did not
    // change size (a wide window).
    output.getBoundingClientRect = () => ({ top: 1242 }) as DOMRect;
    (document.activeElement as HTMLElement | null)?.blur();
    scrolled.length = 0;
    await waitFor(() => expect(scrolled).toContainEqual(['output', { block: 'start' }]));
    expect(document.activeElement?.id).toBe('output');
    // Once the person moves, the page is theirs.
    window.dispatchEvent(new Event('wheel'));
    (document.activeElement as HTMLElement | null)?.blur();
    scrolled.length = 0;
    await new Promise((r) => setTimeout(r, 400));
    expect(scrolled).toEqual([]);
    expect(document.activeElement?.id).not.toBe('output');
    Element.prototype.scrollIntoView = was;
  });

  it('AFS-411: one block per End reached, the devices as a table filtered by outcome, exported as CSV', async () => {
    const hosts = [
      {
        name: 'sw-edge-01',
        outcome: 'changed',
        ok: true,
        end: { key: 'done', title: 'Done', label: 'upgraded', failed: false },
      },
      {
        name: 'sw-edge-02',
        outcome: 'changed',
        ok: true,
        end: { key: 'done', title: 'Done', label: 'upgraded', failed: false },
      },
      {
        name: 'sw-edge-03',
        outcome: 'changed',
        ok: true,
        end: { key: 'done', title: 'Done', label: 'upgraded', failed: false },
      },
      {
        name: 'fw-01',
        outcome: 'failed',
        ok: false,
        step: { key: 'push', title: 'Push baseline' },
        rolledBack: true,
        recovery: 'verified',
        error: 'Timed out',
        end: { key: 'back', title: 'Put back', label: 'rolled back', failed: true },
      },
    ];
    routes = {
      ...failedRun('ro'),
      'GET /runs/r1/hosts': () => ({
        body: {
          hosts,
          total: 4,
          page: 1,
          counts: [
            { key: 'end:done', label: 'upgraded', count: 3 },
            { key: 'rolled back', label: 'rolled back', count: 1 },
          ],
          ends: [{ id: 'e1', key: 'done', title: 'Done', label: 'upgraded', count: 3 }],
          outputs: { 'sw-edge-01': { version: '17.9.4' }, 'fw-01': { version: '17.6.1' } },
        },
      }),
    };
    await open();
    const table = (await screen.findByRole('heading', { name: 'Devices' })).closest(
      'section',
    ) as HTMLElement;
    const rows = () =>
      [...table.querySelectorAll('tbody tr')].map((r) => r.getAttribute('data-device'));
    // Four devices, four rows: the rolled-back one too, with its recovery and first error.
    expect(rows()).toEqual(['sw-edge-01', 'sw-edge-02', 'sw-edge-03', 'fw-01']);
    expect(within(table).getByRole('columnheader', { name: 'version' })).toBeTruthy();
    const fw = table.querySelector('[data-device="fw-01"]') as HTMLElement;
    expect(fw.textContent).toContain('rollback ran · recovery verified');
    expect(fw.textContent).toContain('Timed out');
    expect(fw.textContent).toContain('17.6.1');
    expect(table.querySelector('[data-run-counts]')?.textContent).toBe(
      '4 devices: 3 upgraded · 1 rolled back',
    );
    fireEvent.change(within(table).getByRole('combobox'), { target: { value: 'rolled back' } });
    expect(rows()).toEqual(['fw-01']);
    expect(within(table).getByRole('link', { name: 'Export CSV' }).getAttribute('href')).toBe(
      '/api/v2/runs/r1/hosts.csv',
    );
    // One block per End the devices reached, with how many.
    const ends = screen
      .getByRole('heading', { name: 'Where the devices ended' })
      .closest('section') as HTMLElement;
    expect(within(ends).getByRole('heading', { name: /^Done · 3 devices upgraded$/ })).toBeTruthy();
  });

  it('AFS-411: a run waiting at a gate says its number, who, since and until when; the decision is linked for who may make it', async () => {
    routes = {
      ...failedRun('ro'),
      'GET /runs/r1': () => ({ body: { ...run, state: 'waiting', number: 7 } }),
      'GET /runs/r1/status': () => ({
        body: {
          state: 'waiting',
          waiting: {
            step: 'Change approval',
            by: ['Dana Whitfield'],
            since: '2026-11-13T12:01:00.000Z',
            deadline: '2026-11-13T13:01:00.000Z',
            timeout: 'Notify the board',
            gate: 'g-node',
          },
        },
      }),
      'GET /runs/r1/approvals': () => ({
        body: [
          {
            id: 'g1',
            run: 'r1',
            node: { id: 'g-node', key: 'approve', title: 'Change approval' },
            status: 'waiting',
            approvers: [],
            notify: [],
            createdAt: '2026-11-13T12:01:00.000Z',
            mayDecide: true,
          },
        ],
      }),
    };
    await open();
    const words = await waitFor(() => {
      const el = document.querySelector('[data-status-block]');
      if (!el?.querySelector('[data-status-words]')) throw new Error('no status yet');
      return el.textContent ?? '';
    });
    expect(words).toMatch(
      /^Run #7 · Waiting for approval at Change approval by Dana Whitfield since .+ · if nobody decides by .+ the run goes on its timed out path \(Notify the board\)/,
    );
    expect(words).not.toMatch(/changed nothing|simulat/i);
    expect(
      (await screen.findByRole('link', { name: 'Decide Change approval' })).getAttribute('href'),
    ).toBe('#run-approvals');
  });

  it('Diagram shows the workbench and is remembered; Report comes back', async () => {
    routes = failedRun('ro');
    await open();
    fireEvent.click(await screen.findByRole('button', { name: 'Diagram' }));
    await screen.findByTitle('Run 7 on the canvas');
    expect(window.localStorage.getItem('afs.run.view')).toBe('workbench');
    cleanup();
    await open();
    await screen.findByTitle('Run 7 on the canvas');
    fireEvent.click(screen.getByRole('button', { name: 'Report' }));
    await screen.findByRole('heading', { name: 'Output' });
    expect(screen.queryByTitle('Run 7 on the canvas')).toBeNull();
  });

  it('AFS-485: the tab names the run in the report too', async () => {
    routes = failedRun('ro');
    await open();
    await screen.findByRole('button', { name: 'Diagram' });
    await waitFor(() => expect(document.title).toMatch(/ #7 · Ansible Flow Server$/));
  });

  it('an operator runs the failed hosts again from a button of its own', async () => {
    let asked: unknown;
    routes = {
      ...failedRun('operator'),
      'POST /runs/r1/relaunch/check': () => ({
        body: { plan: {}, expect: 'sha256:1', devices: ['fw-01'] },
      }),
      'POST /runs/r1/relaunch': () => ({ body: { ...run, id: 'r2', number: 8 } }),
    };
    const sent = vi.fn();
    const plain = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      if (init.method === 'POST' && url.endsWith('/runs/r1/relaunch')) {
        asked = JSON.parse(String(init.body));
        sent();
      }
      return plain(url, init);
    });
    // A real run asks first, naming the host.
    const questions: string[] = [];
    vi.spyOn(window, 'confirm').mockImplementation((text) => {
      questions.push(String(text));
      return true;
    });
    await open();
    fireEvent.click(await screen.findByRole('button', { name: 'Run failed hosts again' }));
    await waitFor(() => expect(sent).toHaveBeenCalled());
    expect(asked).toEqual({ hosts: 'not-ok', expect: 'sha256:1' });
    expect(questions[0]).toContain('fw-01');
  });

  it('a link to #output of a failed run opens the workbench panel on the Terminal, not Problems (AFS-460, rc.4)', async () => {
    const was = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = () => {};
    try {
      routes = failedRun('rw');
      window.history.replaceState(null, '', '/runs/r1#output');
      render(<App />);
      await screen.findByTitle('Run 7 on the canvas');
      // The problems are known by now: they did not take the panel from the Terminal.
      await screen.findAllByText(/fw-01/);
      await new Promise((r) => setTimeout(r, 300));
      expect(screen.getByRole('tab', { name: 'Terminal' }).getAttribute('aria-selected')).toBe(
        'true',
      );
      expect(screen.getByRole('tab', { name: /Problems/ }).getAttribute('aria-selected')).toBe(
        'false',
      );
    } finally {
      Element.prototype.scrollIntoView = was;
    }
  });

  it('who may edit the flow gets the workbench, with Report one press away; a debug run has no choice', async () => {
    routes = failedRun('rw');
    await open();
    await screen.findByTitle('Run 7 on the canvas');
    expect(screen.getByRole('button', { name: 'Report' })).toBeTruthy();
    cleanup();
    const debug = failedRun('ro');
    routes = {
      ...debug,
      'GET /runs/r1': () => ({
        body: { ...(debug['GET /runs/r1']().body as object), step: { debug: true } },
      }),
    };
    await open();
    await screen.findByTitle('Run 7 on the canvas');
    expect(screen.queryByRole('button', { name: 'Report' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Diagram' })).toBeNull();
  });
});

describe('a step-by-step run', () => {
  const stepping = {
    ...run,
    step: { every: true, points: [], timeoutS: 3600 },
    pausedBefore: 'Read a few facts',
  };
  const paused = {
    every: true,
    points: [],
    pauses: 2,
    paused: {
      id: 't-2',
      node: '01M6GPM99KC9TX091MCH61REQV',
      play: '[facts] Read a few facts',
      hosts: ['fw-edge-01', 'fw-edge-02'],
      since: Date.now() / 1000,
      timeout: 3600,
    },
  };
  const barOf = async (text: RegExp) =>
    (await screen.findByText(text)).closest('[data-step-bar], [data-workbench]') as HTMLElement;

  it('says where it is paused and sends Step, Continue and Stop; Pause while it goes', async () => {
    const sent: unknown[] = [];
    routes = {
      'GET /session': () => ({ body: dana }),
      'GET /runs/r1': () => ({ body: stepping }),
      'GET /runs/r1/view': () => ({ body: { state: 'running', step: paused } }),
      'POST /runs/r1/step': () => ({ status: 202, body: { ...stepping, pausedBefore: undefined } }),
    };
    const answer = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      if (url.endsWith('/step')) sent.push(JSON.parse(String(init.body)));
      return answer(url, init);
    });
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    await screen.findByText('step by step');
    const stream = FakeStream.last as FakeStream;
    stream.emit('view', { state: 'running', step: paused });
    const bar = await barOf(
      /^Paused before Read a few facts · 2 hosts · stops by itself in (59|60) min$/,
    );
    fireEvent.click(within(bar).getByRole('button', { name: 'Step' }));
    await waitFor(() => expect(sent).toEqual([{ command: 'step', pause: 't-2' }]));
    // The run goes on: the bar offers Pause and Stop.
    stream.emit('view', { state: 'running', step: { ...paused, paused: undefined } });
    const going = await within(bar).findByRole('button', { name: 'Pause' });
    expect(within(bar).queryByRole('button', { name: 'Continue' })).toBeNull();
    fireEvent.click(going);
    await waitFor(() => expect(sent).toHaveLength(2));
    stream.emit('run', stepping);
    stream.emit('view', { state: 'running', step: paused });
    fireEvent.click(await within(bar).findByRole('button', { name: 'Continue' }));
    // One at a time: the buttons wait for the answer.
    await waitFor(() => expect(sent).toHaveLength(3));
    await waitFor(() =>
      expect(
        (within(bar).getByRole('button', { name: 'Stop' }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
    fireEvent.click(within(bar).getByRole('button', { name: 'Stop' }));
    await waitFor(() =>
      expect(sent).toEqual([
        { command: 'step', pause: 't-2' },
        { command: 'pause' },
        { command: 'continue', pause: 't-2' },
        { command: 'stop' },
      ]),
    );
  });

  it('a refusal is said; a reader sees where it waits, with no buttons', async () => {
    routes = {
      'GET /session': () => ({ body: dana }),
      'GET /runs/r1': () => ({ body: stepping }),
      'GET /runs/r1/view': () => ({ body: { state: 'running', step: paused } }),
      'POST /runs/r1/step': () => ({
        status: 409,
        body: {
          error: 'conflict',
          message: 'The run is not paused: Pause pauses it before its next step',
        },
      }),
    };
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    await screen.findByText('step by step');
    (FakeStream.last as FakeStream).emit('view', { state: 'running', step: paused });
    const bar = await barOf(/^Paused before Read a few facts/);
    fireEvent.click(within(bar).getByRole('button', { name: 'Step' }));
    await screen.findByText('The run is not paused: Pause pauses it before its next step');

    cleanup();
    routes = {
      ...routes,
      'GET /session': () => ({ body: omar }),
      'GET /projects/p1/access': () => ({ body: { admin: false, workspace: 'ro', flows: {} } }),
    };
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    const read = await barOf(/^Paused before Read a few facts/);
    expect(within(read).queryAllByRole('button')).toHaveLength(0);
  });
});

// AFS-205: the bar after Step ("Running X…" with Pause), its keys, the focus kept, one Stop that
// asks when the run is someone else's, a reader told who may go on, and "paused" as the state.
describe('AFS-205: the step bar', () => {
  const stepping = {
    ...run,
    step: { every: true, points: [], timeoutS: 3600 },
    pausedBefore: 'Read a few facts',
  };
  const paused = {
    every: true,
    points: [],
    pauses: 1,
    paused: {
      id: 't-1',
      node: '01M6GPM99KC9TX091MCH61REQV',
      play: '[facts] Read a few facts',
      hosts: ['fw-edge-01', 'fw-edge-02'],
      // An hour ahead, so a slow test file still reads the full timeout (never more than it).
      since: Date.now() / 1000 + 3600,
      timeout: 60,
    },
  };
  const barOf = async (text: RegExp) =>
    (await screen.findByText(text)).closest('[data-step-bar], [data-workbench]') as HTMLElement;

  it('says the step that runs after Step, keeps the focus, and takes F10 and F8', async () => {
    const sent: unknown[] = [];
    routes = {
      'GET /session': () => ({ body: dana }),
      'GET /runs/r1': () => ({ body: stepping }),
      'GET /runs/r1/view': () => ({ body: { state: 'running', step: paused } }),
      'POST /runs/r1/step': () => ({ status: 202, body: { ...stepping, pausedBefore: undefined } }),
    };
    const answer = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      if (url.endsWith('/step')) sent.push(JSON.parse(String(init.body)));
      return answer(url, init);
    });
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    await screen.findByText('step by step');
    const stream = FakeStream.last as FakeStream;
    stream.emit('view', { state: 'running', step: paused });
    // Never more than the timeout, though the run's clock is ahead; the hosts that wait.
    const bar = await barOf(/^Paused before Read a few facts · 2 hosts · stops by itself in 60 s$/);
    expect(screen.getByTitle('Waiting there: fw-edge-01, fw-edge-02')).toBeTruthy();
    expect(bar.textContent).toContain('No pause point: Continue runs to the end.');
    // AFS-619: the debugger's toolbar, over the canvas, its keys in its names.
    const keys = within(screen.getByRole('toolbar', { name: 'Step by step' }))
      .getAllByRole('button')
      .map((b) => [b.getAttribute('aria-label'), b.getAttribute('aria-keyshortcuts')]);
    expect(keys).toEqual([
      ['Continue', 'F8'],
      ['Step', 'F10'],
      ['Stop', 'Shift+F5'],
    ]);
    // The header has no Stop of its own: the bar's is the one.
    expect(screen.getAllByRole('button', { name: 'Stop' })).toHaveLength(1);
    expect(document.querySelector('.run-head .badge')?.textContent).toBe('paused');
    const go = within(bar).getByRole('button', { name: 'Continue' });
    go.focus();
    fireEvent.click(go);
    await waitFor(() => expect(sent).toEqual([{ command: 'continue', pause: 't-1' }]));
    stream.emit('run', { ...stepping, pausedBefore: undefined });
    stream.emit('view', {
      state: 'running',
      step: {
        ...paused,
        paused: undefined,
        running: { node: 'n', play: '[facts] Read a few facts' },
      },
    });
    await barOf(/^Running Read a few facts…$/);
    // The same button, now Pause: the focus stayed on it.
    const pause = within(bar).getByRole('button', { name: 'Pause' });
    expect(pause).toBe(go);
    expect(document.activeElement).toBe(pause);
    expect(within(bar).getByRole('button', { name: 'Step' }).getAttribute('aria-disabled')).toBe(
      'true',
    );
    fireEvent.keyDown(document.body, { key: 'F10' });
    fireEvent.keyDown(document.body, { key: 'F8' });
    await waitFor(() =>
      expect(sent).toEqual([{ command: 'continue', pause: 't-1' }, { command: 'pause' }]),
    );
    stream.emit('view', { state: 'running', step: paused });
    await barOf(/^Paused before Read a few facts/);
    fireEvent.keyDown(document.body, { key: 'F10' });
    await waitFor(() => expect(sent).toHaveLength(3));
    expect(sent[2]).toEqual({ command: 'step', pause: 't-1' });
    // AFS-619: F5 is the browser's here, as it was; Shift+F5 is Stop, as in a debug run.
    expect(fireEvent.keyDown(document.body, { key: 'F5' })).toBe(true);
    expect(fireEvent.keyDown(document.body, { key: 'F5', shiftKey: true })).toBe(false);
    await waitFor(() => expect(sent).toHaveLength(4));
    expect(sent[3]).toEqual({ command: 'stop' });
  });

  it('AFS-518: a key pressed as the bar changes means what the bar says', async () => {
    const sent: unknown[] = [];
    routes = {
      'GET /session': () => ({ body: dana }),
      'GET /runs/r1': () => ({ body: stepping }),
      'GET /runs/r1/view': () => ({ body: { state: 'running', step: paused } }),
      'POST /runs/r1/step': () => ({ status: 202, body: { ...stepping, pausedBefore: undefined } }),
    };
    const answer = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      if (url.endsWith('/step')) sent.push(JSON.parse(String(init.body)));
      return answer(url, init);
    });
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    await screen.findByText('step by step');
    const stream = FakeStream.last as FakeStream;
    stream.emit('view', { state: 'running', step: paused });
    const bar = await barOf(/^Paused before Read a few facts/);
    // At the very moment the bar says Running: Step has nothing to do, and F8 is Pause.
    const pressed = new Promise<void>((done) => {
      const watch = new MutationObserver(() => {
        if (!/Running Read a few facts/.test(bar.textContent ?? '')) return;
        watch.disconnect();
        for (const key of ['F10', 'F8'])
          document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
        done();
      });
      watch.observe(bar, { childList: true, characterData: true, subtree: true });
    });
    stream.emit('view', {
      state: 'running',
      step: {
        ...paused,
        paused: undefined,
        running: { node: 'n', play: '[facts] Read a few facts' },
      },
    });
    await pressed;
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent).toEqual([{ command: 'pause' }]);
  });

  it("Stop of someone else's run asks, naming whose; a reader is told who may go on", async () => {
    const sent: unknown[] = [];
    routes = {
      'GET /session': () => ({ body: omar }),
      'GET /projects/p1/access': () => ({
        body: { admin: false, workspace: 'operator', flows: {} },
      }),
      'GET /runs/r1': () => ({
        body: { ...stepping, requestedBy: { login: 'dana', name: 'Dana Whitfield' } },
      }),
      'GET /runs/r1/view': () => ({ body: { state: 'running', step: paused } }),
      'POST /runs/r1/step': () => ({ status: 202, body: stepping }),
    };
    const answer = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      if (url.endsWith('/step')) sent.push(JSON.parse(String(init.body)));
      return answer(url, init);
    });
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    const bar = await barOf(/^Paused before Read a few facts/);
    const asked: string[] = [];
    vi.stubGlobal('confirm', (question: string) => {
      asked.push(question);
      return false;
    });
    fireEvent.click(await within(bar).findByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(asked).toHaveLength(1));
    expect(asked[0]).toContain("Stop Dana Whitfield's run #7?");
    expect(sent).toEqual([]);

    cleanup();
    routes = {
      ...routes,
      'GET /projects/p1/access': () => ({ body: { admin: false, workspace: 'ro', flows: {} } }),
    };
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    const read = await barOf(/^Paused before Read a few facts/);
    expect(read.textContent).toContain(
      'Waiting for Dana Whitfield or an operator of this flow to go on.',
    );
  });
});

// AFS-185: what Stop asks of a real run, and when a stopped run says it stopped.
describe('stop words', () => {
  it('names the run and what stopping it does where it is', () => {
    expect(stopQuestion({ number: 4, flowName: 'Firewalls', state: 'waiting' })).toBe(
      'Stop real run #4 of Firewalls? It waits for approval: nobody decides it after this, and its hosts go no further.',
    );
    expect(stopQuestion({ number: 4, state: 'running', step: 'Push baseline' })).toBe(
      'Stop real run #4? Push baseline is cut off, and its hosts go no further.',
    );
  });

  it('a stopped run says when, after who stopped it', () => {
    const at = '2026-11-21T08:47:56Z';
    const when = formatTime(at, 'en-GB');
    expect(stoppedWhen('Stopped by Dana Whitfield during Push baseline', at, 'en-GB')).toBe(
      `Stopped by Dana Whitfield at ${when} during Push baseline`,
    );
    expect(stoppedWhen('Stopped by Dana Whitfield', at, 'en-GB')).toBe(
      `Stopped by Dana Whitfield at ${when}`,
    );
    expect(stoppedWhen('Stopped on request', at, 'en-GB')).toBe(`Stopped on request at ${when}`);
    expect(stoppedWhen('Failed', at)).toBe('Failed');
  });

  it("a step's title at any level of the flow", () => {
    const doc = {
      nodes: [
        {
          id: 'a',
          title: 'Pre-checks',
          subflow: { nodes: [{ id: 'b', title: 'Check the path' }] },
        },
      ],
    };
    expect(stepTitle(doc, 'b')).toBe('Check the path');
    expect(stepTitle(doc, 'c')).toBeUndefined();
  });
});

describe('failure reasons in words (AFS-193)', () => {
  it("explains Ansible's Unknown error and passes other reasons through without step keys", () => {
    expect(failureWords('Task failed: Action failed: Unknown error.')).toMatch(/failed_when/);
    expect(failureWords('Its failed_when condition was true: rc != 0')).toBe(
      'Its failed_when condition was true: rc != 0',
    );
    expect(failureWords('Stopped at [precheck] Pre-checks: failed_hosts is not wired')).toBe(
      'Stopped at Pre-checks: its failed hosts have no next step in the flow',
    );
  });
});

// AFS-304: Problems at a debug run's failure pause, before the run's summary has the failure.
describe('Problems at a failure pause', () => {
  it('the hosts that failed the step say why', () => {
    const view = {
      state: 'running',
      summary: { hosts: ['fw-01', 'sw-edge-01'], failures: [] },
      step: {
        paused: {
          id: 'p1',
          node: 'n1',
          play: '[motd] Apply motd role',
          hosts: ['sw-edge-01'],
          since: 3,
          timeout: 3600,
          kind: 'failure',
          failed: [
            { host: 'fw-01', task: '[motd] Apply role', msg: "The role 'motd' was not found" },
          ],
        },
      },
    } as unknown as Parameters<typeof hostLines>[0];
    const whys = hostLines(view, 'running').filter((l) => l.why);
    expect(whys).toEqual([
      expect.objectContaining({
        host: 'fw-01',
        words: 'failed',
        why: expect.objectContaining({ msg: "The role 'motd' was not found" }),
      }),
    ]);
  });

  it('AFS-575: a host that failed a step reads so while the run goes on, not in progress', () => {
    const view = {
      id: 'x',
      mode: 'real',
      state: 'running',
      summary: {
        hosts: ['fw-01', 'fw-02', 'fw-03'],
        nodes: {},
        outcome: {},
        failures: [],
        unreachable: [],
        problems: {
          n10: { 'fw-02': { status: 'failed', task: '[push] Push baseline', msg: 'no space' } },
          n20: { 'fw-03': { status: 'unreachable', task: '[reload] Reload', msg: 'timed out' } },
        },
      },
      step: {
        every: true,
        points: [],
        pauses: 1,
        paused: { id: 'p-1', hosts: ['fw-01', 'fw-02'] },
      },
    } as unknown as Parameters<typeof hostLines>[0];
    const said = (state: 'running' | 'waiting' | 'succeeded') =>
      hostLines(view, state).map((l) => [l.host, l.words, l.tone, l.why?.msg]);
    const live = [
      ['fw-02', 'failed at a step, waiting for Step or Continue', 'bad-text', 'no space'],
      ['fw-03', 'not reachable at a step', 'bad-text', 'timed out'],
    ];
    expect(said('running')).toEqual([
      ...live,
      ['fw-01', 'waiting for Step or Continue', 'muted', undefined],
    ]);
    expect(said('waiting').slice(0, 2)).toEqual(live);
    // At the end the run says how each host went: a failure the flow handled is none.
    expect(said('succeeded').map((l) => l[2])).toEqual(['ok-text', 'ok-text', 'ok-text']);
  });
});

it('a host its role ended says where, and a device the inventory lacks is said to be so', () => {
  const view = {
    state: 'done',
    notInInventory: ['ghost-01'],
    summary: {
      hosts: ['fw-01', 'fw-02'],
      nodes: {},
      failures: [],
      unreachable: [],
      outcome: { 'fw-02': 'Ansible ended before the host reached an end of the flow' },
    },
  } as unknown as Parameters<typeof hostLines>[0];
  const ended = { host: 'fw-02', title: 'Set the banner', msg: 'Ansible ended before it' };
  const sets = {
    total: 3,
    failed: [ended],
    unreachable: [],
    stopped: [],
    handled: [],
    notReached: [{ host: 'ghost-01' }],
    notOk: ['fw-02', 'ghost-01'],
  } as unknown as Parameters<typeof hostLines>[3];
  const lines = hostLines(view, 'failed', undefined, sets);
  expect(lines.find((l) => l.host === 'fw-02')?.why).toEqual({
    task: 'Set the banner',
    msg: 'Ansible ended before it',
  });
  expect(lines.find((l) => l.host === 'ghost-01')).toMatchObject({
    words: 'not in the inventory',
    tone: 'bad-text',
  });
});

// Round 1 of the 1.2 exploration (AFS-249, AFS-250).
describe('a debug run', () => {
  const debugRun = {
    ...run,
    step: { every: false, points: ['01M6GPM99KC9TX091MCH61REQV'], timeoutS: 3600, debug: true },
    pausedBefore: 'Push baseline',
  };
  const failurePause = {
    every: false,
    points: [],
    pauses: 2,
    debug: true,
    paused: {
      id: 'f-2',
      node: '01M6GPM99KC9TX091MCH61REQV',
      play: '[push] Push baseline',
      hosts: ['fw-edge-01', 'fw-edge-02'],
      since: Date.now() / 1000,
      timeout: 3600,
      kind: 'failure',
      failed: [{ host: 'fw-edge-02', task: 'Push', msg: 'refused' }],
      attempt: 1,
      debug: true,
    },
  };
  const phone = (matches: boolean) =>
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));

  it('is a debug run in the lists, not "step by step"', async () => {
    routes = {
      'GET /session': () => ({ body: dana }),
      ...places,
      'GET /runs?limit=100': () => ({ body: [debugRun] }),
    };
    window.history.replaceState(null, '', '/runs');
    render(<App />);
    expect(await screen.findByText('debug run')).toBeTruthy();
    expect(screen.queryByText('step by step')).toBeNull();
  });

  it('AFS-288: an ended debug run opens on its Terminal, with no Restart beside Run again', async () => {
    phone(false);
    routes = {
      'GET /session': () => ({ body: dana }),
      'GET /runs/r1': () => ({
        body: { ...debugRun, state: 'succeeded', endedAt: '2026-11-13T12:03:02.000Z' },
      }),
      'GET /runs/r1/view': () => ({
        body: { state: 'done', step: { every: false, points: [], pauses: 2, debug: true } },
      }),
    };
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    await screen.findByRole('heading', { name: 'Hello, Ansible #7' });
    await waitFor(() =>
      expect(screen.getByRole('tab', { name: 'Terminal' }).getAttribute('aria-selected')).toBe(
        'true',
      ),
    );
    expect(screen.getByRole('button', { name: /Run again/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Restart' })).toBeNull();
    // AFS-294: in the words of every ended run, with how long it took.
    expect(document.querySelector('[data-debug-reason]')?.textContent).toMatch(
      /^went well · in \d+ min$/,
    );
  });

  // A debug run at an approval: the page folded, "Running ..." and only the debugger may act.
  it.each([false, true])(
    'asks the approver for the decision, in sight (phone: %s)',
    async (small) => {
      phone(small);
      const pat = { login: 'pat', name: 'Pat Okafor', admin: false };
      routes = {
        'GET /session': () => ({ body: pat }),
        'GET /runs/r1': () => ({
          body: { ...debugRun, state: 'waiting', pausedBefore: undefined },
        }),
        'GET /runs/r1/view': () => ({
          body: {
            state: 'running',
            step: {
              every: false,
              points: [],
              pauses: 1,
              debug: true,
              running: { node: '01M6GPM99KC9TX091MCH61REQV', play: '[approve] Change approval' },
            },
          },
        }),
        'GET /runs/r1/approvals': () => ({
          body: [
            {
              id: 'g1',
              run: 'r1',
              node: { id: 'g-node', key: 'approve', title: 'Change approval' },
              status: 'waiting',
              approvers: [],
              notify: [],
              createdAt: '2026-11-13T12:01:00.000Z',
              mayDecide: true,
            },
          ],
        }),
      };
      window.history.replaceState(null, '', '/runs/r1');
      render(<App />);
      const asks = await screen.findByRole('heading', { name: 'Your approval' });
      await waitFor(() => expect(asks.closest('[hidden]')).toBeNull());
      const status = document.querySelector('[data-debug-reason]')?.textContent;
      expect(status).toContain('Waiting for a decision');
      expect(status).not.toContain('Running');
    },
  );

  it('at a failure pause the header says after the step, as the reason line does', async () => {
    phone(false);
    routes = {
      'GET /session': () => ({ body: dana }),
      'GET /runs/r1': () => ({ body: debugRun }),
      'GET /runs/r1/view': () => ({ body: { state: 'running', step: failurePause } }),
    };
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    const reason = await screen.findByText(/^Paused after Push baseline: 1 of 2 hosts failed/);
    expect(reason).toBeTruthy();
    // AFS-277: the reason line and the status line say where it paused; the head does not say it
    // a third time (and so never says "before" where they say "after").
    const head = screen.getByRole('heading', { level: 1 }).closest('header') as HTMLElement;
    expect(head.textContent).not.toContain('Push baseline');
    expect(document.querySelector('.wb-status')?.textContent).toContain('after Push baseline');
    // No phone tabs beside the canvas: the panel's tabs only.
    expect(screen.queryByRole('tablist', { name: 'Parts of the debugger' })).toBeNull();
    expect(
      within(screen.getByRole('tablist', { name: 'Panel views' }))
        .getAllByRole('tab')
        .map((t) => t.textContent),
    ).toEqual(['Debug Console', 'Terminal']);
  });

  it('on a phone: tabs Flow, Debug and Console, Debug first', async () => {
    phone(true);
    routes = {
      'GET /session': () => ({ body: dana }),
      'GET /runs/r1': () => ({ body: debugRun }),
      'GET /runs/r1/view': () => ({ body: { state: 'running', step: failurePause } }),
    };
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    const tabs = await screen.findByRole('tablist', { name: 'Parts of the debugger' });
    expect(
      within(tabs)
        .getAllByRole('tab')
        .map((t) => t.textContent),
    ).toEqual(['Flow', 'Debug', 'Console']);
    const side = document.getElementById('wb-side') as HTMLElement;
    const canvas = document.getElementById('wb-canvas') as HTMLElement;
    const panel = document.getElementById('wb-panel') as HTMLElement;
    await waitFor(() => expect(side.hidden).toBe(false));
    expect(canvas.hidden).toBe(true);
    expect(panel.hidden).toBe(true);
    // The toolbar stays in sight on every tab.
    expect(screen.getByRole('toolbar', { name: 'Debug' })).toBeTruthy();
    fireEvent.click(within(tabs).getByRole('tab', { name: 'Console' }));
    expect(panel.hidden).toBe(false);
    expect(side.hidden).toBe(true);
    // The arrow keys go between the tabs.
    fireEvent.keyDown(within(tabs).getByRole('tab', { name: 'Console' }), { key: 'ArrowRight' });
    expect(canvas.hidden).toBe(false);
    expect(within(tabs).getByRole('tab', { name: 'Flow' }).getAttribute('aria-selected')).toBe(
      'true',
    );
  });
});

describe('AFS-258: round 2', () => {
  it('a run that ended before it ran anything does not ask for its view', async () => {
    const asked: string[] = [];
    routes = {
      'GET /session': () => ({ body: omar }),
      'GET /runs/r1': () => {
        asked.push('run');
        return {
          body: {
            ...run,
            state: 'failed',
            error: 'The credential could not be read',
            endedAt: '2026-11-13T12:03:02.000Z',
          },
        };
      },
      'GET /runs/r1/view': () => {
        asked.push('view');
        return { status: 404, body: { message: 'The run has not started, or never ran' } };
      },
    };
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    expect(await screen.findByText('The credential could not be read')).toBeTruthy();
    await new Promise((done) => setTimeout(done, 50));
    expect(asked).not.toContain('view');
  });
});

// ADR-0039 (Control Room 3): a state reads without its colour, and a real run looks unlike a
// check run wherever runs are shown.
describe('AFS-269: states and modes', () => {
  const states: [string, string | undefined, string][] = [
    ['queued', undefined, 'queued'],
    ['running', undefined, 'running'],
    ['paused', undefined, 'paused'],
    ['waiting', undefined, 'waiting for a decision'],
    ['succeeded', undefined, 'went well'],
    ['failed', undefined, 'failed'],
    ['failed', 'rejected', 'rejected'],
    ['cancelled', undefined, 'stopped'],
    ['lost', undefined, 'lost'],
  ];

  it('every state has a shape of its own, beside its word', () => {
    const shapes = states.map(([state, against, words]) => {
      const { container } = render(<RunWords state={state} against={against} />);
      const glyph = container.querySelector('svg.state-glyph');
      // The shape is decoration: the word is what a screen reader says.
      expect(glyph?.getAttribute('aria-hidden')).toBe('true');
      expect(container.textContent).toBe(words);
      cleanup();
      return glyph?.getAttribute('data-glyph');
    });
    expect(new Set(shapes).size).toBe(states.length);
  });

  it('Problems names the step the host line names, then its task (AFS-309)', () => {
    const whys = [
      {
        host: 'fw-01',
        words: 'failed at Push baseline',
        tone: 'bad-text',
        why: { task: 'Apply role', msg: 'not found' },
      },
    ];
    const { container } = render(
      <WhyList whys={whys} steps={new Map([['fw-01', 'Push baseline']])} />,
    );
    expect(container.querySelector('p')?.textContent).toBe(
      'At “Push baseline”, task “Apply role”.',
    );
    cleanup();
    expect(render(<WhyList whys={whys} />).container.querySelector('p')?.textContent).toBe(
      'At “Apply role”.',
    );
  });

  it('Problems says the reason line the host card and the CSV say, with a way to the output (AFS-450)', () => {
    const whys = [
      {
        host: 'fw-01',
        words: 'failed',
        tone: 'bad-text',
        why: { task: 'Push baseline', msg: 'non-zero return code' },
      },
    ];
    const shown: string[] = [];
    const { container } = render(
      <WhyList
        whys={whys}
        reasons={new Map([['fw-01', 'The step failed; see its output']])}
        toOutput={(host) => shown.push(host)}
      />,
    );
    expect(container.querySelector('[data-why-reason]')?.textContent).toBe(
      'The step failed; see its output',
    );
    expect(container.querySelector('pre')).toBeNull();
    fireEvent.click(container.querySelector<HTMLButtonElement>('[data-why-output]') as HTMLElement);
    expect(shown).toEqual(['fw-01']);
  });

  it('AFS-575: a failed host key check links to where the guide says what to do', () => {
    const why = (msg: string) => [
      { host: 'fw-01', words: 'not reachable', tone: 'bad-text', why: { task: 'Facts', msg } },
    ];
    const link = (msg: string) =>
      render(<WhyList whys={why(msg)} />).container.querySelector('[data-host-key-help] a');
    expect(link('ssh: Host key verification failed.')?.getAttribute('href')).toBe(
      '/help/guide/credentials.md#host-keys-of-the-hosts-a-run-manages',
    );
    cleanup();
    expect(link('Connection timed out')).toBeNull();
  });

  it('the status line says rejected as the header does (AFS-309)', () => {
    const rejected = {
      ...run,
      state: 'failed',
      decidedAgainst: 'rejected',
      endedAt: '2026-11-13T12:00:30.000Z',
    } as Run;
    const { container } = render(<RunStatusWords run={rejected} hosts={1} />);
    expect(container.querySelector('strong')?.textContent).toBe('rejected');
    cleanup();
    const failed = { ...rejected, decidedAgainst: undefined } as Run;
    expect(
      render(<RunStatusWords run={failed} hosts={1} />).container.querySelector('strong')
        ?.textContent,
    ).toBe('failed');
  });

  it('a queued run says what it waits for, and keeps why when its events come (AFS-362)', () => {
    const since = new Date(Date.now() - 3 * 60_000).toISOString();
    const queued = {
      ...run,
      state: 'queued',
      startedAt: undefined,
      waits: { reason: 'no worker with the tag `site-a` is online', since },
    } as unknown as Run;
    expect(render(<RunStatusWords run={queued} hosts={0} />).container.textContent).toBe(
      'queued · waiting for a worker for 3 min: no worker with the tag site-a is online',
    );
    cleanup();
    // The run's events carry its record without the reason: the one read stays.
    const { waits: _, ...fromEvent } = queued as Run & { waits?: unknown };
    expect(keepWaits(queued, fromEvent as Run).waits).toEqual(queued.waits);
    expect(keepWaits(queued, { ...fromEvent, state: 'running' } as Run).waits).toBeUndefined();
    expect(keepWaits(undefined, fromEvent as Run).waits).toBeUndefined();
  });

  it('AFS-368: a queued run page reads why it waits again while it is open', async () => {
    const since = new Date(Date.now() - 11 * 60_000).toISOString();
    let reason = 'no worker with the tag `site-a` is online, moves to server in 4 minutes';
    const queued = () => ({
      ...run,
      state: 'queued',
      startedAt: undefined,
      waits: { reason, since },
    });
    routes = { 'GET /session': () => ({ body: omar }), 'GET /runs/r1': () => ({ body: queued() }) };
    vi.useFakeTimers({
      shouldAdvanceTime: true,
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    try {
      window.history.replaceState(null, '', '/runs/r1');
      render(<App />);
      await screen.findAllByText(/moves to server in 4 minutes/);
      // AFS-368 (R3E3-6): Details say it has not started, as Ended does.
      const started = screen.getByText('Started', { selector: 'dt' });
      expect(started.nextElementSibling?.textContent).toBe('not yet');
      reason = 'no worker with the tag `site-a` is online, moves to server in 3 minutes';
      await vi.advanceTimersByTimeAsync(15_500);
      await vi.waitFor(() =>
        expect(screen.queryAllByText(/in 3 minutes/).length).toBeGreaterThan(0),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('a badge carries the same shape as the words', () => {
    for (const [state, against] of states) {
      const words = render(<RunWords state={state} against={against} />).container;
      const shape = words.querySelector('svg')?.getAttribute('data-glyph');
      cleanup();
      const badge = render(<StateBadge state={state} against={against} />).container;
      expect(badge.querySelector('svg')?.getAttribute('data-glyph')).toBe(shape);
      cleanup();
    }
  });

  it('the list marks a real run and a check run with different badges', async () => {
    routes = {
      'GET /session': () => ({ body: omar }),
      'GET /runs?limit=100': () => ({
        body: [run, { ...run, id: 'r0', number: 6, mode: 'check', state: 'succeeded' }],
      }),
    };
    window.history.replaceState(null, '', '/runs');
    render(<App />);
    const real = await screen.findByRole('link', { name: /#7/ });
    const check = screen.getByRole('link', { name: /#6/ });
    expect(real.querySelector('.mode-badge')?.getAttribute('data-mode')).toBe('real');
    expect(check.querySelector('.mode-badge')?.getAttribute('data-mode')).toBe('check');
    expect(check.querySelector('.state')?.getAttribute('data-state')).toBe('ok');
  });

  it("a real run's head is marked and says real run; a check run's is not", async () => {
    routes = { 'GET /session': () => ({ body: omar }), 'GET /runs/r1': () => ({ body: run }) };
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    await screen.findByRole('heading', { name: 'Hello, Ansible #7' });
    const head = document.querySelector('header.run-head');
    expect(head?.classList.contains('real-run')).toBe(true);
    expect(head?.querySelector('.mode-badge')?.textContent).toBe('real run');
    cleanup();

    routes['GET /runs/r1'] = () => ({ body: { ...run, mode: 'check' } });
    render(<App />);
    await screen.findByRole('heading', { name: 'Hello, Ansible #7' });
    const checkHead = document.querySelector('header.run-head');
    expect(checkHead?.classList.contains('real-run')).toBe(false);
    expect(checkHead?.querySelector('.mode-badge')?.textContent).toBe('check run');
    // Check mode can still run tasks marked check_mode: false, so the badge promises no less.
    expect(checkHead?.querySelector('.mode-badge')?.getAttribute('title')).toMatch(
      /Ansible's check mode/,
    );
  });
});

// AFS-299 (ADR-0040 §8): opening one's own failed or lost run is reading its inbox item.
describe('a failed run opened', () => {
  it('marks its inbox item read once, only for its own failed or lost run', async () => {
    const posted: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      posted.push(`${init.method} ${url.replace('/api/v2', '')} ${String(init.body)}`);
      return { ok: true, status: 200, json: async () => ({ read: 1, ignored: 0 }) } as Response;
    });
    const told = vi.fn();
    window.addEventListener(INBOX_CHANGED, told);
    const hook = renderHook(
      ({ state, mine }: { state: string; mine: boolean }) => useMarkFailedRead('r7', state, mine),
      { initialProps: { state: 'running', mine: true } },
    );
    expect(posted).toEqual([]);
    hook.rerender({ state: 'failed', mine: true });
    await waitFor(() =>
      expect(posted).toEqual(['POST /inbox/read {"items":[{"kind":"failed","id":"r7"}]}']),
    );
    // The menu's count is told to read again.
    await waitFor(() => expect(told).toHaveBeenCalledTimes(1));
    hook.rerender({ state: 'failed', mine: true });
    expect(posted).toHaveLength(1);
    // Someone else's failed run, or a run that went well, is not marked.
    renderHook(() => useMarkFailedRead('r8', 'failed', false));
    renderHook(() => useMarkFailedRead('r9', 'succeeded', true));
    renderHook(() => useMarkFailedRead('r10', 'lost', true));
    await waitFor(() => expect(posted).toHaveLength(2));
    expect(posted[1]).toContain('"id":"r10"');
    window.removeEventListener(INBOX_CHANGED, told);
  });
});
