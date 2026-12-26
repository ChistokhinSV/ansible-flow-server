// Workers as the API answers them (AFS-328, ADR-0041 §1). The pages import these, so this file
// imports nothing of the server.

/**
 * How a worker is, in one word, as the Workers page says it:
 *   waiting        registered, its registration not spent yet ("waiting to start")
 *   online         a heartbeat in the last 45 seconds
 *   offline        none for longer
 *   update-needed  online, but not of the server's version: it takes no job
 *   draining       takes no new job, ends the ones it has
 *   drained        draining and holds no job
 *   revoked        its token stopped working
 */
export const WORKER_STATES = [
  'waiting',
  'online',
  'offline',
  'update-needed',
  'draining',
  'drained',
  'revoked',
] as const;
export type WorkerState = (typeof WORKER_STATES)[number];

export interface WorkerImage {
  name: string;
  digest?: string;
}

export interface WorkerInfo {
  id: string;
  name: string;
  /** The server's own executor (`server`). */
  builtIn: boolean;
  /** AFS-338: the built-in worker, turned off (AFS_BUILTIN_WORKER=off): it takes no job. */
  off?: boolean;
  state: WorkerState;
  /** Asked to drain (it stays so until Resume), whatever else it is. */
  draining: boolean;
  tags: string[];
  /** It may run every workspace's jobs; else only `workspaces`'. */
  allWorkspaces: boolean;
  workspaces: { id: string; key: string; name: string }[];
  /** Jobs at once (the built-in worker's: AFS_MAX_RUNS). */
  slots: number;
  /** Slots its jobs hold now, as it last said. */
  used: number;
  createdAt: string;
  createdBy?: string;
  version?: string;
  engine?: string;
  os?: string;
  registeredAt?: string;
  lastSeenAt?: string;
  /** The address its last call came from (its first start, then each heartbeat). */
  address?: string;
  diskFreeMb?: number;
  /** When its token was last made (registration or rotation). */
  tokenAt?: string;
  /** A new token waits for its next heartbeat. */
  rotationDue?: boolean;
  /** While it waits to start: until when its registration works. */
  registrationExpiresAt?: string;
  /** How many images it holds; the list is on one worker's answer. */
  imageCount?: number;
  images?: WorkerImage[];
  /** AFS-338: its spool and snapshot cache, as its last heartbeat said. */
  health?: WorkerHealth;
}

/** AFS-338 (mock-up `worker`): what a remote worker says of its spool and snapshot cache. */
export interface WorkerHealth {
  /** Runs whose reports are not all sent yet (out of contact, or sending), and the spool's size. */
  unsent: number;
  spoolMb: number;
  spoolMaxMb: number;
  /** Repository snapshots kept by commit. */
  cacheMb: number;
  cacheMaxMb: number;
  /**
   * AFS-473: why it can run nothing though it is online, as a sentence's end ("its container
   * engine does not answer"): it takes no job, and to the queue it is as an offline one.
   */
  notReady?: string;
}

/**
 * AFS-338 (ADR-0041 §1, mock-up `worker`): a run a worker holds or held, as its page lists it.
 * Running now: `state` running (preparing until it started, paused, or out of contact). Recent
 * jobs: how it ended, and whether the worker reported after the run was given up.
 */
export interface WorkerJobRow {
  id: string;
  /** The run's number; a scenario check's is below zero and not shown (`kind`). */
  number: number;
  /**
   * AFS-343 (R1E5-8): a scenario check's job, not a run: named a scenario check, without its
   * number, and with no operation.
   */
  kind?: 'scenarios';
  flow: string;
  operation?: string;
  mode: string;
  state: string;
  /** Claimed, its snapshot and image being fetched: it has not started. */
  preparing?: boolean;
  /** A step-by-step or debug run paused at this step's title. */
  pausedAt?: string;
  debug?: boolean;
  /** The worker fell silent with it: since when. */
  outOfContactSince?: string;
  claimedAt?: string;
  startedAt?: string;
  endedAt?: string;
  /** How it ended, in the run's own words (failed, lost). */
  error?: string;
  /** It was lost, and the worker reported afterwards. */
  lateReport?: boolean;
  hosts?: number;
  failedHosts?: number;
}

/** AFS-338: a worker's jobs: those it holds now, and the last ones it ended. */
export interface WorkerJobs {
  running: WorkerJobRow[];
  recent: WorkerJobRow[];
  /**
   * The operations that name it as a target; `only`: it is their one place (no other
   * target, no last resort), so revoking or draining it leaves their runs waiting.
   */
  operations?: { id: string; name: string; project: string; only: boolean }[];
}

/** What a registration made: the worker, and the token shown this once. */
export interface WorkerRegistration {
  worker: WorkerInfo;
  registration: { token: string; expiresAt: string };
  /**
   * AFS-348: the address a worker calls (AFS_PUBLIC_URL), and the one runs call for the Ansible
   * collection (AFS_RUN_URL, else the public address); absent when the server has none set, and
   * the page then uses its own address.
   */
  server?: { url: string; runUrl?: string };
}

/** The input of a registration or a change. */
export interface WorkerInput {
  name?: string;
  tags?: string[];
  /** `all`, or workspace ids or keys. */
  workspaces?: 'all' | string[];
  slots?: number;
}
