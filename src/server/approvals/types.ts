// The words of approval gates (AFS-28), shared with the pages (which must not load the server's
// code).
export type GateStatus = 'waiting' | 'approved' | 'rejected' | 'timed out' | 'cancelled';

/** AFS-493: someone besides the launcher who decided what a run does. */
export interface RunChanger {
  id: string;
  login: string;
  name?: string;
  /** What of it they changed: the schedule it comes from, or its operation since then. */
  what: 'schedule' | 'operation';
}

/** AFS-571: a device of the run that did not get to its approval, and what became of it. */
export interface AbsentHost {
  name: string;
  /** "unreachable at Check the change window", "failed at Backup", or that it is not known. */
  words: string;
  /** Why, in one masked line. */
  reason?: string;
}

/** AFS-571: "fw-02: failed at Backup (no space left)". */
export const absentWords = (h: AbsentHost): string =>
  `${h.name}: ${h.words}${h.reason ? ` (${h.reason})` : ''}`;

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
  /**
   * AFS-571: while it waits: the run's devices that did not get here. Absent when that cannot be
   * told; empty when all did.
   */
  notHere?: AbsentHost[];
  /** AFS-146: who decided, by display name (decidedBy is the login). */
  decidedByName?: string;
  /**
   * AFS-146: who may decide it, by name: the approval's approvers, else the people and groups
   * holding approve on the flow or its workspace (administrators may always).
   */
  deciders?: string[];
  /** AFS-571: while it waits: an administrator who is none of `deciders` can decide it too. */
  administrators?: true;
  /** AFS-571: while it waits: nobody on the server may decide it, as things are now. */
  nobodyDecides?: NobodyDecides;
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
   * AFS-271: what a decider can weigh: the last check run of the same launch configuration that
   * had ended when this run was launched (none: no `checkRun`). Absent for a run of no
   * configuration. AFS-431: kept when the gate opened, so a decided gate shows what it was
   * decided on.
   */
  evidence?: GateEvidence;
  createdAt: string;
}

/**
 * AFS-431: how the evidence of a gate stands.
 * - `recorded`: kept when the gate opened, with the check run compared;
 * - `none`: kept when the gate opened: no check run of the operation had ended before the launch;
 * - `unverifiable`: kept when the gate opened, but the comparison could not be made (`why`);
 * - `legacy`: a decided gate opened before evidence was kept: not recorded, never worked out
 *   again;
 * - `current`: a gate that was already waiting when evidence began to be kept: worked out now
 *   (`readAt`), and a decision must name the `version` it was shown.
 */
export type EvidenceState = 'recorded' | 'none' | 'unverifiable' | 'legacy' | 'current';
export interface GateEvidence {
  checkRun?: CheckRunEvidence;
  /** Absent in an older server's answer. */
  state?: EvidenceState;
  /** When it was kept (the gate opened), or read (`current`). */
  recordedAt?: string;
  readAt?: string;
  /** Names what was shown: a decision that sends another one is refused (409). */
  version?: string;
  /** `unverifiable`: why, in plain words. */
  why?: string;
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

/**
 * AFS-571: nobody can decide an approval. `accessPage`: where that is changed, for an administrator.
 */
export interface NobodyDecides {
  accessPage?: string;
}
export const accessPageOf = (workspace: string): string =>
  `/w/${encodeURIComponent(workspace)}/-/access`;

/** What to do about it; the setting's own words, so that it is found on the page. */
export const NOBODY_FIX =
  'give someone else Approve, or turn on "Who launched a run may decide its approvals"';

/** AFS-571: the same for agents and for the page of a published operation, in one sentence. */
export const NOBODY_DECIDES = `Nobody on this server can decide it now, so the run would wait without an answer. An administrator can ${NOBODY_FIX}, under Govern › Access.`;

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

/**
 * AFS-493: what an approver should know of a run nobody pressed Run for: who changed what it does
 * since its launcher set it, and that a signed link's holder chose the values. Sentences.
 */
export function throughWords(run: {
  changedBy?: RunChanger[];
  signedLink?: string;
  schedule?: string;
}): string[] {
  const by = (what: RunChanger['what']) =>
    (run.changedBy ?? []).filter((c) => c.what === what).map((c) => c.name || c.login);
  const list = (names: string[]) =>
    names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];
  const schedule = by('schedule');
  const operation = by('operation');
  const since = run.signedLink === undefined ? 'its schedule' : 'the signed link';
  return [
    // AFS-571: "launched by Mia" alone reads as if Mia had pressed it. A schedule deleted since has
    // no name left.
    ...(run.schedule !== undefined
      ? [`${run.schedule ? `The schedule "${run.schedule}"` : 'A schedule'} started it.`]
      : []),
    ...(schedule.length ? [`The schedule it comes from was set by ${list(schedule)}.`] : []),
    ...(operation.length
      ? [`Its operation was changed by ${list(operation)} after ${since} was made.`]
      : []),
    ...(run.signedLink !== undefined
      ? [
          `It was started through the signed link "${run.signedLink}": whoever holds the link chose the values.`,
        ]
      : []),
  ];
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
  /** AFS-493: who else decided what it does; they do not decide its approvals. */
  changedBy?: RunChanger[];
  /** AFS-493: the signed link it was started through, by name. */
  signedLink?: string;
  /** AFS-571: the schedule that started it, by name; empty when it is deleted since. */
  schedule?: string;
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

/**
 * AFS-431: how a gate's evidence stands, in words, for the card and MCP alike: "Kept when the
 * approval opened, 22.12.2026 09:41".
 */
export function evidenceWords(e: GateEvidence, when: (iso: string) => string = (t) => t): string {
  switch (e.state) {
    case 'none':
      return 'No earlier check of this operation';
    case 'unverifiable':
      return `Not verified: ${e.why ?? 'the earlier check could not be compared'}`;
    case 'legacy':
      return 'Evidence not recorded: this approval was decided before evidence was kept';
    case 'current':
      return `Read now${e.readAt ? ` (${when(e.readAt)})` : ''}: this approval was waiting before evidence was kept, so these are the facts as they are now`;
    case 'recorded':
      return `Kept when the approval opened${e.recordedAt ? `, ${when(e.recordedAt)}` : ''}`;
    default:
      return e.checkRun ? 'As read now' : 'No earlier check of this operation';
  }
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
          : `not verified${c.how ? `: ${c.how}` : ''}`;
    return { key, label, is: c.is, text: `${label}: ${text}` };
  });
}
