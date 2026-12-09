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
 *
 * AFS-365 R2E4-2: while the server checks them (`awaited`: a commit just made, which the server
 * checks a moment later), the canvas's chip would count the results that came so far ("1 of 2
 * passed", green, with one still going) or the simulation ("1 of 2 failing") while the page says
 * "being checked" or "not checked". Until the check ends the canvas gets no verdict to count:
 * every scenario is being checked (none when no check began yet), and its simulation's verdicts
 * are left out, so its chip says only how many scenarios there are.
 */
export function scenarioMessages(
  data: FlowScenarios,
  doc: FlowDocument | undefined,
  awaited = false,
): HostMessage[] {
  const out: HostMessage[] = [];
  const check = data.check;
  const going = check ? check.state === 'queued' || check.state === 'running' : awaited;
  if (doc && data.text !== undefined) {
    const live = checkLive(doc, data.text);
    out.push({
      type: 'scenarioCheck',
      check: going ? { ...live, results: [] } : live,
      undo: 0,
    });
  }
  out.push({
    type: 'scenarioResults',
    results: check
      ? check.scenarios.map((row) => ({
          name: row.name,
          state: going && !checkingRow(row.state) ? 'running' : row.state,
          // A scenario not run in Ansible yet keeps the canvas's own simulation.
          ...(!going && row.engine === 'ansible' && row.result ? { result: row.result } : {}),
          label: resultLabel(check, row),
          commit: check.commit,
          at: check.endedAt ?? check.at,
        }))
      : [],
  });
  return out;
}

const checkingRow = (state: string) => state === 'queued' || state === 'running';

/** Whether the canvas has the simulation's verdicts (`scenarioMessages` leaves them out). */
export const simulationShown = (messages: HostMessage[]) =>
  messages.some((m) => m.type === 'scenarioCheck' && m.check.results.length > 0);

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
