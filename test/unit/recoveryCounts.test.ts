// AFD-559: a host whose rollback failed is not where it was before: counted apart from the ones
// rolled back, by a designer that does so and by one that does not, and its count lists it.
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import type { HostOutcome } from '@ansible-flow/core/run/outcome';
import { expect, it } from 'vitest';
import { countKeyOf, countsOf, type HostOutcomeLine } from '../../src/server/runs/outcomes';

const DONE = { id: '01JCRBN0000000000000000001', key: 'done', label: 'upgraded' };
const doc = { nodes: [{ ...DONE, type: 'end', title: 'Done' }], edges: [] } as unknown;
const failed = { outcome: 'failed', ok: false, end: DONE };
const hosts = [
  { name: 'fw-01', outcome: 'changed', ok: true, end: DONE },
  { name: 'fw-02', ...failed, rolledBack: true, recovery: 'verified' },
  { name: 'fw-03', ...failed, rolledBack: true, recovery: 'failed' },
  // It never answered again: that is what is known of it.
  { name: 'fw-04', outcome: 'unreachable', ok: false, rolledBack: true, recovery: 'failed' },
];

it('counts a failed recovery apart, before what else went wrong, and each count finds its hosts', () => {
  const counts = countsOf(doc as FlowDocument, hosts as unknown as HostOutcome[]);
  expect(counts.map((c) => `${c.count} ${c.label}`)).toEqual([
    '1 upgraded',
    '1 rolled back',
    '1 recovery failed',
    '1 unreachable',
  ]);
  const lines = hosts as unknown as HostOutcomeLine[];
  expect(lines.map(countKeyOf)).toEqual(counts.map((c) => c.key));
});
