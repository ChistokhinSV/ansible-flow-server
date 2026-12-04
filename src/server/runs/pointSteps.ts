// AFS-324: pause points name steps by their node ids. A point given as a step's key ("facts", as
// the designer's own tools take them) is that step when the key is unique in the flow; a point
// that names no step is refused, naming it, instead of being kept and never pausing anywhere.
// Used where points come in: PUT pause-points, a launch's step, a run's new points and Run again.
import { type PointSpec, pointNode } from '@ansible-flow/core/run/step';
import type { FlowStep } from './hostSets';

/** The points on the flow's steps (keys turned into ids), or why one names no step. */
export function pointsOnSteps(
  points: readonly PointSpec[],
  nodes: readonly FlowStep[],
): { points: PointSpec[] } | { error: string; point: string } {
  const ids = new Set<string>();
  const byKey = new Map<string, string[]>();
  const walk = (level: readonly FlowStep[]) => {
    for (const n of level) {
      ids.add(n.id);
      if (n.key) byKey.set(n.key, [...(byKey.get(n.key) ?? []), n.id]);
      if (n.subflow?.nodes) walk(n.subflow.nodes);
    }
  };
  walk(nodes);
  const out: PointSpec[] = [];
  for (const p of points) {
    const named = pointNode(p);
    if (ids.has(named)) {
      out.push(p);
      continue;
    }
    const keyed = byKey.get(named) ?? [];
    if (keyed.length === 1) {
      const id = keyed[0] as string;
      out.push(typeof p === 'string' ? id : { ...p, node: id });
      continue;
    }
    return {
      point: named,
      error: keyed.length
        ? `The pause point ${named} is the key of ${keyed.length} steps of the flow (in its subflows): give the step's id`
        : `The pause point ${named} is not a step of the flow: points are step ids (or a step's key, when only one step has it)`,
    };
  }
  // Two points on one step (its id and its key): the first one counts.
  const seen = new Set<string>();
  return {
    points: out.filter((p) => {
      const id = pointNode(p);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    }),
  };
}
