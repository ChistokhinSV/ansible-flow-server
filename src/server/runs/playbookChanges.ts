// AFS-507: which hosts a wrapped playbook changed. The designer's summary puts a change at the step
// whose play it was in, but the plays of an imported playbook are its author's: they name no step of
// their own (`node: null`), only the steps they belong to (`steps`, from the tags of the import). So
// what those plays changed was in no step, and every host of a run that had changed it read "not
// changed". Until the designer counts them itself, they are read from the run's events here.
import type { FlowDocument, FlowNode } from '@ansible-flow/core/flow/types';
import type { RunSummary } from '@ansible-flow/core/run/events';
import { playbookSteps } from '../launch/wrapped';

/** Per step, the hosts that a play with no step of its own reported a change for. */
export function changesByPlaybook(events: readonly string[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const text of events) {
    let steps: string[] = [];
    let one = false;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let e: Record<string, unknown>;
      try {
        e = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (e.event === 'play') {
        one = typeof e.node === 'string';
        steps = Array.isArray(e.steps) ? e.steps.map(String) : [];
      }
      if (e.event !== 'result' || one || e.node || e.status !== 'ok' || e.changed !== true)
        continue;
      if (typeof e.host !== 'string') continue;
      for (const step of steps) out.set(step, (out.get(step) ?? new Set()).add(e.host));
    }
  }
  return out;
}

/**
 * The summary with what the flow's playbook steps changed. Each of them gets a list, an empty one
 * too: a step without a list is one nothing was read for (a run recorded before this), and its
 * hosts are not said to be unchanged. A summary that does not say what changed stays as it is.
 */
export function withPlaybookChanges<S extends Pick<RunSummary, 'changed'>>(
  summary: S,
  doc: Pick<FlowDocument, 'nodes'>,
  events: readonly string[],
): S {
  const steps = playbookSteps(doc);
  if (!steps.length || !summary.changed) return summary;
  const found = changesByPlaybook(events);
  const changed = { ...summary.changed };
  for (const { id } of steps)
    changed[id] = [...new Set([...(changed[id] ?? []), ...(found.get(id) ?? [])])].sort();
  return { ...summary, changed };
}

/** The steps that run a script which does not say whether it changed the host. */
function silentScripts(doc: Pick<FlowDocument, 'nodes'>): FlowNode[] {
  const walk = (nodes: readonly FlowNode[]): FlowNode[] =>
    nodes.flatMap((n) => [
      // The generator writes `changed_when: false` on a script, so Ansible reports no change
      // whatever the script did; a condition the author wrote does say it.
      ...(!n.disabled && n.impl?.kind === 'script' && !('changed_when' in (n.impl.keywords ?? {}))
        ? [n]
        : []),
      ...walk(n.subflow?.nodes ?? []),
    ]);
  return walk(doc.nodes);
}

/**
 * The hosts whose run cannot say whether it changed them: they went through a script, or through a
 * playbook whose changes were never read. "Not changed" would be a guess for them.
 */
export function changeUnsaid(
  doc: Pick<FlowDocument, 'nodes'>,
  summary: RunSummary,
  mode: string,
): (host: string) => boolean {
  const steps = [
    ...silentScripts(doc),
    ...playbookSteps(doc).filter((n) => !summary.changed?.[n.id]),
  ];
  const through = new Set<string>();
  for (const { id } of steps) {
    // A step its `when` left out did nothing. In a check a script is left out too, by Ansible: what
    // it would change is not known then.
    const out = mode === 'check' ? [] : (summary.skipped?.[id] ?? []);
    for (const host of [
      ...Object.values(summary.nodes[id] ?? {}).flat(),
      ...Object.values(summary.exits?.[id] ?? {}).flat(),
      ...(summary.work?.steps[id] ?? []).flatMap((w) => w.hosts),
    ])
      if (!out.includes(host)) through.add(host);
  }
  return (host) => through.has(host);
}
