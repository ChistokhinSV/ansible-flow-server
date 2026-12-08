// AFS-45 (ADR-0041 section 5, designer D3): the canvas's read-only Scenarios panel in the pages.
// The server checks each commit; the canvas (config.scenarios 'readonly') shows the flow's
// scenarios from `scenarioCheck` (its own simulation of the file as written) and the server's
// latest verdict per scenario from `scenarioResults`. Its Run sends `runScenarios`, which the
// page around the frame turns into a check (afs-run-scenarios). An older designer ignores both
// messages and the config field.
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import type { HostMessage } from '@ansible-flow/core/protocol';
import { checkLive } from '@ansible-flow/core/scenario/live';
import type { FlowScenarios } from './api';

type Check = NonNullable<FlowScenarios['check']>;
type Row = Check['scenarios'][number];

/** "at a1b2c3d, Ansible": where a scenario's verdict comes from, as the canvas shows it. */
export function resultLabel(check: Pick<Check, 'commit' | 'sameAs'>, row: Pick<Row, 'engine'>) {
  const at = check.commit.slice(0, 7);
  // AFS-359 R1E4-7: a verdict "same as" the commit itself is that commit's own.
  const same =
    check.sameAs && check.sameAs !== check.commit ? ` (same as ${check.sameAs.slice(0, 7)})` : '';
  return `at ${at}${same}, ${row.engine === 'ansible' ? 'Ansible' : 'simulated'}`;
}

/**
 * The canvas's messages for a flow's scenarios at the commit it shows: the scenarios as written
 * (simulated by the canvas itself) and the server's verdict of each. Nothing for a flow without
 * a scenarios file, or one the server did not send the text of.
 */
export function scenarioMessages(
  data: FlowScenarios,
  doc: FlowDocument | undefined,
): HostMessage[] {
  const out: HostMessage[] = [];
  if (doc && data.text !== undefined)
    out.push({ type: 'scenarioCheck', check: checkLive(doc, data.text), undo: 0 });
  const check = data.check;
  out.push({
    type: 'scenarioResults',
    results: check
      ? check.scenarios.map((row) => ({
          name: row.name,
          state: row.state,
          // A scenario not run in Ansible yet keeps the canvas's own simulation.
          ...(row.engine === 'ansible' && row.result ? { result: row.result } : {}),
          label: resultLabel(check, row),
          commit: check.commit,
          at: check.endedAt ?? check.at,
        }))
      : [],
  });
  return out;
}

/** "Show on the canvas": that scenario's result as a run, the others in the Run panel's list. */
export function showScenarioMessage(check: Check, name: string): HostMessage | undefined {
  const row = check.scenarios.find((s) => s.name === name);
  if (!row?.result) return undefined;
  return {
    type: 'scenarios',
    results: check.scenarios.flatMap((s) => (s.result ? [s.result] : [])),
    show: name,
    label: resultLabel(check, row),
  };
}
