// AFS-105: a run's host counts, read from its view (the designer's RunView, or its JSON): the hosts
// it ran on, and those that failed or were not reached (as the designer's run list counts them).
// Kept beside the view, so a list of runs says them without reading every view. AFS-239: hosts
// that could not be reached count too: they did not go well either. While a run goes on, a host that
// failed a step counts although a fail port took it on: whether the flow handled it is known only at
// the end, whose view is counted again.

interface ViewSummary {
  summary?: {
    hosts?: unknown[];
    outcome?: Record<string, unknown>;
    failures?: { host?: string }[];
    unreachable?: unknown[];
    problems?: Record<string, Record<string, unknown>>;
    nodes?: Record<string, Record<string, unknown[]>>;
    targetFailed?: Record<string, string[]>;
  };
  /** The devices of batches that never started. */
  neverReached?: unknown[];
}

/** The counts as columns of `run`; none for a view that has no summary yet. `live`: it goes on. */
export function hostCounts(
  view: unknown,
  live = false,
): { host_count: number; failed_count: number } | Record<string, never> {
  let v: ViewSummary | undefined;
  try {
    v = (typeof view === 'string' ? JSON.parse(view) : view) as ViewSummary | undefined;
  } catch {
    return {};
  }
  const summary = v?.summary;
  if (!summary || !Array.isArray(summary.hosts)) return {};
  // R2T2-10: a step's own target failed, and the device went on from nowhere: it failed there.
  const wentOn = new Set(
    Object.values(summary.nodes ?? {}).flatMap((ports) => Object.values(ports).flat()),
  );
  const failed = new Set([
    ...Object.keys(summary.outcome ?? {}),
    ...(summary.failures ?? []).flatMap((f) => (typeof f?.host === 'string' ? [f.host] : [])),
    ...(summary.unreachable ?? []).filter((h): h is string => typeof h === 'string'),
    ...Object.values(summary.targetFailed ?? {})
      .flat()
      .filter((h) => !wentOn.has(h)),
    ...(live ? Object.values(summary.problems ?? {}).flatMap((hosts) => Object.keys(hosts)) : []),
  ]);
  const hosts = new Set([...summary.hosts, ...(live ? [] : (v?.neverReached ?? []))]);
  return { host_count: hosts.size, failed_count: failed.size };
}
