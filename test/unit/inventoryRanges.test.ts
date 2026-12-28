// R2T6-1: what Ansible 2.19 to 2.21 does with these host names, recorded from it: the hosts, or null
// where it refuses the file.
import { describe, expect, it } from 'vitest';
import { modelOfText } from '../../src/server/inventories/store';
import { rangeProblem, rangeProblems } from '../../src/server/inventory/ranges';

const ANSIBLE: Record<string, string[] | null> = {
  'sw-[01-04]': null,
  'sw[01:04]': ['sw01', 'sw02', 'sw03', 'sw04'],
  'sw[1:4]': ['sw1', 'sw2', 'sw3', 'sw4'],
  'sw[04:01]': [],
  'sw[01:4]': null,
  'sw[1:10]': ['sw1', 'sw2', 'sw3', 'sw4', 'sw5', 'sw6', 'sw7', 'sw8', 'sw9', 'sw10'],
  'sw[1:]': null,
  'sw[:3]': ['sw0', 'sw1', 'sw2', 'sw3'],
  'sw[a:c]': ['swa', 'swb', 'swc'],
  'sw[c:a]': null,
  'sw[C:a]': null,
  'sw[A:C]': ['swA', 'swB', 'swC'],
  'sw[a:3]': null,
  'sw[1:9:2]': ['sw1', 'sw3', 'sw5', 'sw7', 'sw9'],
  'sw[1:9:0]': null,
  'sw[1:9:x]': null,
  'sw[1:9:-1]': [],
  'sw[1:2:3:4]': null,
  'sw[]': null,
  'sw[1:2': null,
  'sw1:2]': ['sw1:2]'],
  'sw]1': ['sw]1'],
  'sw[1:2]-[a:b]': ['sw1-a', 'sw1-b', 'sw2-a', 'sw2-b'],
  'sw[1:2]-[3-4]': null,
  '[01:03]-sw': ['01-sw', '02-sw', '03-sw'],
  '[2001:db8::1]': null,
  '[::1]': null,
  'sw[ab:cd]': ['swa', 'swb', 'swc'],
  'sw[01:03:1]': ['sw01', 'sw02', 'sw03'],
  'sw[00:02]': ['sw00', 'sw01', 'sw02'],
  'sw[0:2]': ['sw0', 'sw1', 'sw2'],
  'sw[1:2][1:2]': ['sw11', 'sw12', 'sw21', 'sw22'],
  'sw[1,2]': null,
  'sw[1]': null,
  '192.0.2.[1:3]': ['192.0.2.1', '192.0.2.2', '192.0.2.3'],
  'sw|[1:2]': null,
  'sw[+1:3]': ['sw1', 'sw2', 'sw3'],
  'sw[1:_3]': null,
  'a:b': ['a:b'],
  'sw[-1:2]': ['sw-1', 'sw0', 'sw1', 'sw2'],
  'sw[09:10]': ['sw09', 'sw10'],
  'sw[9:10]': ['sw9', 'sw10'],
  'sw[099:100]': ['sw099', 'sw100'],
  'sw[a:c:2]': ['swa', 'swc'],
  'sw[1:3]]': ['sw1]', 'sw2]', 'sw3]'],
  'sw[[1:3]': null,
  'sw[a:zz]': null,
  '[1:2]': ['1', '2'],
  'sw[2:1]': [],
  'sw[ 1:3 ]': ['sw1', 'sw2', 'sw3'],
  'sw[1 : 3]': ['sw1', 'sw2', 'sw3'],
};

describe('host ranges', () => {
  it.each(Object.entries(ANSIBLE))(
    '%s is a problem only when Ansible refuses it',
    (name, hosts) => {
      expect(!!rangeProblem(name)).toBe(hosts === null);
    },
  );

  it('are named with their line, once, in YAML and in INI', async () => {
    const text =
      'all:\n  children:\n    access:\n      hosts:\n        sw-edge-01:\n        sw-[01-04]:\n        sw[01:03]:\n';
    const { model } = await modelOfText(text);
    expect(model.problems.map((p) => [p.line, p.message])).toEqual([
      [5, expect.stringContaining('sw-[01-04]: Ansible does not read this range')],
    ]);
    const ini =
      '[access]\nsw-edge-01\nsw-[01-04] vlan=7\n# x[1-2]\n[2001:db8::1]:22\n[access:vars]\nlist=[1,2]\n';
    expect(rangeProblems([{ path: 'hosts', text: ini }])).toMatchObject([
      { file: 'hosts', line: 2 },
    ]);
    expect(
      rangeProblems([{ path: 'hosts', text: ini }], [{ file: 'hosts', line: 2, message: 'x' }]),
    ).toEqual([]);
  });
});
