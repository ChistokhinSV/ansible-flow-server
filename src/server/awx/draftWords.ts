// AFS-308: why an imported flow's drafts are drafts, said the same on the preview and in Left to
// do. A step AWX ran as a project sync, an inventory sync or a system job has no playbook to
// miss: it was blamed on the missing playbooks of the other steps.

/** The counts of an imported flow that the words need. */
export interface DraftCounts {
  drafts: number;
  /** Playbooks and roles the repository does not have. */
  missing: readonly string[];
  /** Drafts that were AWX syncs or system jobs. */
  awxOnly?: number;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "3 need backup.yml, upgrade.yml, not in the repository; 1 is an AWX sync or system job …" */
export function draftReasons(f: DraftCounts): string {
  const awx = Math.min(f.awxOnly ?? 0, f.drafts);
  const others = f.drafts - awx;
  const parts: string[] = [];
  if (others)
    parts.push(
      f.missing.length
        ? `${plural(others, 'needs', 'need')} ${f.missing.join(', ')}, not in the repository`
        : `${plural(others, 'is', 'are')} not bound to a playbook yet`,
    );
  if (awx)
    parts.push(
      `${plural(awx, 'is an AWX sync or system job', 'are AWX syncs or system jobs')}, which a flow does not run`,
    );
  return parts.join('; ');
}
