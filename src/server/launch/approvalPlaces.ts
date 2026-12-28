// AFS-499: whether a real run of a flow can wait for a person at its approvals. The run is split at
// them, which the designer can do for approvals on the flow's top level, one at a time. Any other
// would pass by itself, so the launch is refused, with why, before anything is queued.
// So is a flow whose approval sits beside another branch that meets it again (a parallel and its
// join), when the designer packages here split it wrongly: they ran the steps behind the join too
// early, twice or not at all. Packages that hold such steps say so with `held` on the segment.
import { posix } from 'node:path';
import { withoutDisabled } from '@ansible-flow/core/engine/bypass';
import { engineFor } from '@ansible-flow/core/engine/engines';
import type { GenerateResult } from '@ansible-flow/core/engine/types';
import { FlowPaths } from '@ansible-flow/core/flow/joins';
import { buildModel } from '@ansible-flow/core/flow/model';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import { rootFromGenerated } from '../runs/workdir';

type Nodes = readonly { type: string; subflow?: { nodes?: unknown[] } }[];

/** True when the flow has an approval anywhere, inner levels included. */
export const hasApproval = (nodes: Nodes): boolean =>
  nodes.some((n) => n.type === 'approval' || hasApproval((n.subflow?.nodes ?? []) as Nodes));

type Segments = readonly { gate?: string; held?: readonly string[] }[];
type Wires = ReturnType<FlowPaths['wires']>;

/** An approval, and a step hosts waiting at it reach by another branch too, which would go wrong. */
function overtaken(doc: Pick<FlowDocument, 'nodes'>, segments: Segments): string | undefined {
  const gates = segments.flatMap((s) => (s.gate && !s.held ? [s.gate] : []));
  if (!gates.length) return undefined;
  const paths = new FlowPaths(buildModel(withoutDisabled(doc as FlowDocument)));
  const onward = (id: string): Wires => {
    const node = paths.node(id);
    return node ? paths.ways(node).flatMap((way) => paths.wiresOf(node, way)) : [];
  };
  /** The steps hosts sent along these wires reach, not going on from `stop`. */
  const reach = (wires: Wires, stop?: string): Set<string> => {
    const seen = new Set<string>();
    const queue = [...wires];
    for (let e = queue.pop(); e; e = queue.pop()) {
      const at = paths.enter(e.to.node);
      if (!at || seen.has(at)) continue;
      seen.add(at);
      if (at !== stop) queue.push(...onward(at));
    }
    return seen;
  };
  const forks = paths.steps().flatMap((node) => {
    const ways = paths.ways(node).map((way) => paths.wiresOf(node, way));
    return ways.length > 1 ? [ways] : [];
  });
  for (const gate of new Set(gates)) {
    const after = reach(onward(gate));
    for (const ways of forks) {
      const behind = ways.map((way) => reach(way, gate));
      for (const [i, one] of behind.entries()) {
        if (!one.has(gate)) continue;
        for (const [j, other] of behind.entries())
          for (const id of i === j ? [] : other) {
            const node = after.has(id) ? paths.node(id) : undefined;
            // An end runs nothing: hosts may come to it from both sides.
            if (node && node.type !== 'end')
              return `"${node.title}" is reached past "${paths.node(gate)?.title}" and by a branch beside it, and this version of the server would run it before the decision, twice or not at all`;
          }
      }
    }
  }
  return undefined;
}

/** Why a real run of this code would not wait for a person; undefined: it does, or asks nobody. */
export function cannotWait(
  doc: Pick<FlowDocument, 'nodes'>,
  code: Pick<GenerateResult, 'segments' | 'findings'>,
): string | undefined {
  if (!hasApproval(doc.nodes as Nodes)) return undefined;
  const cannot = (why: string) => `The flow's approvals cannot wait for a person: ${why}`;
  if (code.segments?.length) {
    const wrong = overtaken(doc, code.segments);
    return wrong && cannot(`${wrong}. Put the approval before the parallel or after its join`);
  }
  const why = code.findings.find((f) => f.code === 'codegen-segments');
  return cannot(
    `${why?.message ?? 'they are not on the top level, one at a time, or are turned off'}. Put each approval on the flow's top level, one after the other`,
  );
}

/** The same of a flow at a commit, for its launch. */
export function approvalProblem(doc: FlowDocument, file: string): string | undefined {
  if (!hasApproval(doc.nodes as Nodes)) return undefined;
  const code = engineFor(doc).generate(doc, {
    source: posix.basename(file),
    root: rootFromGenerated(file),
  });
  // Code that cannot be generated at all: the run says that itself, before anything starts.
  return code.ok ? cannotWait(doc, code) : undefined;
}
