// AFS-147: how a run that ended says why, in plain words.
import type { RunView } from '@ansible-flow/core/protocol';
import { describe, expect, it } from 'vitest';
import {
  beforeAnyTask,
  exitWords,
  failedWhy,
  noHostWhy,
  pathOf,
  plainStepLine,
  saysMissing,
  skippedTarget,
  stoppedBy,
  titleOf,
} from '../../src/server/runs/words';

const nodes = [
  { id: 'n1', key: 'precheck', title: 'Pre-checks' },
  { id: 'n2', key: 'upgrade', title: 'Upgrade', subflow: { nodes: [{ id: 'n3', key: 'reboot' }] } },
];
const view = (summary: Partial<NonNullable<RunView['summary']>>): RunView =>
  ({
    id: 'r',
    mode: 'real',
    state: 'done',
    startedAt: '2026-11-18T09:00:00Z',
    summary: { hosts: [], nodes: {}, outcome: {}, failures: [], unreachable: [], ...summary },
  }) as RunView;

describe('a run in words (AFS-147)', () => {
  it('names the targets Ansible skipped', () => {
    expect(
      skippedTarget('[WARNING]: Could not match supplied host pattern, ignoring: nosuchhost'),
    ).toBe('nosuchhost');
    expect(skippedTarget('ok: [fw-edge-01]')).toBeUndefined();
  });

  it('finds a step by its id, in a subflow too', () => {
    expect(titleOf(nodes, 'n1')).toBe('Pre-checks');
    expect(titleOf(nodes, 'n3')).toBe('reboot');
    expect(titleOf(nodes, 'nope')).toBeUndefined();
  });

  it('says why no host ran: the limit, the targets, the inventory', () => {
    expect(noHostWhy({ targets: ['all'], inventory: 'inventory.ini' })).toBe(
      'No host ran: all has no hosts in the inventory inventory.ini',
    );
    expect(noHostWhy({ targets: ['sw-edge-01'], limit: 'nosuchhost' })).toBe(
      'No host ran: the limit nosuchhost matched none of the targets (sw-edge-01) in the inventory',
    );
    // Every target was skipped: the limit is not the reason.
    expect(noHostWhy({ targets: ['ghost'], limit: 'ghost', skipped: ['ghost'] })).toMatch(
      /none of the targets \(ghost\) is in the inventory/,
    );
  });

  it('names only what the inventory does not have (AFS-571)', () => {
    // A group that is there, with no hosts in it.
    expect(noHostWhy({ targets: ['spare'] })).toBe(
      'No host ran: spare has no hosts in the inventory',
    );
    expect(noHostWhy({ targets: ['spare', 'ghost'], skipped: ['ghost'] })).toBe(
      'No host ran: ghost is not in the inventory, and spare has no hosts there',
    );
    // Run again for one host that is gone: the others are there, and were not asked for.
    expect(
      noHostWhy({ targets: ['fw-01', 'fw-02'], limitHosts: ['fw-02'], skipped: ['fw-02'] }),
    ).toBe('No host ran: fw-02 is not in the inventory');
  });

  it('a group without hosts is there, whatever held the run to it (AFS-569)', () => {
    const words = 'No host ran: spare has no hosts in the inventory hosts.yml';
    const run = { targets: ['edge', 'spare'], inventory: 'hosts.yml' };
    expect(noHostWhy({ ...run, limitHosts: ['spare'] })).toBe(words);
    expect(noHostWhy({ ...run, limit: 'spare' })).toBe(words);
    expect(noHostWhy({ ...run, limitHosts: ['fw-09'] })).toMatch(/held to \(fw-09\) is one of/);
    expect(noHostWhy({ ...run, limit: 'core' })).toMatch(/the limit core matched none/);
  });

  it('a name that is gone is said once (AFS-566)', () => {
    const gone = ['edge'];
    expect(saysMissing(noHostWhy({ targets: ['edge'], skipped: gone }), gone)).toBe(true);
    expect(saysMissing(noHostWhy({ targets: ['edge', 'a'], skipped: gone }), gone)).toBe(true);
    expect(saysMissing('No host ran: the limit edge matched none of the targets', gone)).toBe(
      false,
    );
    expect(saysMissing('1 of 2 hosts failed at edge', gone)).toBe(false);
  });

  it('a run that ended before any task says no device is half-way (AFS-571)', () => {
    const lines = (...kinds: string[]) => kinds.map((k) => JSON.stringify({ event: k })).join('\n');
    expect(beforeAnyTask(lines('start', 'play'), 4)).toBe(true);
    expect(beforeAnyTask(lines('start', 'play', 'host'), 4)).toBe(false);
    expect(beforeAnyTask(lines('start', 'play', 'result'), 1)).toBe(false);
    // Killed: its last lines may be missing.
    expect(beforeAnyTask(lines('start', 'play'), 137)).toBe(false);
    expect(beforeAnyTask('', 4)).toBe(false);
  });

  it('names the controller beside the devices, and does not count it (AFS-571)', () => {
    const note = { id: 'n9', title: 'Note', settings: { inventory_target: 'localhost' } };
    const failed = view({
      hosts: ['fw-01', 'fw-02', 'localhost'],
      outcome: { 'fw-01': 'Failed', 'fw-02': 'Failed' },
      problems: { n9: { localhost: { task: '[note] Note', status: 'failed' } } } as never,
      nodes: { n9: { failed_hosts: ['fw-01', 'fw-02'] } } as never,
    });
    const own = { ...failed, summary: { ...failed.summary, targetFailed: { n9: ['localhost'] } } };
    expect(failedWhy(own as RunView, [...nodes, note], undefined)).toMatch(
      /^2 of 2 hosts failed.*, and the controller \(localhost\) at Note$/,
    );
    const alone = { ...own, summary: { ...own.summary, outcome: {} } };
    expect(failedWhy(alone as RunView, [...nodes, note], undefined)).toBe(
      'The controller (localhost) failed at Note',
    );
    // AFS-571: as a play of an imported playbook, which it goes through itself.
    const settings = { inventory_target: 'localhost', target_mode: 'play' };
    const play = {
      id: 'n8',
      title: 'Report',
      settings,
      subflow: { nodes: [{ id: 'n9', title: 'Note' }] },
    };
    const report = {
      ...own,
      summary: {
        ...own.summary,
        targetFailed: { n8: ['localhost'] },
        nodes: { n8: { failed_hosts: ['fw-01', 'fw-02'] }, n9: { failed_hosts: ['localhost'] } },
      },
    };
    expect(failedWhy(report as never, [...nodes, play] as never, undefined)).toMatch(
      /^2 of 2 hosts failed.*, and the controller \(localhost\) at Note$/,
    );
    // Where the run is for localhost, it is a device.
    const local = view({ hosts: ['localhost'], outcome: { localhost: 'Failed' } });
    expect(failedWhy(local, [note], undefined)).toMatch(/^1 of 1 host failed/);
  });

  it('says a failed task in words, not its whole result (AFS-571)', () => {
    expect(
      exitWords(
        2,
        'fatal: [fw-01]: FAILED! => {"changed": true, "cmd": "x", "msg": "non-zero return code", "rc": 1}',
      ),
    ).toBe('One or more hosts failed: fw-01: non-zero return code (Ansible ended with code 2)');
  });

  it('says how many hosts failed and where, then the exit code in words', () => {
    const failed = view({
      hosts: ['a', 'b', 'c', 'd'],
      failures: [{ host: 'b', node: 'n1', task: 'check' }] as never,
    });
    expect(failedWhy(failed, nodes, 2)).toBe(
      '1 of 4 hosts failed at Pre-checks (Ansible ended with code 2: one or more hosts failed)',
    );
    // AFS-170: a code with no known meaning is said as it is; no code, nothing.
    expect(failedWhy(failed, nodes, 7)).toBe(
      '1 of 4 hosts failed at Pre-checks (Ansible ended with code 7)',
    );
    expect(failedWhy(failed, nodes, undefined)).toBe('1 of 4 hosts failed at Pre-checks');
    expect(failedWhy(failed, nodes, 1)).toBe(
      '1 of 4 hosts failed at Pre-checks (Ansible ended with code 1: Ansible stopped on an error)',
    );
    expect(failedWhy(view({ hosts: ['a'] }), nodes, 2)).toBe(
      'One or more hosts failed (Ansible ended with code 2)',
    );
  });

  it('names hosts that could not be reached', () => {
    const v = view({
      hosts: ['a', 'b', 'c'],
      outcome: { b: 'unreachable' } as never,
      unreachable: ['b'],
    });
    expect(failedWhy(v, nodes, 4)).toBe(
      '1 of 3 hosts could not be reached: b (Ansible ended with code 4: one or more hosts could not be reached)',
    );
    // Beside hosts that failed too: the code says the same.
    const both = view({
      hosts: ['a', 'b', 'c'],
      failures: [{ host: 'a', node: 'n1', task: 'check' }] as never,
      unreachable: ['b'],
    });
    expect(failedWhy(both, nodes, 4)).toBe(
      '1 of 3 hosts failed at Pre-checks, 1 could not be reached (b) (Ansible ended with code 4: one or more hosts could not be reached)',
    );
  });

  it('names the step whose own target failed (AFD-559)', () => {
    const v = view({
      hosts: ['fw-01', 'sw-edge-01'],
      problems: { n1: { 'sw-edge-01': { task: 'drain', status: 'failed' } } } as never,
      targetFailed: { n1: ['sw-edge-01'] },
    } as never);
    expect(failedWhy(v, nodes, 2)).toMatch(/^1 of 2 hosts failed at Pre-checks/);
  });
});

describe('Ansible exit codes in words (AFS-167)', () => {
  it.each([
    [1, 'Ansible stopped on an error (Ansible ended with code 1)'],
    [2, 'One or more hosts failed (Ansible ended with code 2)'],
    [3, 'One or more hosts could not be reached (Ansible ended with code 3)'],
    [
      4,
      'Ansible could not read the playbook or the inventory, or found no host to run on (Ansible ended with code 4)',
    ],
    [5, 'Ansible was given options it does not accept (Ansible ended with code 5)'],
    [99, 'The run was interrupted (Ansible ended with code 99)'],
    [250, 'Ansible stopped on an unexpected error (Ansible ended with code 250)'],
  ])('code %i', (rc, words) => {
    expect(exitWords(rc)).toBe(words);
    // A run with no summary says the same, as do mails and the API (they carry the run's error).
    expect(failedWhy({ ...view({}), summary: undefined } as RunView, nodes, rc)).toBe(words);
  });

  it('adds the last error Ansible wrote, which names the file or the host', () => {
    expect(exitWords(4, "ERROR! the role 'baseline' was not found in /runner/project/roles")).toBe(
      "Ansible could not read the playbook or the inventory, or found no host to run on: the role 'baseline' was not found in /runner/project/roles (Ansible ended with code 4)",
    );
    expect(exitWords(3, 'fatal: [sw-edge-01]: UNREACHABLE! => {"msg": "timed out"}')).toBe(
      'One or more hosts could not be reached: fatal: [sw-edge-01]: UNREACHABLE! => {"msg": "timed out"} (Ansible ended with code 3)',
    );
  });

  it('an unknown code, or none, as it is', () => {
    // AFS-516: what it said before something killed it is not why.
    const earlier = 'fatal: [sw-edge-01]: FAILED! => {"cmd": "mkdir /srv/new"}';
    expect(exitWords(137, earlier)).toBe('Ansible was killed (Ansible ended with code 137)');
    expect(exitWords(143, earlier)).not.toContain('fatal');
    expect(exitWords(99, earlier)).not.toContain('fatal');
    expect(exitWords(250, earlier)).toContain('fatal');
    expect(exitWords(7)).toBe('Ansible ended with code 7');
    expect(exitWords(7, '[ERROR]: something')).toBe('Ansible ended with code 7: something');
    expect(exitWords(undefined)).toBe('Ansible ended without an exit code');
  });

  it('says who stopped a run and during which step', () => {
    expect(stoppedBy('Stopped on request during Upgrade', 'Dana Whitfield')).toBe(
      'Stopped by Dana Whitfield during Upgrade',
    );
    expect(stoppedBy('Stopped on request', undefined)).toBe('Stopped on request');
  });
});

describe('AFS-205: step-by-step words', () => {
  it('names a step inside a subflow by its path', () => {
    expect(pathOf(nodes, 'n3')).toBe('Upgrade › reboot');
    expect(pathOf(nodes, 'n1')).toBe('Pre-checks');
    expect(pathOf(nodes, 'nx')).toBeUndefined();
  });

  it("says a pause once in plain words: an older designer's line is put in the pages' words", () => {
    expect(
      plainStepLine(
        'AFD: paused before [facts] Read a few facts (1 host(s)); waiting for the driver',
      ),
    ).toBe('Paused before Read a few facts: 1 host waits for Step, Continue or Stop');
    expect(plainStepLine('AFD: paused before [x] Push (3 host(s)); waiting for the driver')).toBe(
      'Paused before Push: 3 hosts wait for Step, Continue or Stop',
    );
    expect(plainStepLine('[WARNING]: AFD: nobody answered within 60 s; the run stops')).toBe(
      'Nobody answered the pause for 60 s: the run stops here',
    );
    expect(plainStepLine('TASK [ping] ****')).toBe('TASK [ping] ****');
  });
});
