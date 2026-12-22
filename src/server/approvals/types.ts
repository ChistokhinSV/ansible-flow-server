// The words of approval gates (AFS-28), shared with the pages (which must not load the server's
// code).
export type GateStatus = 'waiting' | 'approved' | 'rejected' | 'timed out' | 'cancelled';

export interface Gate {
  id: string;
  run: string;
  node: { id: string; key: string; title: string };
  segment: string;
  status: GateStatus;
  /** When it times out. */
  deadline?: string;
  approvers: string[];
  notify: string[];
  message?: string;
  /**
   * AFS-193: the approval step's intent, for an approval without a message: what the approvers
   * read about what they decide.
   */
  intent?: string;
  /**
   * AFS-395: what the flow rendered for the approvers when the run got here (Markdown, HTML
   * allowed; secrets masked). The pages sanitise it; whoever else shows it must too.
   */
  summary?: string;
  decidedBy?: string;
  decidedAt?: string;
  comment?: string;
  /** AFS-133: the hosts that waited here, for whoever decides (from the carried host sets). */
  hosts?: string[];
  /** AFS-146: who decided, by display name (decidedBy is the login). */
  decidedByName?: string;
  /**
   * AFS-146: who may decide it, by name: the approval's approvers, else the people and groups
   * holding approve on the flow or its workspace (administrators may always).
   */
  deciders?: string[];
  /** AFS-146: the step each decision sends the waiting hosts to, by its title. */
  next?: { approved?: string; rejected?: string; timeout?: string };
  /**
   * AFS-271: the steps the hosts go through once approved, by title, in order (from the flow at
   * the run's commit), up to an end or a branch: what an approver lets happen.
   */
  after?: string[];
  /**
   * AFS-412: the steps the hosts go through once rejected, by title, in order, as `after` for the
   * approved path. Absent on gates opened before it (and by workers that do not send it).
   */
  rejectedAfter?: string[];
  /** AFS-412: the rejected path reaches an end after those steps (the run then ends). */
  rejectedEnds?: boolean;
  /**
   * AFS-271: what a decider can weigh while it waits: the last check run of the same launch
   * configuration that had ended when this run was launched (none: an empty object). Absent for a
   * run of no configuration.
   */
  evidence?: { checkRun?: CheckRunEvidence };
  createdAt: string;
}

/** AFS-271: a check run a decider can weigh: how it went, when, and whether at the same commit. */
export interface CheckRunEvidence {
  id: string;
  number: number;
  state: string;
  endedAt?: string;
  sameCommit: boolean;
  /**
   * AFS-412: the check compared with this run, line by line. Absent where it was not compared
   * (an older server's answer).
   */
  compared?: Compared;
}

/** AFS-412: how one thing of the earlier check compares with this run. */
export type Likeness = 'same' | 'differs' | 'not verified';
export interface Comparison {
  is: Likeness;
  /** How it differs, or what "same" means (an inventory: the same file, not its content). */
  how?: string;
}
export interface Compared {
  commit: Comparison;
  /** From the sealed values; a secret that differs is only said to differ, never shown. */
  inputs: Comparison;
  /**
   * The limit filter as asked for: a limit, the chosen hosts of a run again on some hosts, and
   * hosts typed at launch. Not the flow's host inputs: those are under Inputs and Devices.
   */
  selection: Comparison;
  /** The hosts each run actually had. */
  devices: Comparison;
  inventory: Comparison;
}

/**
 * AFS-146, AFS-211: who may decide a gate, as a phrase: "Sam Reyes", "Sam Reyes or change-board";
 * nobody named: an administrator (who always may).
 */
export function decidersWords(names: readonly string[]): string {
  if (!names.length) return 'An administrator';
  if (names.length === 1) return names[0] as string;
  return `${names.slice(0, -1).join(', ')} or ${names.at(-1)}`;
}

/** A waiting gate as the inbox lists it. */
export interface WaitingApproval {
  run: {
    id: string;
    number: number;
    project: string;
    flow: { file: string; name: string };
    /** AFS-146: what the approver needs to decide (not on decided ones). */
    projectName?: string;
    workspaceName?: string;
    /** AFS-274: the workspace it is in, on every approval (decided ones too). */
    workspace?: { key: string; name: string };
    mode?: 'check' | 'real';
    /** The run's inputs, secret-looking values shown as ***. */
    inputs?: Record<string, unknown>;
  };
  requestedBy: string;
  /** AFS-146: who launched the run, by display name. */
  requestedByName?: string;
  gate: Gate;
  mayDecide: boolean;
  /** Why not, when not. */
  why?: string;
}

/**
 * AFS-412: both ways out of a gate in the flow's words, for the card and MCP alike. A gate from
 * before the rejected path was kept says only the rejected step it knows.
 */
export function waysOut(gate: Gate): { approve: string; reject: string } {
  const next = gate.after?.[0] ?? gate.next?.approved;
  const approve = next ? `The run continues now with ${next}` : 'The run continues now';
  let reject: string;
  if (gate.rejectedAfter) {
    const steps = gate.rejectedAfter;
    reject = steps.length
      ? `The run takes its rejected path: ${steps.join(' › ')}${gate.rejectedEnds ? ', then ends' : ''}`
      : gate.rejectedEnds
        ? 'The run ends'
        : 'The hosts do not go on';
  } else
    reject = gate.next?.rejected
      ? `The run takes its rejected path: ${gate.next.rejected}`
      : 'The hosts do not go on';
  return { approve, reject };
}

const COMPARED_LABELS: [keyof Compared, string][] = [
  ['commit', 'Commit'],
  ['inputs', 'Inputs'],
  ['selection', 'Limit filter'],
  ['devices', 'Devices'],
  ['inventory', 'Inventory'],
];

/**
 * AFS-412: an earlier check compared with this run, one line per thing: "Devices: differ:
 * +fw-02". The inventory's "same" is its file's, said as that.
 */
export function comparedLines(
  compared: Compared,
): { key: keyof Compared; label: string; is: Likeness; text: string }[] {
  return COMPARED_LABELS.map(([key, label]) => {
    const c = compared[key];
    const plural = key === 'inputs' || key === 'devices';
    const text =
      c.is === 'same'
        ? key === 'inventory' && c.how
          ? c.how
          : `same${c.how ? ` (${c.how})` : ''}`
        : c.is === 'differs'
          ? `${plural ? 'differ' : 'differs'}${c.how ? `: ${c.how}` : ''}`
          : 'not verified';
    return { key, label, is: c.is, text: `${label}: ${text}` };
  });
}
