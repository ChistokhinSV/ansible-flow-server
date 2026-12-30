// The automatic layout of a flow: a big level never holds the server, and a flow stands still
// between two reads.
import { performance } from 'node:perf_hooks';
import type { Level } from '@ansible-flow/core/flow/model';
import type { FlowNode } from '@ansible-flow/core/flow/types';
import { describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import { AutoLayout, LayoutThread } from '../../src/server/layout/autoLayout';
import { lighterLevel } from '../../src/server/layout/lighter';
import { snapshotOf } from '../../src/server/projects/flows';

const id = (n: number) => `01${String(n).padStart(24, '0')}`;
const [START, DONE, BAD] = [id(1), id(2), id(3)];

/** Steps in a row, each failure wire going to one end. */
function big(steps: number, title = 'Step') {
  const ks = Array.from({ length: steps }, (_, i) => id(100 + i));
  const wire = (n: number, from: string, port: string, to: string) => ({
    id: id(n),
    from: { node: from, port },
    to: { node: to, port: 'in' },
  });
  return {
    nodes: [
      { id: START, key: 'start', type: 'start', title: 'Start' },
      { id: DONE, key: 'done', type: 'end', outcome: 'success', title: 'Done' },
      { id: BAD, key: 'bad', type: 'end', outcome: 'failed', title: 'Failed' },
      ...ks.map((k, i) => ({
        id: k,
        key: `s${i}`,
        type: 'task',
        title: `${title} ${i}`,
        status: 'implemented',
        impl: { kind: 'module', ref: 'ansible.builtin.ping' },
      })),
    ],
    edges: [
      wire(10_000, START, 'ok_hosts', ks[0] as string),
      ...ks.flatMap((k, i) => [
        wire(20_000 + i, k, 'ok_hosts', ks[i + 1] ?? DONE),
        wire(30_000 + i, k, 'failed_hosts', BAD),
      ]),
    ],
  };
}
const text = (steps: number, title?: string) =>
  stringify({
    schema_version: 2,
    flow: { id: id(9), key: 'big', name: 'big', version: 1, inputs: {} },
    ...big(steps, title),
  });
const level = (steps: number): Level => ({
  ...(big(steps) as { nodes: FlowNode[]; edges: Level['edges'] }),
  id: 'root',
  nodesPath: ['nodes'],
  edgesPath: ['edges'],
  annotationsPath: ['annotations'],
  annotations: [],
});

/** The longest time the event loop was held while `work` went on. */
async function heldWhile(work: Promise<unknown>): Promise<number> {
  let held = 0;
  let last = performance.now();
  const look = () => {
    const now = performance.now();
    held = Math.max(held, now - last);
    last = now;
  };
  const timer = setInterval(look, 5);
  await work;
  look();
  clearInterval(timer);
  return held;
}

describe('the automatic layout', () => {
  it('of a big level does not hold the server, and reads get the same positions', async () => {
    const flow = text(230);
    await snapshotOf(text(3), 'small.flow.yaml');
    const started = performance.now();
    let snapshot: Awaited<ReturnType<typeof snapshotOf>> | undefined;
    const held = await heldWhile(
      snapshotOf(flow, 'big.flow.yaml').then((s) => {
        snapshot = s;
      }),
    );
    // 15 to 20 s of both when the engine worked in the server's own thread, with every wire.
    expect(held).toBeLessThan(3000);
    expect(performance.now() - started).toBeLessThan(12_000);
    const at = snapshot?.autoPositions ?? {};
    expect(Object.keys(at)).toHaveLength(233);
    // Top to bottom, the ends below the last step.
    const y = (n: string) => at[n]?.y ?? Number.NaN;
    for (let i = 1; i < 230; i++) expect(y(id(100 + i))).toBeGreaterThan(y(id(99 + i)));
    expect(y(BAD)).toBeGreaterThan(y(id(329)));
    // Another title is no other place, and is not laid out again.
    const again = await snapshotOf(text(230, 'Renamed'), 'big.flow.yaml');
    expect(again.autoPositions).toEqual(at);
  });

  it('leaves a level of ordinary size as it is, and drops no last wire of a big one', () => {
    const small = level(30);
    expect(lighterLevel(small)).toBe(small);
    const lighter = lighterLevel(level(230));
    expect(lighter.edges.length).toBeLessThan(level(230).edges.length);
    const reached = new Set(lighter.edges.map((e) => e.to.node));
    for (const n of lighter.nodes) if (n.id !== START) expect(reached.has(n.id)).toBe(true);
    // A level already made lighter stays so: the designer may do it too.
    expect(lighterLevel(lighter)).toBe(lighter);
  });

  it('shows every step, and keeps showing them there, when the engine does not answer', async () => {
    const said: string[] = [];
    const cut = new AutoLayout(new LayoutThread(undefined, 1));
    cut.onFailure = (e) => said.push(e.message);
    const stored = { [START]: { x: 0, y: 0 } };
    const at = await cut.autoPositions(level(40), stored);
    expect(said).toEqual([expect.stringMatching(/took longer/)]);
    expect(Object.keys(at)).toHaveLength(42);
    expect(new Set(Object.values(at).map((p) => p.y)).size).toBe(42);
    expect(await cut.autoPositions(level(40), stored)).toBe(at);
    // Positions that would be written to the flow are never made up.
    await expect(cut.layoutLevel(level(40))).rejects.toThrow(/took longer/);
    const none = new AutoLayout(new LayoutThread(() => 'missing/layoutWorker.js'));
    await expect(none.layoutLevel(level(3))).rejects.toThrow();
  });
});
