// AFS-595: the devices a question names for a target or limit given as a pattern, as Ansible reads it.
import { expect, it } from 'vitest';
import { type InventoryNames, patternHosts } from '../../src/server/actions/store';

const inventory: InventoryNames = {
  hosts: ['fw-01', 'fw-02', 'sw-edge-01', 'sw-edge-02'],
  groups: {
    site: { hosts: [], parents: [] },
    edge: { hosts: ['sw-edge-01', 'sw-edge-02', 'fw-01'], parents: ['site'] },
    firewalls: { hosts: ['fw-01', 'fw-02'], parents: [] },
  },
};

it('reads names, wildcards, & and ! as Ansible does', () => {
  for (const [pattern, hosts] of [
    ['edge:!fw-01', ['sw-edge-01', 'sw-edge-02']],
    ['!fw-01:edge', ['sw-edge-01', 'sw-edge-02']],
    ['site:&firewalls', ['fw-01']],
    ['!edge', ['fw-02']],
    ['sw-*', ['sw-edge-01', 'sw-edge-02']],
    ['fire*,sw-edge-0?', ['fw-01', 'fw-02', 'sw-edge-01', 'sw-edge-02']],
    ['all:!site', ['fw-02']],
    ['renamed', []],
  ] as [string, string[]][])
    expect(patternHosts(pattern, inventory), pattern).toEqual(hosts);
});

it('says nothing where only the run knows', () => {
  for (const pattern of ['~fw-.*', 'edge[0]', 'edge:!~fw', '@failed.txt'])
    expect(patternHosts(pattern, inventory), pattern).toBeUndefined();
  expect(patternHosts('edge', { ...inventory, dynamic: true })).toBeUndefined();
});
