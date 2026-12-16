// AFS-407: a run's hosts counted once each by where they ended, as kept with the run and said in
// lists, notifications and over MCP. Counted by runs/outcomes from the designer's `outcomeCounts`;
// here, so what only says them needs nothing of the flow.

/**
 * AFS-407: how many of the run's hosts ended in one place: `end:<key>` for an end of the flow
 * (`label` its result label or title), else a fixed word: rolled back, failed, unreachable,
 * stopped, not reached, unknown. The counts of a run add up to its hosts.
 */
export interface OutcomeCount {
  key: string;
  label: string;
  count: number;
  /** An end of the flow that fails the run. */
  failed?: true;
}

/** AFS-407: "5 hosts: 2 upgraded · 1 rolled back · 2 skipped"; undefined for no counts. */
export function countsText(counts: readonly OutcomeCount[] | undefined): string | undefined {
  if (!counts?.length) return undefined;
  const total = counts.reduce((n, c) => n + c.count, 0);
  return `${total} host${total === 1 ? '' : 's'}: ${counts.map((c) => `${c.count} ${c.label}`).join(' · ')}`;
}
