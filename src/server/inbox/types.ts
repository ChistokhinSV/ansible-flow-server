// AFS-212: what `GET /api/v1/inbox` answers (inbox.ts). Kept apart, with no server code, so the
// pages' build reads the types without the server's code.
import type { CommitsLost } from '../projects/lostTypes';

export type InboxKind =
  | 'approval'
  | 'paused'
  | 'failed'
  | 'draft'
  | 'certificate'
  | 'request'
  // AFS-200: a setting saved for a restart was refused at start (to administrators).
  | 'setting'
  // AFS-332: a run whose remote worker fell silent; hosts changed by a lost run and its run again.
  | 'contact'
  | 'twice'
  // AFS-426: a dynamic workspace inventory whose newest read failed (to who may change it).
  | 'inventory'
  // AFS-572: a schedule, or a signed link's caller, whose newest try launched nothing.
  | 'not-launched'
  // AFS-568: commits a project's source no longer has, until somebody has read it.
  | 'commits-lost';
export type InboxVerb =
  | 'review'
  | 'open'
  | 'step'
  | 'continue'
  | 'runAgain'
  | 'openDraft'
  | 'replace';

export interface InboxPlace {
  id: string;
  key: string;
  name: string;
}

export interface InboxRun {
  id: string;
  number: number;
  flow: { file: string; name: string };
  mode: 'check' | 'real';
  /** The operation's name, as it was then. */
  operation?: string;
  /** A debug run (its pauses are a debugger's). */
  debug?: true;
  /** The asker reaches it only as a runner of an action: it opens as the action's progress. */
  asRunner?: true;
}

export interface InboxItem {
  kind: InboxKind;
  /**
   * AFS-299: the item's id within its kind: a run's or a draft's id, an approval's gate, the
   * certificate's end. With the kind it names the item to mark read.
   */
  id: string;
  /** AFS-299: marked read (listed only when the read ones are asked for). */
  read?: true;
  /** Absent: about the whole server (the certificate). */
  workspace?: InboxPlace;
  project?: InboxPlace;
  /** What it is, in words, for a client that does not know the kind. */
  title: string;
  /** Since when it waits. */
  since: string;
  /** What the asker may do from here, in the workspace's access: the first is the main one. */
  verbs: InboxVerb[];
  run?: InboxRun;
  /** An approval: the step that asks, who launched the run, who may decide. */
  approval?: { gate: string; step: string; requestedBy: string; deciders?: string[] };
  /** A paused run: the step it waits before, and when it stops by itself. */
  /** `before`: the step's title; AFS-310: `after`, it waits after that step (it failed there). */
  /** `id`: the pause, named by Step and Continue so that they never answer a later one. */
  pause?: { before: string; after?: true; stopsAt?: string; id?: string };
  /** A failed run: why, in words, and its hosts. */
  failure?: {
    error?: string;
    hosts?: { total: number; failed: number };
    lost?: true;
    /** AFS-332: why it was lost, on which worker, and the hosts part-way through a step then. */
    why?: 'limit' | 'given-up' | 'revoked' | 'stopped';
    worker?: string;
    partWay?: string[];
    /** A later run of the same flow or configuration was made: a lost run stays until read. */
    later?: true;
  };
  /** AFS-332: a run out of contact: its worker and when it was last heard. */
  contact?: { worker: string; lastContact: string };
  /** AFS-332: hosts this run and the other runs both changed. */
  twice?: { hosts: string[]; runs: { id: string; number: number }[] };
  /** A draft the asker changed and nobody saved: whether the flow moved on since it began. */
  draft?: { id: string; file: string; flow: string; others: string[]; behind: boolean };
  certificate?: { notAfter: string; daysLeft: number; names: string[] };
  /** AFS-200: the settings saved for a restart that the last start refused, and why. */
  setting?: { refused: { name: string; label: string; why: string }[] };
  /** AFS-426: the inventory, why its newest read failed, and when its last good one was. */
  inventory?: { id: string; name: string; error: string; lastGood?: string };
  /** AFS-572: which schedule or signed link, why, and how many tries were refused for it. */
  notLaunched?: {
    by: 'schedule' | 'link';
    id: string;
    name: string;
    operation: { id: string; name: string };
    why: string;
    times: number;
    /** The schedule was turned off with it. */
    off?: true;
  };
  commitsLost?: CommitsLost;
}

export interface InboxDay {
  runs: number;
  real: number;
  check: number;
  succeeded: number;
  /** Failed for another reason than a decision, or lost. */
  failed: number;
  /** Failed because its approval was rejected or not decided in time. */
  rejected: number;
  cancelled: number;
  /** Queued, or running and not paused. */
  going: number;
  /** Waiting for a decision. */
  waiting: number;
  /** Paused step by step; `pausedDebug` of them debug runs. */
  paused: number;
  pausedDebug: number;
  /** AFS-356 (R1E1-7): when the day began that these count from, for the links to the runs. */
  since?: string;
}

export interface Inbox {
  /**
   * How many items need the asker: every unread item but their own runs that wait for others.
   */
  count: number;
  /** AFS-226: the unread items by kind (their own runs that wait for others too). */
  counts: Partial<Record<InboxKind, number>>;
  /** AFS-226: when the newest unread item of each kind began to wait. */
  newest: Partial<Record<InboxKind, string>>;
  items: InboxItem[];
  /**
   * AFS-575: how many unread items of a kind are not in `items`. Of what waits for somebody
   * (approval, request, paused, contact) the newest are left out, of the rest the oldest.
   */
  unlisted?: Partial<Record<InboxKind, number>>;
  /** The runs made since the start of the asker's day (`since`), of what they may see. */
  today: InboxDay;
  /** The runs of the last seven days that ended, and how many of those went well. */
  week: { ended: number; succeeded: number };
  /** The whole server's: runs going at once (`busy`), at most `slots`, and those in the queue. */
  runners: { busy: number; slots: number; queued: number };
}
