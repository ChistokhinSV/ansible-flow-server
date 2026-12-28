// A level as it is laid out. The layout engine's time grows with how many layers its wires cross:
// 120 steps in a row, each with its failure wire to one end, took it 6 s and 230 steps 20 s, where
// 230 steps without those wires took half a second. So a level whose wires cross many layers is
// laid out without its longest ones. The canvas draws every wire all the same.
//
// It goes by the flow alone, never by the clock: the same flow is laid out the same way each time.
// The designer does the same from 2.0.0 (`lighterLevel`); on a level it made lighter this changes
// nothing.
import type { Level } from '@ansible-flow/core/flow/model';
import type { Edge, Ulid } from '@ansible-flow/core/flow/types';

/** Layers all wires of a level may cross together: about a second of layout. */
const MAX_CROSSED = 1000;

export function lighterLevel(level: Level): Level {
  const ids = new Set(level.nodes.filter((n) => n?.id).map((n) => n.id));
  const edges = level.edges.filter(
    (e) => e && ids.has(e.from?.node) && ids.has(e.to?.node) && e.from.node !== e.to.node,
  );
  const out = new Map<Ulid, Edge[]>();
  const into = new Map<Ulid, number>();
  for (const e of edges) {
    const from = out.get(e.from.node);
    if (from) from.push(e);
    else out.set(e.from.node, [e]);
    into.set(e.to.node, (into.get(e.to.node) ?? 0) + 1);
  }
  // Each step a layer below the lowest one that leads to it.
  const layer = new Map<Ulid, number>();
  const waits = new Map(into);
  const ready = [...ids].filter((id) => !into.has(id));
  for (const id of ready) layer.set(id, 0);
  for (const id of ready)
    for (const e of out.get(id) ?? []) {
      const to = e.to.node;
      layer.set(to, Math.max(layer.get(to) ?? 0, (layer.get(id) ?? 0) + 1));
      const left = (waits.get(to) ?? 0) - 1;
      waits.set(to, left);
      if (left === 0) ready.push(to);
    }
  const crossed = (e: Edge) =>
    Math.max(1, (layer.get(e.to.node) ?? 0) - (layer.get(e.from.node) ?? 0));
  let sum = edges.reduce((n, e) => n + crossed(e), 0);
  if (sum <= MAX_CROSSED) return level;
  const dropped = new Set<Edge>();
  for (const e of [...edges].sort((a, b) => crossed(b) - crossed(a))) {
    if (sum <= MAX_CROSSED || crossed(e) === 1) break;
    // Every step keeps its shortest wire: it stands below what leads to it.
    const left = into.get(e.to.node) ?? 0;
    if (left < 2) continue;
    into.set(e.to.node, left - 1);
    dropped.add(e);
    sum -= crossed(e);
  }
  return { ...level, edges: level.edges.filter((e) => !dropped.has(e)) };
}
