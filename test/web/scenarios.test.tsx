// AFS-45 (ADR-0041 section 5): scenarios in the pages, with the server played by the test. The
// flow's Scenarios panel lists the commits with their verdicts, shows one commit's scenarios with
// the hosts that ended elsewhere, and checks a commit for who may launch the flow; the launch form
// says the verdict of the commit it will run; the canvas gets the server's verdicts in the
// designer's read-only Scenarios panel messages.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseFlow } from '@ansible-flow/core/flow/document';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlowScenarios } from '../../src/web/api';
import {
  FlowScenariosPanel,
  HistoryVerdicts,
  hostWords,
  LaunchScenarios,
  verdictLine,
  verdictMark,
} from '../../src/web/scenarios';
import { scenarioMessages, showScenarioMessage } from '../../src/web/viewerScenarios';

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
    const key = `${init.method ?? 'GET'} ${url.replace('/api/v1', '')}`;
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
    panel({ onRun: (_, words) => said.push(words) });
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
    routes = {
      [`GET /projects/p1/scenarios/history?path=${encodeURIComponent(FLOW)}`]: () => ({
        body: { branch: 'main', commits: [] },
      }),
    };
    panel({ hasScenarios: false, mayEdit: true, canvasCommit: undefined });
    expect(
      await screen.findByText(
        'No scenarios yet: add them in VS Code or ask an agent with flow_scenarios.',
      ),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Run scenarios' })).toBeNull();
    cleanup();
    panel({ hasScenarios: false, mayEdit: false, canvasCommit: undefined });
    expect(await screen.findByText('This flow has no scenarios.')).toBeTruthy();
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
    expect(await screen.findByText(/real runs of this configuration are refused/)).toBeTruthy();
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

  it('keeps its own simulation for a scenario Ansible has not run, and says a reused verdict', () => {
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
    'GET /projects/p1/launch-configs': () => ({ body: [] }),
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
        check: { ...failedAtTip.check, state: 'queued' },
        words: 'simulated only: 2 of 2 passed',
        job: 'j1',
      },
    }),
  });
  const show = async (level: string) => {
    routes = page(level);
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

  it('checks nothing when the canvas asks for who may only read the flow', async () => {
    const { frame } = await show('ro');
    fromCanvas(frame, { type: 'afs-run-scenarios' });
    expect(await screen.findByText('Checking scenarios needs operator on this flow.')).toBeTruthy();
    expect(asked.some((a) => a.startsWith('POST'))).toBe(false);
  });
});
