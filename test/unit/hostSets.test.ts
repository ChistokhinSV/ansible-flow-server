// AFS-214, AFS-213, AFS-240: a run's hosts in sets (failed, unreachable, stopped, handled), where
// each went wrong, the outcome line, and the limit file a run again of some hosts gets.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  chosenHosts,
  droppedUnreachable,
  type FlowEdge,
  type FlowStep,
  type HostAt,
  type HostSets,
  hostSets,
  hostsOfReasons,
  limitFile,
  limitLine,
  outcomeLine,
  PRESELECTED,
  reasonsOf,
  stepIds,
  type ViewOfHosts,
} from '../../src/server/runs/hostSets';
import { approvalTitles, limitRisks } from '../../src/server/runs/relaunch';

const APPLY = '01JZAPPLY0000000000000000A';
const VERIFY = '01JZVERIFY000000000000000B';
const DONE = '01JZDONE00000000000000000C';
const FAILED_END = '01JZFAILED000000000000000D';
const PRE = '01JZPRE0000000000000000000';
const READ = '01JZREAD000000000000000000';
const ROLL = '01JZROLL000000000000000000';
const ROLL_STEP = '01JZROLLSTEP00000000000000';

const START = '01JZSTART00000000000000000E';
const NODES: FlowStep[] = [
  { id: START, key: 'start', title: 'Start', type: 'start' },
  { id: APPLY, key: 'apply-config', title: 'Apply config', type: 'task' },
  { id: VERIFY, key: 'verify', title: 'Verify', type: 'task' },
  {
    id: PRE,
    key: 'pre',
    title: 'Pre-checks',
    type: 'subflow',
    subflow: { nodes: [{ id: READ, key: 'read', title: 'Read status', type: 'task' }] },
  },
  {
    id: ROLL,
    key: 'upgrade',
    title: 'Upgrade',
    type: 'subflow',
    settings: { rolling: 2 },
    subflow: { nodes: [{ id: ROLL_STEP, key: 'reboot', title: 'Reboot', type: 'task' }] },
  },
  { id: DONE, key: 'done', title: 'Done', type: 'end' },
  { id: FAILED_END, key: 'stopped', title: 'Stopped', type: 'end' },
];

/** Start, Apply config, Verify, Done; Apply config's failed hosts to the failed end Stopped. */
const EDGES: FlowEdge[] = [
  { from: { node: START, port: 'ok_hosts' }, to: { node: APPLY, port: 'in' } },
  { from: { node: APPLY, port: 'ok_hosts' }, to: { node: VERIFY, port: 'in' } },
  { from: { node: VERIFY, port: 'ok_hosts' }, to: { node: DONE, port: 'in' } },
  { from: { node: APPLY, port: 'failed_hosts' }, to: { node: FAILED_END, port: 'in' } },
];

const hosts = Array.from(
  { length: 40 },
  (_, i) => `leaf-${String(i + 1).padStart(2, '0')}.lab.example`,
);
const [h1, h2, h3, h4] = hosts as [string, string, string, string];

/** 40 hosts: 2 failed at Apply config, 1 unreachable there, 1 handled at Verify, 36 went well. */
const VIEW = {
  summary: {
    hosts,
    nodes: {
      [DONE]: { in: hosts.slice(3) },
      [FAILED_END]: { in: [h1, h2] },
    },
    outcome: {
      [h1]: 'Stopped at [apply-config] Apply config: failed_hosts is not wired',
      [h2]: 'Stopped at [apply-config] Apply config: failed_hosts is not wired',
    },
    failures: [],
    unreachable: [h3],
    stoppedEarly: false,
    timings: { [APPLY]: { start: 1, end: 2 }, [VERIFY]: { start: 3, end: 4 } },
    problems: {
      [APPLY]: {
        [h1]: { task: '[apply-config] Push config', status: 'failed', msg: 'commit failed' },
        [h2]: { task: '[apply-config] Push config', status: 'failed', msg: 'commit failed' },
        [h3]: { task: '[apply-config] Push config', status: 'unreachable', msg: 'ssh timeout' },
      },
      [VERIFY]: { [h4]: { task: '[verify] Check BGP', status: 'failed', msg: 'peer down' } },
    },
  },
};

describe('host sets', () => {
  it('splits the hosts: failed, unreachable, handled; not-ok is the ones that did not go well', () => {
    const sets = hostSets(VIEW, NODES);
    expect(sets.total).toBe(40);
    expect(sets.failed).toEqual([
      {
        host: h1,
        node: APPLY,
        title: 'Apply config',
        task: '[apply-config] Push config',
        msg: 'commit failed',
      },
      {
        host: h2,
        node: APPLY,
        title: 'Apply config',
        task: '[apply-config] Push config',
        msg: 'commit failed',
      },
    ]);
    expect(sets.unreachable).toEqual([
      expect.objectContaining({ host: h3, node: APPLY, title: 'Apply config' }),
    ]);
    expect(sets.stopped).toEqual([]);
    expect(sets.handled).toEqual([expect.objectContaining({ host: h4, title: 'Verify' })]);
    expect(sets.notOk).toEqual([h1, h2, h3]);
    expect(outcomeLine(sets)).toBe(
      '3 of 40 hosts did not go well: 2 failed at Apply config, 1 unreachable; 1 more had a failure the flow handled',
    );
    expect(chosenHosts(sets, 'not-ok')).toEqual([h1, h2, h3]);
    expect(chosenHosts(sets, 'failed')).toEqual([h1, h2]);
    expect(chosenHosts(sets, 'unreachable')).toEqual([h3]);
    expect(chosenHosts(sets, 'not-ok', true)).toEqual([h1, h2, h3, h4]);
  });

  it('names the inner step of a subflow, and a rolling subflow as a whole', () => {
    const view = {
      summary: {
        hosts: ['fw-a', 'fw-b'],
        nodes: {},
        outcome: { 'fw-a': 'x' },
        failures: [{ host: 'fw-b', node: ROLL_STEP, task: '[reboot] Reboot' }],
        unreachable: [],
        stoppedEarly: false,
        problems: {
          [READ]: { 'fw-a': { task: '[read] Read', status: 'failed' } },
          [ROLL_STEP]: { 'fw-b': { task: '[reboot] Reboot', status: 'failed' } },
        },
      },
    };
    const sets = hostSets(view, NODES);
    expect(sets.failed.map((f) => [f.host, f.node, f.title])).toEqual([
      ['fw-b', ROLL, 'Upgrade'],
      ['fw-a', READ, 'Read status'],
    ]);
    expect(stepIds(NODES).has(ROLL_STEP)).toBe(true);
  });

  it('counts hosts of a stopped run that reached no end as stopped, with where it stopped', () => {
    const view = {
      summary: {
        hosts: ['fw-a', 'fw-b', 'fw-c'],
        nodes: { [VERIFY]: { ok_hosts: ['fw-c'] } },
        outcome: {},
        failures: [],
        unreachable: [],
        stoppedEarly: true,
      },
      step: { stopped: { node: APPLY, hosts: ['fw-a', 'fw-b'] } },
    };
    const sets = hostSets(view, NODES, true, EDGES);
    expect(sets.stopped.map((s) => [s.host, s.title])).toEqual([
      ['fw-a', 'Apply config'],
      ['fw-b', 'Apply config'],
    ]);
    expect(outcomeLine(sets)).toBe(
      '2 of 3 hosts did not go well: 2 stopped before the end (before Apply config)',
    );
    // Without the flow's wires, every host that did not fail in a stopped run counts as stopped.
    expect(hostSets(view, NODES, true).notOk).toEqual(['fw-a', 'fw-b', 'fw-c']);
  });

  it('R2T6-7: a host its role ended is failed at the step it was in, by its last port or the first step', () => {
    const summary = (nodes: Record<string, Record<string, string[]>>) => ({
      hosts: [h1, h2],
      nodes,
      outcome: { [h2]: 'Ansible ended the host before it reached an end' },
      failures: [],
      unreachable: [],
      stoppedEarly: false,
      timings: { [APPLY]: { start: 1, end: 2 } },
    });
    const at = (nodes: Record<string, Record<string, string[]>>) =>
      hostSets({ summary: summary(nodes) }, NODES, false, EDGES).failed;
    expect(at({ [APPLY]: { ok_hosts: [h1] } })).toMatchObject([
      { host: h2, title: 'Apply config' },
    ]);
    expect(at({ [APPLY]: { ok_hosts: [h1, h2] } })).toMatchObject([{ host: h2, title: 'Verify' }]);
  });

  it('AFS-247: a finished run whose hosts reached a success end went well', () => {
    // As the designer's summary has it: ports hosts left by; nothing "leaves" an end.
    const hello = {
      summary: {
        hosts: ['localhost'],
        nodes: { [APPLY]: { ok_hosts: ['localhost'] }, [VERIFY]: { ok_hosts: ['localhost'] } },
        outcome: {},
        failures: [],
        unreachable: [],
        stoppedEarly: false,
      },
    };
    for (const sets of [hostSets(hello, NODES, false, EDGES), hostSets(hello, NODES)]) {
      expect(sets.notOk).toEqual([]);
      expect(sets.stopped).toEqual([]);
      expect(outcomeLine(sets)).toBe('The host went well');
    }
    // A partly failed run: only the host that failed did not go well.
    const edge = {
      summary: {
        hosts: ['sw-1', 'sw-2', 'sw-3', 'sw-4'],
        nodes: {
          [APPLY]: { ok_hosts: ['sw-1', 'sw-3', 'sw-4'], failed_hosts: ['sw-2'] },
          [VERIFY]: { ok_hosts: ['sw-1', 'sw-3', 'sw-4'] },
        },
        outcome: { 'sw-2': 'Stopped at [stopped] Stopped' },
        failures: [],
        unreachable: [],
        stoppedEarly: false,
        problems: { [APPLY]: { 'sw-2': { task: '[apply-config] Push', status: 'failed' } } },
      },
    };
    const sets = hostSets(edge, NODES, false, EDGES);
    expect(sets.notOk).toEqual(['sw-2']);
    expect(chosenHosts(sets, 'not-ok')).toEqual(['sw-2']);
    expect(outcomeLine(sets)).toBe('1 of 4 hosts did not go well: 1 failed at Apply config');
  });

  it('AFS-247: a host a play failed because Ansible could not reach it is unreachable', () => {
    const view = {
      summary: {
        hosts: ['ghost', 'ok'],
        nodes: {
          [APPLY]: { ok_hosts: ['ok'], failed_hosts: ['ghost'] },
          [VERIFY]: { ok_hosts: ['ok'] },
        },
        outcome: { ghost: 'Stopped at [stopped] Stopped' },
        failures: [{ host: 'ghost', node: APPLY, task: '[apply-config] Ping' }],
        unreachable: [],
        stoppedEarly: false,
        problems: {
          [APPLY]: {
            ghost: { task: '[apply-config] Ping', status: 'unreachable', msg: 'timeout' },
          },
        },
      },
    };
    const sets = hostSets(view, NODES, false, EDGES);
    expect(sets.failed).toEqual([]);
    expect(sets.unreachable.map((u) => [u.host, u.title])).toEqual([['ghost', 'Apply config']]);
    expect(chosenHosts(sets, 'unreachable')).toEqual(['ghost']);
    expect(outcomeLine(sets)).toBe('1 of 2 hosts did not go well: 1 unreachable');
  });

  it('AFS-247: a run stopped before its first step counts its waiting hosts as stopped', () => {
    const view = {
      summary: { hosts: [], nodes: {}, outcome: {}, failures: [], unreachable: [] },
      step: { stopped: { node: APPLY, hosts: ['sw-1', 'sw-2', 'sw-3', 'sw-4'] } },
    };
    const sets = hostSets(view, NODES, true, EDGES);
    expect(sets.total).toBe(4);
    expect(sets.notOk).toEqual(['sw-1', 'sw-2', 'sw-3', 'sw-4']);
    expect(outcomeLine(sets)).toBe(
      'None of the 4 hosts went well: 4 stopped before the end (before Apply config)',
    );
  });

  it('AFD-375: Stop at a failure pause: the failed host failed there, the others stopped after', () => {
    const view = {
      summary: {
        hosts: ['sw-1', 'sw-2', 'sw-3', 'sw-4'],
        nodes: { [APPLY]: { ok_hosts: ['sw-1', 'sw-3', 'sw-4'] } },
        outcome: {},
        failures: [],
        unreachable: [],
        stoppedEarly: false,
        timings: { [APPLY]: { start: 1, end: 2 } },
        problems: {
          [APPLY]: { 'sw-2': { task: '[apply-config] Push', status: 'failed', msg: 'denied' } },
        },
      },
      step: { stopped: { node: APPLY, hosts: ['sw-1', 'sw-2', 'sw-3', 'sw-4'] } },
    };
    const sets = hostSets(view, NODES, true, EDGES);
    expect(sets.failed.map((f) => [f.host, f.title, f.msg])).toEqual([
      ['sw-2', 'Apply config', 'denied'],
    ]);
    expect(sets.stopped.map((s) => [s.host, s.after])).toEqual([
      ['sw-1', true],
      ['sw-3', true],
      ['sw-4', true],
    ]);
    expect(outcomeLine(sets)).toBe(
      'None of the 4 hosts went well: 1 failed at Apply config, 3 stopped before the end (after Apply config)',
    );
  });

  it('AFD-494: a host stopped inside a step it had started is in it, not before it', () => {
    const summary = {
      hosts: ['sw-1', 'sw-2'],
      nodes: { [APPLY]: { ok_hosts: ['sw-1', 'sw-2'] } },
      outcome: {},
      failures: [],
      unreachable: [],
      stoppedEarly: true,
      work: {
        told: true as const,
        steps: { [VERIFY]: [{ hosts: ['sw-1'], first: 3, last: 4, cut: true as const }] },
      },
    };
    const sets = hostSets({ summary }, NODES, true, EDGES);
    expect(sets.stopped).toEqual([
      { host: 'sw-1', node: VERIFY, title: 'Verify', inside: true },
      { host: 'sw-2', node: VERIFY, title: 'Verify' },
    ]);
    expect(outcomeLine(sets)).toBe(
      'Neither host went well: 2 stopped before the end (1 in Verify, 1 before Verify)',
    );
    // A run kept from before does not tell, so it says no more than it did.
    const { work: _, ...older } = summary;
    expect(outcomeLine(hostSets({ summary: older }, NODES, true, EDGES))).toBe(
      'Neither host went well: 2 stopped before the end (before Verify)',
    );
  });

  it('AFD-375: the engine says a failure pause stop: failed hosts failed, others after', () => {
    const view = {
      summary: {
        hosts: ['sw-1', 'sw-2', 'sw-3'],
        nodes: {},
        outcome: {},
        failures: [],
        unreachable: [],
        stoppedEarly: false,
      },
      step: {
        stopped: {
          node: APPLY,
          after: true,
          hosts: ['sw-1', 'sw-3'],
          failed: [{ host: 'sw-2', task: '[apply-config] Push', msg: 'denied' }],
        },
      },
    };
    const sets = hostSets(view, NODES, true, EDGES);
    expect(sets.failed).toEqual([
      {
        host: 'sw-2',
        node: APPLY,
        title: 'Apply config',
        task: '[apply-config] Push',
        msg: 'denied',
      },
    ]);
    expect(sets.stopped.map((s) => [s.host, s.after])).toEqual([
      ['sw-1', true],
      ['sw-3', true],
    ]);
    expect(outcomeLine(sets)).toBe(
      'None of the 3 hosts went well: 1 failed at Apply config, 2 stopped before the end (after Apply config)',
    );
  });

  it('says a run whose hosts all went well, or all did not', () => {
    const well = hostSets(
      {
        summary: { hosts: ['a', 'b'], nodes: { [VERIFY]: { ok_hosts: ['a', 'b'] } }, outcome: {} },
      },
      NODES,
      false,
      EDGES,
    );
    expect(outcomeLine(well)).toBe('All 2 hosts went well');
    const bad = hostSets({ summary: { hosts: ['a'], outcome: {}, unreachable: ['a'] } }, NODES);
    expect(outcomeLine(bad)).toBe('The host did not go well: 1 unreachable');
    expect(outcomeLine(hostSets(undefined))).toBeUndefined();
  });
});

// AFS-438 (test/contract/relaunch-reasons.json): one reason a host; only failures are ticked.
describe('what Ansible itself decided about a host', () => {
  const summary = {
    ...VIEW.summary,
    hosts: [h1, h2, h3],
    outcome: {},
    unreachable: [],
    problems: {},
    nodes: { [APPLY]: { ok_hosts: [h1, h2] }, [VERIFY]: { ok_hosts: [h1] } },
  };

  it('a host Ansible gave up on with another one stopped, though the run went on (R1T2-2)', () => {
    const sets = hostSets(
      { summary: { ...summary, hosts: [h1, h2], dropped: [h2] } },
      NODES,
      false,
      EDGES,
    );
    expect(sets.stopped).toEqual([{ host: h2, node: VERIFY, title: 'Verify' }]);
    expect(sets.notOk).toEqual([h2]);
  });

  it('a host of a step’s own target failed at that step (R1T2-5)', () => {
    const problems = { [APPLY]: { [h3]: { task: 'drain', status: 'failed', msg: 'busy' } } };
    const sets = hostSets(
      { summary: { ...summary, problems, targetFailed: { [APPLY]: [h3] } } },
      NODES,
    );
    expect(sets.failed).toEqual([
      { host: h3, node: APPLY, title: 'Apply config', task: 'drain', msg: 'busy' },
    ]);
    expect(sets.handled).toEqual([]);
  });
});

describe('reasons to run a host again', () => {
  const sets: HostSets = {
    total: 6,
    failed: [
      { host: 'sw-01', node: 'apply', title: 'Apply config' },
      { host: 'sw-02', node: 'apply', title: 'Apply config' },
      { host: 'sw-03', node: 'gate', notApproved: 'rejected' },
    ],
    unreachable: [{ host: 'sw-04' }],
    stopped: [{ host: 'sw-05', node: 'verify' }],
    handled: [{ host: 'sw-06', node: 'apply' }],
    notOk: ['sw-01', 'sw-02', 'sw-03', 'sw-04', 'sw-05'],
  };
  const codes = (r: ReturnType<typeof reasonsOf>) =>
    Object.fromEntries(r.map((x) => [x.code, [x.preselected, x.hosts.map((h) => h.host)]]));

  it('case 5: a failed host among rolled-back ones is the only one offered ticked', () => {
    const back = new Map([
      ['sw-02', 'verified' as const],
      ['sw-06', 'not verified' as const],
    ]);
    expect(codes(reasonsOf(sets, back))).toEqual({
      failed: [true, ['sw-01']],
      unreachable: [true, ['sw-04']],
      stopped: [false, ['sw-05']],
      'rolled-back': [false, ['sw-02']],
      'recovery-failed': [false, ['sw-06']],
      'not-approved': [false, ['sw-03']],
    });
  });

  it('case 2: rejected, rolled back and stopped hosts preselect nothing; a lost run says who did not finish', () => {
    const only: HostSets = { ...sets, failed: [sets.failed[2] as HostAt], unreachable: [] };
    const reasons = reasonsOf(only, new Map([['sw-06', 'verified' as const]]), ['sw-07']);
    expect(reasons.filter((r) => r.preselected)).toEqual([]);
    expect(hostsOfReasons(reasons, PRESELECTED)).toEqual([]);
    expect(codes(reasons)['not-reached']).toEqual([false, ['sw-07']]);
    expect(hostsOfReasons(reasons, ['not-approved', 'rolled-back'])).toEqual(['sw-06', 'sw-03']);
  });
});

describe('limit file', () => {
  it('writes plain names as they are, and special ones as anchored patterns', () => {
    expect(limitLine('leaf-01.lab.example')).toBe('leaf-01.lab.example');
    expect(limitLine('2001:db8::1')).toBe('2001:db8::1');
    expect(limitLine('fw,a')).toBe('fw,a');
    expect(limitLine('localhost')).toBe('localhost');
    // A plain "!x" or "&x" would run every host of the inventory.
    expect(limitLine('!bang')).toBe('~^\\!bang$');
    expect(limitLine('&amp')).toBe('~^\\&amp$');
    expect(limitLine('@at')).toBe('~^\\@at$');
    expect(limitLine('~tilde')).toBe('~^\\~tilde$');
    expect(limitLine('web*1')).toBe('~^web\\*1$');
    expect(limitLine('q?x')).toBe('~^q\\?x$');
    expect(limitLine('r[1]')).toBe('~^r\\[1\\]$');
    expect(limitLine(' pad')).toBe('~^\\ pad$');
    expect(limitFile(['a', '!b'])).toBe('a\n~^\\!b$\n');
  });
});

describe('what a host limit changes', () => {
  it('says steps on other hosts, run_once, and percentages and batches', () => {
    const nodes = [
      {
        id: 'n1',
        key: 'report',
        title: 'Collect report',
        type: 'task',
        settings: { inventory_target: 'localhost' },
      },
      {
        id: 'n2',
        key: 'once',
        title: 'Open ticket',
        type: 'task',
        impl: { keywords: { run_once: true } },
      },
      { id: 'n3', key: 'up', title: 'Upgrade', type: 'subflow', settings: { rolling: '25%' } },
      { id: 'n4', key: 'ok', title: 'Change board', type: 'approval' },
    ];
    expect(limitRisks(nodes)).toEqual([
      'Collect report runs on localhost: the host limit skips it unless localhost is one of the hosts',
      'Open ticket runs once (run_once): only on these hosts, and it sees only them',
      'Failure percentages and rolling batches (Upgrade) count only the hosts in the limit',
    ]);
    expect(approvalTitles(nodes)).toEqual(['Change board']);
    expect(limitRisks(NODES)).toEqual([
      'Failure percentages and rolling batches (Upgrade) count only the hosts in the limit',
    ]);
  });
});

// AFS-256: what the real engine (1.2.0-rc.2, afd-ee:2.19) recorded for each way a run ends, kept by
// hostSetsDocker.test.ts (AFS_CAPTURE_VIEWS=1): the sets and the line read from those records.
describe('host sets of real runs (AFS-256)', () => {
  const fixtures = join(__dirname, '../fixtures');
  const flow = (file: string) =>
    parse(readFileSync(join(fixtures, file), 'utf8')) as { nodes: FlowStep[]; edges: FlowEdge[] };
  const edge = flow('edge-baseline.flow.yaml');
  const gate = flow('gate-baseline.flow.yaml');
  const hello = flow('hello.flow.yaml');
  const real = (name: string, doc = edge) => {
    const kept = JSON.parse(readFileSync(join(fixtures, 'runs', `${name}.json`), 'utf8')) as {
      state: string;
      view: ViewOfHosts;
    };
    const sets = hostSets(kept.view, doc.nodes, kept.state === 'cancelled', doc.edges);
    return { sets, line: outcomeLine(sets), view: kept.view };
  };
  const ALL = ['sw-edge-01', 'sw-edge-02', 'sw-edge-03', 'sw-edge-04'];

  it('Stop at a failure pause: the failed host failed at the step, counted once, never a host with no name', () => {
    const { sets, line, view } = real('stop-at-failure');
    // The engine names the hosts that failed at the pause.
    expect(view.step?.stopped?.failed).toEqual(['sw-edge-02']);
    expect(sets.total).toBe(4);
    expect(sets.notOk).toEqual(ALL);
    expect(sets.failed).toEqual([
      {
        host: 'sw-edge-02',
        node: '01JEDGN0000000000000000002',
        title: 'Push baseline',
        task: '[push] Push baseline',
        msg: 'The baseline did not apply',
      },
    ]);
    expect(sets.stopped.map((h) => [h.host, h.title, h.after])).toEqual([
      ['sw-edge-01', 'Push baseline', true],
      ['sw-edge-03', 'Push baseline', true],
      ['sw-edge-04', 'Push baseline', true],
    ]);
    expect(line).toBe(
      'None of the 4 hosts went well: 1 failed at Push baseline, 3 stopped before the end (after Push baseline)',
    );
    expect(chosenHosts(sets, 'not-ok')).toEqual(ALL);
  });

  it('AFS-322: Stop at a failure pause: a host Ansible could not reach there is unreachable, not stopped', () => {
    const { view } = real('stop-at-failure');
    const PUSH = '01JEDGN0000000000000000002';
    const s = view.summary as NonNullable<ViewOfHosts['summary']>;
    const gone: ViewOfHosts = {
      ...view,
      summary: {
        ...s,
        hosts: [...(s.hosts ?? []), 'fw-gone'],
        nodes: { [PUSH]: { ...s.nodes?.[PUSH], unreachable: ['fw-gone'] } },
        problems: {
          [PUSH]: {
            ...s.problems?.[PUSH],
            'fw-gone': {
              task: '[push] Push baseline',
              status: 'unreachable',
              msg: 'ssh: connect to host 192.0.2.1 port 22: Connection timed out',
            },
          },
        },
      },
      step: {
        ...view.step,
        stopped: {
          ...view.step?.stopped,
          hosts: [...(view.step?.stopped?.hosts ?? []), 'fw-gone'],
        },
      },
    };
    const sets = hostSets(gone, edge.nodes, true, edge.edges);
    expect(sets.unreachable.map((h) => [h.host, h.title])).toEqual([['fw-gone', 'Push baseline']]);
    expect(sets.stopped.map((h) => h.host)).toEqual(['sw-edge-01', 'sw-edge-03', 'sw-edge-04']);
    expect(outcomeLine(sets)).toBe(
      'None of the 5 hosts went well: 1 failed at Push baseline, 1 unreachable, 3 stopped before the end (after Push baseline)',
    );
    // Its unreachable port wired on to another step: it went on, and stopped there like the others.
    const wiredOn = [
      ...edge.edges,
      {
        from: { node: PUSH, port: 'unreachable' },
        to: { node: '01JEDGN0000000000000000004', port: 'in' },
      },
    ];
    expect(droppedUnreachable(gone, edge.nodes, wiredOn)).toEqual([]);
  });

  it('Retry, then Stop, every host failing: each failed at the step', () => {
    const { sets, line } = real('retry-stop-all');
    expect(sets.total).toBe(4);
    expect(sets.failed.map((h) => h.host)).toEqual(ALL);
    expect(sets.stopped).toEqual([]);
    expect(line).toBe('None of the 4 hosts went well: 4 failed at Push baseline');
  });

  it('Retry, Step past the failure, Stop: the failed host stopped on its way to Rollback', () => {
    const { sets, line } = real('retry-step-stop');
    expect(sets.notOk).toEqual(ALL);
    expect(sets.stopped.map((h) => [h.host, h.title, !!h.after])).toEqual([
      ['sw-edge-01', 'Validate', false],
      ['sw-edge-02', 'Rollback', false],
      ['sw-edge-03', 'Validate', false],
      ['sw-edge-04', 'Validate', false],
    ]);
    expect(line).toBe(
      'None of the 4 hosts went well: 4 stopped before the end (3 before Validate, 1 before Rollback)',
    );
  });

  it('Stop before the first step: the hosts waiting there', () => {
    const { sets, line } = real('stop-before-first');
    expect(sets.total).toBe(4);
    expect(line).toBe(
      'None of the 4 hosts went well: 4 stopped before the end (before Push baseline)',
    );
  });

  it('Stop while it waits for an approval: the host stopped at it, it did not go well', () => {
    const { sets, line } = real('stop-at-approval', gate);
    expect(sets.notOk).toEqual(['localhost']);
    expect(sets.stopped).toEqual([
      {
        host: 'localhost',
        node: '01JGATN0000000000000000003',
        title: 'Change approval',
        waiting: true,
      },
    ]);
    expect(line).toBe('The host did not go well: 1 stopped before the end (at Change approval)');
  });

  it('a rejected run: its host was not approved at the approval', () => {
    const { sets, line } = real('rejected', gate);
    expect(sets.failed).toEqual([
      {
        host: 'localhost',
        node: '01JGATN0000000000000000003',
        title: 'Change approval',
        notApproved: 'rejected',
      },
    ]);
    expect(line).toBe('The host did not go well: 1 not approved at Change approval');
    // AFS-309: it is one of the hosts that did not go well: a run again of them asks again.
    expect(chosenHosts(sets, 'not-ok', false)).toEqual(['localhost']);
  });

  it('a host Ansible could not reach is unreachable, not failed', () => {
    const { sets, line } = real('unreachable', hello);
    expect(sets.unreachable.map((h) => [h.host, h.title])).toEqual([
      ['c6-ghost', 'Check the host answers'],
    ]);
    expect(sets.failed).toEqual([]);
    expect(line).toBe('1 of 2 hosts did not go well: 1 unreachable');
  });

  it('never takes a host with no name, whatever an engine says', () => {
    const sets = hostSets(
      {
        summary: { hosts: ['a', ''], nodes: {}, outcome: {}, failures: [], unreachable: [] },
        step: {
          stopped: { node: APPLY, after: true, hosts: ['a'], failed: [null, '', 'b'] as never },
        },
      },
      NODES,
      true,
      EDGES,
    );
    expect(sets.total).toBe(2);
    expect(sets.notOk).toEqual(['a', 'b']);
  });
});
