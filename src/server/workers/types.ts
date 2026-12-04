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
}

/** What a registration made: the worker, and the token shown this once. */
export interface WorkerRegistration {
  worker: WorkerInfo;
  registration: { token: string; expiresAt: string };
}

/** The input of a registration or a change. */
export interface WorkerInput {
  name?: string;
  tags?: string[];
  /** `all`, or workspace ids or keys. */
  workspaces?: 'all' | string[];
  slots?: number;
}
