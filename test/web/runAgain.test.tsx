// AFS-214, AFS-213: a failed run's page: how its hosts went in one line, and Run again ▾: only
// the hosts that did not go well, Debug this failure (check by default, real asked first).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import {
  type FlowEdge,
  type FlowStep,
  hostSets,
  outcomeLine,
  type ViewOfHosts,
} from '../../src/server/runs/hostSets';
import type { HostSets, RelaunchOffer, Run } from '../../src/web/api';
import { App } from '../../src/web/app';
import { fillFrom } from '../../src/web/launch';
import {
  debugBody,
  debuggable,
  debugPoints,
  namedSets,
  onlyQuestion,
  reasonWords,
  relaunchWords,
  steppedWords,
} from '../../src/web/runAgain';
import { hostLines } from '../../src/web/runs';

const dana = { id: 'u1', login: 'dana', name: 'Dana Whitfield', admin: true, groups: [] };
const APPLY = '01JZAPPLY0000000000000000A';
const run = {
  id: 'r1',
  number: 41,
  project: 'p1',
  operation: { id: 'c1', name: 'Edge change' },
  commit: '3f9c2a1d0b4e5f60718293a4b5c6d7e8f9012345',
  ref: 'main',
  flow: { file: 'flows/edge.flow.yaml', key: 'edge', name: 'Edge change', version: 3 },
  mode: 'real',
  inputs: {},
  targets: ['edge'],
  credentials: [],
  state: 'failed',
  requestedBy: { id: 'u1', login: 'dana' },
  createdAt: '2026-11-23T10:00:00.000Z',
  startedAt: '2026-11-23T10:00:02.000Z',
  endedAt: '2026-11-23T10:04:00.000Z',
  attempts: 1,
  cancelRequested: false,
  error: '3 of 40 hosts failed at Apply config',
};
const sets: HostSets = {
  total: 40,
  failed: [
    { host: 'edge-02.lab.example', node: APPLY, title: 'Apply config' },
    { host: 'edge-07.lab.example', node: APPLY, title: 'Apply config' },
  ],
  unreachable: [{ host: 'lb-02.lab.example', node: APPLY, title: 'Apply config' }],
  stopped: [],
  handled: [],
  notOk: ['edge-02.lab.example', 'edge-07.lab.example', 'lb-02.lab.example'],
};
const offer: RelaunchOffer = {
  sets,
  line: '3 of 40 hosts did not go well: 2 failed at Apply config, 1 unreachable',
  risks: [
    'Collect report runs on core: with none of its hosts chosen, the chosen hosts fail there',
  ],
  approvals: ['Change board'],
};

class FakeStream {
  addEventListener() {}
  close() {}
}

let routes: Record<string, () => { status?: number; body?: unknown }>;
let posted: unknown[];
/** What a check of the run again answers: its devices now, and those the run did not have. */
let now: string[] = [];
let added: string[] = [];
beforeEach(() => {
  posted = [];
  window.scrollTo = () => undefined;
  now = [...sets.notOk];
  added = [];
  vi.stubGlobal('EventSource', FakeStream);
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${url.replace('/api/v2', '')}`;
    if (key === 'POST /runs/r1/relaunch')
      posted.push(init.body === undefined ? undefined : JSON.parse(String(init.body)));
    const answer = routes[key]?.() ?? {
      status: 404,
      body: { error: 'not_found', message: `Nothing at ${key}` },
    };
    const status = answer.status ?? 200;
    return { ok: status < 300, status, json: async () => answer.body } as Response;
  });
  routes = {
    'GET /session': () => ({ body: dana }),
    'GET /runs/r1': () => ({ body: run }),
    'GET /runs/r1/relaunch': () => ({ body: offer }),
    'POST /runs/r1/relaunch/check': () => ({
      body: { plan: {}, expect: 'sha256:1', devices: now, ...(added.length ? { added } : {}) },
    }),
    'POST /runs/r1/relaunch': () => ({
      status: 201,
      body: { ...run, id: 'r2', number: 42, state: 'queued', startedAt: undefined },
    }),
    'GET /runs/r2': () => ({
      body: {
        ...run,
        id: 'r2',
        number: 42,
        state: 'queued',
        startedAt: undefined,
        relaunchOf: { id: 'r1', number: 41, hosts: 'not-ok', count: 3 },
      },
    }),
  };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const openMenu = async () => {
  fireEvent.click(await screen.findByRole('button', { name: 'Run again ▾' }));
  return screen.getByRole('menu');
};

describe('Run again ▾', () => {
  it('says how the hosts went, and runs only the ones that did not go well, asked first', async () => {
    const asked: string[] = [];
    vi.spyOn(window, 'confirm').mockImplementation((text) => {
      asked.push(String(text));
      return true;
    });
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    expect((await screen.findByText(offer.line as string)).closest('[data-outcome]')).toBeTruthy();
    const menu = await openMenu();
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((b) => b.querySelector('span')?.textContent),
    ).toEqual(['Run again', 'Only the 3 hosts that did not go well', 'Debug this failure…']);
    // AFS-251: each item says what it takes; Only names the hosts with their sets.
    expect(menu.querySelector('[data-not-ok-hosts]')?.textContent).toBe(
      'edge-02.lab.example (failed), edge-07.lab.example (failed), lb-02.lab.example (unreachable)',
    );
    fireEvent.click(within(menu).getByRole('menuitem', { name: /Only the 3 hosts/ }));
    // AFS-595: only as the server said it would run now; the same hosts are not asked about again.
    await waitFor(() => expect(posted).toEqual([{ hosts: 'not-ok', expect: 'sha256:1' }]));
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(
      /^Run #41 again for real on 3 hosts: edge-02\.lab\.example, edge-07\.lab\.example, lb-02\.lab\.example \(commit 3f9c2a1d0b4e, .*\)\? It changes the hosts it reaches\. Approvals are asked again\. Collect report runs on core: with none of its hosts chosen, the chosen hosts fail there/,
    );
    // The new run says what it is again of.
    expect(
      (
        await screen.findByText('Run again of #41 on the 3 hosts that did not go well')
      ).getAttribute('href'),
    ).toBe('/runs/r1');
  });

  it('AFS-595: asks with the devices of now, and which the run did not have', async () => {
    const asked: string[] = [];
    let yes = false;
    vi.spyOn(window, 'confirm').mockImplementation((text) => {
      asked.push(String(text));
      return yes;
    });
    now = ['edge-01', 'edge-02', 'edge-09'];
    added = ['edge-09'];
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    await screen.findByText(offer.line as string);
    fireEvent.click(within(await openMenu()).getByRole('menuitem', { name: 'Run again' }));
    await waitFor(() => expect(asked).toHaveLength(1));
    expect(asked[0]).toMatch(
      /^Run Edge change for real again on 3 devices \(edge-01, edge-02, edge-09\)\? It changes the hosts it reaches\. Not in run #41: edge-09\./,
    );
    expect(posted).toEqual([]);
    // It changed while the question stood: nothing starts, and the page says so.
    yes = true;
    routes['POST /runs/r1/relaunch'] = () => ({
      status: 409,
      body: { error: 'plan_changed', message: 'x', plan: {}, expect: 'sha256:2' },
    });
    fireEvent.click(within(await openMenu()).getByRole('menuitem', { name: 'Run again' }));
    await screen.findByText(/changed while you were asked, so nothing was started/);
    expect(posted).toEqual([{ expect: 'sha256:1' }]);
    expect(window.location.pathname).toBe('/runs/r1');
  });

  it('AFS-595: hosts a dialog named are asked about again where others would run', async () => {
    const asked: string[] = [];
    vi.spyOn(window, 'confirm').mockImplementation((text) => {
      asked.push(String(text));
      return asked.length < 2;
    });
    routes['POST /runs/r1/relaunch/check'] = () => ({
      body: {
        plan: {
          stepDevices: [{ steps: ['Drain'], by: 'delegate', to: 'lb-01', hosts: ['lb-01'] }],
        },
        expect: 'sha256:1',
        devices: now,
      },
    });
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    await screen.findByText(offer.line as string);
    fireEvent.click(within(await openMenu()).getByRole('menuitem', { name: /Only the 3 hosts/ }));
    await waitFor(() => expect(asked).toHaveLength(2));
    expect(asked[1]).toContain('Also: Drain: delegates to lb-01.');
    expect(posted).toEqual([]);
  });

  it('AFS-212: opens by itself when Home sends a Run again here, with its choices', async () => {
    window.history.replaceState(null, '', '/runs/r1?again=1');
    render(<App />);
    const menu = await screen.findByRole('menu');
    expect(within(menu).getAllByRole('menuitem')[0]?.querySelector('span')?.textContent).toBe(
      'Run again',
    );
    // From the keyboard too: the first choice has the focus. The menu takes it in an effect after it
    // shows, so under load the test waits for it (AFS-300) rather than reading it at once.
    await waitFor(() =>
      expect(document.activeElement).toBe(within(menu).getAllByRole('menuitem')[0]),
    );
    expect(posted).toEqual([]);
  });

  it('Debug this failure: a check run by default; real is asked first and names the hosts', async () => {
    const asked: string[] = [];
    let yes = false;
    vi.spyOn(window, 'confirm').mockImplementation((text) => {
      asked.push(String(text));
      return yes;
    });
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    // The menu offers Debug this failure once the run's offer is read.
    await screen.findByText(offer.line as string);
    fireEvent.click(
      await within(await openMenu()).findByRole('menuitem', { name: 'Debug this failure…' }),
    );
    const dialog = await screen.findByRole('dialog', { name: 'Debug this failure' });
    expect(dialog.textContent).toContain(
      'Pauses before Apply config, where they went wrong, and when a host fails.',
    );
    expect(dialog.textContent).toContain('commit 3f9c2a1d0b4e');
    expect(
      (within(dialog).getByRole('radio', { name: /^Check mode/ }) as HTMLInputElement).checked,
    ).toBe(true);
    // Real: the approvals are asked again, and Start asks first; no is no.
    fireEvent.click(within(dialog).getByRole('radio', { name: /^Real run/ }));
    expect(dialog.textContent).toContain('A real run waits again at Change board');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start debugging' }));
    await waitFor(() => expect(asked).toHaveLength(1));
    expect(asked[0]).toMatch(/^Debug run #41 for real on edge-02\.lab\.example, edge-07/);
    expect(posted).toEqual([]);
    fireEvent.click(within(dialog).getByRole('radio', { name: /^Check mode/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start debugging' }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toEqual({
      hosts: 'not-ok',
      mode: 'check',
      commit: 'same',
      step: { every: false, points: [APPLY], debug: true, pauseOnFailure: true },
    });
    yes = true;
  });

  // AFS-323: check mode shows what would change; a step set to run in a check changes hosts.
  it('Debug this failure of a check run says check mode shows what would change', async () => {
    routes['GET /runs/r1'] = () => ({ body: { ...run, mode: 'check' } });
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    await screen.findByText(offer.line as string);
    fireEvent.click(
      await within(await openMenu()).findByRole('menuitem', { name: 'Debug this failure…' }),
    );
    const dialog = await screen.findByRole('dialog', { name: 'Debug this failure' });
    const check = within(dialog).getByRole('radio', { name: /^Check mode/ });
    expect(check.parentElement?.textContent).toContain(
      'Check mode: shows what would change, as the failed run did',
    );
    expect(dialog.textContent).not.toContain('changes nothing');
  });

  it('AFS-253: offers only what the person may do, and says who may when nothing is left', async () => {
    routes['GET /runs/r1/relaunch'] = () => ({
      body: { ...offer, may: { again: false, change: true, debug: true, why: 'x' } },
    });
    window.history.replaceState(null, '', '/runs/r1');
    const first = render(<App />);
    await screen.findByText(offer.line as string);
    const menu = await openMenu();
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((b) => b.querySelector('span')?.textContent),
    ).toEqual(['Run again', 'Debug this failure…']);
    // AFS-257: Run again stays, greyed, with who may run it again under it.
    const refused = within(menu).getAllByRole('menuitem')[0] as HTMLElement;
    expect(refused.getAttribute('aria-disabled')).toBe('true');
    expect(refused.textContent).toContain('x');
    fireEvent.click(refused);
    expect(posted).toEqual([]);
    first.unmount();
    const why =
      'Run #41 ran another branch or commit than its operation names: people who may change this flow run it again';
    routes['GET /runs/r1/relaunch'] = () => ({
      body: { ...offer, may: { again: false, change: false, debug: false, why } },
    });
    render(<App />);
    expect((await screen.findByText(why)).hasAttribute('data-run-again-who')).toBe(true);
    expect(screen.queryByRole('button', { name: /^Run again/ })).toBeNull();
  });

  it('who may run only the failed hosts again is offered those, also when all failed (AFS-570)', async () => {
    now = ['sw-01', 'sw-02'];
    const at = (host: string) => ({ host, node: APPLY, title: 'Apply config' });
    routes['GET /runs/r1/relaunch'] = () => ({
      body: {
        ...offer,
        sets: { ...sets, total: 2, notOk: ['sw-01', 'sw-02'] },
        reasons: [
          { code: 'failed', hosts: [at('sw-01'), at('sw-02')], preselected: true },
          { code: 'handled', hosts: [at('sw-03')], preselected: false },
        ],
        may: { again: false, failed: true, change: false, debug: false, why: 'x' },
      },
    });
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    const menu = await openMenu();
    const refused = await within(menu).findByRole('menuitem', { name: 'Run again' });
    expect(refused.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(within(menu).getByRole('menuitem', { name: /by reason/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Run again by reason' });
    expect(within(dialog).queryAllByRole('checkbox')).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Run for real' }));
    await waitFor(() => expect(posted).toEqual([{ reasons: ['failed'], expect: 'sha256:1' }]));
  });

  it('words: the debug body, the question, what a run is again of', () => {
    expect(
      debugBody({ ...sets, failed: [], unreachable: [], stopped: [{ host: 'a' }] }, true),
    ).toEqual({
      hosts: 'not-ok',
      mode: 'real',
      commit: 'same',
      step: { every: true, debug: true, pauseOnFailure: true },
    });
    expect(onlyQuestion({ ...run, mode: 'check' } as Run, { ...offer, risks: [] })).toBe(
      'Run #41 again as a check run on 3 hosts: edge-02.lab.example, edge-07.lab.example, lb-02.lab.example (commit 3f9c2a1d0b4e, the same inputs, the credentials of its operation)? Approvals are asked again.',
    );
    // AFS-251: a step-by-step run again says so, as Launch does.
    const stepped = { ...run, mode: 'check', step: { every: true, points: [], timeoutS: 3600 } };
    expect(onlyQuestion(stepped as Run, { ...offer, risks: [] })).toContain(
      'It runs step by step, as run #41 did: it pauses before each step until someone says Step, Continue or Stop. Approvals are asked again.',
    );
    expect(
      steppedWords({
        number: 41,
        step: { every: false, points: [APPLY], timeoutS: 60, debug: true },
      }),
    ).toBe(
      ' It is a debug run, as run #41 was: it pauses at its pause points and when a host fails.',
    );
    expect(steppedWords({ number: 41 })).toBe('');
    expect(relaunchWords({ id: 'r1', number: 41, hosts: 'all' })).toBe('Run again of #41');
    expect(relaunchWords({ id: 'r1', number: 41, hosts: 'unreachable', count: 1 })).toBe(
      'Run again of #41 on the 1 host that could not be reached',
    );
    expect(relaunchWords({ id: 'r1', number: 41, hosts: 'chosen', count: 2 })).toBe(
      'Run again of #41 on 2 hosts',
    );
  });
});

describe('Change and run', () => {
  const form = {
    mode: 'check' as const,
    commit: 'a'.repeat(40),
    limit: 'edge',
    fields: [
      {
        name: 'devices',
        type: 'host_list' as const,
        required: true,
        secret: false,
        text: 'edge-01',
      },
      { name: 'vlan', type: 'integer' as const, required: false, secret: false, text: '10' },
      { name: 'api_password', type: 'string' as const, required: false, secret: true, text: '' },
    ],
  };
  it('fills the form from the run and names what differs from the configuration', () => {
    const from = {
      number: 41,
      mode: 'real' as const,
      commit: 'b'.repeat(40),
      inputs: { devices: ['edge-02', 'edge-07'], vlan: 10, api_password: '***' },
    };
    expect(fillFrom(from, form, true)).toEqual({
      texts: { devices: 'edge-02, edge-07' },
      mode: 'real',
      limit: '',
      commit: 'b'.repeat(40),
      line: 'Filled in from run #41: unlike the operation, a real run; no limit; commit bbbbbbbbbbbb; the input devices. The operation now runs commit aaaaaaaaaaaa: clear “Or a commit” to run that one. Secret inputs are not filled in (api_password): type them again.',
    });
    // AFS-251: a step-by-step run fills Step by step; a run again of some hosts says so.
    expect(
      fillFrom(
        {
          ...from,
          mode: 'check',
          limit: 'edge',
          inputs: {},
          commit: 'a'.repeat(40),
          step: { every: true, points: [], timeoutS: 60 },
          hostLimit: { count: 1, hosts: ['edge-02'] },
        },
        form,
        true,
      ),
    ).toEqual({
      texts: {},
      stepped: true,
      line: 'Filled in from run #41: unlike the operation, step by step. Run #41 ran on only edge-02: this launch runs on every host its limit takes.',
    });
    // AFS-570: a published form asks its hosts with none picked: the run's are, also when they are
    // the operation's start value; which commit it is, the page says by the published one.
    const published = {
      ...form,
      published: { title: 'Monthly rules', commit: 'b'.repeat(40) },
      launchForm: {
        limited: true,
        fields: [{ name: 'devices', label: 'Firewalls', required: true, text: '' }],
      },
    };
    expect(
      fillFrom(
        { ...from, mode: 'check', limit: 'edge', inputs: { devices: ['edge-01'] } },
        published,
        true,
      ),
    ).toEqual({
      texts: { devices: 'edge-01' },
      commit: 'b'.repeat(40),
      line: 'Filled in from run #41: unlike the operation, commit bbbbbbbbbbbb; the input devices.',
    });
    // Who may not pick a commit runs the configuration's, and is told.
    expect(fillFrom({ ...from, mode: 'check', limit: 'edge', inputs: {} }, form, false)).toEqual({
      texts: {},
      line: 'Filled in from run #41: the same as the operation. It runs commit aaaaaaaaaaaa; run #41 ran bbbbbbbbbbbb.',
    });
  });
});

// AFS-250: closing the Debug this failure dialog puts the focus back on Run again, not the body.
describe('Debug this failure, closed', () => {
  it('gives the focus back to Run again', async () => {
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    // The menu offers Debug this failure once the run's offer is read.
    await screen.findByText(offer.line as string);
    fireEvent.click(
      await within(await openMenu()).findByRole('menuitem', { name: 'Debug this failure…' }),
    );
    const dialog = await screen.findByRole('dialog', { name: 'Debug this failure' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Run again ▾' }));
  });
});

// AFS-305: no to Only the N hosts' question (Escape) leaves the focus on Run again, not the body.
describe('Only the hosts that did not go well, answered no', () => {
  it('gives the focus back to Run again', async () => {
    vi.spyOn(window, 'confirm').mockImplementation(() => false);
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    await screen.findByText(offer.line as string);
    fireEvent.click(
      await within(await openMenu()).findByRole('menuitem', { name: /Only the 3 hosts/ }),
    );
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Run again ▾' }));
    expect(posted).toEqual([]);
  });
});

// AFS-256, AFS-257 (round 2 of the 1.2 exploration): the sets of real runs, as the server reads
// the engine's records (test/fixtures/runs), and Run again of a debug run.
describe('Run again ▾ of real runs', () => {
  const fixtures = join(__dirname, '../fixtures');
  const flow = (file: string) =>
    parse(readFileSync(join(fixtures, file), 'utf8')) as { nodes: FlowStep[]; edges: FlowEdge[] };
  const setsOf = (name: string, file: string) => {
    const kept = JSON.parse(readFileSync(join(fixtures, 'runs', `${name}.json`), 'utf8')) as {
      state: string;
      view: ViewOfHosts;
    };
    const doc = flow(file);
    return hostSets(kept.view, doc.nodes, kept.state === 'cancelled', doc.edges);
  };

  it('Stop at a failure pause: Debug this failure pauses before the step that failed, on named hosts only', () => {
    const stopped = setsOf('stop-at-failure', 'edge-baseline.flow.yaml');
    expect(debugBody(stopped, false)).toEqual({
      hosts: 'not-ok',
      mode: 'check',
      commit: 'same',
      step: {
        every: false,
        points: ['01JEDGN0000000000000000002'],
        debug: true,
        pauseOnFailure: true,
      },
    });
    expect(namedSets(stopped)).toBe(
      'sw-edge-01 (stopped), sw-edge-02 (failed), sw-edge-03 (stopped), sw-edge-04 (stopped)',
    );
    // Retry, Step, Stop: before Validate and before Rollback, where each host was going.
    expect(debugPoints(setsOf('retry-step-stop', 'edge-baseline.flow.yaml')).titles).toEqual([
      'Validate',
      'Rollback',
    ]);
  });

  it('a rejected run of one host: not approved, no Debug this failure, Run again is the only item', async () => {
    const rejected = setsOf('rejected', 'gate-baseline.flow.yaml');
    expect(namedSets(rejected)).toBe('localhost (not approved)');
    expect(debuggable(rejected)).toEqual([]);
    routes['GET /runs/r1/relaunch'] = () => ({
      body: { ...offer, sets: rejected, line: outcomeLine(rejected) },
    });
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    await screen.findByText('The host did not go well: 1 not approved at Change approval');
    expect(
      within(await openMenu())
        .getAllByRole('menuitem')
        .map((b) => b.querySelector('span')?.textContent),
    ).toEqual(['Run again']);
  });

  it('when no host went well, Only the N hosts is not offered beside Run again (AFS-309)', async () => {
    const none = { ...sets, total: 3 };
    routes['GET /runs/r1/relaunch'] = () => ({ body: { ...offer, sets: none } });
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    const menu = await openMenu();
    // "Debug this failure…" comes with the person's access to the flow, read on its own.
    await waitFor(() =>
      expect(
        within(menu)
          .getAllByRole('menuitem')
          .map((b) => b.querySelector('span')?.textContent),
      ).toEqual(['Run again', 'Debug this failure…']),
    );
  });

  it('a stopped run lists its hosts and where they stopped, also before its first step', async () => {
    const first = setsOf('stop-before-first', 'edge-baseline.flow.yaml');
    routes['GET /runs/r1'] = () => ({
      body: { ...run, state: 'cancelled', error: 'Stopped by Mia before Push baseline' },
    });
    routes['GET /runs/r1/relaunch'] = () => ({
      body: { ...offer, sets: first, line: outcomeLine(first) },
    });
    routes['GET /runs/r1/view'] = () => ({
      body: JSON.parse(readFileSync(join(fixtures, 'runs', 'stop-before-first.json'), 'utf8')).view,
    });
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    const hosts = await screen.findByRole('region', { name: 'Hosts' });
    await waitFor(() =>
      expect(hosts.textContent).toContain('sw-edge-04stopped before Push baseline'),
    );
  });

  it('AFS-257: Run again of a debug run says it is one, and asks first', async () => {
    const asked: string[] = [];
    vi.spyOn(window, 'confirm').mockImplementation((text) => {
      asked.push(String(text));
      return true;
    });
    routes['GET /runs/r1'] = () => ({
      body: {
        ...run,
        mode: 'check',
        step: { every: true, points: [], timeoutS: 600, debug: true },
      },
    });
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    await screen.findByText(offer.line as string);
    const menu = await openMenu();
    expect(menu.querySelector('[data-again-note]')?.textContent).toBe(
      'All its hosts, the same commit and inputs: a debug run, as #41 was',
    );
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Run again' }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(asked[0]).toContain(
      'It is a debug run, as run #41 was: it pauses before each step and when a host fails.',
    );
  });
});

// AFS-438: a server that says why each host is offered: Run again by reason, failures ticked.
describe('Run again by reason', () => {
  const at = (host: string) => ({ host, node: APPLY, title: 'Apply config' });
  const reasoned: RelaunchOffer = {
    ...offer,
    reasons: [
      { code: 'failed', hosts: [at('sw-01')], preselected: true },
      { code: 'rolled-back', hosts: [at('sw-02'), at('sw-03')], preselected: false },
      { code: 'not-approved', hosts: [{ host: 'sw-04' }], preselected: false },
    ],
  };
  const open = async () => {
    window.history.replaceState(null, '', '/runs/r1');
    render(<App />);
    fireEvent.click(await within(await openMenu()).findByRole('menuitem', { name: /by reason/ }));
    return await screen.findByRole('dialog', { name: 'Run again by reason' });
  };

  it('case 5: ticks only the failed host; rolled-back hosts need a tick of their own', async () => {
    routes['GET /runs/r1/relaunch'] = () => ({ body: reasoned });
    now = ['sw-01', 'sw-02', 'sw-03'];
    const dialog = await open();
    expect(dialog.querySelector('[data-reason-preview]')?.textContent).toMatch(
      /^Runs 1 host for real: sw-01 · commit 3f9c2a1d0b4e/,
    );
    expect((within(dialog).getByLabelText(/^Rolled back/) as HTMLInputElement).checked).toBe(false);
    fireEvent.click(within(dialog).getByLabelText(/^Rolled back/));
    expect(dialog.querySelector('[data-reason-preview]')?.textContent).toMatch(
      /^Runs 3 hosts for real: sw-01, sw-02, sw-03/,
    );
    expect(dialog.querySelector('[data-reason-warning]')?.textContent).toContain(
      'applies it again',
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Run for real' }));
    await waitFor(() =>
      expect(posted).toEqual([{ reasons: ['failed', 'rolled-back'], expect: 'sha256:1' }]),
    );
  });

  it('case 2: nothing to retry by itself: no tick, no run, no button beside the menu', async () => {
    routes['GET /runs/r1/relaunch'] = () => ({
      body: { ...reasoned, reasons: reasoned.reasons?.slice(1) },
    });
    const dialog = await open();
    expect(
      within(dialog)
        .getAllByRole('checkbox')
        .filter((c) => (c as HTMLInputElement).checked),
    ).toEqual([]);
    expect(
      (within(dialog).getByRole('button', { name: 'Run for real' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(dialog.querySelector('[data-reason-preview]')?.textContent).toBe(
      'Tick a reason: no host is picked.',
    );
    expect(document.querySelector('[data-run-failed-again]')).toBeNull();
  });

  it('names a device whose batch never started as not reached, never as gone well (AFS-516)', () => {
    const later = { host: 'edge-09.lab.example' };
    const with9 = { ...sets, total: 41, notReached: [later], notOk: [...sets.notOk, later.host] };
    expect(namedSets(with9)).toContain('edge-09.lab.example (not reached)');
    expect(debuggable(with9).map((h) => h.host)).not.toContain(later.host);
    const view = { state: 'done', summary: { hosts: ['edge-01.lab.example'], outcome: {} } };
    for (const state of ['failed', 'cancelled'] as const)
      expect(
        hostLines(view as never, state, undefined, with9).find((l) => l.host === later.host)?.words,
      ).toBe('not reached');
    // Only a lost run's hosts may have changed since they were heard of.
    expect(reasonWords('not-reached', 'cancelled').label).toBe('Not reached');
    expect(reasonWords('not-reached', 'lost').label).toBe('Not finished when contact was lost');
  });

  it('says what a run again by reason was of', () => {
    expect(
      relaunchWords({
        id: 'r1',
        number: 41,
        hosts: 'reasons',
        count: 3,
        reasons: ['failed', 'rolled-back'],
      }),
    ).toBe('Run again of #41 on 3 hosts: failed, rolled back');
  });
});
