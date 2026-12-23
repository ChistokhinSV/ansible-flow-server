// AFS-439: what is known of each device's effect after a run, apart from what Ansible reported.
import type { RunSummary } from '@ansible-flow/core/run/events';
import type { HostOutcome } from '@ansible-flow/core/run/outcome';
import { describe, expect, it } from 'vitest';
import { effectsOf } from '../../src/server/runs/effect';

type Doc = Parameters<typeof effectsOf>[0];
const step = (id: string, impl: object) => ({ id, key: id, title: id, type: 'task', impl });
const doc = {
  format: 2,
  flow: { name: 'NTP change', version: 1 },
  nodes: [
    { id: 'start', key: 'start', title: 'Start', type: 'start' },
    step('set-ntp', { kind: 'module', ref: 'cisco.ios.ios_ntp_global' }),
    step('save', {
      kind: 'module',
      ref: 'cisco.ios.ios_command',
      keywords: { check_mode: false },
    }),
    step('tidy', { kind: 'module', ref: 'ansible.builtin.shell' }),
  ],
  edges: [],
} as unknown as Doc;

const summary = (s: Partial<RunSummary>): RunSummary => ({
  nodes: {},
  outcome: {},
  failures: [],
  unreachable: [],
  hosts: ['fw-01'],
  stoppedEarly: false,
  changed: {},
  ...s,
});
const host = (o: Partial<HostOutcome> = {}): HostOutcome => ({
  name: 'fw-01',
  outcome: 'not changed',
  ok: true,
  putBack: false,
  ...o,
});
const passed = (...ids: string[]) =>
  Object.fromEntries(ids.map((id) => [id, { ok_hosts: ['fw-01'] }]));

describe('AFS-439: effect on the device', () => {
  it('a check whose module step reported a change expects no effect (case #1)', () => {
    const s = summary({ nodes: passed('set-ntp'), changed: { 'set-ntp': ['fw-01'] } });
    expect(effectsOf(doc, s, 'check')(host({ outcome: 'changed' }))).toBe('none expected');
  });

  it('a real change nothing verified is unknown; no change reported is none expected', () => {
    const changed = summary({ nodes: passed('set-ntp'), changed: { 'set-ntp': ['fw-01'] } });
    expect(effectsOf(doc, changed, 'real')(host({ outcome: 'changed' }))).toBe('unknown');
    const same = summary({ nodes: passed('set-ntp') });
    expect(effectsOf(doc, same, 'real')(host())).toBe('none expected');
  });

  it('a step that runs for real in a check counts its reported change', () => {
    const s = summary({ nodes: passed('save'), changed: { save: ['fw-01'] } });
    expect(effectsOf(doc, s, 'check')(host({ outcome: 'changed' }))).toBe('unknown');
    expect(effectsOf(doc, summary({ nodes: passed('save') }), 'check')(host())).toBe(
      'none expected',
    );
  });

  it('a shell step is unknown even with no change reported, unless it was skipped', () => {
    const ran = summary({ nodes: passed('tidy') });
    expect(effectsOf(doc, ran, 'check')(host())).toBe('unknown');
    const skipped = summary({ nodes: passed('tidy'), skipped: { tidy: ['fw-01'] } });
    expect(effectsOf(doc, skipped, 'real')(host())).toBe('none expected');
  });

  it('a run that does not say what changed never reads none expected for a real step', () => {
    const s = summary({ nodes: passed('set-ntp'), changed: undefined });
    expect(effectsOf(doc, s, 'real')(host({ outcome: 'went well' }))).toBe('unknown');
  });

  it('a failure or a stop inside a real step is unknown; unreachable there is not', () => {
    const s = summary({ nodes: {} });
    const at = { id: 'set-ntp', key: 'set-ntp', title: 'set-ntp' };
    const effect = effectsOf(doc, s, 'real');
    expect(effect(host({ outcome: 'failed', ok: false, step: at }))).toBe('unknown');
    expect(effect(host({ outcome: 'stopped', ok: false, step: at }))).toBe('unknown');
    expect(effect(host({ outcome: 'unreachable', ok: false, step: at }))).toBe('none expected');
    expect(effect(host({ outcome: 'not reached', ok: false }))).toBe('none expected');
  });

  it('a verified recovery is verified; any other rollback is unknown', () => {
    const effect = effectsOf(doc, summary({}), 'real');
    expect(effect(host({ rolledBack: true, recovery: 'verified' }))).toBe('verified');
    expect(effect(host({ rolledBack: true, recovery: 'not verified' }))).toBe('unknown');
  });
});
