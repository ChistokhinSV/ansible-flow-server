// AFS-571: a step on the controller (an inventory target `localhost`, a play of a wrapped playbook)
// puts localhost among the hosts of the run's records. It is no device unless the inventory or the
// launch names it: not counted, not listed, not offered to run again. The run's error says when it
// failed. Pure: the pages use it too.

/** Ansible runs these on the machine it runs on itself. */
export const CONTROLLER_NAMES: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '::1']);

const isController = (host: unknown) => typeof host === 'string' && CONTROLLER_NAMES.has(host);
const others = (list: unknown[]) => list.filter((h) => !isController(h));
const without = <T>(byHost: Record<string, T>) =>
  Object.fromEntries(Object.entries(byHost).filter(([host]) => !CONTROLLER_NAMES.has(host)));

interface Summary {
  hosts?: unknown[];
  unreachable?: unknown[];
  dropped?: unknown[];
  outcome?: Record<string, unknown>;
  failures?: { host?: unknown }[];
  problems?: Record<string, Record<string, unknown>>;
  targetFailed?: Record<string, unknown[]>;
}

/** The view with the devices alone; `aside`: the run's `controllerSteps`, else it stays as it is. */
export function devicesOnly<V>(view: V, aside: boolean | undefined): V {
  const s = (view as { summary?: Summary } | null | undefined)?.summary;
  if (!aside || !s) return view;
  const summary: Summary = {
    ...s,
    ...(Array.isArray(s.hosts) ? { hosts: others(s.hosts) } : {}),
    ...(s.unreachable ? { unreachable: others(s.unreachable) } : {}),
    ...(s.dropped ? { dropped: others(s.dropped) } : {}),
    ...(s.outcome ? { outcome: without(s.outcome) } : {}),
    ...(s.failures ? { failures: s.failures.filter((f) => !isController(f?.host)) } : {}),
    ...(s.problems
      ? {
          problems: Object.fromEntries(
            Object.entries(s.problems).map(([step, byHost]) => [step, without(byHost)]),
          ),
        }
      : {}),
    ...(s.targetFailed
      ? {
          targetFailed: Object.fromEntries(
            Object.entries(s.targetFailed).map(([step, list]) => [step, others(list)]),
          ),
        }
      : {}),
  };
  return { ...view, summary };
}

/** Whether a run's kept plan says so. */
export function controllerAside(planJson: string | null | undefined): boolean {
  if (!planJson?.includes('"controllerSteps"')) return false;
  try {
    return (JSON.parse(planJson) as { controllerSteps?: unknown }).controllerSteps === true;
  } catch {
    return false;
  }
}
