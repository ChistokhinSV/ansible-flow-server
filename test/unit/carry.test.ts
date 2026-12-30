// A secret in what a run keeps at an approval: never kept, and never replaced by ******** on a
// device. Devices keep their names wherever a run or a launch goes on with them.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { resumedCarry, vetCarried } from '../../src/server/runs/carry';
import { hide } from '../../src/server/runs/hide';
import { maskEvents, maskInventory } from '../../src/server/runs/hideRun';

/** The approval flow, with a result of its first step that a step behind the approval reads. */
function flow(reads: string): FlowDocument {
  const doc = parse(
    readFileSync(join(__dirname, '../fixtures/approval.flow.yaml'), 'utf8'),
  ) as FlowDocument;
  const node = (key: string) => doc.nodes.find((n) => n.key === key) as FlowDocument['nodes'][0];
  Object.assign(node('check'), {
    outputs: { line: { type: 'string', from: 'impl.register.msg' } },
    impl: { kind: 'module', ref: 'ansible.builtin.debug', params: { msg: 'ready' } },
  });
  Object.assign(node('change'), {
    inputs: { x: { type: 'string', from: 'check.line' } },
    impl: { kind: 'module', ref: 'ansible.builtin.debug', params: { msg: reads } },
  });
  return doc;
}
const kept = (result: object, more: object = {}, waiting = ['cisco-sw1']) => ({
  afd_hostsets: { flow_gate_waiting: waiting },
  afd_gate_empty: false,
  afd_carried: { 'cisco-sw1': { check_result: result } },
  ...more,
});
const nothing = { carried: [], stats: [], hosts: [] };

describe('what a run keeps at an approval', () => {
  it('stops for a masked value that a later step reads, and names both steps and the output', () => {
    const { stop } = vetCarried(flow('{{ x }}'), 'start', kept({ msg: 'key ********' }));
    expect(stop).toMatch(/before the approval: "Apply the change".*output line of "Check the/);
  });

  it('leaves a masked value out that nothing reads', () => {
    const vetted = vetCarried(flow('hello'), 'start', kept({ msg: 'key ********', rc: 0 }));
    expect(vetted).toEqual({ carried: kept({ rc: 0 }, { afd_held: nothing }) });
    // Looked at once: stars a device printed itself are its own words from then on.
    expect(resumedCarry(flow('{{ x }}'), 'start', vetted.carried)).toEqual(vetted);
  });

  it('stops for a masked device name, also at an approval opened before', () => {
    const old = kept({}, {}, ['********-sw1']);
    expect(vetCarried(flow('hello'), 'start', old).stop).toContain('(********-sw1)');
    expect(resumedCarry(flow('hello'), 'start', old).stop).toContain('after the approval');
  });

  it('stops for data of set_stats with number keys that a later step reads (AFD-560)', () => {
    const carried = { vlans: { 10: 'a' }, afd_held: { ...nothing, changed: ['vlans'] } };
    expect(vetCarried(flow('{{ vlans[10] }}'), 'start', carried).stop).toMatch(
      /"Apply the change".*reads vlans.*keys that are numbers/,
    );
    expect(vetCarried(flow('hello'), 'start', carried).stop).toBeUndefined();
    expect(vetCarried(undefined, 'start', carried).stop).toContain('vlans');
  });

  it('a value kept as YAML too goes whole when a part of it is a secret (AFD-560)', () => {
    const vars = {
      ports: { 443: 'https', 8443: 's3cret-word' },
      vlans: { 10: 'users' },
      afd_exact: { ports: '{443: https, 8443: s3cret-word}', vlans: '{10: users}' },
    };
    const line = JSON.stringify({
      event: 'stats',
      custom: { afd_carried: { 'fw-01': vars }, afd_held: nothing },
    });
    const { custom } = JSON.parse(maskEvents(line, (t) => t.replaceAll('s3cret-word', '********')));
    expect(custom.afd_carried['fw-01']).toEqual({
      vlans: { 10: 'users' },
      afd_exact: { vlans: '{10: users}' },
    });
    expect(custom.afd_held.carried).toEqual([['fw-01', 'ports']]);
  });

  it('stops for any masked value when the flow cannot be read', () => {
    expect(vetCarried(undefined, 'start', kept({ msg: '********' })).stop).toBeTruthy();
    expect(vetCarried(undefined, 'start', kept({ msg: 'ok' })).stop).toBeUndefined();
  });

  it('counts a secret only this server knows, whichever engine kept it', () => {
    const line = (custom: object) => `${JSON.stringify({ event: 'stats', custom })}`;
    const custom = (from: object) =>
      JSON.parse(maskEvents(line(from), (t) => hide(t, ['Fict-Token-9']))).custom;
    const values = { msg: 'use Fict-Token-9', rc: 0, said: 'password ********' };
    const now = custom(kept(values, { afd_held: nothing }));
    expect(now).toEqual(
      kept(
        { rc: 0, said: 'password ********' },
        { afd_held: { ...nothing, carried: [['cisco-sw1', 'check_result', 'msg']] } },
      ),
    );
    for (const c of [now, custom(kept(values))])
      expect(vetCarried(flow('{{ x }}'), 'start', c).stop).toContain('output line');
  });
});

describe('masking', () => {
  it('hides a secret as a URL holds it, with its slashes as they are too', () => {
    for (const text of [
      'Fict/pass word(9)',
      'Fict%2Fpass%20word%289%29',
      'Fict/pass%20word%289%29',
    ])
      expect(hide(`https://192.0.2.1/?p=${text}&x=1`, ['Fict/pass word(9)'])).toBe(
        'https://192.0.2.1/?p=********&x=1',
      );
  });

  it("leaves the names in a worker's answer about an inventory: a launch goes on with them", () => {
    const answer = {
      facts: {
        sources: ['inventory/hosts.yaml'],
        count: 1,
        hosts: ['cisco-sw1'],
        unknown: [],
        uses: [{ declared: 'cisco', pattern: 'cisco', nodes: ['a'], prod: [] }],
        prod: [],
        vault: false,
        environment: 'ee',
      },
      groups: ['cisco'],
      groupHosts: { cisco: { count: 1, hosts: ['cisco-sw1'] } },
      limited: { pattern: 'cisco', hosts: ['cisco-sw1'], count: 1 },
      groupsError: 'login with cisco failed',
      environment: 'ee',
    };
    expect(maskInventory(answer, (t) => hide(t, ['cisco']))).toEqual({
      ...answer,
      groupsError: 'login with ******** failed',
    });
  });
});
