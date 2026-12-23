// AFS-439 (Decision 7, B1-03): what is known of each device's effect after a run, apart from
// what its steps reported to Ansible ("change reported" counts the flow's own tasks too, and a
// shell step reports a change whatever it did).
//
//   verified       a step that verifies it went well for the host after its rollback (the only
//                  check a flow can mark today: `verifies_recovery`)
//   none expected  no step that ran for the host could have changed it: in a check, a module or
//                  role step only reports what it would change; in a real run, it reported no
//                  change
//   unknown        anything else: a step of unknown effect ran (playbook, script, shell, command,
//                  raw), a step that runs for real reported a change or failed, the run stopped
//                  inside one, a rollback ran and nothing verified the recovery, or the run does
//                  not say what changed (a run recorded before the designer did)
//
// "Nothing changed" is never inferred where execution is unknown.
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import type { RunSummary } from '@ansible-flow/core/run/events';
import { impactOf } from '@ansible-flow/core/run/impact';
import type { HostOutcome } from '@ansible-flow/core/run/outcome';

export const EFFECTS = ['verified', 'none expected', 'unknown'] as const;
export type Effect = (typeof EFFECTS)[number];

/** The words a person reads for an effect. */
export const effectText = (effect: Effect): string =>
  effect === 'verified'
    ? 'effect verified'
    : effect === 'none expected'
      ? 'no effect expected'
      : 'effect unknown';

/** Each host's effect, from the flow at the run's commit, its mode and its summary. */
export function effectsOf(
  doc: FlowDocument,
  summary: RunSummary,
  mode: 'check' | 'real',
): (o: HostOutcome) => Effect {
  const impact = impactOf(doc);
  const ids = (steps: { id: string }[]) => new Set(steps.map((s) => s.id));
  const unknown = ids(impact.unknown);
  const forReal = ids(impact.runsInCheck);
  const mayChange = ids(impact.mayChange);
  // The steps that run on a device and may leave something behind in this mode.
  const real = (id: string) => mode === 'real' || forReal.has(id);
  const steps = [...unknown, ...forReal, ...mayChange];
  const failedAt = new Map<string, Set<string>>();
  for (const f of summary.failures ?? [])
    if (f.node) failedAt.set(f.host, (failedAt.get(f.host) ?? new Set()).add(f.node));
  return (o) => {
    if (o.recovery === 'verified') return 'verified';
    if (o.rolledBack) return 'unknown';
    const host = o.name;
    // A stopped host may have been inside the step it stopped before.
    const unfinished = o.outcome === 'stopped' && o.stoppedWhere !== 'at' ? o.step?.id : undefined;
    for (const id of steps) {
      const ports = summary.nodes[id] ?? {};
      const failed =
        !!ports.failed_hosts?.includes(host) ||
        !!failedAt.get(host)?.has(id) ||
        (o.outcome === 'failed' && o.step?.id === id);
      const ran =
        failed || id === unfinished || Object.values(ports).some((hosts) => hosts.includes(host));
      if (!ran || summary.skipped?.[id]?.includes(host)) continue;
      // Ansible could not reach it there: the step did not run on it.
      if (o.outcome === 'unreachable' && o.step?.id === id) continue;
      if (unknown.has(id)) return 'unknown';
      if (!real(id)) continue;
      if (failed || id === unfinished || !summary.changed) return 'unknown';
      if (summary.changed[id]?.includes(host)) return 'unknown';
    }
    return 'none expected';
  };
}
