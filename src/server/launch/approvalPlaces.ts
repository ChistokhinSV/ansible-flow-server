// AFS-499: whether a real run of a flow can wait for a person at its approvals. The run is split at
// them, which the designer can do for approvals on the flow's top level, one at a time. Any other
// would pass by itself, so the launch is refused, with why, before anything is queued.
import { posix } from 'node:path';
import { engineFor } from '@ansible-flow/core/engine/engines';
import type { GenerateResult } from '@ansible-flow/core/engine/types';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import { rootFromGenerated } from '../runs/workdir';

type Nodes = readonly { type: string; subflow?: { nodes?: unknown[] } }[];

/** True when the flow has an approval anywhere, inner levels included. */
export const hasApproval = (nodes: Nodes): boolean =>
  nodes.some((n) => n.type === 'approval' || hasApproval((n.subflow?.nodes ?? []) as Nodes));

/** Why a real run of this code would not wait for a person; undefined: it does, or asks nobody. */
export function cannotWait(
  doc: Pick<FlowDocument, 'nodes'>,
  code: Pick<GenerateResult, 'segments' | 'findings'>,
): string | undefined {
  if (code.segments?.length || !hasApproval(doc.nodes as Nodes)) return undefined;
  const why = code.findings.find((f) => f.code === 'codegen-segments');
  return `The flow's approvals cannot wait for a person: ${why?.message ?? 'they are not on the top level, one at a time, or are turned off'}`;
}

/** The same of a flow at a commit, for its launch. */
export function approvalProblem(doc: FlowDocument, file: string): string | undefined {
  if (!hasApproval(doc.nodes as Nodes)) return undefined;
  const code = engineFor(doc).generate(doc, {
    source: posix.basename(file),
    root: rootFromGenerated(file),
  });
  // Code that cannot be generated at all: the run says that itself, before anything starts.
  const said = code.ok ? cannotWait(doc, code) : undefined;
  return said && `${said}. Put each approval on the flow's top level, one after the other`;
}
