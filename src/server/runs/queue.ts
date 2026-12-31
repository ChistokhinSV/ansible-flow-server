// Runs, and the queue they wait in. A launch puts a run in the queue; a worker (the server's own
// executor, later a remote agent) takes one with a lease, keeps the lease alive while it works,
// and says how the run ended. Everything is in the database, so a run outlives the process that
// took it, and two servers on one database never take the same run.
//
//   queued ──claim──▶ running ──finish──▶ succeeded | failed | cancelled
//     ▲                 │ │
//     │   lease ends,   │ └──wait──▶ waiting ──resume──▶ queued
//     └── not started ──┘
//                       lease ends after it started ──▶ lost
//
// A run whose worker stops answering before the run started is given to another worker; after
// it started it is "lost", never started again: a real run may have changed machines halfway.

import { randomBytes, randomUUID } from 'node:crypto';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import type { RunView } from '@ansible-flow/core/protocol';
import type { StepControl } from '@ansible-flow/core/run/step';
import { type ExpressionBuilder, type Kysely, sql, type Transaction } from 'kysely';
import type { AtMost } from '../actions/types';
import {
  approvalsOf,
  closeGates,
  type EndAtGate,
  gatesOf,
  type NewGate,
  openGate,
} from '../approvals/gates';
import { changersJson, type LaunchedThrough } from '../approvals/shapers';
import type { Gate, RunChanger } from '../approvals/types';
import { recordAudit } from '../audit/store';
import type { Schema } from '../db/schema';
import { getSetting, setSetting, topNumberKey } from '../db/settings';
import { inventoryProblem, inventoryTextAt } from '../inventories/store';
import { DRAFT_PREFIX } from '../launch/dev';
import type { RunPlan } from '../launch/plan';
import type { PreparedLaunch, StepAsked } from '../launch/prepare';
import { keepStoredInputs, openStoredInputs } from '../launch/storedInputs';
import type { TypedHosts } from '../launch/typedHosts';
import { serverMeta } from '../meta';
import { variablesProblem } from '../secrets/credentials';
import { open, seal } from '../secrets/crypto';
import type { MasterKey } from '../secrets/masterKey';
import { withSecretsNamed } from './carry';
import {
  bothChanged,
  type ChangedTwice,
  type ContactRecord,
  contactOf,
  type LateReport,
  type LostReason,
  type LostReport,
} from './contact';
import { controllerAside, devicesOnly } from './controller';
import { type LastRun, readBefore } from './cursor';
import { guardEvents, readEvents, settleEvents } from './eventsFile';
import { secretTexts } from './hideRun';
import { hostCounts } from './hostCounts';
import type { Wanted } from './inventoryCheck';
import { JumpWatch, Silences } from './silence';
import {
  BUILT_IN,
  DEFAULT_SETTINGS,
  inTarget,
  type JobFacts,
  labelOf,
  lastResortOf,
  type Move,
  mayRunWorkspace,
  mayTake,
  nextStep,
  noWorkerProblem,
  probeWorker,
  queueWaitFailure,
  type RunTarget,
  resolveTargets,
  seenNow,
  type TargetSettings,
  type TargetSpec,
  takesJobsOf,
  type WhereNow,
  type WorkerSnap,
  waitReason,
} from './targets';
import { tieKey } from './tieKey';
import { stoppedBy } from './words';

export type { LastRun };

export const STATES = [
  'queued',
  'running',
  'waiting',
  'succeeded',
  'failed',
  'cancelled',
  'lost',
] as const;
export type RunState = (typeof STATES)[number];
/** States a run is still going in. */
export const ACTIVE: readonly RunState[] = ['queued', 'running', 'waiting'];
/** How a worker may say a run ended. */
export type Outcome = 'succeeded' | 'failed' | 'cancelled';

/** How long a lease lasts without a heartbeat. */
export const LEASE_MS = 60_000;
/** A run given out this many times without starting is lost: something about it stops workers. */
export const MAX_ATTEMPTS = 3;

export interface Run {
  id: string;
  /** Counts the project's runs: 1, 2, 3… */
  number: number;
  project: string;
  /** The operation it came from, as it was named then. */
  operation?: { id: string; name: string };
  commit: string;
  /** The branch the commit was the newest of, when that is how it was found. */
  ref?: string;
  flow: { file: string; key: string; name: string; version: number };
  mode: 'check' | 'real';
  inventory?: string;
  /**
   * AFS-424: the workspace inventory it runs with: its id, its name then and the version. AFS-426:
   * of a dynamic one, the version of its configuration and the read (answer) it runs with.
   */
  workspaceInventory?: { id: string; name: string; version: number; read?: number };
  /** AFS-427: hosts typed at launch, not in its inventory: added to it for this check run. */
  typedHosts?: TypedHosts;
  eeImage?: string;
  limit?: string;
  /** The inputs, with secret-looking values shown as ***. */
  inputs: Record<string, unknown>;
  targets: string[];
  credentials: string[];
  state: RunState;
  /** AFS-143: `name`, the person's display name, where the API adds it (runs/routes.ts). */
  requestedBy: { id: string; login: string; name?: string };
  /**
   * AFS-485: who pressed Pause of a step-by-step run, until someone lets it go on; absent when
   * nobody did (it paused by itself), and for pauses from before this was recorded.
   */
  pausedBy?: { login: string; name?: string };
  /** AFS-493: who else decided what it does: they do not decide its approvals either. */
  changedBy?: RunChanger[];
  /** AFS-493: the signed link it was started through, by name. */
  signedLink?: string;
  createdAt: string;
  /** When a worker took it last. */
  claimedAt?: string;
  /** When it began to change anything (or to check, for a check run). */
  startedAt?: string;
  endedAt?: string;
  /** How many times a worker took it. */
  attempts: number;
  /** Someone asked to stop it; the worker stops at its next heartbeat. */
  cancelRequested: boolean;
  /** Who stopped it, or asked to. */
  cancelledBy?: string;
  /** The worker that has it now. */
  worker?: string;
  /** Why it failed or was lost, in words for its page. */
  error?: string;
  /** AFS-105: the hosts it ran on and those that failed, once it went. */
  hosts?: { total: number; failed: number };
  /**
   * AFS-407: its hosts counted once each by where they ended, once it ended and they were counted
   * (`OutcomeCount` of runs/outcomes).
   */
  counts?: { key: string; label: string; count: number; failed?: true }[];
  /** AFS-26: a dev run: a check run of someone's unpushed work. */
  dev?: true;
  /** AFS-403: the dev run is of a flow's draft, checked in the pages before it was saved. */
  draft?: true;
  /** AFS-34: the schedule that launched it. */
  schedule?: string;
  /** AFS-175: started through a published operation: its title then. */
  published?: string;
  /**
   * AFS-146: a failed run that failed because its approval was rejected (or nobody decided in
   * time): the pages say so, not "failed". Added by the API (runs/routes.ts).
   */
  decidedAgainst?: 'rejected' | 'timed out';
  /**
   * AFS-147: on one run's page (GET /runs/:id and its events): its credentials by name (one that
   * is gone by its id), the environment its image came from, and the targets Ansible skipped
   * because the inventory does not have them.
   */
  credentialNames?: string[];
  environment?: { id: string; name: string; workspace: string };
  skippedTargets?: string[];
  /**
   * AFS-163, AFS-170: the run's image was the server's default as it started (recorded then). Runs
   * from before that was recorded are judged by their operation as it is now
   * (runs/routes.ts).
   */
  serverDefault?: true;
  /** AFS-177: a step-by-step run: what it was asked for. */
  step?: StepAsked;
  /** AFS-177: the step a step-by-step run is paused before now (its title). */
  pausedBefore?: string;
  /**
   * AFS-310: the step a debug run is paused after now, because it failed there (its title); the
   * run has no `pausedBefore` then.
   */
  pausedAfter?: string;
  /**
   * AFS-214: a run of another run again: that run, the hosts it took (`all`, a set, or `chosen`
   * names) and how many (absent for `all`).
   */
  relaunchOf?: RelaunchOf;
  /**
   * AFS-251: a run again of some hosts runs on those hosts only (its limit file, in place of a
   * limit): how many, and the first of them by name.
   */
  hostLimit?: { count: number; hosts: string[] };
  /**
   * Some steps ran on the controller (localhost), which neither the inventory nor the launch names
   * as a device: it is not counted or listed as one. Absent on runs of earlier versions.
   */
  controllerSteps?: true;
  /**
   * AFS-330 (ADR-0041 §2): where it may go: its worker targets as launched (the last resort
   * resolved), the index of the one it reached and when, and its moves along them. (`targets`
   * is the hosts it starts on.) Absent on runs from before targets.
   */
  workerTargets?: RunTarget[];
  targetReached?: number;
  targetReachedAt?: string;
  /**
   * AFS-358 (R1E3-2): a queued run, as GET /runs/:id answers it: why it waits for a worker (the
   * queue's words) and since when. Only that answer has it.
   */
  waits?: { reason: string; since: string };
  moves?: Move[];
  /** AFS-330: the worker that took it last, by id and by its name then. */
  ranOn?: { id: string; name: string };
  /**
   * AFS-338 (ADR-0041 §2): a run of a flow with approvals whose segments ran on more than one
   * worker: each segment's name and its worker, in order. Absent when one worker ran them all.
   */
  segmentWorkers?: { segment: string; worker: string }[];
  /**
   * AFS-332 (ADR-0041 §3): a running run whose remote worker fell silent (out of contact): when
   * it was last heard from, the contact limit (lost then if nothing comes), its worker, and the
   * step it was in (on one run's page).
   */
  contact?: { lostAt: string; limit: string; worker: string; step?: string };
  /**
   * AFS-464: since when the container engine under the run has not answered: Ansible may still be
   * running, and nobody knows; the run is held until the engine says.
   */
  engineAway?: { since: string };
  /** AFS-332: a run lost with its worker: why, when, who gave up on it, its last contact. */
  lost?: {
    reason: LostReason;
    at: string;
    by?: string;
    lastContact?: string;
    limit?: string;
    worker?: string;
    /** AFS-505: given up on because its container engine did not answer. */
    engine?: true;
    /** Paused before (or after) this step then: no host was in a step. */
    paused?: { step: string; after?: true };
  };
  /** AFS-332: how far a lost (or out-of-contact) run got, per host (on one run's page). */
  lostReport?: LostReport;
  /** AFS-332: what its worker reported after the run was lost. */
  lateReport?: LateReport;
  /** AFS-332: hosts this run and another both changed (a late report after a run again). */
  changedTwice?: ChangedTwice[];
  /**
   * AFS-45 (ADR-0041 §5): a job that is not a run of a flow: a scenario check in Ansible. It has
   * a number below zero (never shown), touches no device and gets no credential; Runs, the inbox
   * and the hooks of ended runs leave it out.
   */
  kind?: 'scenarios';
}

/** AFS-251: how many host names a run's `hostLimit` says (a run again may take thousands). */
export const HOST_LIMIT_SHOWN = 20;

/** AFS-432: names of the controller that a limit file may hold beside the devices. */
export const CONTROLLERS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '::1']);

/** AFS-471: a run again of the same run is going on some of the same devices: none starts beside it. */
export class RerunGoing extends Error {
  constructor(run: { number: number; state: string; requested_login: string }, of: number) {
    const now =
      run.state === 'queued'
        ? 'waits in the queue'
        : run.state === 'waiting'
          ? 'waits for an approval'
          : 'is going';
    super(
      `Nothing ran: run #${run.number} runs #${of} again already (started by ${run.requested_login}) and ${now}. A second one would work on the same devices at the same time: wait until it has ended, or stop it first`,
    );
    this.name = 'RerunGoing';
  }
}

/** AFS-214: the run a run is again, and which of its hosts. */
export interface RelaunchOf {
  id: string;
  number: number;
  hosts:
    | 'all'
    | 'not-ok'
    | 'failed'
    | 'unreachable'
    | 'stopped'
    | 'chosen'
    | 'not-finished'
    | 'reasons';
  count?: number;
  /** AFS-438: the reasons the hosts were picked by (`hosts: 'reasons'`). */
  reasons?: string[];
  /** AFS-332: a run again of a lost run on another worker: not on this one. */
  avoidWorker?: { id: string; name: string };
}

/**
 * AFS-240: what a run again is made of, settled by the relaunch route through the launch's checks:
 * the commit and flow, the mode, the image, the credentials its configuration gives now, how it
 * steps, the hosts it is limited to. `inputs` (with `shown`, as anyone may see them) when they are
 * not the old run's own (at the newest commit, read again as that flow's types).
 */
export interface RelaunchPlan {
  commit: string;
  ref?: string;
  flow: Run['flow'];
  mode: Run['mode'];
  inventory?: string;
  workspaceInventory?: Run['workspaceInventory'];
  typedHosts?: TypedHosts;
  eeImage?: string;
  limit?: string;
  inputs?: Record<string, unknown>;
  shown?: Record<string, unknown>;
  targets?: string[];
  credentials: string[];
  /** null: not step by step. */
  step: StepAsked | null;
  /** The hosts it runs on, written to its limit file; absent: as its targets and `limit` say. */
  limitHosts?: string[];
  relaunchOf: RelaunchOf;
}

/**
 * AFS-177: what a step-by-step run keeps: what it was asked for, and what its driver said last
 * (`control`: carried into the segment after an approval).
 */
export interface StepRecord extends StepAsked {
  control?: StepControl;
  /** AFS-485: who pressed Pause (their login), until someone lets the run go on. */
  pausedBy?: string;
}

/**
 * AFS-205: a run shown as paused (a step-by-step run waiting before a step for Step or Continue):
 * still `running` to the API, "paused" in the pages' words and filters.
 */
export const isPaused = (run: Pick<Run, 'state' | 'pausedBefore' | 'pausedAfter'>): boolean =>
  run.state === 'running' && !!(run.pausedBefore || run.pausedAfter);

/** AFS-177: why a run that was paused when its server went away ended (it cannot go on). */
export const pausedGone = (
  title: string,
  how: 'restarted' | 'stopped' = 'restarted',
  who = 'the server',
) =>
  `Stopped: ${who} ${how} while the run was paused before ${title}; a paused run cannot go on after a restart`;

/** A run as a worker gets it: with its lease, and its inputs in full. */
export interface Job {
  run: Run;
  /** Proves the lease in every later call; a worker whose lease was given away has the old one. */
  token: string;
  leaseUntil: string;
  /** The inputs as the flow gets them, secrets included. Never log or show this. */
  inputs: Record<string, unknown>;
  /** AFS-240: the hosts the run is limited to (its limit file), when it is a run again of some. */
  limitHosts?: string[];
  /** AFS-569: a remote worker's: the names it is started for (`wantedOf`). */
  wanted?: string[];
  /** AFS-569: and the devices the server read of the inventory for those names (`Wanted.read`). */
  alsoRead?: string[];
  /** AFS-573: the counts it holds its inputs to, on the inventory Ansible has read. */
  atMost?: AtMost[];
  /** AFS-591: what its device scope allows: it connects to nothing else. */
  scope?: string[];
  /** AFS-424: the text of its workspace inventory, at the version it was launched with. */
  inventoryText?: string;
  /** AFS-489: why it has none though it names an inventory, and what to do. */
  inventoryProblem?: string;
}

export interface QueueLimits {
  /** AFS-330: the built-in worker's slots (AFS_MAX_RUNS); a remote worker has its own. */
  maxRuns: number;
  /** Runs at once of one project: two runs on the same devices at once is rarely meant. */
  perProject: number;
}

export interface RunFilter {
  /** AFS-274: the runs of one workspace (its id). */
  workspace?: string;
  project?: string;
  /** The flow's file in the repository (with `project`). */
  flow?: string;
  /**
   * AFS-193: `rejected` is a failed run whose approval was rejected or not decided in time;
   * `failed` leaves those out. AFS-205: `paused` is a step-by-step run paused before a step (its
   * state is `running`); `waiting` has those too: both wait for a person. AFS-232: `going` is a
   * run queued or running and not paused (Home's "still go").
   */
  state?: RunState | 'rejected' | 'paused' | 'going' | 'out-of-contact';
  /** Runs of this operation (its id). */
  operation?: string;
  /** Runs this person asked for (their login). */
  by?: string;
  /**
   * AFS-338 (ADR-0041 §2): the runs a worker took, by its id or its name (a removed worker's runs
   * keep its name). `server` has the runs from before workers too.
   */
  worker?: string;
  /** AFS-147: text in the flow's name or file, the configuration's name or the launcher's login. */
  q?: string;
  /** AFS-356 (R1E1-7): runs made at or after this time (Home's "Today" counts from one). */
  since?: string;
  /** The newest first; at most this many (1 to 200). */
  limit?: number;
  /**
   * The next page: the runs after the one a cursor names (`runCursor`), or the runs made before
   * a time. A time alone skips runs made in the same millisecond as a page's last one.
   */
  before?: string;
  /**
   * Only runs someone may see (AFS-27): of these workspaces, or of these flows (project, file).
   * Absent: every run.
   */
  visible?: { workspaces: string[]; flows: [string, string][] };
}

/**
 * AFS-330: the settings targets are resolved and judged with (getters, so a change in the pages
 * applies at the next claim or tick), and the server's version (a worker of another takes no job).
 */
export interface TargetingOptions extends Partial<TargetSettings> {
  version?: string;
  /** How long a run waits for a worker, over all its targets, before it fails. */
  queueWaitMinutes?: number;
  /**
   * AFS-331 (ADR-0041 §3): the run timeout (AFS_RUN_TIMEOUT_MINUTES): a remote worker's run out of
   * contact is lost at its attempt's start plus this plus 15 minutes (the contact limit).
   */
  runTimeoutMinutes?: number;
  /** AFS-338 (ADR-0041 §1.6): off: the built-in worker takes no job (AFS_BUILTIN_WORKER). */
  builtInWorker?: boolean;
  /** AFS-338: the built-in worker's tags (AFS_BUILTIN_WORKER_TAGS, default `server`). */
  builtInTags?: string[];
  /** AFS-45: where scenario checks run (AFS_SCENARIO_WORKER_TAGS, default `server`). */
  scenarioTags?: string[];
}

/** AFS-45: a scenario check's job, as the scenario checks put it in the queue. */
export interface ScenarioJobSpec {
  project: string;
  commit: string;
  ref?: string;
  flow: { file: string; key: string; name: string; version: number };
  image: string;
  by: { id: string; login: string };
}

/** AFS-331: past the run's own timeout, how long the server still waits for its report. */
export const CONTACT_GRACE_MS = 15 * 60_000;

/** AFS-331: a run out of contact or back in contact, for the audit log (the server is the actor). */
export interface ContactChange {
  run: { id: string; number: number; flow: string };
  worker: { id: string; name: string };
  /** When the lease ran out: the last contact. */
  lostAt: string;
}

/** AFS-330: a queued run as the queue view shows it. */
export interface QueuedRun {
  run: Run;
  /** Its targets, each marked when the run reached it. */
  targets: (RunTarget & { reached: boolean })[];
  reached: number;
  /** Why it waits, in one line. */
  reason: string;
  /** Since it joined the queue (launch, or back from an approval). */
  waitingSince: string;
}

/** AFS-330: a worker an operation of a workspace may name, as its form shows it. */
export interface TargetWorker {
  id: string;
  name: string;
  builtIn: boolean;
  /** AFS-338: the built-in worker, turned off by its setting. */
  off?: boolean;
  tags: string[];
  state: 'online' | 'offline' | 'draining' | 'update-needed';
  slots: number;
  free: number;
  /** AFS-473: `offline` here because it can run nothing now, though it is heard from: why. */
  notReady?: string;
}

export interface WorkerTargets {
  workers: TargetWorker[];
  /** The tags those workers have, with how many have each and how many of those are online. */
  tags: { tag: string; workers: number; online: number }[];
  /** Where runs of a configuration that names no targets go. */
  defaultTags: string[];
  /** The server's last resort; absent: none. */
  lastResort?: { target: RunTarget; label: string };
}

type Db = Kysely<Schema>;
type Row = Schema['run'];
/** A run as lists read it: its view alone may be of megabytes, and no list shows it (AFS-567). */
type Listed = Omit<Row, 'view_json' | 'inputs_enc'>;
const LISTED = Object.keys({
  id: 1,
  number: 1,
  project_id: 1,
  config_id: 1,
  config_name: 1,
  commit_id: 1,
  git_ref: 1,
  flow_file: 1,
  flow_key: 1,
  flow_name: 1,
  flow_version: 1,
  mode: 1,
  inventory: 1,
  inventory_id: 1,
  inventory_name: 1,
  inventory_version: 1,
  inventory_read: 1,
  typed_hosts: 1,
  plan_json: 1,
  ee_image: 1,
  ee_default: 1,
  run_limit: 1,
  inputs_shown_json: 1,
  targets_json: 1,
  credentials_json: 1,
  state: 1,
  requested_by: 1,
  requested_login: 1,
  created_at: 1,
  updated_at: 1,
  claimed_at: 1,
  started_at: 1,
  ended_at: 1,
  attempts: 1,
  lease_owner: 1,
  lease_token: 1,
  lease_until: 1,
  cancel_requested: 1,
  cancelled_by: 1,
  error: 1,
  host_count: 1,
  failed_count: 1,
  outcome_counts_json: 1,
  run_dir: 1,
  segments_json: 1,
  dev_bundle: 1,
  schedule_id: 1,
  shaped_by_json: 1,
  action_title: 1,
  step_json: 1,
  step_paused: 1,
  step_paused_after: 1,
  relaunch_of_json: 1,
  limit_hosts_json: 1,
  kind: 1,
  worker_targets_json: 1,
  target_reached: 1,
  target_since: 1,
  target_held_since: 1,
  queued_at: 1,
  worker_wait_from: 1,
  moves_json: 1,
  worker_id: 1,
  worker_name: 1,
  events_seq: 1,
  contact_lost_at: 1,
  lost_reason: 1,
  late_report_json: 1,
} satisfies Record<keyof Listed, 1>) as (keyof Listed)[];
/** A run's worker targets; null for a run from before targets (only the built-in takes it). */
const targetsOfRow = (row: Pick<Row, 'worker_targets_json'>): RunTarget[] | null =>
  row.worker_targets_json ? (JSON.parse(row.worker_targets_json) as RunTarget[]) : null;
const movesOfRow = (row: Pick<Row, 'moves_json'>): Move[] =>
  row.moves_json ? (JSON.parse(row.moves_json) as Move[]) : [];
/** What the queue knows of the runs it looks at: workspaces and projects, and server-only images. */
interface Facts {
  projects: Map<string, { workspace: string; name: string }>;
  localImages: Map<string, string>;
}
const jobOf = (row: Pick<Row, 'project_id' | 'ee_image'>, facts: Facts): JobFacts => {
  const local = row.ee_image ? facts.localImages.get(row.ee_image) : undefined;
  return {
    workspace: facts.projects.get(row.project_id)?.workspace ?? '',
    ...(local ? { localImage: local } : {}),
  };
};
/** AFS-473: why a worker said it can run nothing, from what its last heartbeat left. */
const notReadyOf = (health: string | null): string | undefined => {
  try {
    const why = health ? (JSON.parse(health) as { notReady?: unknown }).notReady : undefined;
    return typeof why === 'string' && why ? why : undefined;
  } catch {
    return undefined;
  }
};
const targetWorker = (w: WorkerSnap): TargetWorker => ({
  id: w.id,
  name: w.name,
  builtIn: w.builtIn,
  ...(w.off ? { off: true } : {}),
  tags: w.tags,
  state: !w.online
    ? 'offline'
    : w.draining
      ? 'draining'
      : w.updateNeeded
        ? 'update-needed'
        : 'online',
  slots: w.slots,
  free: Math.max(0, w.slots - w.used),
  ...(w.notReady ? { notReady: w.notReady } : {}),
});
/** AFS-338: the workers of a run's segments, said only when they differ. */
function segmentWorkersOf(json: string | null): Pick<Run, 'segmentWorkers'> {
  if (!json) return {};
  let list: { name?: string; worker?: string }[];
  try {
    list = JSON.parse(json);
  } catch {
    return {};
  }
  const said = list.flatMap((s) =>
    s.name && s.worker ? [{ segment: s.name, worker: s.worker }] : [],
  );
  return new Set(said.map((s) => s.worker)).size > 1 ? { segmentWorkers: said } : {};
}
/** The ids of the image the last of these segments ran in; none when they were not kept. */
export const ranInOf = (segments: readonly { image?: string[] }[]): string[] =>
  segments.at(-1)?.image ?? [];
/** How many queued runs are read at a time, and shown in the queue view. */
const QUEUE_PAGE = 500;
/** How many runs one tick moves or ends: each is told and audited; the next tick goes on. */
const TICK_CHANGES = 500;
/** When a server last looked at the waiting runs (AFS-571), and how long two looks may be apart. */
const LOOKED = 'queue.looked';
const LOOK_GAP_MS = 2 * 60_000;
const LOOK_WRITE_MS = 25_000;
/** `worker_wait_from` of a run that waits for its project's place alone. */
const HELD = 'held';
/** AFS-571: a queued run made this much after now was made while the clock was ahead. */
const AHEAD_MS = 60_000;

/** The number of a project's next run. AFS-343: scenario checks count down from -1. */
async function nextNumber(trx: Db, project: string): Promise<number> {
  const last = await trx
    .selectFrom('run')
    .select((eb) => eb.fn.max('number').as('n'))
    .where('project_id', '=', project)
    .where('number', '>', 0)
    .executeTakeFirst();
  return (
    Math.max(Number(last?.n ?? 0), Number(await getSetting(trx, topNumberKey(project))) || 0) + 1
  );
}
/** What choosing among the queued runs reads: not their inputs or what the canvas shows of them. */
const QUEUED = [
  'id',
  'number',
  'project_id',
  'kind',
  'schedule_id',
  'flow_name',
  'ee_image',
  'attempts',
  'created_at',
  'started_at',
  'queued_at',
  'worker_wait_from',
  'worker_targets_json',
  'target_reached',
  'target_held_since',
  'moves_json',
  'relaunch_of_json',
] as const;
type QueuedRow = Pick<Row, (typeof QUEUED)[number]>;
/** The projects that may run no more now, and those with a scenario check going. */
interface Places {
  full: string[];
  checking: string[];
  isFull(row: Pick<Row, 'project_id' | 'kind'>): boolean;
}
/** AFS-330: the queue's columns of a run that joins the queue with these targets. */
const freshRun = (targets: RunTarget[], at: string) => ({
  kind: 'flow',
  worker_targets_json: JSON.stringify(targets),
  target_reached: 0,
  target_since: at,
  target_held_since: null,
  queued_at: at,
  worker_wait_from: null,
  moves_json: null,
  worker_id: null,
  worker_name: null,
  events_seq: null,
  contact_lost_at: null,
  lost_reason: null,
  late_report_json: null,
});
/**
 * AFS-331: a run a remote worker holds (not the built-in one, nor a run from before workers):
 * its started attempt keeps its token for its report when contact is lost (ADR-0041 §3).
 */
const remoteOf = (row: Pick<Row, 'worker_id'>) => !!row.worker_id && row.worker_id !== BUILT_IN;
/**
 * AFS-332: a paused step-by-step or debug run lost with its worker: no longer said to be paused,
 * and its record says before (or after) which step it waited, so its page can say no host was in
 * a step then.
 */
const PAUSED_GONE = { step_paused: null, step_paused_after: null };
const pausedRecord = (row: Pick<Row, 'step_paused' | 'step_paused_after'>) =>
  row.step_paused
    ? {
        paused: {
          step: row.step_paused,
          ...(row.step_paused_after ? { after: true as const } : {}),
        },
      }
    : {};
/** AFS-332: the targets without the one naming `worker` alone (all of them when none is left). */
const withoutWorker = (targets: RunTarget[], worker: string | undefined): RunTarget[] => {
  const kept = worker ? targets.filter((t) => t.worker !== worker) : targets;
  return kept.length ? kept : targets;
};
/** AFS-332: the worker a run again of a lost run keeps away from (Run again on another worker). */
const avoidedBy = (row: Pick<Row, 'relaunch_of_json'>): string | undefined => {
  if (!row.relaunch_of_json?.includes('avoidWorker')) return undefined;
  try {
    return (JSON.parse(row.relaunch_of_json) as RelaunchOf).avoidWorker?.id;
  } catch {
    return undefined;
  }
};
/** AFS-331: the attempt began (`start` answered true): `events_seq` is null until then. */
const startedNow = (row: Pick<Row, 'events_seq'>) => row.events_seq !== null;
const iso = (at: Date) => at.toISOString();
const later = (at: Date, ms: number) => new Date(at.getTime() + ms).toISOString();
const context = (id: string) => `run:${id}`;
/** One lock for the whole queue on PostgreSQL; SQLite has one writer anyway. */
const QUEUE_LOCK = 724_411_019;

type Visible = { workspaces: string[]; flows: [string, string][] };
/** The runs of these workspaces and of these flows (project, file); not for a `Visible` of none. */
const seenBy = (visible: Visible) => (eb: ExpressionBuilder<Schema, 'run'>) =>
  eb.or([
    ...(visible.workspaces.length
      ? [
          eb(
            'project_id',
            'in',
            eb
              .selectFrom('project')
              .select('project.id')
              .where('project.workspace_id', 'in', visible.workspaces),
          ),
        ]
      : []),
    ...visible.flows.map(([project, file]) =>
      eb.and([eb('project_id', '=', project), eb('flow_file', '=', file)]),
    ),
  ]);

export class RunQueue {
  /**
   * AFS-29: told of each run that ended (succeeded, failed, cancelled, lost), however it ended,
   * once what ended it is in the database.
   */
  onEnded?: (id: string) => void;
  /**
   * AFS-131: told at once when someone asks a running run to stop, so the worker that has it
   * stops it now rather than at its next heartbeat (a short run had ended by then).
   */
  onStopAsked?: (id: string) => void;
  /** AFS-53: told of each run a worker took (again, when its first worker went away). */
  onStarted?: (id: string) => void;
  /** AFS-331: told of each remote worker's run that went out of contact (its lease ran out). */
  onOutOfContact?: (change: ContactChange) => void;
  /** AFS-332: told of each run lost with its remote worker (why, and who gave up on it). */
  onLost?: (id: string, why: LostReason, by?: string) => void;
  /** AFS-332: told of hosts a lost run (reported late) and its run again both changed. */
  onChangedTwice?: (found: { lost: string; again: string; hosts: string[] }) => void;
  /** AFS-338: told of each paused run stopped because its worker restarted, with why. */
  onPausedStopped?: (id: string, why: string) => void;

  constructor(
    private readonly db: Db,
    private readonly kind: 'sqlite' | 'postgres',
    private readonly key: MasterKey,
    readonly limits: QueueLimits = { maxRuns: 4, perProject: 1 },
    readonly targeting: TargetingOptions = {},
  ) {}

  /** AFS-400: a configuration's stored secret inputs, opened for a launch. Never log this. */
  storedInputs(config: string): Promise<Record<string, string>> {
    return openStoredInputs(this.db, this.key, config);
  }

  /** Why a run cannot take the variables of these credentials: said before it is queued. */
  variablesProblem(credentials: readonly string[]): Promise<string | undefined> {
    return variablesProblem(this.db, this.key, credentials);
  }

  /** AFS-400: stores (or, with null, forgets) secret inputs of a configuration. */
  keepStoredInputs(
    config: string,
    changes: Record<string, string | null>,
    by: { id: string; login: string },
  ): Promise<void> {
    return keepStoredInputs(this.db, this.key, config, changes, by);
  }

  /** AFS-515: the flow a run ran, at its commit (the app sets it; the queue has no git). */
  flowOf?: (run: Pick<Run, 'project' | 'commit' | 'flow'>) => Promise<FlowDocument | undefined>;
  /** The devices a run was for, where it said no word of them itself (the app sets it too). */
  devicesOf?: (run: Run) => Promise<string[]>;
  /** AFS-569: the names a run is started for, to say which the inventory Ansible reads lacks. */
  wantedOf?: (run: Run, limitHosts?: readonly string[]) => Promise<Wanted>;

  /**
   * AFS-499: the runs this server's own worker has in hand, each with its lease token. While the
   * database is away their leases cannot be kept, and they are not lost for that: this process
   * knows that they go, or holds their end until it can be recorded.
   */
  readonly inHand = new Map<string, string>();
  /** A clock that never jumps, in ms; tests give their own. */
  clock = () => performance.now();
  private readonly silences = new Silences(LEASE_MS);
  private readonly jumps = new JumpWatch();
  /** Ends whose write got no answer: the lease and the time each was written with. */
  private readonly unsaid = new Map<string, { token: string; ended: string }>();

  /** AFS-464: why the built-in worker of this server takes no run now (its executor says). */
  builtInWaits?: () => string | undefined;

  /** Whether this server may give out runs: not beside another one on its database (serve.ts). */
  mayTake?: () => boolean;

  /** AFS-330: the targeting settings now, with their defaults. */
  private settings(): TargetSettings & { queueWaitMinutes: number } {
    const t = this.targeting;
    return {
      defaultTags: t.defaultTags?.length ? t.defaultTags : DEFAULT_SETTINGS.defaultTags,
      lastResort: t.lastResort ?? DEFAULT_SETTINGS.lastResort,
      lastResortWhen: t.lastResortWhen?.length ? t.lastResortWhen : DEFAULT_SETTINGS.lastResortWhen,
      lastResortWaitMinutes: t.lastResortWaitMinutes ?? DEFAULT_SETTINGS.lastResortWaitMinutes,
      queueWaitMinutes: t.queueWaitMinutes ?? 60,
    };
  }

  /**
   * AFS-330: every worker as the queue judges it now: the built-in one (always there, with
   * AFS_MAX_RUNS slots, even before its row is made) and the registered ones, with the runs each
   * holds. A run from before workers (no worker id) is the built-in worker's.
   */
  private async workersNow(db: Db, now: Date): Promise<WorkerSnap[]> {
    const rows = await db
      .selectFrom('worker')
      .selectAll()
      .orderBy('built_in', 'desc')
      .orderBy('name')
      .execute();
    const held = await db
      .selectFrom('run')
      .select(['worker_id', (eb) => eb.fn.countAll().as('n')])
      .where('state', '=', 'running')
      .groupBy('worker_id')
      .execute();
    const used = new Map<string, number>();
    for (const r of held) {
      const id = r.worker_id ?? BUILT_IN;
      used.set(id, (used.get(id) ?? 0) + Number(r.n));
    }
    const version = this.targeting.version ?? serverMeta().version;
    const parse = (text: string | null) => {
      try {
        return text ? (JSON.parse(text) as string[]) : null;
      } catch {
        return null;
      }
    };
    // AFS-338: the built-in worker's switch and tags are settings, read now: turned off, it is
    // offline to the queue (its runs fall back as from any offline worker), and says why.
    const builtInOff = this.targeting.builtInWorker === false;
    const waits = this.builtInWaits?.();
    const builtInTags = this.targeting.builtInTags?.length
      ? this.targeting.builtInTags
      : [BUILT_IN];
    const snaps: WorkerSnap[] = rows.map((row) => {
      const builtIn = row.built_in === 1;
      const seen = row.last_seen_at ? Date.parse(row.last_seen_at) : 0;
      const heard = builtIn
        ? !builtInOff
        : (row.state === 'active' || row.state === 'draining') && seenNow(seen, now);
      // AFS-473: without its engine it is no better than an offline one: a run moves on.
      const notReady = !builtIn && heard ? notReadyOf(row.health_json) : undefined;
      const online = heard && !notReady;
      return {
        id: row.id,
        name: row.name,
        builtIn,
        ...(builtIn && builtInOff ? { off: true } : {}),
        ...(builtIn && waits ? { waits } : {}),
        tags: builtIn ? builtInTags : (parse(row.tags_json) ?? []),
        workspaces: parse(row.workspaces_json),
        slots: builtIn ? this.limits.maxRuns : (row.slots ?? 1),
        used: used.get(row.id) ?? 0,
        registered: row.state !== 'revoked',
        online,
        heard: !!row.last_seen_at,
        draining: !builtIn && row.state === 'draining',
        updateNeeded: !builtIn && online && row.version !== version,
        ...(notReady ? { notReady } : {}),
      };
    });
    if (!snaps.some((w) => w.builtIn))
      snaps.unshift({
        id: BUILT_IN,
        name: BUILT_IN,
        builtIn: true,
        ...(builtInOff ? { off: true } : {}),
        ...(waits ? { waits } : {}),
        tags: builtInTags,
        workspaces: null,
        slots: this.limits.maxRuns,
        used: used.get(BUILT_IN) ?? 0,
        registered: true,
        online: !builtInOff,
        draining: false,
        updateNeeded: false,
      });
    return snaps;
  }

  /**
   * AFS-330: the workspaces and names of the runs' projects, and which of their images are built
   * on the server only (an environment's build not pushed to a registry, ADR-0041 §1.5).
   */
  private async factsOf(db: Db, rows: Pick<Row, 'project_id' | 'ee_image'>[]): Promise<Facts> {
    const ids = [...new Set(rows.map((r) => r.project_id))];
    const projects = ids.length
      ? await db
          .selectFrom('project')
          .select(['id', 'workspace_id', 'name'])
          .where('id', 'in', ids)
          .execute()
      : [];
    const images = [...new Set(rows.map((r) => r.ee_image).filter((i): i is string => !!i))];
    const builds = images.length
      ? await db
          .selectFrom('environment_build')
          .innerJoin('environment', 'environment.id', 'environment_build.environment_id')
          .select(['environment_build.image', 'environment_build.pushed_image', 'environment.name'])
          // A registered image's looks are not builds: it comes from a registry anyway.
          .where('environment.kind', '!=', 'image')
          .where((eb) =>
            eb.or([
              eb('environment_build.image', 'in', images),
              eb('environment_build.pushed_image', 'in', images),
            ]),
          )
          .execute()
      : [];
    const localImages = new Map<string, string>();
    for (const image of images) {
      const built = builds.find((b) => b.image === image);
      if (built && !builds.some((b) => b.pushed_image === image))
        localImages.set(image, built.name);
    }
    return {
      projects: new Map(projects.map((p) => [p.id, { workspace: p.workspace_id, name: p.name }])),
      localImages,
    };
  }

  /**
   * AFS-330: the targets a launch of this configuration gets now: its own (or the default tags)
   * and the last resort, as the settings say.
   */
  private async targetsFor(db: Db, config: string | null): Promise<RunTarget[]> {
    const row = config
      ? await db
          .selectFrom('launch_config')
          .select(['targets_json', 'last_resort'])
          .where('id', '=', config)
          .executeTakeFirst()
      : undefined;
    const workers = await db.selectFrom('worker').select(['id', 'name']).execute();
    if (!workers.some((w) => w.id === BUILT_IN)) workers.push({ id: BUILT_IN, name: BUILT_IN });
    return resolveTargets(
      row?.targets_json ? (JSON.parse(row.targets_json) as TargetSpec[]) : null,
      row?.last_resort === 'none',
      this.settings(),
      workers,
    );
  }

  /**
   * AFS-338 (ADR-0041 §2): where a launch of this configuration would go now, with each target's
   * workers as they stand (online, free slots), so the launch form can say "dc-east-1 (1 of 2
   * slots free)" and that the main target has no worker online before Launch.
   */
  async whereNow(config: string, workspace: string, now = new Date()): Promise<WhereNow> {
    const targets = await this.targetsFor(this.db, config);
    const workers = await this.workersNow(this.db, now);
    const states = targets.map((t) => {
      const members = workers.filter(
        (w) => w.registered && inTarget(w, t) && mayRunWorkspace(w, workspace),
      );
      const usable = members.filter((w) => w.online && !w.draining && !w.updateNeeded);
      return {
        workers: members.length,
        online: usable.length,
        slots: usable.reduce((n, w) => n + w.slots, 0),
        free: usable.reduce((n, w) => n + Math.max(0, w.slots - w.used), 0),
        ...(members.length > 0 && members.every((w) => w.off) ? { off: true } : {}),
      };
    });
    const reader = probeWorker(targets, workers, { workspace });
    const row = await this.db
      .selectFrom('launch_config')
      .select('last_resort')
      .where('id', '=', config)
      .executeTakeFirst();
    // The same words as the launch's refusal (targetProblem), said before Launch.
    const refused = noWorkerProblem(targets, workers, { workspace }, row?.last_resort === 'none');
    const resort =
      row?.last_resort === 'none'
        ? undefined
        : lastResortOf(
            this.settings(),
            workers.map((w) => ({ id: w.id, name: w.name })),
          );
    return {
      targets,
      states,
      ...(resort ? { lastResort: resort } : {}),
      ...(reader && !reader.builtIn ? { reader: reader.name } : {}),
      ...(refused ? { refused } : {}),
    };
  }

  /**
   * AFS-338 (ADR-0041 §3): a remote worker started again (its first heartbeat says so): its
   * step-by-step and debug runs paused there and not among the jobs it names are stopped at once,
   * as the server's own are after a restart (a paused run cannot go on in a new process). Without
   * this they stayed out of contact until their contact limit, and then were lost.
   */
  async stopPausedOf(
    workerId: string,
    workerName: string,
    keep: string[],
    now = new Date(),
  ): Promise<string[]> {
    if (workerId === BUILT_IN) return [];
    const stopped: { id: string; why: string }[] = [];
    await this.locked(async (trx) => {
      const rows = await trx
        .selectFrom('run')
        .selectAll()
        .where('state', '=', 'running')
        .where('worker_id', '=', workerId)
        .where('step_paused', 'is not', null)
        .execute();
      for (const row of rows) {
        if (keep.includes(row.id) || !row.step_paused) continue;
        const why = pausedGone(row.step_paused, 'restarted', `the worker ${workerName}`);
        await trx
          .updateTable('run')
          .set({
            state: 'cancelled',
            ended_at: iso(now),
            lease_owner: null,
            lease_token: null,
            lease_until: null,
            contact_lost_at: null,
            ...PAUSED_GONE,
            error: why,
            ...(row.view_json
              ? { view_json: JSON.stringify(pausedGoneView(row.view_json, row.step_paused, why)) }
              : {}),
            updated_at: iso(now),
          })
          .where('id', '=', row.id)
          .where('state', '=', 'running')
          .execute();
        stopped.push({ id: row.id, why });
      }
    });
    for (const s of stopped) this.onPausedStopped?.(s.id, s.why);
    this.ended(stopped.map((s) => s.id));
    return stopped.map((s) => s.id);
  }

  /**
   * AFS-338 (ADR-0041 §2): the operations that name a worker among their targets, and
   * whether it is their only place (no other target, the last resort included): revoking or
   * draining it leaves their runs nowhere to go, which its page says first.
   */
  async configsNaming(
    workerId: string,
  ): Promise<{ id: string; name: string; project: string; only: boolean }[]> {
    const rows = await this.db
      .selectFrom('launch_config')
      .innerJoin('project', 'project.id', 'launch_config.project_id')
      .select([
        'launch_config.id as id',
        'launch_config.name as name',
        'launch_config.targets_json as targets_json',
        'launch_config.last_resort as last_resort',
        'project.name as project',
      ])
      .where('launch_config.targets_json', 'is not', null)
      .orderBy('project.name')
      .orderBy('launch_config.name')
      .execute();
    const workers = await this.db.selectFrom('worker').select(['id', 'name']).execute();
    if (!workers.some((w) => w.id === BUILT_IN)) workers.push({ id: BUILT_IN, name: BUILT_IN });
    const out: { id: string; name: string; project: string; only: boolean }[] = [];
    for (const row of rows) {
      let specs: TargetSpec[];
      try {
        specs = JSON.parse(row.targets_json as string) as TargetSpec[];
      } catch {
        continue;
      }
      if (!specs.some((t) => t.worker === workerId)) continue;
      const targets = resolveTargets(specs, row.last_resort === 'none', this.settings(), workers);
      out.push({
        id: row.id,
        name: row.name,
        project: row.project,
        only: targets.every((t) => t.worker === workerId),
      });
    }
    return out;
  }

  private ended(ids: string[]): void {
    for (const id of ids) this.onEnded?.(id);
  }

  /** Runs `work` with the queue to itself: numbering and claiming must not interleave. */
  private locked<T>(work: (trx: Db) => Promise<T>): Promise<T> {
    return this.db.transaction().execute(async (trx) => {
      if (this.kind === 'postgres')
        await sql`select pg_advisory_xact_lock(${QUEUE_LOCK})`.execute(trx);
      return work(trx);
    });
  }

  private of(row: Listed): Run {
    return {
      id: row.id,
      number: row.number,
      project: row.project_id,
      ...(row.config_id ? { operation: { id: row.config_id, name: row.config_name ?? '' } } : {}),
      commit: row.commit_id,
      ...(row.git_ref ? { ref: row.git_ref } : {}),
      flow: {
        file: row.flow_file,
        key: row.flow_key,
        name: row.flow_name,
        version: row.flow_version,
      },
      mode: row.mode as Run['mode'],
      ...(row.inventory ? { inventory: row.inventory } : {}),
      ...(row.inventory_id && row.inventory_version !== null
        ? {
            workspaceInventory: {
              id: row.inventory_id,
              name: row.inventory_name ?? '',
              version: row.inventory_version,
              ...(row.inventory_read !== null ? { read: row.inventory_read } : {}),
            },
          }
        : {}),
      ...(row.typed_hosts ? { typedHosts: JSON.parse(row.typed_hosts) as TypedHosts } : {}),
      ...(row.ee_image ? { eeImage: row.ee_image } : {}),
      ...(row.run_limit ? { limit: row.run_limit } : {}),
      inputs: JSON.parse(row.inputs_shown_json) as Record<string, unknown>,
      targets: JSON.parse(row.targets_json) as string[],
      credentials: JSON.parse(row.credentials_json) as string[],
      state: row.state as RunState,
      requestedBy: { id: row.requested_by, login: row.requested_login },
      ...(row.shaped_by_json ? (JSON.parse(row.shaped_by_json) as LaunchedThrough) : {}),
      createdAt: row.created_at,
      ...(row.claimed_at ? { claimedAt: row.claimed_at } : {}),
      ...(row.started_at ? { startedAt: row.started_at } : {}),
      ...(row.ended_at ? { endedAt: row.ended_at } : {}),
      attempts: row.attempts,
      cancelRequested: row.cancel_requested === 1,
      ...(row.cancelled_by ? { cancelledBy: row.cancelled_by } : {}),
      ...(row.lease_owner ? { worker: row.lease_owner } : {}),
      ...(row.error ? { error: row.error } : {}),
      ...(row.host_count !== null
        ? { hosts: { total: row.host_count, failed: row.failed_count ?? 0 } }
        : {}),
      ...(row.outcome_counts_json ? { counts: JSON.parse(row.outcome_counts_json) } : {}),
      ...(row.dev_bundle ? { dev: true } : {}),
      ...(row.dev_bundle?.startsWith(DRAFT_PREFIX) ? { draft: true } : {}),
      ...(row.schedule_id ? { schedule: row.schedule_id } : {}),
      ...(row.action_title ? { published: row.action_title } : {}),
      ...(row.ee_default === 1 ? { serverDefault: true as const } : {}),
      ...(row.step_json ? { step: stepAsked(row.step_json), ...pausedByOf(row) } : {}),
      ...(row.step_paused
        ? row.step_paused_after
          ? { pausedAfter: row.step_paused }
          : { pausedBefore: row.step_paused }
        : {}),
      ...(row.relaunch_of_json
        ? { relaunchOf: JSON.parse(row.relaunch_of_json) as RelaunchOf }
        : {}),
      ...(row.limit_hosts_json ? { hostLimit: hostLimitOf(row.limit_hosts_json) } : {}),
      ...(controllerAside(row.plan_json) ? { controllerSteps: true as const } : {}),
      ...(row.worker_targets_json
        ? {
            workerTargets: targetsOfRow(row) ?? [],
            targetReached: row.target_reached ?? 0,
            ...(row.target_since ? { targetReachedAt: row.target_since } : {}),
            ...(row.moves_json ? { moves: movesOfRow(row) } : {}),
          }
        : {}),
      ...(row.worker_id
        ? { ranOn: { id: row.worker_id, name: row.worker_name ?? row.worker_id } }
        : {}),
      ...segmentWorkersOf(row.segments_json),
      ...this.contactFacts(row),
      ...(row.kind === 'scenarios' ? { kind: 'scenarios' as const } : {}),
    };
  }

  /** AFS-332: the contact limit of a remote worker's attempt: its start, the run timeout, 15 minutes. */
  private limitOf(row: Pick<Row, 'claimed_at' | 'started_at' | 'created_at'>): number {
    const from = Date.parse(row.claimed_at ?? row.started_at ?? row.created_at);
    return from + this.contactMs();
  }

  private contactMs(): number {
    return (this.targeting.runTimeoutMinutes ?? 120) * 60_000 + CONTACT_GRACE_MS;
  }

  /** AFS-332: out of contact now, lost with its worker, its late report, hosts changed twice. */
  private contactFacts(row: Listed): Partial<Run> {
    const record = contactOf(row.late_report_json);
    const out: Partial<Run> = {};
    if (row.state === 'running' && row.contact_lost_at)
      out.contact = {
        lostAt: row.contact_lost_at,
        limit: new Date(this.limitOf(row)).toISOString(),
        worker: row.worker_name ?? row.worker_id ?? '',
      };
    // AFS-464: a run that ended or was lost says so instead.
    if (row.state === 'running' && record.engineAway) out.engineAway = record.engineAway;
    if (row.state === 'lost' && record.lost) {
      const { report: _report, byName, by, ...lost } = record.lost;
      out.lost = { ...lost, ...(by ? { by: byName ?? by } : {}) };
    }
    if (record.late) out.lateReport = record.late;
    if (record.changedTwice?.length) out.changedTwice = record.changedTwice;
    return out;
  }

  /**
   * Puts a settled launch in the queue. `shown` is the inputs as anyone may see them (secrets
   * as ***); the inputs in full are kept sealed with the master key.
   */
  enqueue(
    launch: PreparedLaunch,
    shown: Record<string, unknown>,
    by: { id: string; login: string },
    configName?: string,
    now = new Date(),
    /** AFS-467: the request's Idempotency-Key row, tied to the run as it is made. */
    key?: string,
    /** Its plan: with the run from the start, as a worker takes a run at once (AFS-573). */
    plan?: RunPlan,
  ): Promise<Run> {
    return this.locked(async (trx) => {
      const id = randomUUID();
      const at = iso(now);
      const targets = await this.targetsFor(trx, launch.operation);
      const row: Row = {
        id,
        number: await nextNumber(trx, launch.project),
        project_id: launch.project,
        config_id: launch.operation,
        config_name: configName ?? null,
        commit_id: launch.commit,
        git_ref: launch.ref ?? null,
        flow_file: launch.flow.file,
        flow_key: launch.flow.key,
        flow_name: launch.flow.name,
        flow_version: launch.flow.version,
        mode: launch.mode,
        inventory: launch.inventory ?? null,
        inventory_id: launch.workspaceInventory?.id ?? null,
        inventory_name: launch.workspaceInventory?.name ?? null,
        inventory_version: launch.workspaceInventory?.version ?? null,
        inventory_read: launch.workspaceInventory?.read ?? null,
        typed_hosts: launch.typedHosts ? JSON.stringify(launch.typedHosts) : null,
        plan_json: plan ? JSON.stringify(plan) : null,
        ee_image: launch.eeImage ?? null,
        ee_default: launch.eeImage ? 0 : null,
        run_limit: launch.limit ?? null,
        inputs_enc: seal(this.key, JSON.stringify(launch.inputs), context(id)),
        inputs_shown_json: JSON.stringify(shown),
        targets_json: JSON.stringify(launch.targets),
        credentials_json: JSON.stringify(launch.credentials),
        state: 'queued',
        requested_by: by.id,
        requested_login: by.login,
        created_at: at,
        updated_at: at,
        claimed_at: null,
        started_at: null,
        ended_at: null,
        attempts: 0,
        lease_owner: null,
        lease_token: null,
        lease_until: null,
        cancel_requested: 0,
        cancelled_by: null,
        error: null,
        view_json: null,
        host_count: null,
        failed_count: null,
        outcome_counts_json: null,
        run_dir: null,
        segments_json: null,
        dev_bundle: launch.dev ?? null,
        schedule_id: launch.schedule ?? null,
        shaped_by_json: launch.through ? JSON.stringify(launch.through) : null,
        action_title: launch.published ?? null,
        step_json: launch.step ? JSON.stringify(launch.step) : null,
        step_paused: null,
        step_paused_after: null,
        relaunch_of_json: null,
        // AFS-422: a flow that wraps a playbook runs on exactly its devices.
        limit_hosts_json: launch.limitHosts?.length ? JSON.stringify(launch.limitHosts) : null,
        ...freshRun(targets, at),
      };
      await trx.insertInto('run').values(row).execute();
      if (key) await tieKey(trx, key, id);
      return this.of(row);
    });
  }

  /**
   * AFS-45 (ADR-0041 §5): a scenario check's job (kind `scenarios`) in the queue: a number below zero, no
   * inputs and no credentials (scenario runs use stubs on a local connection), aimed at the
   * workers of AFS_SCENARIO_WORKER_TAGS, then the last resort, like a run.
   */
  enqueueScenarios(spec: ScenarioJobSpec, now = new Date()): Promise<Run> {
    return this.locked(async (trx) => {
      const id = randomUUID();
      const at = iso(now);
      const workers = await trx.selectFrom('worker').select(['id', 'name']).execute();
      if (!workers.some((w) => w.id === BUILT_IN)) workers.push({ id: BUILT_IN, name: BUILT_IN });
      const tags = this.targeting.scenarioTags?.length ? this.targeting.scenarioTags : [BUILT_IN];
      const targets = resolveTargets([{ tags }], false, this.settings(), workers);
      // A run's number is unique in its project, and the pages count runs from 1: a check's job
      // counts down from -1 instead, never shown.
      const lowest = await trx
        .selectFrom('run')
        .select((eb) => eb.fn.min('number').as('n'))
        .where('project_id', '=', spec.project)
        .where('number', '<', 0)
        .executeTakeFirst();
      const row: Row = {
        id,
        number: Math.min(Number(lowest?.n ?? 0), 0) - 1,
        project_id: spec.project,
        config_id: null,
        config_name: null,
        commit_id: spec.commit,
        git_ref: spec.ref ?? null,
        flow_file: spec.flow.file,
        flow_key: spec.flow.key,
        flow_name: spec.flow.name,
        flow_version: spec.flow.version,
        mode: 'check',
        inventory: null,
        inventory_id: null,
        inventory_read: null,
        typed_hosts: null,
        plan_json: null,
        inventory_name: null,
        inventory_version: null,
        ee_image: spec.image,
        ee_default: 0,
        run_limit: null,
        inputs_enc: seal(this.key, '{}', context(id)),
        inputs_shown_json: '{}',
        targets_json: '[]',
        credentials_json: '[]',
        state: 'queued',
        requested_by: spec.by.id,
        requested_login: spec.by.login,
        created_at: at,
        updated_at: at,
        claimed_at: null,
        started_at: null,
        ended_at: null,
        attempts: 0,
        lease_owner: null,
        lease_token: null,
        lease_until: null,
        cancel_requested: 0,
        cancelled_by: null,
        error: null,
        view_json: null,
        host_count: null,
        failed_count: null,
        outcome_counts_json: null,
        run_dir: null,
        segments_json: null,
        dev_bundle: null,
        schedule_id: null,
        shaped_by_json: null,
        action_title: null,
        step_json: null,
        step_paused: null,
        step_paused_after: null,
        relaunch_of_json: null,
        limit_hosts_json: null,
        ...freshRun(targets, at),
        kind: 'scenarios',
      };
      await trx.insertInto('run').values(row).execute();
      return this.of(row);
    });
  }

  /**
   * AFS-45: a scenario job no worker took yet leaves the queue (a newer commit's check of the
   * same flow took its place). False when a worker has it already, or it ended.
   */
  async dropQueued(id: string, now = new Date()): Promise<boolean> {
    const done = await this.locked((trx) =>
      trx
        .updateTable('run')
        .set({ state: 'cancelled', ended_at: iso(now), updated_at: iso(now) })
        .where('id', '=', id)
        .where('kind', '=', 'scenarios')
        .where('state', '=', 'queued')
        .executeTakeFirst(),
    );
    return Number(done.numUpdatedRows) > 0;
  }

  /** How a run went, as the designer shows it; undefined until it ended (or when it never ran). */
  /** AFS-407: keeps a run's hosts counted by where they ended. */
  async setCounts(id: string, counts: NonNullable<Run['counts']>): Promise<void> {
    await this.db
      .updateTable('run')
      .set({ outcome_counts_json: JSON.stringify(counts) })
      .where('id', '=', id)
      .execute();
  }

  async view(id: string): Promise<unknown | undefined> {
    const row = await this.db
      .selectFrom('run')
      .select(['view_json', 'state', 'error'])
      .where('id', '=', id)
      .executeTakeFirst();
    return row?.view_json ? failedView(JSON.parse(row.view_json), row.state, row.error) : undefined;
  }

  /**
   * AFS-240: a run's inputs in full, secrets too, for a run again of it (checked as a launch's).
   * Never log or show this.
   */
  async inputsOf(id: string): Promise<Record<string, unknown> | undefined> {
    const row = await this.db
      .selectFrom('run')
      .select('inputs_enc')
      .where('id', '=', id)
      .executeTakeFirst();
    return row
      ? (JSON.parse(open(this.key, row.inputs_enc, context(id))) as Record<string, unknown>)
      : undefined;
  }

  /**
   * AFS-432: the devices of a run's limit file, every one of them (`hostLimit` keeps only the
   * first 20 for the pages). The controller is left out: it is in the file so a wrapped
   * playbook's plays on localhost run, and it is not a device.
   */
  async limitDevicesOf(id: string): Promise<string[]> {
    const row = await this.db
      .selectFrom('run')
      .select('limit_hosts_json')
      .where('id', '=', id)
      .executeTakeFirst();
    if (!row?.limit_hosts_json) return [];
    return (JSON.parse(row.limit_hosts_json) as string[]).filter((h) => !CONTROLLERS.has(h));
  }

  /**
   * The view of a run that ended without a word of what it did to its devices (its worker was
   * killed at once, the disk was full), when Ansible may have run: every device it was for is
   * named, as stopped where nobody saw. Undefined when they are known, or cannot be.
   */
  async unseen(run: Run, view: RunView | undefined): Promise<RunView | undefined> {
    if (view?.summary?.hosts?.length) return undefined;
    const limited = await this.limitDevicesOf(run.id);
    const hosts = limited.length
      ? limited
      : ((await this.devicesOf?.(run).catch(() => undefined)) ?? []);
    if (!hosts.length) return undefined;
    return {
      id: run.id,
      mode: run.mode,
      startedAt: run.startedAt ?? new Date().toISOString(),
      state: 'running',
      ...view,
      summary: {
        outcome: {},
        failures: [],
        unreachable: [],
        nodes: {},
        ...view?.summary,
        stoppedEarly: true,
        hosts,
      },
    } as RunView;
  }

  /** AFS-185: a person's name by their login, as the pages show people (the login if none). */
  personName(login: string): Promise<string> {
    return nameOf(this.db, login);
  }

  async get(id: string): Promise<Run | undefined> {
    const row = await this.db.selectFrom('run').selectAll().where('id', '=', id).executeTakeFirst();
    return row ? this.of(row) : undefined;
  }

  async list(filter: RunFilter = {}): Promise<Run[]> {
    let query = this.db
      .selectFrom('run')
      .select(LISTED)
      .orderBy('created_at', 'desc')
      .orderBy('number', 'desc')
      // Numbers count within a project: the id settles runs of two projects made at once, so
      // that the order is the same each time and a page can go on where the last one ended.
      .orderBy('id', 'desc')
      .limit(Math.min(Math.max(filter.limit ?? 50, 1), 200))
      // AFS-45: scenario checks' jobs are not runs (ADR-0041 migrations).
      .where('kind', '=', 'flow');
    if (filter.workspace)
      query = query.where(
        'project_id',
        'in',
        this.db.selectFrom('project').select('id').where('workspace_id', '=', filter.workspace),
      );
    if (filter.project) query = query.where('project_id', '=', filter.project);
    if (filter.flow) query = query.where('flow_file', '=', filter.flow);
    if (filter.state === 'rejected' || filter.state === 'failed') {
      const against = this.db
        .selectFrom('run_gate')
        .select('run_gate.run_id')
        .where('run_gate.status', 'in', ['rejected', 'timed out']);
      query = query
        .where('state', '=', 'failed')
        .where('id', filter.state === 'rejected' ? 'in' : 'not in', against);
    } else if (filter.state === 'paused')
      query = query.where('state', '=', 'running').where('step_paused', 'is not', null);
    // AFS-417: every run that has not ended (queued, running, paused, waiting, out of contact).
    else if (filter.state === 'going')
      query = query.where('state', 'in', ['queued', 'running', 'waiting']);
    else if (filter.state === 'waiting')
      query = query.where((eb) =>
        eb.or([
          eb('state', '=', 'waiting'),
          eb.and([eb('state', '=', 'running'), eb('step_paused', 'is not', null)]),
        ]),
      );
    // AFS-332: a run out of contact is running, with its worker fallen silent.
    else if (filter.state === 'out-of-contact')
      query = query.where('state', '=', 'running').where('contact_lost_at', 'is not', null);
    else if (filter.state) query = query.where('state', '=', filter.state);
    if (filter.operation) query = query.where('config_id', '=', filter.operation);
    if (filter.by) query = query.where('requested_login', '=', filter.by);
    if (filter.since) query = query.where('created_at', '>=', new Date(filter.since).toISOString());
    const worker = filter.worker?.trim().toLowerCase();
    if (worker)
      query = query.where((eb) =>
        eb.or([
          eb('worker_id', '=', worker),
          eb('worker_name', '=', worker),
          // A run that started before workers has no worker: it ran on the server.
          ...(worker === BUILT_IN
            ? [eb.and([eb('worker_id', 'is', null), eb('started_at', 'is not', null)])]
            : []),
        ]),
      );
    const words = filter.q?.trim().toLowerCase();
    if (words) {
      // Typed text is matched as it is: % and _ are not wildcards here.
      const like = `%${words.replace(/[!%_]/g, (c) => `!${c}`)}%`;
      const number = /^#?(\d+)$/.exec(words)?.[1];
      query = query.where((eb) =>
        eb.or([
          sql<boolean>`lower(flow_name) like ${like} escape '!'`,
          sql<boolean>`lower(flow_file) like ${like} escape '!'`,
          sql<boolean>`lower(coalesce(config_name, '')) like ${like} escape '!'`,
          sql<boolean>`lower(requested_login) like ${like} escape '!'`,
          ...(number ? [eb('number', '=', Number(number))] : []),
        ]),
      );
    }
    const before = filter.before ? readBefore(filter.before) : undefined;
    const last = before?.run;
    if (before && last)
      query = query.where((eb) =>
        eb.or([
          eb('created_at', '<', before.createdAt),
          eb.and([
            eb('created_at', '=', before.createdAt),
            eb.or([
              eb('number', '<', last.number),
              eb.and([eb('number', '=', last.number), eb('id', '<', last.id)]),
            ]),
          ]),
        ]),
      );
    else if (before) query = query.where('created_at', '<', before.createdAt);
    const visible = filter.visible;
    if (visible) {
      if (!visible.workspaces.length && !visible.flows.length) return [];
      query = query.where(seenBy(visible));
    }
    return (await query.execute()).map((row) => this.of(row));
  }

  /** How many runs a project has that are still going. */
  async activeCount(projectId: string): Promise<number> {
    const row = await this.db
      .selectFrom('run')
      .select((eb) => eb.fn.countAll().as('n'))
      .where('project_id', '=', projectId)
      .where('state', 'in', [...ACTIVE])
      .executeTakeFirstOrThrow();
    return Number(row.n);
  }

  /**
   * AFS-232: why a run launched by another run of the same project waits for a place: the project
   * runs as many at once as it may, and the launching run holds one of them until it ends (a
   * run waiting for its child there would wait for ever). Undefined when it does not.
   */
  async heldByLauncher(run: Run, launcher: string): Promise<string | undefined> {
    if (run.state !== 'queued') return undefined;
    const parent = await this.get(launcher);
    if (!parent || parent.project !== run.project || parent.state !== 'running') return undefined;
    const row = await this.db
      .selectFrom('run')
      .select((eb) => eb.fn.countAll().as('n'))
      .where('project_id', '=', run.project)
      .where('state', '=', 'running')
      .executeTakeFirstOrThrow();
    if (Number(row.n) < this.limits.perProject) return undefined;
    const n = this.limits.perProject;
    return `It waits for a place: this project runs ${n === 1 ? 'one run' : `${n} runs`} at once (AFS_MAX_RUNS_PER_PROJECT), and run #${parent.number}, which launched it, holds ${n === 1 ? 'it' : 'one'} until it ends`;
  }

  /**
   * Gives a worker the oldest queued run that fits the limits, with a lease; undefined when
   * there is none. A run of a project that has as many runs going as it may waits its turn,
   * and does not hold back runs of other projects behind it.
   */
  async claim(worker: string, now = new Date(), workerId = BUILT_IN): Promise<Job | undefined> {
    if (this.mayTake?.() === false) return undefined;
    const job = await this.claimed(worker, now, workerId);
    if (job) this.onStarted?.(job.run.id);
    return job;
  }

  /**
   * AFS-498: of these queued runs, the ones of a schedule that wait behind an earlier run of it
   * which has not ended ("queue another behind it"), with that run's number. A project may run
   * more than one at once; a schedule's runs do not.
   */
  private async behind(
    db: Db,
    rows: Pick<Row, 'id' | 'number' | 'schedule_id'>[],
  ): Promise<Map<string, number>> {
    const schedules = [...new Set(rows.flatMap((r) => r.schedule_id ?? []))];
    const out = new Map<string, number>();
    if (!schedules.length) return out;
    const active = await db
      .selectFrom('run')
      .select(['schedule_id', 'number'])
      .where('schedule_id', 'in', schedules)
      .where('state', 'in', [...ACTIVE])
      .orderBy('number')
      .execute();
    for (const row of rows) {
      const first = active.find((r) => r.schedule_id === row.schedule_id);
      if (row.schedule_id && first && first.number < row.number) out.set(row.id, first.number);
    }
    return out;
  }

  /**
   * Which projects have no place for another run now. AFS-45: scenario checks touch no device, so
   * they do not count against a project's runs; a project checks one at a time (ADR-0041 §5).
   */
  private async places(db: Db): Promise<Places> {
    const running = await db
      .selectFrom('run')
      .select(['project_id', 'kind', (eb) => eb.fn.countAll().as('n')])
      .where('state', '=', 'running')
      .groupBy(['project_id', 'kind'])
      .execute();
    const runs = new Map<string, number>();
    for (const r of running)
      if (r.kind !== 'scenarios')
        runs.set(r.project_id, (runs.get(r.project_id) ?? 0) + Number(r.n));
    const full = [...runs].filter(([, n]) => n >= this.limits.perProject).map(([id]) => id);
    const checking = running.filter((r) => r.kind === 'scenarios').map((r) => r.project_id);
    return {
      full,
      checking,
      isFull: (row: Pick<Row, 'project_id' | 'kind'>) =>
        (row.kind === 'scenarios' ? checking : full).includes(row.project_id),
    };
  }

  /**
   * AFS-571: every queued run, oldest first, a page at a time; with `places`, without those whose
   * project has no place now (the database leaves them out: usually they are most of a long queue).
   */
  private async *queuedPages(db: Db, places?: Places): AsyncGenerator<QueuedRow[]> {
    let last: QueuedRow | undefined;
    for (;;) {
      let query = db
        .selectFrom('run')
        .select([...QUEUED])
        .where('state', '=', 'queued');
      if (places?.full.length)
        query = query.where((eb) =>
          eb.or([eb('kind', '=', 'scenarios'), eb('project_id', 'not in', places.full)]),
        );
      if (places?.checking.length)
        query = query.where((eb) =>
          eb.or([eb('kind', '!=', 'scenarios'), eb('project_id', 'not in', places.checking)]),
        );
      const from = last;
      if (from)
        query = query
          // Said by itself too: the index on state and created_at starts there.
          .where('created_at', '>=', from.created_at)
          .where((eb) =>
            eb.or([
              eb('created_at', '>', from.created_at),
              eb('number', '>', from.number),
              eb.and([eb('number', '=', from.number), eb('id', '>', from.id)]),
            ]),
          );
      const rows = await query
        .orderBy('created_at')
        .orderBy('number')
        .orderBy('id')
        .limit(QUEUE_PAGE)
        .execute();
      if (rows.length) yield rows;
      if (rows.length < QUEUE_PAGE) return;
      last = rows.at(-1);
    }
  }

  /**
   * AFS-330: `workerId` is the worker that claims (the built-in `server` unless a remote worker
   * does): it takes the oldest run it may, by the run's reached targets, the workspace, its slots
   * and the image (ADR-0041 §2). A run it may not take does not hold back the others.
   */
  private claimed(worker: string, now: Date, workerId: string): Promise<Job | undefined> {
    return this.locked(async (trx) => {
      const workers = await this.workersNow(trx, now);
      const me = workers.find((w) => w.id === workerId);
      if (!me?.registered || !me.online || me.draining || me.updateNeeded || me.used >= me.slots)
        return undefined;
      const places = await this.places(trx);
      let next: QueuedRow | undefined;
      // AFS-571: however many wait for something else, the ones behind them are looked at too.
      for await (const queued of this.queuedPages(trx, places)) {
        const facts = await this.factsOf(trx, queued);
        const behind = await this.behind(trx, queued);
        next = queued.find((row) => {
          if (behind.has(row.id)) return false;
          const targets = targetsOfRow(row);
          // A run from before targets: the built-in worker's, as it was.
          if (!targets) return me.builtIn;
          // AFS-332: a run again of a lost run on another worker is not the lost run's worker's.
          if (avoidedBy(row) === me.id) return false;
          return mayTake(me, targets, row.target_reached ?? 0, jobOf(row, facts));
        });
        if (next) break;
      }
      if (!next) return undefined;
      const token = randomBytes(24).toString('base64url');
      const leaseUntil = later(now, LEASE_MS);
      await trx
        .updateTable('run')
        .set({
          state: 'running',
          claimed_at: iso(now),
          attempts: next.attempts + 1,
          lease_owner: worker.slice(0, 200),
          lease_token: token,
          lease_until: leaseUntil,
          // AFS-330: the run records its worker (kept after it ends, as its page says).
          worker_id: me.id,
          worker_name: me.name,
          target_held_since: null,
          // AFS-331: a new attempt: not started, in contact.
          events_seq: null,
          contact_lost_at: null,
          updated_at: iso(now),
        })
        .where('id', '=', next.id)
        .where('state', '=', 'queued')
        .execute();
      const row = (await trx
        .selectFrom('run')
        .selectAll()
        .where('id', '=', next.id)
        .executeTakeFirst()) as Row;
      // AFS-424: the inventory as it was at launch, whatever was saved since. A version gone
      // (older ones are let go) leaves the run without it: the executor says so. AFS-426: of a
      // dynamic one, the answer it was launched with.
      const inventoryText =
        row.inventory_id && row.inventory_version !== null
          ? await inventoryTextAt(trx, row.inventory_id, row.inventory_version, row.inventory_read)
          : undefined;
      const why =
        row.inventory_id && row.inventory_version !== null && inventoryText === undefined
          ? await inventoryProblem(trx, {
              id: row.inventory_id,
              name: row.inventory_name ?? '',
              version: row.inventory_version,
              read: row.inventory_read,
            })
          : undefined;
      const { atMost, scope }: Partial<RunPlan> = row.plan_json ? JSON.parse(row.plan_json) : {};
      return {
        run: this.of(row),
        token,
        leaseUntil,
        inputs: JSON.parse(open(this.key, row.inputs_enc, context(row.id))) as Record<
          string,
          unknown
        >,
        ...(row.limit_hosts_json
          ? { limitHosts: JSON.parse(row.limit_hosts_json) as string[] }
          : {}),
        ...(atMost?.length ? { atMost } : {}),
        ...(scope?.length ? { scope } : {}),
        ...(inventoryText !== undefined ? { inventoryText } : {}),
        ...(why ? { inventoryProblem: why } : {}),
      };
    });
  }

  /**
   * The run, when the token is its lease's and the lease has not run out. AFS-331: or when a
   * remote worker's attempt started under that token: its report is taken after contact was lost
   * (ADR-0041 §3, fencing), until the run leaves `running`.
   */
  private async leased(trx: Db, id: string, token: string, now: Date): Promise<Row | undefined> {
    const row = await trx.selectFrom('run').selectAll().where('id', '=', id).executeTakeFirst();
    if (row?.state !== 'running' || !row.lease_token || row.lease_token !== token) return undefined;
    if (row.lease_until && row.lease_until > iso(now)) return row;
    if (this.inHand.get(id) === token) return row;
    return remoteOf(row) && startedNow(row) ? row : undefined;
  }

  /**
   * AFS-331: a remote worker's call about its job: the run when its token holds (as `leased`), with
   * the lease kept and the run back in contact. `contactBack`: when contact was lost, if it was.
   */
  attempt(
    id: string,
    token: string,
    now = new Date(),
  ): Promise<
    | {
        run: Run;
        started: boolean;
        seq: number | null;
        projectId: string;
        runDir: string | null;
        worker: { id: string; name: string };
        contactBack?: string;
      }
    | undefined
  > {
    return this.locked(async (trx) => {
      const row = await this.leased(trx, id, token, now);
      if (!row) return undefined;
      await trx
        .updateTable('run')
        .set({ lease_until: later(now, LEASE_MS), contact_lost_at: null, updated_at: iso(now) })
        .where('id', '=', id)
        .execute();
      return {
        run: this.of(row),
        started: startedNow(row),
        seq: row.events_seq,
        projectId: row.project_id,
        runDir: row.run_dir,
        worker: { id: row.worker_id ?? BUILT_IN, name: row.worker_name ?? BUILT_IN },
        ...(row.contact_lost_at ? { contactBack: row.contact_lost_at } : {}),
      };
    });
  }

  /**
   * AFS-331: the last event batch kept of a run's attempt is `seq` now. False when the batch
   * before it is not the last kept (a resend of one kept, or one out of order).
   */
  async keepSeq(id: string, token: string, seq: number): Promise<boolean> {
    const done = await this.db
      .updateTable('run')
      .set({ events_seq: seq })
      .where('id', '=', id)
      .where('lease_token', '=', token)
      .where('events_seq', '=', seq - 1)
      .executeTakeFirst();
    return Number(done.numUpdatedRows) === 1;
  }

  /**
   * AFS-331 (ADR-0041 §1.3): the runs a worker holds now (claimed, started or out of contact):
   * what a revoke would lose or give back.
   */
  async heldRuns(
    workerId: string,
  ): Promise<{ id: string; number: number; flow: string; started: boolean }[]> {
    const rows = await this.db
      .selectFrom('run')
      .select(['id', 'number', 'flow_name', 'events_seq'])
      .where('state', '=', 'running')
      .where('worker_id', '=', workerId)
      .orderBy('created_at')
      .execute();
    return rows.map((r) => ({
      id: r.id,
      number: r.number,
      flow: r.flow_name,
      started: r.events_seq !== null,
    }));
  }

  /**
   * AFS-331 (ADR-0041 §1.3): a worker was revoked: its started runs are lost at once (it can send
   * nothing more), and the jobs it claimed but had not started go back to the queue. AFS-528: one
   * of those somebody had asked to stop is stopped instead: it did nothing yet.
   */
  async releaseWorker(
    workerId: string,
    workerName: string,
    now = new Date(),
  ): Promise<{ lost: string[]; requeued: string[]; cancelled: string[] }> {
    const out = {
      lost: [] as string[],
      requeued: [] as string[],
      cancelled: [] as string[],
    };
    if (workerId === BUILT_IN) return out;
    await this.locked(async (trx) => {
      const rows = await trx
        .selectFrom('run')
        .selectAll()
        .where('state', '=', 'running')
        .where('worker_id', '=', workerId)
        .execute();
      const released = {
        lease_owner: null,
        lease_token: null,
        lease_until: null,
        contact_lost_at: null,
        updated_at: iso(now),
      };
      for (const row of rows) {
        if (startedNow(row)) {
          await trx
            .updateTable('run')
            .set({
              ...released,
              state: 'lost',
              ended_at: iso(now),
              lost_reason: 'revoked',
              ...PAUSED_GONE,
              // AFS-332: kept with its lost report; the token goes (a revoked worker sends nothing).
              ...(row.contact_lost_at ? { contact_lost_at: row.contact_lost_at } : {}),
              late_report_json: JSON.stringify({
                ...contactOf(row.late_report_json),
                lost: {
                  reason: 'revoked',
                  at: iso(now),
                  ...pausedRecord(row),
                  ...(row.contact_lost_at ? { lastContact: row.contact_lost_at } : {}),
                  worker: workerName,
                },
              } satisfies ContactRecord),
              error: `The worker ${workerName} was revoked while the run was going: what it did is not known`,
            })
            .where('id', '=', row.id)
            .execute();
          out.lost.push(row.id);
        } else if (row.cancel_requested === 1) {
          await trx
            .updateTable('run')
            .set({ ...released, state: 'cancelled', ended_at: iso(now) })
            .where('id', '=', row.id)
            .execute();
          out.cancelled.push(row.id);
        } else {
          await trx
            .updateTable('run')
            // AFS-571: a worker had taken it: its wait for one begins again.
            .set({ ...released, state: 'queued', worker_wait_from: iso(now) })
            .where('id', '=', row.id)
            .execute();
          out.requeued.push(row.id);
        }
      }
    });
    for (const id of out.lost) {
      const run = await this.get(id);
      if (run) await this.auditLost(run, workerName, 'revoked', now);
      this.onLost?.(id, 'revoked');
    }
    this.ended([...out.lost, ...out.cancelled]);
    return out;
  }

  /** AFS-332: `run.lost` in the audit log (the server is the actor). */
  private async auditLost(
    run: { id: string; number: number; flow: string | { name: string } },
    worker: string,
    reason: LostReason,
    now: Date,
    step?: string,
  ): Promise<void> {
    const flow = typeof run.flow === 'string' ? run.flow : run.flow.name;
    await recordAudit(this.db, {
      at: iso(now),
      actor: null,
      source: 'server',
      action: 'run.lost',
      object: { type: 'run', id: run.id, name: `${flow} #${run.number}` },
      result: 'ok',
      detail: { worker, why: reason, ...(step ? { step } : {}) },
    }).catch(() => undefined);
  }

  /** AFS-332: what a run keeps of being out of contact and lost. */
  async contactRecord(id: string): Promise<ContactRecord> {
    const row = await this.db
      .selectFrom('run')
      .select('late_report_json')
      .where('id', '=', id)
      .executeTakeFirst();
    return contactOf(row?.late_report_json);
  }

  /** AFS-332: changes what a run keeps of being lost (`change` gets the record as it is now). */
  async keepContact(id: string, change: (record: ContactRecord) => ContactRecord): Promise<void> {
    await this.locked(async (trx) => {
      const row = await trx
        .selectFrom('run')
        .select('late_report_json')
        .where('id', '=', id)
        .executeTakeFirst();
      if (!row) return;
      await trx
        .updateTable('run')
        .set({ late_report_json: JSON.stringify(change(contactOf(row.late_report_json))) })
        .where('id', '=', id)
        .execute();
    });
  }

  /** AFS-464: the container engine under a going run does not answer (null: it does again). */
  async keepEngineAway(id: string, away: { since: string } | null): Promise<void> {
    await this.keepContact(id, ({ engineAway: _, ...rest }) => ({
      ...rest,
      ...(away ? { engineAway: { since: away.since } } : {}),
    }));
  }

  /**
   * AFS-332 (ADR-0041 §3): Give up on it. An out-of-contact run is lost now, so it can be run again
   * elsewhere before its contact limit. AFS-505: so is one its container engine does not answer
   * for: it was held without end, as neither Stop nor its timeout can be carried out. Its worker
   * hears that it is lost with its next heartbeat and removes the container once the engine
   * answers. `report`: how far it got, as the server knows it now.
   * Undefined when there is no such run; false when it is neither.
   */
  async giveUp(
    id: string,
    by: { login: string; name: string },
    report?: LostReport,
    now = new Date(),
  ): Promise<Run | false | undefined> {
    let lostRun: Row | undefined;
    const answer = await this.locked(async (trx) => {
      const row = await trx.selectFrom('run').selectAll().where('id', '=', id).executeTakeFirst();
      if (!row) return undefined;
      const silent = remoteOf(row) ? row.contact_lost_at : null;
      const engine = silent ? undefined : contactOf(row.late_report_json).engineAway?.since;
      const since = silent ?? engine;
      if (row.state !== 'running' || !since) return false as const;
      const heard = since.slice(11, 16);
      await trx
        .updateTable('run')
        .set({
          state: 'lost',
          ended_at: iso(now),
          lost_reason: 'given-up',
          ...PAUSED_GONE,
          lease_owner: null,
          lease_until: null,
          // The started attempt's token stays, for its report that may come late.
          late_report_json: JSON.stringify({
            ...contactOf(row.late_report_json),
            lost: {
              reason: 'given-up',
              at: iso(now),
              ...pausedRecord(row),
              by: by.login,
              byName: by.name,
              ...(engine ? { engine: true } : {}),
              lastContact: since,
              limit: new Date(this.limitOf(row)).toISOString(),
              ...(row.worker_name ? { worker: row.worker_name } : {}),
              ...(report ? { report } : {}),
            },
          } satisfies ContactRecord),
          error: engine
            ? `${by.name} gave up on it: the container engine on ${row.worker_name ?? 'its worker'} did not answer since ${heard} UTC, and what it did since is not known. Ansible may still be changing hosts until the engine answers and its container is removed`
            : `${by.name} gave up on it: the worker ${row.worker_name ?? ''} was out of contact since ${heard} UTC, and what it did since is not known`,
          updated_at: iso(now),
        })
        .where('id', '=', id)
        .execute();
      lostRun = (await trx
        .selectFrom('run')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst()) as Row;
      return this.of(lostRun);
    });
    if (answer && lostRun)
      await this.auditLost(answer, lostRun.worker_name ?? '', 'given-up', now, report?.step);
    if (answer) {
      this.onLost?.(id, 'given-up', by.name);
      this.ended([id]);
    }
    return answer;
  }

  /**
   * AFS-332 (ADR-0041 §3, fencing): a report after the run was lost (the contact limit, or given
   * up): the run, when the token is its started attempt's and the worker is the one that ran it.
   * A revoked worker's runs take none (their token went with the revoke).
   */
  async lateAttempt(
    id: string,
    token: string,
    workerId: string,
  ): Promise<{ run: Run; seq: number; projectId: string; record: ContactRecord } | undefined> {
    const row = await this.db.selectFrom('run').selectAll().where('id', '=', id).executeTakeFirst();
    if (
      row?.state !== 'lost' ||
      !row.lease_token ||
      row.lease_token !== token ||
      row.worker_id !== workerId ||
      !startedNow(row) ||
      (row.lost_reason !== 'limit' && row.lost_reason !== 'given-up')
    )
      return undefined;
    return {
      run: this.of(row),
      seq: row.events_seq ?? 0,
      projectId: row.project_id,
      record: contactOf(row.late_report_json),
    };
  }

  /**
   * AFS-332: the end of a lost run, reported late: its view (the hosts filled in) and the record of
   * the late report. The run stays lost: its record keeps both times. Then hosts that a run again
   * changed as well are looked for.
   */
  async lateEnd(
    id: string,
    token: string,
    late: LateReport,
    view: unknown,
    lostReport: LostReport | undefined,
  ): Promise<ContactRecord | undefined> {
    const done = await this.locked(async (trx) => {
      const row = await trx.selectFrom('run').selectAll().where('id', '=', id).executeTakeFirst();
      if (row?.state !== 'lost' || row.lease_token !== token) return undefined;
      const record = contactOf(row.late_report_json);
      const next: ContactRecord = {
        ...record,
        ...(record.lost
          ? {
              lost: {
                ...record.lost,
                ...(record.lost.report || !lostReport ? {} : { report: lostReport }),
              },
            }
          : {}),
        late,
      };
      await trx
        .updateTable('run')
        .set({
          late_report_json: JSON.stringify(next),
          ...(view !== undefined
            ? {
                view_json: JSON.stringify(view),
                ...hostCounts(devicesOnly(view, controllerAside(row.plan_json))),
                outcome_counts_json: null,
              }
            : {}),
          // Its report is all in: nothing more is taken with that token.
          lease_token: null,
        })
        .where('id', '=', id)
        .execute();
      return next;
    });
    if (done) await this.lookForChangedTwice(id);
    return done ? await this.contactRecord(id) : undefined;
  }

  /**
   * AFS-332 (ADR-0041 §3): hosts changed by both a lost run whose report came late and its run
   * again, said on both runs. Looked for when the late report comes and when a run again ends.
   * Answers the pairs newly found, for the audit and the inbox.
   */
  async lookForChangedTwice(
    id: string,
  ): Promise<{ lost: string; again: string; hosts: ChangedTwice['hosts'] }[]> {
    const row = await this.db.selectFrom('run').selectAll().where('id', '=', id).executeTakeFirst();
    if (!row) return [];
    const pairs: { lost: Row; again: Row }[] = [];
    if (row.state === 'lost') {
      if (!contactOf(row.late_report_json).late?.endedAt) return [];
      const agains = await this.db
        .selectFrom('run')
        .selectAll()
        .where('project_id', '=', row.project_id)
        .where('relaunch_of_json', 'like', `%"id":"${row.id}"%`)
        .execute();
      for (const again of agains) pairs.push({ lost: row, again });
    } else if (row.relaunch_of_json) {
      const of = JSON.parse(row.relaunch_of_json) as RelaunchOf;
      const lost = await this.db
        .selectFrom('run')
        .selectAll()
        .where('id', '=', of.id)
        .executeTakeFirst();
      if (lost?.state === 'lost' && contactOf(lost.late_report_json).late?.endedAt)
        pairs.push({ lost, again: row });
    }
    const found: { lost: string; again: string; hosts: ChangedTwice['hosts'] }[] = [];
    for (const { lost, again } of pairs) {
      if (ACTIVE.includes(again.state as RunState) || !again.view_json || !lost.view_json) continue;
      const summary = (json: string) => (JSON.parse(json) as { summary?: object }).summary;
      const hosts = bothChanged(summary(lost.view_json), summary(again.view_json));
      if (!hosts.length) continue;
      const known = contactOf(lost.late_report_json).changedTwice?.some(
        (c) => c.run.id === again.id,
      );
      if (known) continue;
      await this.keepContact(lost.id, (r) => ({
        ...r,
        changedTwice: [
          ...(r.changedTwice ?? []),
          { run: { id: again.id, number: again.number }, hosts, late: 'here' },
        ],
      }));
      await this.keepContact(again.id, (r) => ({
        ...r,
        changedTwice: [
          ...(r.changedTwice ?? []),
          {
            run: { id: lost.id, number: lost.number },
            hosts: hosts.map((h) => ({
              host: h.host,
              ...(h.there ? { here: h.there } : {}),
              ...(h.here ? { there: h.here } : {}),
            })),
            late: 'there',
          },
        ],
      }));
      found.push({ lost: lost.id, again: again.id, hosts });
      await recordAudit(this.db, {
        actor: null,
        source: 'server',
        action: 'run.changed-twice',
        object: { type: 'run', id: lost.id, name: `${lost.flow_name} #${lost.number}` },
        result: 'ok',
        detail: {
          runAgain: `#${again.number}`,
          runAgainId: again.id,
          hosts: hosts.map((h) => h.host).slice(0, 100),
        },
      }).catch(() => undefined);
      this.onChangedTwice?.({ lost: lost.id, again: again.id, hosts: hosts.map((h) => h.host) });
    }
    return found;
  }

  /**
   * Keeps a lease alive. Answers whether the worker still has the run, and whether someone
   * asked to stop it. A worker that is told it has lost the run stops at once.
   */
  heartbeat(
    id: string,
    token: string,
    now = new Date(),
  ): Promise<
    { ok: false } | { ok: true; cancel: boolean; leaseUntil: string; contactBack?: string }
  > {
    return this.locked(async (trx) => {
      const row = await this.leased(trx, id, token, now);
      if (!row) return { ok: false as const };
      const leaseUntil = later(now, LEASE_MS);
      await trx
        .updateTable('run')
        // AFS-331: a remote worker heard from again is back in contact.
        .set({ lease_until: leaseUntil, contact_lost_at: null, updated_at: iso(now) })
        .where('id', '=', id)
        .execute();
      return {
        ok: true as const,
        cancel: row.cancel_requested === 1,
        leaseUntil,
        ...(row.contact_lost_at ? { contactBack: row.contact_lost_at } : {}),
      };
    });
  }

  /**
   * The worker begins to run it: from now on, if the worker goes away, the run is lost rather
   * than given to another worker. A resumed run keeps the time it first started.
   */
  start(id: string, token: string, now = new Date(), runDir?: string): Promise<boolean> {
    return this.locked(async (trx) => {
      const row = await this.leased(trx, id, token, now);
      if (!row) return false;
      await trx
        .updateTable('run')
        .set({
          ...(row.started_at ? {} : { started_at: iso(now) }),
          ...(runDir ? { run_dir: runDir } : {}),
          // AFS-331: this attempt started: no event batch kept yet.
          ...(startedNow(row) ? {} : { events_seq: 0 }),
          updated_at: iso(now),
        })
        .where('id', '=', id)
        .execute();
      return true;
    });
  }

  /**
   * AFS-163: the image a run without its own got (the server's default then), kept on the run so
   * its page says what it ran in.
   */
  async keepImage(id: string, image: string): Promise<void> {
    await this.db
      .updateTable('run')
      .set({ ee_image: image, ee_default: 1 })
      .where('id', '=', id)
      .where('ee_image', 'is', null)
      .execute();
  }

  /**
   * AFS-177: the step a step-by-step run is paused before now (its title), or none: kept while
   * the worker has it, so that a server that went away ends it as stopped, not lost. AFS-310:
   * `after`, a debug run's failure pause, which waits after the step that failed.
   */
  async setPaused(id: string, token: string, title: string | null, after = false): Promise<void> {
    await this.db
      .updateTable('run')
      .set({
        step_paused: title ? title.slice(0, 300) : null,
        step_paused_after: title && after ? 1 : null,
      })
      .where('id', '=', id)
      .where('lease_token', '=', token)
      .execute();
  }

  /** AFS-177: what a step-by-step run keeps (with its driver's last word); none for others. */
  async stepRecord(id: string, db: Db = this.db): Promise<StepRecord | undefined> {
    const row = await db
      .selectFrom('run')
      .select('step_json')
      .where('id', '=', id)
      .executeTakeFirst();
    return row?.step_json ? (JSON.parse(row.step_json) as StepRecord) : undefined;
  }

  /**
   * AFS-177: what the driver said last, for the segment after an approval. AFS-205: and who set
   * the pause points it has now, when someone changed them.
   */
  async keepControl(
    id: string,
    control: StepRecord['control'],
    pointsBy?: string,
    db: Db = this.db,
  ): Promise<void> {
    const step = await this.stepRecord(id, db);
    if (!step) return;
    await db
      .updateTable('run')
      .set({
        step_json: JSON.stringify({ ...step, control, ...(pointsBy ? { pointsBy } : {}) }),
      })
      .where('id', '=', id)
      .execute();
  }

  /** AFS-485: who pressed Pause, or nobody any more (the run was let go on). */
  async keepPausedBy(id: string, login: string | undefined): Promise<void> {
    const step = await this.stepRecord(id);
    if (!step || step.pausedBy === login) return;
    const { pausedBy: _was, ...rest } = step;
    await this.db
      .updateTable('run')
      .set({
        step_json: JSON.stringify({ ...rest, ...(login ? { pausedBy: login } : {}) }),
        // Watchers of the run look at this: the pages open on it say it too.
        updated_at: iso(new Date()),
      })
      .where('id', '=', id)
      .execute();
  }

  /** The designer's folder of the run (its events), once it started. */
  async runDir(id: string): Promise<string | undefined> {
    const row = await this.db
      .selectFrom('run')
      .select('run_dir')
      .where('id', '=', id)
      .executeTakeFirst();
    return row?.run_dir ?? undefined;
  }

  /** The values of the run's secret inputs, those it shows as ***. Never log or show this. */
  async secretsOf(id: string): Promise<string[]> {
    const row = await this.db
      .selectFrom('run')
      .select(['inputs_enc', 'inputs_shown_json'])
      .where('id', '=', id)
      .executeTakeFirst();
    const shown = row ? (JSON.parse(row.inputs_shown_json) as Record<string, unknown>) : {};
    const names = Object.keys(shown).filter((name) => shown[name] === '***');
    if (!row || !names.length) return [];
    const full = JSON.parse(open(this.key, row.inputs_enc, context(id))) as Record<string, unknown>;
    return secretTexts(names.map((name) => full[name]));
  }

  /**
   * What the run's events say, a text per part of it, without its secrets: read them only here.
   */
  async events(id: string, dirs?: readonly string[]): Promise<string[]> {
    let of = dirs;
    if (!of) {
      const segments = await this.segments(id);
      const last = segments.length ? undefined : await this.runDir(id);
      of = segments.length ? segments.map((s) => s.dir) : last ? [last] : [];
    }
    if (!of.length) return [];
    const inputs = await this.secretsOf(id).catch(() => []);
    return Promise.all(of.map((dir) => readEvents(this.key, id, dir, inputs)));
  }

  /** What nobody may read in the events a run writes into `dir`, until `settleEvents`. */
  guardEvents(id: string, dir: string, hidden: readonly string[]): Promise<void> {
    return guardEvents(this.key, id, dir, hidden);
  }

  /** The run is over in `dir`: its events are kept without its secrets. */
  settleEvents(id: string, dir: string): Promise<void> {
    return settleEvents(this.key, id, dir);
  }

  /**
   * AFS-28: the segments a run of a flow with approvals has run, in order, each with the
   * designer's folder of its events. A run without approvals has none (its folder is run_dir).
   */
  async segments(
    id: string,
  ): Promise<{ name: string; dir: string; worker?: string; image?: string[] }[]> {
    const row = await this.db
      .selectFrom('run')
      .select('segments_json')
      .where('id', '=', id)
      .executeTakeFirst();
    return row?.segments_json ? JSON.parse(row.segments_json) : [];
  }

  /** A segment begins: its folder is the run's current one, after the segments before it. */
  addSegment(
    id: string,
    token: string,
    segment: { name: string; dir: string; image?: string[] },
    now = new Date(),
  ): Promise<boolean> {
    return this.locked(async (trx) => {
      const row = await this.leased(trx, id, token, now);
      if (!row) return false;
      const list: { dir?: string }[] = row.segments_json ? JSON.parse(row.segments_json) : [];
      // AFS-472: sent again by a worker that did not get the answer: kept already.
      if (list.at(-1)?.dir === segment.dir) return true;
      // AFS-330: each segment says the worker it ran on (an approval's next one may go elsewhere).
      const on = row.worker_name ? { worker: row.worker_name } : {};
      await trx
        .updateTable('run')
        .set({
          segments_json: JSON.stringify([...list, { ...segment, ...on }]),
          run_dir: segment.dir,
          ...(row.started_at ? {} : { started_at: iso(now) }),
          // AFS-331: a flow with approvals begins with its first segment (it has no start).
          ...(startedNow(row) ? {} : { events_seq: 0 }),
          updated_at: iso(now),
        })
        .where('id', '=', id)
        .execute();
      return true;
    });
  }

  /** How the run went so far, while it waits: what its page and canvas show. */
  async saveView(id: string, view: unknown, now = new Date(), db: Db = this.db): Promise<void> {
    const row = await db
      .selectFrom('run')
      .select('plan_json')
      .where('id', '=', id)
      .executeTakeFirst();
    await db
      .updateTable('run')
      .set({
        view_json: JSON.stringify(view),
        ...hostCounts(devicesOnly(view, controllerAside(row?.plan_json)), true),
        outcome_counts_json: null,
        updated_at: iso(now),
      })
      .where('id', '=', id)
      .execute();
  }

  /** When the run's record last changed: watchers compare it to know there is news. */
  async changedAt(id: string): Promise<string | undefined> {
    const row = await this.db
      .selectFrom('run')
      .select('updated_at')
      .where('id', '=', id)
      .executeTakeFirst();
    return row?.updated_at;
  }

  /**
   * AFS-471: refuses (RerunGoing) a run again while another run again of the same run goes on some
   * of the same devices. The same run: any of the runs again it goes back to, so running a run
   * again and running its run again count as one. `hosts`: the ones it is limited to; what cannot
   * be compared (no list of hosts) counts as the same devices.
   */
  async noRerunGoing(
    id: string,
    hosts: readonly string[] | undefined,
    db: Kysely<Schema> | Transaction<Schema> = this.db,
  ): Promise<void> {
    const old = await db
      .selectFrom('run')
      .select(['id', 'number', 'project_id', 'relaunch_of_json', 'limit_hosts_json'])
      .where('id', '=', id)
      .executeTakeFirst();
    if (!old) return;
    const going = await db
      .selectFrom('run')
      .select(['id', 'number', 'state', 'requested_login', 'relaunch_of_json', 'limit_hosts_json'])
      .where('project_id', '=', old.project_id)
      .where('state', 'in', ACTIVE)
      .where('relaunch_of_json', 'is not', null)
      .orderBy('number')
      .execute();
    if (!going.length) return;
    const devices = (json: string | null): Set<string> | undefined => {
      const list = json
        ? (JSON.parse(json) as string[]).filter((h) => !CONTROLLERS.has(h))
        : undefined;
      return list?.length ? new Set(list) : undefined;
    };
    const mine = devices(hosts ? JSON.stringify(hosts) : old.limit_hosts_json);
    const first = await this.firstOf(db, old);
    for (const run of going) {
      const theirs = devices(run.limit_hosts_json);
      if (mine && theirs && ![...mine].some((h) => theirs.has(h))) continue;
      if ((await this.firstOf(db, run)) === first) throw new RerunGoing(run, old.number);
    }
  }

  /** The id of the run a run again goes back to in the end (a deleted one's too); else its own. */
  private async firstOf(
    db: Kysely<Schema> | Transaction<Schema>,
    run: { id: string; relaunch_of_json: string | null },
  ): Promise<string> {
    let at: { id: string; relaunch_of_json: string | null } | undefined = run;
    let first = run.id;
    while (at?.relaunch_of_json) {
      first = (JSON.parse(at.relaunch_of_json) as RelaunchOf).id;
      at = await db
        .selectFrom('run')
        .select(['id', 'relaunch_of_json'])
        .where('id', '=', first)
        .executeTakeFirst();
    }
    return first;
  }

  /**
   * The run again, as a new run in the queue asked for by `by`: what `plan` settles (AFS-240: the
   * relaunch route, through the launch's checks); without one, the same commit, flow, mode, inputs
   * (secrets too), credentials and hosts. Undefined when there is no such run.
   */
  relaunch(
    id: string,
    by: { id: string; login: string },
    plan?: RelaunchPlan,
    now = new Date(),
    /** AFS-467: as in `enqueue`. */
    key?: string,
    /** And what it runs with, from the start too: a worker reads its device scope there. */
    facts?: RunPlan,
  ): Promise<Run | undefined> {
    return this.locked(async (trx) => {
      const old = await trx.selectFrom('run').selectAll().where('id', '=', id).executeTakeFirst();
      if (!old) return undefined;
      // AFS-471: under the lock, so of several sent at once one starts.
      if (plan) await this.noRerunGoing(id, plan.limitHosts, trx);
      const fresh = randomUUID();
      const at = iso(now);
      // AFS-330: a run again is a new launch: the targets its configuration gives now.
      const targets = await this.targetsFor(trx, old.config_id);
      // The inputs are sealed to their run: opened from the old one, sealed to the new one.
      const inputs = plan?.inputs
        ? JSON.stringify(plan.inputs)
        : open(this.key, old.inputs_enc, context(old.id));
      // AFS-177: steps again as it was asked to, from the start (not where its driver left it).
      const step =
        plan === undefined
          ? old.step_json
            ? JSON.stringify(stepAsked(old.step_json))
            : null
          : plan.step
            ? JSON.stringify(plan.step)
            : null;
      const row: Row = {
        ...old,
        id: fresh,
        number: await nextNumber(trx, old.project_id),
        ...(plan
          ? {
              commit_id: plan.commit,
              git_ref: plan.ref ?? null,
              flow_file: plan.flow.file,
              flow_key: plan.flow.key,
              flow_name: plan.flow.name,
              flow_version: plan.flow.version,
              mode: plan.mode,
              inventory: plan.inventory ?? null,
              inventory_id: plan.workspaceInventory?.id ?? null,
              inventory_name: plan.workspaceInventory?.name ?? null,
              inventory_version: plan.workspaceInventory?.version ?? null,
              inventory_read: plan.workspaceInventory?.read ?? null,
              typed_hosts: plan.typedHosts ? JSON.stringify(plan.typedHosts) : null,
              ee_image: plan.eeImage ?? null,
              ee_default: plan.eeImage
                ? old.ee_image === plan.eeImage
                  ? old.ee_default
                  : 0
                : null,
              run_limit: plan.limit ?? null,
              credentials_json: JSON.stringify(plan.credentials),
              ...(plan.shown ? { inputs_shown_json: JSON.stringify(plan.shown) } : {}),
              ...(plan.targets ? { targets_json: JSON.stringify(plan.targets) } : {}),
              relaunch_of_json: JSON.stringify(plan.relaunchOf),
              // AFS-587: never the old run's: its devices may be others now.
              limit_hosts_json: plan.limitHosts?.length ? JSON.stringify(plan.limitHosts) : null,
            }
          : {}),
        ...(facts ? { plan_json: JSON.stringify(facts) } : {}),
        inputs_enc: seal(this.key, inputs, context(fresh)),
        // A run again is launched by the person who asked for it, never by the old run's
        // schedule: copying schedule_id made it read "scheduled" (AFS-309).
        schedule_id: null,
        // AFS-493: who chose what the old run did is behind this one too; its signed link is not.
        shaped_by_json: changersJson(old.shaped_by_json),
        state: 'queued',
        requested_by: by.id,
        requested_login: by.login,
        created_at: at,
        updated_at: at,
        claimed_at: null,
        started_at: null,
        ended_at: null,
        attempts: 0,
        lease_owner: null,
        lease_token: null,
        lease_until: null,
        cancel_requested: 0,
        cancelled_by: null,
        error: null,
        view_json: null,
        host_count: null,
        failed_count: null,
        outcome_counts_json: null,
        run_dir: null,
        segments_json: null,
        step_json: step,
        step_paused: null,
        step_paused_after: null,
        // AFS-332: Run again on another worker: a target that is the lost run's worker alone is
        // left out, or the run would wait there, the worker online and never taking it.
        ...freshRun(withoutWorker(targets, plan?.relaunchOf?.avoidWorker?.id), at),
      };
      await trx.insertInto('run').values(row).execute();
      if (key) await tieKey(trx, key, fresh);
      return this.of(row);
    });
  }

  /** How the run ended. False when the worker no longer had it (its word is not taken). */
  async finish(
    id: string,
    token: string,
    outcome: Outcome,
    error?: string,
    now = new Date(),
    /** How it went, as the designer shows it. */
    view?: unknown,
  ): Promise<boolean> {
    const done = await this.locked(async (trx) => {
      const row = await this.leased(trx, id, token, now);
      if (!row) return false;
      // AFS-185 (was AFS-131): a run whose steps all ended before the stop reached it is
      // recorded as it ended: its hosts reached the flow's ends; it was not stopped.
      const state: Outcome = outcome;
      // AFS-147: who stopped it, by the name the pages show people by.
      const who = row.cancelled_by ? await nameOf(trx, row.cancelled_by) : undefined;
      const why =
        state === 'cancelled'
          ? stoppedBy(error, who)
          : error && (await secretsSaid(trx, row, error));
      // AFS-499: never before it started: a worker's clock may be behind, or one here set back.
      const ended = row.started_at && row.started_at > iso(now) ? row.started_at : iso(now);
      this.unsaid.set(id, { token, ended });
      await trx
        .updateTable('run')
        .set({
          state,
          ...(view !== undefined
            ? {
                view_json: JSON.stringify(view),
                ...hostCounts(devicesOnly(view, controllerAside(row.plan_json))),
                outcome_counts_json: null,
              }
            : {}),
          ended_at: ended,
          started_at: row.started_at ?? iso(now),
          error: state === 'succeeded' ? null : (why?.slice(0, 2000) ?? null),
          contact_lost_at: null,
          lease_owner: null,
          lease_token: null,
          lease_until: null,
          step_paused: null,
          step_paused_after: null,
          updated_at: iso(now),
        })
        .where('id', '=', id)
        .execute();
      return true;
    });
    if (!done) return this.endedBefore(id, token, outcome);
    this.unsaid.delete(id);
    this.ended([id]);
    // AFS-332: a run again of a lost run whose report came late: hosts both changed are said.
    await this.lookForChangedTwice(id).catch(() => []);
    return true;
  }

  /**
   * Whether this end was written though the database went away before it said so: then it is told
   * now, once (notifications, streams), and not written again.
   */
  async endedBefore(id: string, token: string, outcome: Outcome): Promise<boolean> {
    const said = this.unsaid.get(id);
    if (said?.token !== token) return false;
    const row = await this.db
      .selectFrom('run')
      .select(['state', 'ended_at', 'lease_token'])
      .where('id', '=', id)
      .executeTakeFirst();
    // Still leased: the write did not go through.
    if (row?.lease_token === token) return false;
    if (!this.unsaid.delete(id)) return false;
    if (row?.state !== outcome || row.ended_at !== said.ended) return false;
    this.ended([id]);
    await this.lookForChangedTwice(id).catch(() => []);
    return true;
  }

  /**
   * The run waits for a decision (an approval): the worker lets it go, and no worker has it
   * until it is resumed. A waiting run takes no place in the limits.
   */
  wait(id: string, token: string, now = new Date()): Promise<boolean> {
    return this.locked(async (trx) => {
      const row = await this.leased(trx, id, token, now);
      if (row) await this.letWait(trx, row, now);
      return !!row;
    });
  }

  private async letWait(trx: Db, row: Row, now: Date): Promise<void> {
    await trx
      .updateTable('run')
      .set({
        state: 'waiting',
        started_at: row.started_at ?? iso(now),
        contact_lost_at: null,
        lease_owner: null,
        lease_token: null,
        lease_until: null,
        updated_at: iso(now),
      })
      .where('id', '=', row.id)
      .execute();
  }

  /**
   * The run reached an approval: its gate opens and the run waits there, both or neither, so the
   * same call may be made again when the database went away before it answered. `gate.id` is the
   * caller's: a gate that is there under it was opened by the call that got no answer.
   * `stopped`: a stop was asked for by then, so the run ends there and nobody is asked. Undefined:
   * the run is not this worker's any more.
   */
  async waitAt(
    token: string,
    gate: NewGate & { id: string },
    whole: RunView,
    control?: StepRecord['control'],
    now = new Date(),
  ): Promise<{ view: RunView; gate: Gate; stopped?: string } | undefined> {
    const id = gate.run;
    const done = await this.locked(async (trx) => {
      const viewOf = (gates: Gate[]): RunView => ({
        ...whole,
        state: 'running',
        approvals: approvalsOf(gates),
      });
      const row = await this.leased(trx, id, token, now);
      if (!row) {
        const gates = await gatesOf(trx, id);
        const there = gates.find((g) => g.id === gate.id);
        return there && { view: viewOf(gates), gate: there };
      }
      const opened = await openGate(trx, gate, now);
      const view = viewOf(await gatesOf(trx, id));
      await this.saveView(id, view, now, trx);
      // AFS-177: what the driver said last goes on in the segment after the decision.
      if (control) await this.keepControl(id, control, undefined, trx);
      await this.letWait(trx, row, now);
      if (row.cancel_requested !== 1) return { view, gate: opened };
      const by = row.cancelled_by ?? '';
      const waiting = (await trx
        .selectFrom('run')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst()) as Row;
      const stopped = await this.stopNow(trx, waiting, by, now);
      await closeGates(trx, id, by || undefined);
      return { view, gate: opened, stopped };
    });
    if (done && 'stopped' in done && done.stopped) this.ended([id]);
    return done;
  }

  /** Ends a run no worker has (queued, or waiting at an approval) as stopped, and says it. */
  private async stopNow(trx: Db, row: Row, by: string, now: Date): Promise<string> {
    // AFS-147: a run stopped before it went on says who stopped it and where it was.
    const who = await nameOf(trx, by);
    const gate =
      row.state === 'waiting'
        ? await trx
            .selectFrom('run_gate')
            .select(['title', 'node_id'])
            .where('run_id', '=', row.id)
            .where('status', '=', 'waiting')
            .executeTakeFirst()
        : undefined;
    const said =
      row.state === 'queued'
        ? `Stopped by ${who} before it started`
        : `Stopped by ${who} while it waited for approval${gate ? ` at ${gate.title}` : ''}`;
    await trx
      .updateTable('run')
      .set({
        state: 'cancelled',
        cancel_requested: 1,
        cancelled_by: by,
        ended_at: iso(now),
        updated_at: iso(now),
        error: said,
        // AFS-110: what the canvas shows of it ends too: a run stopped while it waited for a
        // decision no longer reads as waiting there (nothing else writes its view any more).
        ...(row.view_json
          ? { view_json: JSON.stringify(stoppedView(row.view_json, who, gate?.node_id)) }
          : {}),
      })
      .where('id', '=', row.id)
      .execute();
    return said;
  }

  /**
   * A waiting run goes on: back in the queue, for the next worker to continue it. AFS-330: the next
   * segment is a job of its own: it starts again at the main target and walks the list by itself.
   */
  resume(id: string, now = new Date()): Promise<boolean> {
    return this.resumeWhen(id, async () => true, now);
  }

  /**
   * AFS-470: a waiting run goes on because of what `decide` writes, both or neither: a server that
   * dies in between left a decided approval whose run waited for ever. `decide` works in the same
   * transaction (`trx`); false from it leaves the run as it is. False when the run does not wait.
   */
  resumeWhen(
    id: string,
    decide: (trx: Kysely<Schema>) => Promise<boolean>,
    now = new Date(),
  ): Promise<boolean> {
    return this.locked(async (trx) => {
      const row = await trx
        .selectFrom('run')
        .select('state')
        .where('id', '=', id)
        .executeTakeFirst();
      if (row?.state !== 'waiting' || !(await decide(trx))) return false;
      const done = await trx
        .updateTable('run')
        .set({
          state: 'queued',
          target_reached: 0,
          target_since: iso(now),
          target_held_since: null,
          queued_at: iso(now),
          worker_wait_from: null,
          // AFS-571: this part of the run was given to no worker yet: the attempts are its own.
          attempts: 0,
          updated_at: iso(now),
        })
        .where('id', '=', id)
        .where('state', '=', 'waiting')
        .executeTakeFirst();
      return Number(done.numUpdatedRows) > 0;
    });
  }

  /**
   * AFS-470: a waiting run ends as failed at its approval, when `read` (in the same transaction)
   * says why. What it did before stays as it was. The reason, or undefined when it did not end.
   */
  async endWaiting(
    id: string,
    read: (trx: Kysely<Schema>) => Promise<EndAtGate | undefined>,
    now = new Date(),
  ): Promise<string | undefined> {
    const ended = await this.locked(async (trx) => {
      const row = await trx.selectFrom('run').selectAll().where('id', '=', id).executeTakeFirst();
      if (row?.state !== 'waiting') return undefined;
      const end = await read(trx);
      if (!end) return undefined;
      let view: string | null = null;
      if (row.view_json) {
        // No exit code: the part that ran ended well, the run did not.
        const { rc: _rc, ...before } = JSON.parse(row.view_json) as Record<string, unknown>;
        view = JSON.stringify({
          ...before,
          state: 'error',
          error: end.error,
          stoppedAt: end.at,
          approvals: end.approvals,
        });
      }
      await trx
        .updateTable('run')
        .set({
          state: 'failed',
          error: end.error,
          ended_at: iso(now),
          updated_at: iso(now),
          view_json: view,
        })
        .where('id', '=', id)
        .execute();
      return { error: end.error, name: `${row.flow_name} #${row.number}` };
    });
    if (!ended) return undefined;
    await recordAudit(this.db, {
      at: iso(now),
      actor: null,
      source: 'server',
      action: 'run.not-resumed',
      object: { type: 'run', id, name: ended.name },
      result: 'ok',
      detail: { why: ended.error },
    }).catch(() => undefined);
    this.ended([id]);
    return ended.error;
  }

  /**
   * Stops a run. One that no worker has (queued, waiting) is cancelled at once; one a worker
   * has is asked to stop, and the worker says when it has. Undefined when there is no such run;
   * a run that has ended is left as it is.
   */
  async cancel(id: string, by: string, now = new Date()): Promise<Run | undefined> {
    let endedNow = false;
    const run = await this.locked(async (trx) => {
      const row = await trx.selectFrom('run').selectAll().where('id', '=', id).executeTakeFirst();
      if (!row) return undefined;
      endedNow = row.state === 'queued' || row.state === 'waiting';
      if (endedNow) await this.stopNow(trx, row, by, now);
      else if (row.state === 'running' && row.cancel_requested === 0) {
        await trx
          .updateTable('run')
          .set({ cancel_requested: 1, cancelled_by: by, updated_at: iso(now) })
          .where('id', '=', id)
          .execute();
        // AFS-331: a remote worker hears it through its commands at once, not at its next
        // heartbeat (which says it too, after a reconnect).
        if (remoteOf(row) && row.worker_id)
          await trx
            .insertInto('worker_command')
            .values({
              id: randomUUID(),
              worker_id: row.worker_id,
              run_id: id,
              kind: 'stop',
              body_json: null,
              at: iso(now),
              answered_at: null,
            })
            .execute();
      }
      const after = await trx.selectFrom('run').selectAll().where('id', '=', id).executeTakeFirst();
      return after ? this.of(after) : undefined;
    });
    if (endedNow) this.ended([id]);
    else if (run?.state === 'running' && run.cancelRequested) this.onStopAsked?.(id);
    return run;
  }

  /**
   * AFS-571: runs queued while the server's clock was ahead would wait behind every later one once
   * the clock is right, on a busy server for as long as it was ahead. Their times move back
   * together, so that the newest of them was made now.
   */
  private async clockSetBack(trx: Db, now: Date): Promise<void> {
    const ahead = iso(new Date(now.getTime() + AHEAD_MS));
    const rows = await trx
      .selectFrom('run')
      .select([
        'id',
        'created_at',
        'queued_at',
        'target_since',
        'target_held_since',
        'worker_wait_from',
      ])
      .where('state', '=', 'queued')
      .where((eb) => eb.or([eb('created_at', '>', ahead), eb('queued_at', '>', ahead)]))
      .execute();
    if (!rows.length) return;
    const newest = Math.max(
      ...rows.flatMap((r) => [Date.parse(r.created_at), Date.parse(r.queued_at ?? '') || 0]),
    );
    const back = (at: string) =>
      at > iso(now)
        ? iso(new Date(Math.min(Date.parse(at) - newest + now.getTime(), now.getTime())))
        : at;
    for (const r of rows)
      await trx
        .updateTable('run')
        .set({
          created_at: back(r.created_at),
          ...(r.queued_at ? { queued_at: back(r.queued_at) } : {}),
          ...(r.target_since ? { target_since: back(r.target_since) } : {}),
          ...(r.target_held_since ? { target_held_since: back(r.target_held_since) } : {}),
          ...(r.worker_wait_from && r.worker_wait_from !== HELD
            ? { worker_wait_from: back(r.worker_wait_from) }
            : {}),
        })
        .where('id', '=', r.id)
        .where('state', '=', 'queued')
        .execute();
  }

  /**
   * AFS-330 (ADR-0041 §2): moves queued runs along their targets, and fails those no target took
   * within the queue wait. On the leases' ticker (serve.ts). A run moves one target at a time,
   * once the next target's condition held of the reached one for its wait without a break; each
   * move is recorded on the run and in the audit (`run.fallback`).
   *
   * The queue wait is the time a run waits for a worker (AFS-571), counted from `worker_wait_from`.
   * It does not count, and begins anew after, while a worker is there for the run and only its
   * project's limit holds it. Nor while no remote worker is in use (added, but never started) and
   * the built-in one takes its runs: as before workers, they wait for its slots.
   *
   * AFS-571: nor does time count in which no server looked (it was off, or its database away), for
   * the queue wait and for a move's wait: no worker could ask for the run then, nor be seen.
   */
  async advance(now = new Date()): Promise<{ moved: number; failed: number }> {
    const audits: { row: QueuedRow; move: Move; targets: RunTarget[] }[] = [];
    const failed: string[] = [];
    await this.locked(async (trx) => {
      await this.clockSetBack(trx, now);
      const waitMinutes = this.settings().queueWaitMinutes;
      let state: { workers: WorkerSnap[]; places: Places };
      // Many runs change alike at once (a project gets a free place): written together.
      const alike = new Map<string, { set: Partial<Row>; ids: string[] }>();
      const change = (id: string, set: Partial<Row>) => {
        const key = JSON.stringify(set);
        const group = alike.get(key) ?? { set, ids: [] };
        group.ids.push(id);
        alike.set(key, group);
      };
      const looked = Date.parse((await getSetting(trx, LOOKED)) ?? '');
      const apart = now.getTime() - looked;
      // Never looked, as far as is known: counted from now too.
      const unseen = !(apart <= LOOK_GAP_MS);
      const seenSince = (from: number) => (from < looked ? from + apart : now.getTime());
      let any = false;
      for await (const page of this.queuedPages(trx)) {
        const queued = page.filter((row) => row.worker_targets_json !== null);
        if (!queued.length) continue;
        any = true;
        state ??= { workers: await this.workersNow(trx, now), places: await this.places(trx) };
        const { workers, places } = state;
        const facts = await this.factsOf(trx, queued);
        const remote = workers.some((w) => !w.builtIn);
        const inUse = workers.some((w) => !w.builtIn && w.registered && w.heard);
        // AFS-498: a run behind its schedule's last one waits for that run, not for a worker: it
        // keeps its target, and its wait for a worker begins as that run ends.
        const behind = remote ? await this.behind(trx, queued) : new Map<string, number>();
        const schedules = [...new Set(queued.flatMap((r) => r.schedule_id ?? []))];
        const free = new Map(
          remote && schedules.length
            ? (
                await trx
                  .selectFrom('run')
                  .select(['schedule_id', (eb) => eb.fn.max('ended_at').as('at')])
                  .where('schedule_id', 'in', schedules)
                  .groupBy('schedule_id')
                  .execute()
              ).map((r) => [r.schedule_id, r.at] as const)
            : [],
        );
        for (const row of queued) {
          if (behind.has(row.id)) continue;
          const targets = targetsOfRow(row) ?? [];
          const reached = row.target_reached ?? 0;
          const job = jobOf(row, facts);
          const takers = workers.filter(
            (w) => takesJobsOf(w, targets, reached, job) && avoidedBy(row) !== w.id,
          );
          const held =
            !remote ||
            (!inUse && takers.some((w) => w.builtIn)) ||
            (takers.length > 0 && places.isFull(row));
          const before = row.worker_wait_from;
          if (held !== (before === HELD))
            change(row.id, { worker_wait_from: held ? HELD : iso(now) });
          let since = Math.max(
            Date.parse(row.queued_at ?? row.created_at),
            Date.parse(free.get(row.schedule_id) ?? '') || 0,
            before === HELD ? now.getTime() : Date.parse(before ?? '') || 0,
          );
          if (unseen && !held) {
            since = seenSince(since);
            change(row.id, { worker_wait_from: iso(new Date(since)) });
          }
          if (!held && now.getTime() - since >= waitMinutes * 60_000) {
            if (failed.length >= TICK_CHANGES) continue;
            await trx
              .updateTable('run')
              .set({
                state: 'failed',
                ended_at: iso(now),
                error: queueWaitFailure(
                  waitMinutes,
                  targets,
                  reached,
                  workers,
                  job,
                  !!row.started_at,
                ).slice(0, 2000),
                updated_at: iso(now),
              })
              .where('id', '=', row.id)
              .where('state', '=', 'queued')
              .execute();
            failed.push(row.id);
            continue;
          }
          const heldSince =
            unseen && row.target_held_since
              ? iso(new Date(seenSince(Date.parse(row.target_held_since))))
              : row.target_held_since;
          const step = nextStep(targets, reached, heldSince, workers, job, now);
          if (step.move) {
            if (audits.length >= TICK_CHANGES) continue;
            const move: Move = {
              from: reached,
              to: step.move.to,
              condition: step.move.condition,
              minutes: step.move.minutes,
              at: iso(now),
            };
            await trx
              .updateTable('run')
              .set({
                target_reached: step.move.to,
                target_since: iso(now),
                target_held_since: null,
                moves_json: JSON.stringify([...movesOfRow(row), move]),
                updated_at: iso(now),
              })
              .where('id', '=', row.id)
              .execute();
            audits.push({ row, move, targets });
          } else if (step.heldSince !== row.target_held_since)
            change(row.id, { target_held_since: step.heldSince });
        }
      }
      if (any && !(apart >= 0 && apart < LOOK_WRITE_MS)) await setSetting(trx, LOOKED, iso(now));
      for (const { set, ids } of alike.values())
        for (let i = 0; i < ids.length; i += QUEUE_PAGE)
          await trx
            .updateTable('run')
            .set(set)
            .where('id', 'in', ids.slice(i, i + QUEUE_PAGE))
            .where('state', '=', 'queued')
            .execute();
    });
    for (const { row, move, targets } of audits) {
      const from = targets[move.from];
      const to = targets[move.to];
      await recordAudit(this.db, {
        at: move.at,
        actor: null,
        source: 'server',
        action: 'run.fallback',
        object: { type: 'run', id: row.id, name: `${row.flow_name} #${row.number}` },
        result: 'ok',
        detail: {
          from: from ? labelOf(from) : String(move.from),
          to: to ? labelOf(to) : String(move.to),
          condition: move.condition,
          minutes: move.minutes,
          ...(to?.lastResort ? { lastResort: true } : {}),
        },
      }).catch(() => undefined);
    }
    this.ended(failed);
    return { moved: audits.length, failed: failed.length };
  }

  /**
   * AFS-330: the queued runs someone may see (`visible`, as for lists; absent: all), oldest
   * first, with their targets and why each waits: the first 500 of them (`queuedCount` says how
   * many there are), or `run` alone, however long the queue is; `workspace`: that one's only.
   */
  async queueView(
    visible?: Visible,
    now = new Date(),
    run?: string,
    workspace?: string,
  ): Promise<QueuedRun[]> {
    if (visible && !visible.workspaces.length && !visible.flows.length) return [];
    let query = this.db.selectFrom('run').select(LISTED).where('state', '=', 'queued');
    if (visible) query = query.where(seenBy(visible));
    if (run) query = query.where('id', '=', run);
    if (workspace) query = query.where(seenBy({ workspaces: [workspace], flows: [] }));
    const seen = await query
      .orderBy('created_at')
      .orderBy('number')
      .orderBy('id')
      .limit(QUEUE_PAGE)
      .execute();
    if (!seen.length) return [];
    const facts = await this.factsOf(this.db, seen);
    const workers = await this.workersNow(this.db, now);
    const places = await this.places(this.db);
    const builtIn = workers.find((w) => w.builtIn) as WorkerSnap;
    const behind = await this.behind(this.db, seen);
    return seen.map((row) => {
      // A run from before targets waits for the built-in worker, as it did.
      const targets = targetsOfRow(row) ?? [{ worker: builtIn.id, name: builtIn.name }];
      const reached = row.target_reached ?? 0;
      const limit = this.limits.perProject;
      const full = places.isFull(row);
      return {
        run: this.of(row),
        targets: targets.map((t, i) => ({ ...t, reached: i <= reached })),
        reached,
        reason: behind.has(row.id)
          ? `behind run #${behind.get(row.id)} of the same schedule, which has not ended`
          : waitReason({
              targets,
              reached,
              heldSince: row.target_held_since,
              moves: movesOfRow(row),
              workers,
              job: jobOf(row, facts),
              now,
              ...(full
                ? {
                    projectFull: {
                      name: facts.projects.get(row.project_id)?.name ?? row.project_id,
                      limit,
                      ...(row.kind === 'scenarios' ? { checks: true as const } : {}),
                    },
                  }
                : {}),
            }),
        waitingSince: row.queued_at ?? row.created_at,
      };
    });
  }

  /** AFS-571: how many queued runs someone may see, beside the ones the view shows. */
  async queuedCount(visible?: Visible, workspace?: string): Promise<number> {
    if (visible && !visible.workspaces.length && !visible.flows.length) return 0;
    let query = this.db
      .selectFrom('run')
      .select((eb) => eb.fn.countAll().as('n'))
      .where('state', '=', 'queued');
    if (visible) query = query.where(seenBy(visible));
    if (workspace) query = query.where(seenBy({ workspaces: [workspace], flows: [] }));
    return Number((await query.executeTakeFirstOrThrow()).n);
  }

  /**
   * AFS-330: why a launch of this configuration in this workspace could never run: no target of
   * it, the last resort included, has a registered worker that may run the workspace (the launch
   * is refused, 422). Undefined when one has.
   */
  async targetProblem(
    config: string,
    workspace: string,
    now = new Date(),
  ): Promise<string | undefined> {
    const targets = await this.targetsFor(this.db, config);
    const row = await this.db
      .selectFrom('launch_config')
      .select('last_resort')
      .where('id', '=', config)
      .executeTakeFirst();
    const workers = await this.workersNow(this.db, now);
    return noWorkerProblem(targets, workers, { workspace }, row?.last_resort === 'none');
  }

  /**
   * AFS-333: the worker that reads a launch's inventory for this configuration (its targets in
   * order); undefined when none of them has a worker online.
   */
  async probeWorkerFor(
    config: string | undefined,
    project: string,
    image: string | undefined,
    now = new Date(),
  ): Promise<{ id: string; name: string; builtIn: boolean } | undefined> {
    const targets = await this.targetsFor(this.db, config ?? null);
    const workers = await this.workersNow(this.db, now);
    const row = { project_id: project, ee_image: image ?? null };
    const found = probeWorker(targets, workers, jobOf(row, await this.factsOf(this.db, [row])));
    return found ? { id: found.id, name: found.name, builtIn: found.builtIn } : undefined;
  }

  /** AFS-330: every registered worker with its free slots, for the queue view's strip. */
  async workerSlots(now = new Date()): Promise<TargetWorker[]> {
    return (await this.workersNow(this.db, now)).filter((w) => w.registered).map(targetWorker);
  }

  /**
   * AFS-330: the workers that may run a workspace's jobs and the tags they have, with the server's
   * default tags and last resort: what an operation's targets are chosen from.
   */
  async workerTargets(workspace: string, now = new Date()): Promise<WorkerTargets> {
    const workers = (await this.workersNow(this.db, now)).filter(
      (w) => w.registered && mayRunWorkspace(w, workspace),
    );
    const settings = this.settings();
    const tags = new Map<string, { workers: number; online: number }>();
    for (const w of workers)
      for (const tag of w.tags) {
        const n = tags.get(tag) ?? { workers: 0, online: 0 };
        n.workers++;
        if (w.online) n.online++;
        tags.set(tag, n);
      }
    const resort = lastResortOf(settings, workers);
    return {
      workers: workers.map(targetWorker),
      tags: [...tags].map(([tag, n]) => ({ tag, ...n })).sort((a, b) => a.tag.localeCompare(b.tag)),
      defaultTags: settings.defaultTags,
      ...(resort ? { lastResort: { target: resort, label: labelOf(resort) } } : {}),
    };
  }

  private givenOffset: number | undefined;

  /**
   * Runs whose lease ran out: the worker stopped answering. Not started yet: back in the queue
   * (or cancelled, if that was asked; or lost after MAX_ATTEMPTS). Started: lost.
   */
  async expire(at?: Date): Promise<{
    requeued: number;
    lost: number;
    cancelled: number;
    outOfContact: number;
  }> {
    const gone: string[] = [];
    const contact: ContactChange[] = [];
    const lostNow: (ContactChange & { reason: LostReason })[] = [];
    const now = at ?? new Date();
    // A time that is given (tests) is as far ahead on both clocks; the difference is taken once, as
    // its parts of a millisecond would otherwise decide between two times that are given.
    if (at) this.givenOffset ??= this.clock() - Date.now();
    const steady = at ? at.getTime() + (this.givenOffset as number) : this.clock();
    const jumped = !at && this.jumps.jumped(now.getTime(), steady);
    const result = await this.locked(async (trx) => {
      const going = await trx
        .selectFrom('run')
        .select(['id', 'lease_token', 'lease_until', 'claimed_at', 'started_at', 'created_at'])
        .where('state', '=', 'running')
        .execute();
      const silence = this.silences.look(
        going.map((r) => ({
          id: r.id,
          token: r.lease_token,
          leaseUntil: r.lease_until,
          since: r.claimed_at ?? r.started_at ?? r.created_at,
        })),
        now.getTime(),
        steady,
        jumped,
      );
      const silent = going
        .filter((r) => r.lease_until && (silence.get(r.id)?.silentMs ?? 0) >= LEASE_MS)
        .map((r) => r.id);
      const rows: Row[] = [];
      for (let i = 0; i < silent.length; i += 500)
        rows.push(
          ...(await trx
            .selectFrom('run')
            .selectAll()
            .where('id', 'in', silent.slice(i, i + 500))
            .execute()),
        );
      /** When it was last to be heard; never a time still to come (the clock was set back). */
      const leaseEnd = (row: Row) =>
        (row.lease_until as string) > iso(now) ? iso(now) : (row.lease_until as string);
      const counts = { requeued: 0, lost: 0, cancelled: 0, outOfContact: 0 };
      for (const row of rows) {
        if (row.lease_token && this.inHand.get(row.id) === row.lease_token) {
          await trx
            .updateTable('run')
            .set({ lease_until: iso(new Date(now.getTime() + LEASE_MS)) })
            .where('id', '=', row.id)
            .execute();
          continue;
        }
        const released = {
          lease_owner: null,
          lease_token: null,
          lease_until: null,
          updated_at: iso(now),
        };
        // AFS-45 (ADR-0041 §0): a scenario check touches no device: whatever its worker did, it
        // is given again (3 attempts in all), and fails only after the last.
        if (row.kind === 'scenarios') {
          // AFS-528: unless somebody asked it to stop.
          const stopped = row.cancel_requested === 1;
          const last = !stopped && row.attempts >= MAX_ATTEMPTS;
          await trx
            .updateTable('run')
            .set({
              ...released,
              events_seq: null,
              contact_lost_at: null,
              ...(stopped
                ? { state: 'cancelled', ended_at: iso(now) }
                : last
                  ? {
                      state: 'failed',
                      ended_at: iso(now),
                      error: `Its worker stopped answering ${row.attempts} times: the check was given up`,
                    }
                  : { state: 'queued', queued_at: iso(now), worker_wait_from: null }),
            })
            .where('id', '=', row.id)
            .execute();
          if (stopped) counts.cancelled++;
          else if (last) counts.lost++;
          else counts.requeued++;
          if (stopped || last) gone.push(row.id);
          continue;
        }
        // AFS-331 (ADR-0041 §3): a remote worker's started attempt is out of contact, not lost:
        // the worker finishes it and reports when it reconnects. Lost only at the contact limit
        // (the attempt's start, the run timeout, 15 minutes more), when nothing came.
        if (remoteOf(row) && startedNow(row)) {
          const lastContact = row.contact_lost_at ?? leaseEnd(row);
          const limit = this.limitOf(row);
          if ((silence.get(row.id)?.goingMs ?? 0) >= this.contactMs()) {
            const heard = new Date(lastContact).toISOString().slice(11, 16);
            await trx
              .updateTable('run')
              .set({
                ...released,
                // AFS-332: the started attempt's token stays, for the report that may come late.
                lease_token: row.lease_token,
                contact_lost_at: lastContact,
                late_report_json: JSON.stringify({
                  ...contactOf(row.late_report_json),
                  lost: {
                    reason: 'limit',
                    at: iso(now),
                    ...pausedRecord(row),
                    lastContact,
                    limit: new Date(limit).toISOString(),
                    ...(row.worker_name ? { worker: row.worker_name } : {}),
                  },
                } satisfies ContactRecord),
                state: 'lost',
                ended_at: iso(now),
                lost_reason: 'limit',
                ...PAUSED_GONE,
                error:
                  `The worker ${row.worker_name ?? ''} was out of contact since ${heard} UTC and sent no report by the contact limit: what it did is not known`.replace(
                    '  ',
                    ' ',
                  ),
              })
              .where('id', '=', row.id)
              .execute();
            counts.lost++;
            gone.push(row.id);
            lostNow.push({
              run: { id: row.id, number: row.number, flow: row.flow_name },
              worker: { id: row.worker_id as string, name: row.worker_name ?? '' },
              lostAt: lastContact,
              reason: 'limit',
            });
          } else if (!row.contact_lost_at) {
            await trx
              .updateTable('run')
              .set({ contact_lost_at: lastContact, updated_at: iso(now) })
              .where('id', '=', row.id)
              .execute();
            counts.outOfContact++;
            contact.push({
              run: { id: row.id, number: row.number, flow: row.flow_name },
              worker: { id: row.worker_id as string, name: row.worker_name ?? '' },
              lostAt: lastContact,
            });
          }
          continue;
        }
        // A remote attempt that never started went away before it changed anything: it is given
        // again, even when an earlier segment of the run started (AFS-331).
        const begun = remoteOf(row) ? false : !!row.started_at;
        // AFS-177: a step-by-step run paused when its worker went away waited for a person and
        // changed nothing since its last step: it is stopped (it cannot go on), not lost.
        if (begun && row.step_paused)
          await trx
            .updateTable('run')
            .set({
              ...released,
              state: 'cancelled',
              ended_at: iso(now),
              step_paused: null,
              step_paused_after: null,
              error: pausedGone(row.step_paused),
              ...(row.view_json
                ? { view_json: JSON.stringify(pausedGoneView(row.view_json, row.step_paused)) }
                : {}),
            })
            .where('id', '=', row.id)
            .execute();
        else if (begun)
          await trx
            .updateTable('run')
            .set({
              ...released,
              state: 'lost',
              ended_at: iso(now),
              // AFS-469: lost like a remote worker's, so its page lists its hosts and Run again
              // can take those that did not finish.
              lost_reason: 'stopped',
              late_report_json: JSON.stringify({
                ...contactOf(row.late_report_json),
                lost: {
                  reason: 'stopped',
                  at: iso(now),
                  ...(row.lease_until ? { lastContact: leaseEnd(row) } : {}),
                  ...(row.worker_name ? { worker: row.worker_name } : {}),
                },
              } satisfies ContactRecord),
              error:
                `The worker ${row.lease_owner ?? ''} stopped answering while the run was going: what it did is not known`.replace(
                  '  ',
                  ' ',
                ),
            })
            .where('id', '=', row.id)
            .execute();
        else if (row.cancel_requested === 1)
          await trx
            .updateTable('run')
            .set({ ...released, state: 'cancelled', ended_at: iso(now) })
            .where('id', '=', row.id)
            .execute();
        else if (row.attempts >= MAX_ATTEMPTS)
          await trx
            .updateTable('run')
            .set({
              ...released,
              state: 'lost',
              ended_at: iso(now),
              error: `Given to a worker ${row.attempts} times, and no worker started ${row.started_at ? 'its next part: what the parts before it did stands' : 'it'}`,
            })
            .where('id', '=', row.id)
            .execute();
        else
          await trx
            .updateTable('run')
            .set({ ...released, state: 'queued', worker_wait_from: iso(now) })
            .where('id', '=', row.id)
            .execute();
        if (begun && !row.step_paused)
          lostNow.push({
            run: { id: row.id, number: row.number, flow: row.flow_name },
            worker: { id: row.worker_id ?? BUILT_IN, name: row.worker_name ?? BUILT_IN },
            lostAt: leaseEnd(row),
            reason: 'stopped',
          });
        if (begun && row.step_paused) counts.cancelled++;
        else if (begun || (row.cancel_requested !== 1 && row.attempts >= MAX_ATTEMPTS))
          counts.lost++;
        else if (row.cancel_requested === 1) counts.cancelled++;
        else counts.requeued++;
        if (begun || row.cancel_requested === 1 || row.attempts >= MAX_ATTEMPTS) gone.push(row.id);
      }
      return counts;
    });
    for (const c of contact) {
      await recordAudit(this.db, {
        at: iso(now),
        actor: null,
        source: 'server',
        action: 'run.out-of-contact',
        object: { type: 'run', id: c.run.id, name: `${c.run.flow} #${c.run.number}` },
        result: 'ok',
        detail: { worker: c.worker.name, lastContact: c.lostAt },
      }).catch(() => undefined);
      this.onOutOfContact?.(c);
    }
    for (const c of lostNow) {
      await this.auditLost(c.run, c.worker.name, c.reason, now);
      this.onLost?.(c.run.id, c.reason);
    }
    this.ended(gone);
    return result;
  }
}

/**
 * The newest run of each operation of a project (`by: 'config'`, keyed by the
 * configuration's id) or of each of its flows (`by: 'flow'`, keyed by the flow's file), among
 * the runs of flows `maySee` allows. One question for the whole project, not one per row.
 */
export async function lastRuns(
  db: Db,
  project: string,
  by: 'config' | 'flow',
  maySee: (flowFile: string) => boolean,
  /** Only this operation (with `by: 'config'`). */
  config?: string,
): Promise<Map<string, LastRun>> {
  // A project's runs are numbered as they are made: the highest number is the newest. A
  // configuration can have run more than one flow (it was pointed at another since), and
  // someone may see one and not the other: the newest of each pair is read, and which of
  // them count is settled here.
  const rows = await db
    .selectFrom('run')
    .select(['id', 'number', 'state', 'created_at', 'ended_at', 'config_id', 'flow_file'])
    .where('project_id', '=', project)
    .where('number', 'in', (eb) => {
      let newest = eb
        .selectFrom('run as r')
        .select((s) => s.fn.max('r.number').as('n'))
        .where('r.project_id', '=', project)
        // AFS-343 (R1E2-1): a scenario check (a number below zero) is not a flow's last run.
        .where('r.number', '>', 0);
      if (by === 'config') {
        newest = newest.where('r.config_id', 'is not', null);
        if (config) newest = newest.where('r.config_id', '=', config);
      }
      return newest.groupBy(by === 'config' ? ['r.config_id', 'r.flow_file'] : ['r.flow_file']);
    })
    .execute();
  const out = new Map<string, LastRun>();
  for (const row of rows) {
    const key = by === 'config' ? row.config_id : row.flow_file;
    if (!key || !maySee(row.flow_file)) continue;
    const has = out.get(key);
    if (has && has.number > row.number) continue;
    out.set(key, {
      id: row.id,
      number: row.number,
      state: row.state,
      createdAt: row.created_at,
      ...(row.ended_at ? { endedAt: row.ended_at } : {}),
    });
  }
  return out;
}

/**
 * AFS-185: a run the server called failed whose view reads as Ansible's success (it reached no
 * host, a rejection ended it): the view says failed, with the reason, so the flow page's Run panel
 * and badge never say "went well" for it.
 */
export function failedView(view: unknown, state: string, error: string | null): unknown {
  const v = view as { state?: string; rc?: number; error?: string } | null;
  // AFS-332: a lost run's last view (as its worker last said it) no longer reads as going.
  if (state === 'lost' && v?.state === 'running')
    return { ...v, state: 'error', error: error ?? 'The run was lost' };
  // AFS-462: nor does one whose worker restarted: it ended with no view of its own.
  if (state === 'failed' && v?.state === 'running')
    return { ...v, state: 'error', errorCode: 'cancelled', error: error ?? 'The run failed' };
  if (state !== 'failed' || !v || v.state !== 'done' || v.rc !== 0 || v.error) return view;
  const { rc: _rc, ...rest } = v;
  return { ...rest, state: 'error', error: error ?? 'The run failed' };
}

/** AFS-251: a run's limit file, as its record says it: how many hosts, the first by name. */
function hostLimitOf(json: string): { count: number; hosts: string[] } {
  // AFS-432: devices only; localhost is in the file for a wrapped playbook's controller plays.
  const hosts = (JSON.parse(json) as string[]).filter((h) => !CONTROLLERS.has(h));
  return { count: hosts.length, hosts: hosts.slice(0, HOST_LIMIT_SHOWN) };
}

/**
 * AFS-110: the view of a run stopped before it ran on (queued, or waiting at an approval): ended,
 * with who stopped it, and no approval waiting any more.
 */
export function stoppedView(viewJson: string, by: string, at?: string): unknown {
  const { rc: _rc, ...view } = JSON.parse(viewJson) as {
    state?: string;
    rc?: number;
    error?: string;
    approvals?: Record<string, { status: string }>;
    summary?: { running?: string };
  };
  const approvals = Object.fromEntries(
    Object.entries(view.approvals ?? {}).filter(([, a]) => a.status !== 'waiting'),
  );
  // AFS-147: nothing runs any more: no step reads as running, and the step it stopped at is named.
  const { running: _running, ...summary } = view.summary ?? {};
  return {
    ...view,
    ...(view.summary ? { summary } : {}),
    ...(at ? { stoppedAt: at } : {}),
    // An error with the reason, no exit code: the part that ran ended well, the run did not (an
    // exit 0 read as success). The designer then says "Run interrupted" with the reason.
    state: 'error',
    errorCode: 'cancelled',
    error: `Stopped by ${by} before it went on`,
    ...(view.approvals ? { approvals } : {}),
  };
}

/** AFS-177: what a step-by-step run was asked for, from its record (its driver's word left out). */
export function stepAsked(json: string): StepAsked {
  const s = JSON.parse(json) as StepRecord;
  // AFS-205: the pause points it has now (changed while it went), and whose they are.
  return {
    every: s.every,
    points: s.control?.points ?? s.points ?? [],
    timeoutS: s.timeoutS,
    ...(s.pointsBy ? { pointsBy: s.pointsBy } : {}),
    // AFS-214: a debug run (Debug this failure), and pause when a host fails: the designer's
    // engine reads them (ADR-0040); kept and passed on as they were asked.
    ...(s.debug ? { debug: true } : {}),
    ...(s.pauseOnFailure ? { pauseOnFailure: true } : {}),
    // AFS-179: the failure filters it has now (changed while it went), as the driver last wrote.
    ...(s.control?.failures
      ? { failures: s.control.failures }
      : s.failures
        ? { failures: s.failures }
        : {}),
  };
}

/** AFS-485: who pressed Pause of a run still going. Not in stepAsked: a run again was not paused. */
function pausedByOf(row: { state: string; step_json: string | null }): Pick<Run, 'pausedBy'> {
  const by = (JSON.parse(row.step_json ?? '{}') as StepRecord).pausedBy;
  return by && row.state === 'running' ? { pausedBy: { login: by } } : {};
}

/** AFS-177: the view of a paused run whose server went away: ended as stopped, saying why. */
export function pausedGoneView(viewJson: string, title: string, why = pausedGone(title)): unknown {
  const { rc: _rc, ...view } = JSON.parse(viewJson) as {
    rc?: number;
    step?: { paused?: { node?: string } };
    summary?: { running?: string };
  };
  const at = view.step?.paused?.node;
  const { running: _running, ...summary } = view.summary ?? {};
  const { paused: _paused, ...step } = view.step ?? {};
  return {
    ...view,
    ...(view.summary ? { summary } : {}),
    ...(view.step ? { step } : {}),
    ...(at ? { stoppedAt: at } : {}),
    state: 'error',
    errorCode: 'cancelled',
    error: why,
  };
}

/** AFS-147: a person's name by their login; the login when they have no name (or are gone). */
/** AFD-557: a stop over a secret kept at an approval names the run's secrets, wherever it ran. */
async function secretsSaid(
  db: Db,
  row: { inputs_shown_json: string; credentials_json: string },
  error: string,
): Promise<string> {
  // Any other end needs no lookup.
  if (withSecretsNamed(error, [], []) === error) return error;
  const shown = JSON.parse(row.inputs_shown_json) as Record<string, unknown>;
  const ids = JSON.parse(row.credentials_json) as string[];
  const creds = ids.length
    ? await db
        .selectFrom('credential')
        .select('name')
        .where('id', 'in', ids)
        .orderBy('name')
        .execute()
    : [];
  return withSecretsNamed(
    error,
    Object.keys(shown).filter((name) => shown[name] === '***'),
    creds.map((c) => c.name),
  );
}

async function nameOf(db: Db, login: string): Promise<string> {
  const row = await db
    .selectFrom('user_account')
    .select('name')
    .where('login', '=', login)
    .executeTakeFirst();
  return row?.name || login;
}
