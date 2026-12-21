// AFS-413: an operation made from a playbook or a script without the canvas: a flow of one step
// bound to the file, its failures to an end of their own. A script's fields, as the author
// confirmed them, become the flow's inputs (so the operation's form asks them) and the step's
// arguments; where and how often it runs is the author's choice of three.
import { applyOps, type Op } from '@ansible-flow/core/ai/ops';
import { createIdFactory } from '@ansible-flow/core/flow/ids';
import {
  DEVICES_INPUT,
  fieldInput,
  type ScriptField,
  withFieldArgument,
} from '@ansible-flow/core/flow/scriptFields';
import { newFlowText } from '@ansible-flow/core/flow/template';
import type { ContractField } from '@ansible-flow/core/flow/types';

/** Where a script step runs, of the three the sheet offers (core `ScriptRuns` but `first`). */
export const WRAP_RUNS = ['targets', 'controller', 'once'] as const;
export type WrapRuns = (typeof WRAP_RUNS)[number];

export type Wrapped =
  | { playbook: string }
  | { script: string; fields: readonly ScriptField[]; runs: WrapRuns }
  /** AFS-404: a role (its name), for a check run of a role draft. */
  | { role: string };

/** "Run site.yml", "Run check_bgp.py". */
export const stepTitle = (path: string) => `Run ${path.split('/').pop() ?? path}`;

/** The text of a new flow of one step bound to the playbook or script. */
export async function wrappedFlowText(what: Wrapped, name: string, key: string): Promise<string> {
  const newId = createIdFactory();
  const ops: Op[] = [
    { op: 'add_node', type: 'end', key: 'failed', title: 'Failed', outcome: 'failed' },
  ];
  if ('role' in what) {
    ops.push({
      op: 'add_node',
      type: 'task',
      key: 'run',
      title: `Run role ${what.role}`,
      after: 'start.ok_hosts',
      failed_to: 'failed',
      impl: { kind: 'role', ref: what.role },
    });
  } else if ('playbook' in what) {
    ops.push({
      op: 'add_node',
      type: 'task',
      key: 'run',
      title: stepTitle(what.playbook),
      after: 'start.ok_hosts',
      failed_to: 'failed',
      impl: { kind: 'playbook', ref: what.playbook },
    });
  } else {
    let args: string | undefined;
    for (const f of what.fields) args = withFieldArgument(args, f);
    const inputs: Record<string, ContractField> = Object.fromEntries(
      what.fields.map((f) => [f.name, { ...fieldInput(f), from: `flow.${f.name}` }]),
    );
    // Once on the controller: the step is handed the devices it runs for, by the core's input.
    if (what.runs === 'once') inputs[DEVICES_INPUT.name] = { ...DEVICES_INPUT.field };
    ops.push({
      op: 'add_node',
      type: 'task',
      key: 'run',
      title: stepTitle(what.script),
      after: 'start.ok_hosts',
      failed_to: 'failed',
      ...(Object.keys(inputs).length ? { inputs } : {}),
      impl: {
        kind: 'script',
        ref: what.script,
        params: {
          run_on: what.runs === 'targets' ? 'targets' : 'controller',
          ...(args ? { args } : {}),
        },
        ...(what.runs === 'once' ? { keywords: { run_once: true } } : {}),
      },
    });
    // The flow's own inputs, so the operation's form asks them; the step reads them by name.
    // A switch starts as its script's own default, so the form shows it unticked, not empty.
    for (const f of what.fields)
      ops.push({
        op: 'set_io',
        node: 'flow',
        side: 'inputs',
        name: f.name,
        field: {
          ...fieldInput(f),
          ...(f.switch && f.default === undefined ? { default: !!f.whenFalse } : {}),
        },
      });
  }
  return (await applyOps(newFlowText(name, key, newId), ops, { newId })).text;
}
