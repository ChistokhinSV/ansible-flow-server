// AFS-569: what Ansible 2.19 to 2.21 does with these host names, recorded from it: the hosts, or null
// where it refuses the file.
import { memoryFs } from '@ansible-flow/core/inventory/memoryFs';
import { describe, expect, it } from 'vitest';
import { modelOfText } from '../../src/server/inventories/store';
import { modelOf, type Overlay } from '../../src/server/inventory/inventory';
import { lineFinder } from '../../src/server/inventory/lines';
import { rangeProblem, rangeProblems } from '../../src/server/inventory/ranges';
import { unusedCredentials } from '../../src/server/inventory/unusedCredential';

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

  it('AFS-569: of a name written twice the last counts, as for Ansible', () => {
    const problems = (text: string) => rangeProblems([{ path: 'a.yml', text }]).map((p) => p.line);
    // Only the first `hosts` has the range Ansible refuses, and it does not read that one.
    expect(
      problems('all:\n  hosts:\n    sw-[01-04]:\n  hosts:\n    sw-edge-01:\n    sw-edge-01:\n'),
    ).toEqual([]);
    // Before, a name written twice kept the problem from being said.
    expect(problems('all:\n  hosts:\n    sw-edge-01:\n    sw-edge-01:\n    sw-[01-04]:\n')).toEqual(
      [4],
    );
  });

  it('AFS-569: takes time by the hosts, not by their square', () => {
    const text = (n: number) =>
      `all:\n  hosts:\n${Array.from({ length: n }, (_, i) => `    sw-${i}:\n      site: a\n`).join('')}    sw-[1-2]:\n`;
    const time = (n: number) => {
      const from = performance.now();
      expect(rangeProblems([{ path: 'a.yml', text: text(n) }])[0]?.line).toBe(2 * n + 2);
      return performance.now() - from;
    };
    time(1000);
    const small = Math.min(time(1500), time(1500), time(1500));
    // Eight times the hosts: 64 times the time before.
    const large = Math.min(time(12_000), time(12_000));
    expect(large / small).toBeLessThan(28);
  });
});

it('AFS-569: afs_credential in a file of the repository is said once per file, and stops nothing', async () => {
  const text =
    'all:\n  vars: {afs_credential: lab-ssh}\n  hosts:\n    fw-01:\n      # afs_credential: x\n      afs_credential: [a, b]\n      note: a # afs_credential: x\n';
  expect(
    unusedCredentials([
      { path: 'a.yml', text },
      { path: 'b.yml', text: 'a: 1\n' },
    ]),
  ).toEqual([
    {
      file: 'a.yml',
      line: 1,
      message: expect.stringContaining('(2 lines here have it)'),
      goesOn: true,
    },
  ]);
  // As the project's Inventory page has it.
  const overlay = { fs: () => memoryFs({ 'a.yml': text }) } as unknown as Overlay;
  expect((await modelOf(overlay, 'a.yml')).model.problems).toMatchObject([
    { file: 'a.yml', line: 1, goesOn: true },
  ]);
  // A workspace inventory is where it works.
  expect((await modelOfText(text)).model.problems).toEqual([]);
});

it('AFS-569: finds the line of an offset', () => {
  const text = 'a\n\nbc\n';
  const lineOf = lineFinder(text);
  for (let i = 0; i <= text.length; i++)
    expect(lineOf(i)).toBe(text.slice(0, i).split('\n').length - 1);
  expect(lineFinder('')(0)).toBe(0);
});
