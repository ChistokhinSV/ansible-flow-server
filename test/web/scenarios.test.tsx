// AFS-45 (ADR-0041 section 5): scenarios in the pages, with the server played by the test. The
// flow's Scenarios panel lists the commits with their verdicts, shows one commit's scenarios with
// the hosts that ended elsewhere, and checks a commit for who may launch the flow; the launch form
// says the verdict of the commit it will run; the canvas gets the server's verdicts in the
// designer's read-only Scenarios panel messages.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseFlow } from '@ansible-flow/core/flow/document';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import type { ScenarioHostResult } from '@ansible-flow/core/protocol';
import { readonlyChip, readonlyRows } from '@ansible-flow/core/scenario/authoring';
import type { ScenarioCheck } from '@ansible-flow/core/scenario/live';
import {
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlowScenarios } from '../../src/web/api';
import {
  checkWords,
  FlowScenariosPanel,
  freshCheckAwaited,
  HistoryVerdicts,
  hostWords,
  LaunchScenarios,
  reusedCheck,
  runCheck,
  SCENARIO_POLL_MS,
  usePollWhile,
  verdictLine,
  verdictMark,
} from '../../src/web/scenarios';
import {
  scenarioMessages,
  showScenarioMessage,
  simulationShown,
} from '../../src/web/viewerScenarios';

const TIP = 'a1b2c3d'.padEnd(40, '0');
const OLD = '4c5d6e7'.padEnd(40, '1');
const SAME = '9f8e7d6'.padEnd(40, '2');
const FLOW = 'flows/hello.flow.yaml';
const SCENARIOS = `flow: hello
scenarios:
  - name: Every host says hello
    inputs:
      devices: [fw-01, sw-edge-01]
    expect:
      fw-01: done
      sw-edge-01: done
  - name: A host that does not answer stops there
    inputs:
      devices: [fw-01, sw-edge-01]
    force:
      ping:
        failed: [sw-edge-01]
    expect:
      fw-01: done
      sw-edge-01: stopped
`;

const result = (name: string, actual: string, engine = 'ansible') => ({
  name,
  passed: actual === 'stopped',
  engine,
  hosts: [
    { host: 'fw-01', expected: 'done', actual: 'done' },
    { host: 'sw-edge-01', expected: 'stopped', actual },
  ],
});
/** The check at TIP: one scenario passed in Ansible, the other failed on sw-edge-01. */
const failedAtTip = {
  flow: FLOW,
  commit: TIP,
  branch: 'main',
  hasScenarios: true,
  verdict: 'failed',
  words: '1 of 2 failed (A host that does not answer stops there on sw-edge-01)',
  check: {
    id: 'k1',
    project: 'p1',
    commit: TIP,
    flow: FLOW,
    key: 'k',
    state: 'failed',
    verdict: 'failed',
    passed: 1,
    total: 2,
    image: 'registry.example.com/ee/network:1',
    reason: 'push',
    at: '2026-12-04T13:30:00.000Z',
    endedAt: '2026-12-04T13:31:00.000Z',
    scenarios: [
      {
        name: 'Every host says hello',
        state: 'passed',
        engine: 'ansible',
        simulated: true,
        hosts: [
          { host: 'fw-01', expected: 'done', actual: 'done' },
          { host: 'sw-edge-01', expected: 'done', actual: 'done' },
        ],
        result: result('Every host says hello', 'stopped'),
      },
      {
        name: 'A host that does not answer stops there',
        state: 'failed',
        engine: 'ansible',
        simulated: true,
        hosts: [
          { host: 'fw-01', expected: 'done', actual: 'done' },
          { host: 'sw-edge-01', expected: 'stopped', actual: 'done' },
        ],
        failedHosts: ['sw-edge-01: expected stopped, ended at done'],
        result: result('A host that does not answer stops there', 'done'),
      },
    ],
  },
} as unknown as FlowScenarios;

let asked: string[];
let routes: Record<string, () => { status?: number; body?: unknown }>;
beforeEach(() => {
  asked = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${url.replace('/api/v2', '')}`;
    asked.push(`${key}${init.body ? ` ${init.body}` : ''}`);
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

describe('verdict words', () => {
  it('say a commit as the lists mark it', () => {
    expect(verdictMark({ verdict: 'passed', passed: 5, total: 5 }).words).toBe('passed 5 of 5');
    expect(verdictMark({ verdict: 'failed', passed: 4, total: 5 })).toEqual({
      words: '1 of 5 failed',
      tone: 'bad',
    });
    expect(verdictMark({ verdict: 'simulated', state: 'error', passed: 2, total: 2 })).toEqual({
      words: 'simulated only',
      tone: 'warn',
    });
    expect(verdictMark({ verdict: 'not-checked' }).words).toBe('not checked');
    expect(verdictMark({ verdict: 'passed', passed: 5, total: 5, sameAs: OLD }).words).toBe(
      'same as 4c5d6e7',
    );
    expect(verdictMark({ verdict: 'simulated', state: 'running', passed: 2, total: 2 }).words).toBe(
      'being checked',
    );
    expect(verdictLine(failedAtTip)).toBe(
      'Scenarios at a1b2c3d: 1 of 2 failed (A host that does not answer stops there on sw-edge-01)',
    );
  });

  it('never say a commit is the same as itself (AFS-359 R1E4-7)', () => {
    expect(
      verdictMark({ verdict: 'passed', passed: 2, total: 2, sameAs: TIP, commit: TIP }).words,
    ).toBe('passed 2 of 2');
    const check = failedAtTip.check as NonNullable<FlowScenarios['check']>;
    // A check made of an earlier verdict ends the moment it is made; one that ran does not.
    expect(reusedCheck(check)).toBe(false);
    expect(reusedCheck({ ...check, endedAt: check.at })).toBe(true);
    expect(reusedCheck({ ...check, sameAs: OLD })).toBe(true);
  });

  it('say a check asked here as it stands now (AFS-358 R1E3-5)', () => {
    const said = {
      ok: true,
      commit: TIP,
      job: 'j1',
      words: 'Scenarios at a1b2c3d: simulated only: 2 of 2 passed; being checked in Ansible now.',
    };
    const going = { ...failedAtTip, check: { ...failedAtTip.check, state: 'running' } };
    expect(checkWords(said, going as FlowScenarios)).toBe(said.words);
    expect(checkWords(said, failedAtTip)).toBe(
      'Scenarios at a1b2c3d: 1 of 2 failed (A host that does not answer stops there on sw-edge-01).',
    );
    // Another commit's reading says nothing of this check.
    expect(checkWords(said, { ...failedAtTip, commit: OLD })).toBe(said.words);
    // Nor does the commit's earlier check, read before this one was made; a later one does.
    const at = (check: { id: string; at: string }) => checkWords({ ...said, check }, failedAtTip);
    expect(at({ id: 'k2', at: '2026-12-04T14:00:00.000Z' })).toBe(said.words);
    expect(at({ id: 'k1', at: '2026-12-04T13:30:00.000Z' })).toContain('1 of 2 failed');
    expect(at({ id: 'k0', at: '2026-12-04T13:00:00.000Z' })).toContain('1 of 2 failed');
  });

  it('wait for the check of a commit that came while the page was open (AFS-359 R1E4-3)', () => {
    const unchecked = { hasScenarios: true };
    expect(freshCheckAwaited(unchecked, 1000, 5000)).toBe(true);
    // The commit the page opened at, a check in hand, a flow without scenarios, or long ago: no.
    expect(freshCheckAwaited(unchecked, 0, 5000)).toBe(false);
    expect(freshCheckAwaited(failedAtTip, 1000, 5000)).toBe(false);
    expect(freshCheckAwaited({ hasScenarios: false }, 1000, 5000)).toBe(false);
    expect(freshCheckAwaited(unchecked, 1000, 1000 + 91_000)).toBe(false);
  });

  it('say a reused verdict when a check ends at once (AFS-359 R1E4-7)', async () => {
    routes = {
      'POST /projects/p1/scenarios/checks': () => ({
        status: 201,
        body: { check: { ...failedAtTip.check, sameAs: OLD }, words: '1 of 2 failed' },
      }),
    };
    expect((await runCheck('p1', FLOW, TIP)).words).toBe(
      'Scenarios at a1b2c3d: 1 of 2 failed. Nothing they depend on changed since 4c5d6e7, so that verdict holds.',
    );
  });

  it('name the hosts that ended elsewhere, else where they all ended', () => {
    const [passed, failed] = failedAtTip.check?.scenarios ?? [];
    expect(hostWords(failed as never)).toEqual(['sw-edge-01: expected stopped, ended at done']);
    expect(hostWords(passed as never)).toEqual(['2 of 2 at done']);
  });
});

describe("the flow's Scenarios panel", () => {
  const history = {
    branch: 'main',
    commits: [
      {
        commit: TIP,
        subject: 'Rollback waits for backup',
        verdict: 'failed',
        state: 'failed',
        passed: 1,
        total: 2,
      },
      {
        commit: SAME,
        subject: 'README: owners',
        verdict: 'passed',
        state: 'passed',
        passed: 2,
        total: 2,
        sameAs: OLD,
      },
      {
        commit: OLD,
        subject: 'Add scenario: fw-01 unreachable',
        verdict: 'passed',
        state: 'passed',
        passed: 2,
        total: 2,
      },
    ],
  };
  const panel = (props: Partial<Parameters<typeof FlowScenariosPanel>[0]> = {}) =>
    render(
      <FlowScenariosPanel
        project="p1"
        file={FLOW}
        branch="main"
        canvasCommit={TIP}
        hasScenarios
        mayRun
        mayEdit={false}
        changed={0}
        onRun={() => undefined}
        onClose={() => undefined}
        {...props}
      />,
    );

  it("lists the commits with their verdicts and shows the newest one's scenarios", async () => {
    routes = {
      [`GET /projects/p1/scenarios/history?path=${encodeURIComponent(FLOW)}`]: () => ({
        body: history,
      }),
      [`GET /projects/p1/scenarios?path=${encodeURIComponent(FLOW)}&commit=${TIP}`]: () => ({
        body: failedAtTip,
      }),
    };
    const shown: string[] = [];
    panel({ onShow: (_, name) => shown.push(name) });
    expect(await screen.findByText('Rollback waits for backup')).toBeTruthy();
    const marks = [...document.querySelectorAll('[data-verdict]')].map((m) => m.textContent);
    expect(marks).toEqual(['1 of 2 failed', 'same as 4c5d6e7', 'passed 2 of 2']);
    const failed = await screen.findByText('sw-edge-01: expected stopped, ended at done');
    const row = failed.closest('li') as HTMLElement;
    expect(within(row).getByText('failed')).toBeTruthy();
    // Show on the canvas puts that scenario on the canvas the page shows.
    fireEvent.click(within(row).getByRole('button', { name: 'Show on the canvas' }));
    expect(shown).toEqual(['A host that does not answer stops there']);
    expect(screen.getByRole('button', { name: 'Run scenarios' })).toBeTruthy();
  });

  it('checks the commit shown now, for who may launch the flow', async () => {
    routes = {
      [`GET /projects/p1/scenarios/history?path=${encodeURIComponent(FLOW)}`]: () => ({
        body: history,
      }),
      [`GET /projects/p1/scenarios?path=${encodeURIComponent(FLOW)}&commit=${TIP}`]: () => ({
        body: failedAtTip,
      }),
      [`GET /projects/p1/scenarios?path=${encodeURIComponent(FLOW)}&commit=${OLD}`]: () => ({
        body: {
          ...failedAtTip,
          commit: OLD,
          check: undefined,
          verdict: 'not-checked',
          words: 'not checked yet',
          names: ['Every host says hello'],
        },
      }),
      'POST /projects/p1/scenarios/checks': () => ({
        status: 201,
        body: {
          check: { ...failedAtTip.check, commit: OLD, state: 'queued' },
          words: 'simulated only: 2 of 2 passed',
          job: 'j1',
        },
      }),
    };
    const said: string[] = [];
    panel({ onRun: (done) => said.push(done.words) });
    fireEvent.click(await screen.findByText('Add scenario: fw-01 unreachable'));
    expect(
      await screen.findByText('Not checked yet: Run scenarios checks this commit.'),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Run scenarios' }));
    await waitFor(() =>
      expect(said).toEqual([
        'Scenarios at 4c5d6e7: simulated only: 2 of 2 passed; being checked in Ansible now.',
      ]),
    );
    expect(asked).toContain(
      `POST /projects/p1/scenarios/checks ${JSON.stringify({ path: FLOW, commit: OLD })}`,
    );
  });

  it('offers no Run scenarios to who may only read the flow', async () => {
    routes = {
      [`GET /projects/p1/scenarios/history?path=${encodeURIComponent(FLOW)}`]: () => ({
        body: history,
      }),
      [`GET /projects/p1/scenarios?path=${encodeURIComponent(FLOW)}&commit=${TIP}`]: () => ({
        body: failedAtTip,
      }),
    };
    panel({ mayRun: false });
    expect(await screen.findByText('sw-edge-01: expected stopped, ended at done')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Run scenarios' })).toBeNull();
  });

  it('tells rw where scenarios are written when the flow has none, and others that it has none', async () => {
    // AFS-350: the history lists the flow's commits even when it has no scenarios: none of them
    // is listed "not checked", and nothing offers to check them.
    routes = {
      [`GET /projects/p1/scenarios/history?path=${encodeURIComponent(FLOW)}`]: () => ({
        body: {
          branch: 'main',
          commits: [{ commit: TIP, subject: 'Start the flow', verdict: 'not-checked' }],
        },
      }),
    };
    panel({ hasScenarios: false, mayEdit: true });
    expect(
      await screen.findByText(
        'No scenarios yet: add them in VS Code or ask an agent with flow_scenarios.',
      ),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Run scenarios' })).toBeNull();
    expect(screen.queryByText('Start the flow')).toBeNull();
    expect(asked.some((a) => a.includes('/scenarios/history'))).toBe(false);
    cleanup();
    panel({ hasScenarios: false, mayEdit: false });
    expect(await screen.findByText('This flow has no scenarios.')).toBeTruthy();
  });

  it("shows the page's own reading of the canvas's commit, not one of its own (AFS-359)", async () => {
    routes = {
      [`GET /projects/p1/scenarios/history?path=${encodeURIComponent(FLOW)}`]: () => ({
        body: history,
      }),
    };
    panel({ current: failedAtTip });
    expect(await screen.findByText('sw-edge-01: expected stopped, ended at done')).toBeTruthy();
    expect(asked.some((a) => a.includes(`&commit=${TIP}`))).toBe(false);
  });

  it('keeps the focus on Run scenarios once the check is asked (AFS-359)', async () => {
    routes = {
      [`GET /projects/p1/scenarios/history?path=${encodeURIComponent(FLOW)}`]: () => ({
        body: history,
      }),
      'POST /projects/p1/scenarios/checks': () => ({
        status: 201,
        body: { check: failedAtTip.check, words: '1 of 2 failed' },
      }),
    };
    const said: string[] = [];
    panel({ current: failedAtTip, onRun: (done) => said.push(done.words) });
    const run = await screen.findByRole('button', { name: 'Run scenarios' });
    run.focus();
    fireEvent.click(run);
    await waitFor(() => expect(said).toHaveLength(1));
    expect(document.activeElement).toBe(run);
    // Nothing ran: the verdict held, and it says so.
    expect(said[0]).toBe(
      'Scenarios at a1b2c3d: 1 of 2 failed. Nothing they depend on changed since the last check, so that verdict holds.',
    );
  });
});

describe('the launch form', () => {
  it('says the verdict of the commit it will run, and that real runs are refused', async () => {
    let checked = false;
    routes = {
      [`GET /projects/p1/scenarios?path=${encodeURIComponent(FLOW)}&commit=${TIP}`]: () => ({
        body: checked
          ? { ...failedAtTip, verdict: 'passed', words: 'passed 2 of 2' }
          : {
              ...failedAtTip,
              check: { ...failedAtTip.check, state: 'error' },
              verdict: 'simulated',
              words: 'simulated only: 2 of 2 passed',
            },
      }),
      'POST /projects/p1/scenarios/checks': () => {
        checked = true;
        return { status: 201, body: { check: failedAtTip.check, words: 'passed 2 of 2' } };
      },
    };
    render(
      <dl>
        <LaunchScenarios
          project="p1"
          flow={FLOW}
          commit={TIP}
          flowAddress="/w/net/core/flow/flows/hello.flow.yaml"
          required
          mayRun
        />
      </dl>,
    );
    const line = await screen.findByText('Scenarios at a1b2c3d: simulated only: 2 of 2 passed');
    expect(line.getAttribute('href')).toBe('/w/net/core/flow/flows/hello.flow.yaml?scenarios=1');
    expect(screen.getByText(/real runs are refused until they pass in Ansible/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Run scenarios' }));
    expect(await screen.findByText('Scenarios at a1b2c3d: passed 2 of 2')).toBeTruthy();
    expect(screen.queryByText(/real runs are refused/)).toBeNull();
  });

  /** The check asked here, made after the one the page read first. */
  const asking = {
    ...failedAtTip.check,
    id: 'k2',
    state: 'queued',
    verdict: 'simulated',
    at: '2026-12-04T14:00:00.000Z',
    endedAt: undefined,
  };
  const simulated = { verdict: 'simulated', words: 'simulated only: 2 of 2 passed' };
  const GOING =
    'Scenarios at a1b2c3d: simulated only: 2 of 2 passed; being checked in Ansible now.';
  const line = () => (
    <dl>
      <LaunchScenarios
        project="p1"
        flow={FLOW}
        commit={TIP}
        flowAddress="/f"
        required
        mayRun
        onBlocked={(b) => blocked.push(b)}
      />
    </dl>
  );
  let blocked: boolean[];
  beforeEach(() => {
    blocked = [];
  });

  it('says the verdict once the check ends, and keeps the focus (AFS-358 R1E3-5, R1E3-6)', async () => {
    // What the server has, moved by the test: not by how often or how soon the page asks.
    let has: object = {
      ...failedAtTip,
      ...simulated,
      check: { ...failedAtTip.check, state: 'error' },
    };
    routes = {
      [`GET /projects/p1/scenarios?path=${encodeURIComponent(FLOW)}&commit=${TIP}`]: () => ({
        body: has,
      }),
      'POST /projects/p1/scenarios/checks': () => {
        has = { ...failedAtTip, ...simulated, check: { ...asking, state: 'running' } };
        return { status: 201, body: { check: asking, words: simulated.words, job: 'j1' } };
      },
    };
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(line());
      const run = await screen.findByRole('button', { name: 'Run scenarios' });
      run.focus();
      fireEvent.click(run);
      const status = await screen.findByRole('status');
      expect(status.textContent).toBe(GOING);
      // The button went (the check waits): the focus is on what it said, not on the page's body.
      await waitFor(() => expect(document.activeElement).toBe(status));
      expect(screen.getByRole('status').textContent).toBe(GOING);
      has = {
        ...failedAtTip,
        verdict: 'passed',
        words: 'passed 2 of 2',
        check: { ...asking, state: 'passed', endedAt: '2026-12-04T14:01:00.000Z' },
      };
      await vi.advanceTimersByTimeAsync(3100);
      await waitFor(() =>
        expect(screen.getByRole('status').textContent).toBe('Scenarios at a1b2c3d: passed 2 of 2.'),
      );
      // The page hears of it after the line shows it.
      await waitFor(() => expect(blocked.at(-1)).toBe(false));
      expect(blocked.at(0)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never says the commit's earlier verdict as what came of the check just asked", async () => {
    const earlier = { ...failedAtTip, verdict: 'failed', words: '1 of 2 failed' };
    let answer: (body: unknown) => void = () => undefined;
    let body: unknown = earlier;
    routes = {
      [`GET /projects/p1/scenarios?path=${encodeURIComponent(FLOW)}&commit=${TIP}`]: () => ({
        body,
      }),
      'POST /projects/p1/scenarios/checks': () => {
        // The reading after it takes its time: until it comes the page has the earlier check.
        body = new Promise((done) => {
          answer = done;
        });
        return { status: 201, body: { check: asking, words: simulated.words, job: 'j1' } };
      },
    };
    render(line());
    fireEvent.click(await screen.findByRole('button', { name: 'Run scenarios' }));
    expect((await screen.findByRole('status')).textContent).toBe(GOING);
    answer({ ...earlier, ...simulated, check: { ...asking, state: 'running' } });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Run scenarios' })).toBeNull());
    expect(screen.getByRole('status').textContent).toBe(GOING);
  });

  it('still says how a check ended when the reading after it was asked failed', async () => {
    let failing = false;
    let has: object = failedAtTip;
    routes = {
      [`GET /projects/p1/scenarios?path=${encodeURIComponent(FLOW)}&commit=${TIP}`]: () =>
        failing ? { status: 503, body: { error: 'busy', message: 'Busy' } } : { body: has },
      'POST /projects/p1/scenarios/checks': () => {
        failing = true;
        return { status: 201, body: { check: asking, words: simulated.words, job: 'j1' } };
      },
    };
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(line());
      fireEvent.click(await screen.findByRole('button', { name: 'Run scenarios' }));
      expect((await screen.findByRole('status')).textContent).toBe(GOING);
      await vi.advanceTimersByTimeAsync(100);
      expect(screen.getByRole('status').textContent).toBe(GOING);
      failing = false;
      has = {
        ...failedAtTip,
        verdict: 'passed',
        words: 'passed 2 of 2',
        check: { ...asking, state: 'passed', endedAt: '2026-12-04T14:01:00.000Z' },
      };
      await vi.advanceTimersByTimeAsync(16_000);
      await waitFor(() =>
        expect(screen.getByRole('status').textContent).toBe('Scenarios at a1b2c3d: passed 2 of 2.'),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('says nothing of scenarios a flow does not have, unless its real runs need them', async () => {
    routes = {
      [`GET /projects/p1/scenarios?path=${encodeURIComponent(FLOW)}&commit=${TIP}`]: () => ({
        body: {
          flow: FLOW,
          commit: TIP,
          hasScenarios: false,
          verdict: 'not-checked',
          words: 'not checked yet',
        },
      }),
    };
    const form = (required: boolean) =>
      render(
        <dl data-testid="facts">
          <LaunchScenarios
            project="p1"
            flow={FLOW}
            commit={TIP}
            flowAddress="/f"
            required={required}
            mayRun
          />
        </dl>,
      );
    form(false);
    await waitFor(() => expect(asked.length).toBe(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByTestId('facts').textContent).toBe('');
    cleanup();
    form(true);
    expect(await screen.findByText(/real runs of this operation are refused/)).toBeTruthy();
  });
});

describe("the project's History", () => {
  it('marks a commit with the verdict of each flow checked there, by its title', () => {
    render(
      <HistoryVerdicts
        marks={[{ flow: FLOW, verdict: 'passed', state: 'passed', passed: 5, total: 5 }]}
        title={() => 'Hello, Ansible'}
      />,
    );
    expect(screen.getByText('Hello, Ansible: passed 5 of 5')).toBeTruthy();
  });
});

describe("the canvas's read-only Scenarios panel", () => {
  const doc = parseFlow(readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8'))
    .doc as FlowDocument;

  it("gets the scenarios as written and the server's verdict of each, labelled", () => {
    const [check, results] = scenarioMessages({ ...failedAtTip, text: SCENARIOS }, doc) as [
      { type: string; check: { names: string[] }; undo: number },
      { type: string; results: { name: string; state: string; label: string; result?: unknown }[] },
    ];
    expect(check.type).toBe('scenarioCheck');
    expect(check.undo).toBe(0);
    expect(check.check.names).toEqual([
      'Every host says hello',
      'A host that does not answer stops there',
    ]);
    expect(results.type).toBe('scenarioResults');
    expect(results.results.map((r) => [r.name, r.state, r.label, !!r.result])).toEqual([
      ['Every host says hello', 'passed', 'at a1b2c3d, Ansible', true],
      ['A host that does not answer stops there', 'failed', 'at a1b2c3d, Ansible', true],
    ]);
  });

  // AFS-365 R2E4-2: the canvas's chip counted the results come so far ("1 of 2 passed", green)
  // or its simulation ("1 of 2 failing") while the page said "being checked" or "not checked".
  it("gives the canvas's chip nothing to count while a check goes, as the page says it", () => {
    const chipOf = (messages: ReturnType<typeof scenarioMessages>) => {
      const check = messages.find((m) => m.type === 'scenarioCheck') as
        | { check: ScenarioCheck }
        | undefined;
      const results = messages.find((m) => m.type === 'scenarioResults') as {
        results: ScenarioHostResult[];
      };
      return readonlyChip(readonlyRows(doc, check?.check ?? null, results.results, null)).label;
    };
    const halfway = {
      ...failedAtTip,
      text: SCENARIOS,
      check: {
        ...failedAtTip.check,
        state: 'running',
        endedAt: undefined,
        scenarios: failedAtTip.check?.scenarios.map((s, i) =>
          i === 0 ? s : { ...s, state: 'running', result: undefined, failedHosts: undefined },
        ),
      },
    } as unknown as FlowScenarios;
    expect(verdictMark({ verdict: halfway.verdict, state: 'running' }).words).toBe('being checked');
    const going = scenarioMessages(halfway, doc);
    expect(chipOf(going)).toBe('Scenarios · 2');
    expect(
      (going[1] as { results: { state: string; result?: unknown }[] }).results.map((r) => [
        r.state,
        !!r.result,
      ]),
    ).toEqual([
      ['running', false],
      ['running', false],
    ]);
    // A commit just made, which the server checks a moment later: "not checked" on the page.
    const fresh = { ...failedAtTip, text: SCENARIOS, check: undefined } as FlowScenarios;
    expect(chipOf(scenarioMessages(fresh, doc, true))).toBe('Scenarios · 2');
    // Once it ended, the chip says the page's verdict; a commit nobody checks keeps the simulation.
    expect(chipOf(scenarioMessages({ ...failedAtTip, text: SCENARIOS }, doc))).toBe(
      'Scenarios · 1 of 2 failed',
    );
    expect(simulationShown(scenarioMessages(fresh, doc))).toBe(true);
    expect(simulationShown(going)).toBe(false);
  });

  it('says a reused verdict while its check is queued', () => {
    const waiting = {
      ...failedAtTip,
      check: {
        ...failedAtTip.check,
        state: 'queued',
        sameAs: OLD,
        scenarios: failedAtTip.check?.scenarios.map((s) => ({
          ...s,
          state: 'queued',
          engine: 'simulated',
        })),
      },
    } as unknown as FlowScenarios;
    const messages = scenarioMessages(waiting, doc);
    // No text sent: no scenarioCheck (the canvas keeps the one it has).
    expect(messages.map((m) => m.type)).toEqual(['scenarioResults']);
    const results = (
      messages[0] as { results: { state: string; label: string; result?: unknown }[] }
    ).results;
    expect(results[0]).toMatchObject({
      state: 'queued',
      label: 'at a1b2c3d (same as 4c5d6e7), simulated',
    });
    expect(results[0]?.result).toBeUndefined();
  });

  it('Show on the canvas: that scenario as a run, the others in the list', () => {
    const shown = showScenarioMessage(
      failedAtTip.check as NonNullable<FlowScenarios['check']>,
      'A host that does not answer stops there',
    ) as { type: string; show: string; results: unknown[]; label: string };
    expect(shown).toMatchObject({
      type: 'scenarios',
      show: 'A host that does not answer stops there',
      label: 'at a1b2c3d, Ansible',
    });
    expect(shown.results).toHaveLength(2);
  });
});

describe("the flow's page", () => {
  const project = {
    id: 'p1',
    workspace: 'w1',
    key: 'core',
    name: 'Core',
    hosted: true,
    gitPath: '/git/net/core.git',
    gitRef: 'main',
    commit: TIP,
    sync: { state: 'ok' },
  };
  const page = (level: string) => ({
    'GET /workspaces/net/projects': () => ({ body: [project] }),
    'GET /projects/p1/flows': () => ({
      body: { flows: [{ file: FLOW, key: 'hello', name: 'Hello, Ansible', version: 1 }] },
    }),
    'GET /projects/p1/drafts': () => ({ body: [] }),
    'GET /projects/p1/operations': () => ({ body: [] }),
    'GET /projects/p1/access': () => ({
      body: { admin: false, workspace: level, approve: false, flows: {} },
    }),
    [`GET /projects/p1/scenarios?path=${encodeURIComponent(FLOW)}&commit=${TIP}`]: () => ({
      body: failedAtTip,
    }),
    [`GET /projects/p1/scenarios/history?path=${encodeURIComponent(FLOW)}`]: () => ({
      body: { branch: 'main', commits: [] },
    }),
    'POST /projects/p1/scenarios/checks': () => ({
      status: 201,
      body: {
        check: { ...failedAtTip.check, id: 'k2', at: '2026-12-04T14:00:00.000Z', state: 'queued' },
        words: 'simulated only: 2 of 2 passed',
        job: 'j1',
      },
    }),
  });
  const show = async (level: string, more: typeof routes = {}) => {
    routes = { ...page(level), ...more };
    const { FlowPage } = await import('../../src/web/flow');
    render(
      <FlowPage me={{ login: 'dana' }} workspace="net" project="core" file={FLOW} theme="dark" />,
    );
    const toggle = await screen.findByRole('button', { name: /Scenarios/ });
    const frame = screen.getByTitle(/on the designer's canvas/) as HTMLIFrameElement;
    return { toggle, frame };
  };
  const fromCanvas = (frame: HTMLIFrameElement, data: object) =>
    window.dispatchEvent(
      new MessageEvent('message', {
        data,
        origin: window.location.origin,
        source: frame.contentWindow,
      }),
    );

  it('says the verdict on the flow line, opens the panel, and checks when the canvas asks', async () => {
    const { toggle, frame } = await show('operator');
    expect(toggle.textContent).toBe('Scenarios 1 of 2 failed');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    // The canvas gets the server's verdicts for its read-only Scenarios panel.
    const told: unknown[] = [];
    frame.contentWindow?.addEventListener('message', (e) => told.push(e.data));
    fireEvent.click(toggle);
    expect(await screen.findByRole('heading', { name: 'Scenarios' })).toBeTruthy();
    fromCanvas(frame, { type: 'afs-run-scenarios' });
    await waitFor(() =>
      expect(asked).toContain(
        `POST /projects/p1/scenarios/checks ${JSON.stringify({ path: FLOW, commit: TIP })}`,
      ),
    );
    expect(
      await screen.findByText(
        'Scenarios at a1b2c3d: simulated only: 2 of 2 passed; being checked in Ansible now.',
      ),
    ).toBeTruthy();
  });

  it("says how the check asked on the canvas ended, not the commit's earlier verdict", async () => {
    let body: unknown = { ...failedAtTip, verdict: 'passed', words: 'passed 2 of 2' };
    const reading = `GET /projects/p1/scenarios?path=${encodeURIComponent(FLOW)}&commit=${TIP}`;
    const made = { ...failedAtTip.check, id: 'k2', at: '2026-12-04T14:00:00.000Z' };
    const { frame } = await show('operator', {
      [reading]: () => ({ body }),
      'POST /projects/p1/scenarios/checks': () => {
        body = {
          ...failedAtTip,
          verdict: 'simulated',
          words: 'simulated only: 2 of 2 passed',
          check: { ...made, state: 'running' },
        };
        return {
          status: 201,
          body: {
            check: { ...made, state: 'queued' },
            words: 'simulated only: 2 of 2 passed',
            job: 'j1',
          },
        };
      },
    });
    fromCanvas(frame, { type: 'afs-run-scenarios' });
    await screen.findByText(/being checked in Ansible now/);
    // The new check fails: the earlier "passed" must not stand as its verdict.
    body = { ...failedAtTip, check: made };
    expect(
      await screen.findByText(/^Scenarios at a1b2c3d: 1 of 2 failed/, undefined, {
        timeout: 8_000,
      }),
    ).toBeTruthy();
    expect(screen.queryByText('Scenarios at a1b2c3d: passed 2 of 2.')).toBeNull();
  });

  it('says a flow has no scenarios yet to who may add them (AFS-357 R1E2-9, AFS-350)', async () => {
    routes = {
      ...page('rw'),
      'GET /projects/p1/access': () => ({
        body: { admin: false, workspace: 'rw', approve: false, flows: { [FLOW]: 'rw' } },
      }),
      [`GET /projects/p1/scenarios?path=${encodeURIComponent(FLOW)}&commit=${TIP}`]: () => ({
        body: { flow: FLOW, commit: TIP, hasScenarios: false, verdict: 'not-checked', words: '' },
      }),
    };
    const { FlowPage } = await import('../../src/web/flow');
    render(
      <FlowPage me={{ login: 'dana' }} workspace="net" project="core" file={FLOW} theme="dark" />,
    );
    const toggle = await screen.findByRole('button', { name: /Scenarios/ });
    expect(toggle.textContent).toBe('Scenarios none yet');
    fireEvent.click(toggle);
    expect(
      await screen.findByText(
        'No scenarios yet: add them in VS Code or ask an agent with flow_scenarios.',
      ),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Run scenarios' })).toBeNull();
  });

  it('Show on the canvas brings the canvas into sight; Close puts the focus on the Scenarios button (AFS-364, AFS-365)', async () => {
    const { toggle, frame } = await show('operator');
    routes[`GET /projects/p1/scenarios/history?path=${encodeURIComponent(FLOW)}`] = () => ({
      body: {
        branch: 'main',
        commits: [
          {
            commit: TIP,
            subject: 'Say hello',
            verdict: 'failed',
            state: 'failed',
            passed: 1,
            total: 2,
          },
        ],
      },
    });
    // A phone: the panel above the canvas, whose top is at the window's bottom edge.
    const stage = frame.closest('.flow-stage') as HTMLElement;
    stage.getBoundingClientRect = () =>
      ({ top: window.innerHeight - 5, bottom: window.innerHeight + 795, height: 800 }) as DOMRect;
    const scrolled = vi.fn();
    stage.scrollIntoView = scrolled;
    fireEvent.click(toggle);
    const failed = await screen.findByText('sw-edge-01: expected stopped, ended at done');
    fireEvent.click(
      within(failed.closest('li') as HTMLElement).getByRole('button', {
        name: 'Show on the canvas',
      }),
    );
    expect(scrolled).toHaveBeenCalledWith({ block: 'start' });
    const close = screen.getByRole('button', { name: 'Close' });
    close.focus();
    fireEvent.click(close);
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: /^Scenarios/ })),
    );
  });

  it('checks nothing when the canvas asks for who may only read the flow', async () => {
    const { frame } = await show('ro');
    fromCanvas(frame, { type: 'afs-run-scenarios' });
    expect(await screen.findByText('Checking scenarios needs operator on this flow.')).toBeTruthy();
    expect(asked.some((a) => a.startsWith('POST'))).toBe(false);
  });
});

describe('AFS-575: a check that goes is read again', () => {
  afterEach(() => vi.useRealTimers());

  it('also on a page that redraws more often than it reads, and stops with the check', () => {
    vi.useFakeTimers();
    const read = vi.fn();
    const page = renderHook(({ going }) => usePollWhile(going, () => read()), {
      initialProps: { going: true },
    });
    const redraw = (going: boolean) => {
      for (let t = 0; t < SCENARIO_POLL_MS * 2; t += 100) {
        page.rerender({ going });
        vi.advanceTimersByTime(100);
      }
    };
    redraw(true);
    expect(read).toHaveBeenCalledTimes(2);
    redraw(false);
    expect(read).toHaveBeenCalledTimes(2);
  });
});
