// The worker registry (AFS-328, ADR-0041 §1.3, §1.6, §1.7): the workers an administrator
// registered, their one-time registrations and their tokens, their heartbeats and the health the
// pages and /metrics show. Tokens are kept only as SHA-256 hashes and never logged: a
// registration token (`afsr_`) is shown once and works once, for an hour; a worker token
// (`afsw_`) is given to the worker when it spends its registration, and a new one comes in a
// heartbeat's answer every 30 days (the old one keeps working until 10 minutes after the new one is
// first used).
//
// Jobs go to workers through the queue (runs/queue.ts) and the job protocol (workers/jobs.ts,
// AFS-331): a heartbeat keeps every lease the worker holds, in one call.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Kysely } from 'kysely';
import type { Schema, WorkerTable } from '../db/schema';
import { contactOf } from '../runs/contact';
import { LEASE_MS } from '../runs/queue';
import { JumpWatch } from '../runs/silence';
import { ONLINE_MS, seenNow } from '../runs/targets';
import { copiedWords, heardFrom, type Instances } from './instances';
import { MAX_TAGS, tagProblem } from './tags';
import type {
  WorkerHealth,
  WorkerImage,
  WorkerInfo,
  WorkerInput,
  WorkerJobRow,
  WorkerJobs,
  WorkerRegistration,
  WorkerState,
} from './types';

type Db = Kysely<Schema>;
type Row = WorkerTable;

export const BUILT_IN_ID = 'server';
export const REGISTRATION_PREFIX = 'afsr_';
export const WORKER_TOKEN_PREFIX = 'afsw_';
/** A registration not spent within the hour stops working. */
export const REGISTRATION_MS = 60 * 60 * 1000;
export const HEARTBEAT_SEC = 15;
/** A worker offline this long is told to the administrators, once per outage. */
export const OFFLINE_ALERT_MS = 10 * 60 * 1000;
/** A new worker token every 30 days; the one before works 10 minutes more from its first use. */
export const ROTATE_MS = 30 * 24 * 60 * 60 * 1000;
export const OVERLAP_MS = 10 * 60 * 1000;
export const MIN_SLOTS = 1;
export const MAX_SLOTS = 32;
export const DEFAULT_SLOTS = 2;
export { MAX_TAGS } from './tags';
export const MAX_IMAGES = 200;

const NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const TOKEN_BODY = /^[A-Za-z0-9_-]{43}$/;

export const hashOf = (token: string) => createHash('sha256').update(token).digest('hex');
const newToken = (prefix: string) => `${prefix}${randomBytes(32).toString('base64url')}`;
/** True when the text has the shape of a token of this kind (whether or not it is one). */
export const looksLike = (prefix: string, text: string) =>
  text.startsWith(prefix) && TOKEN_BODY.test(text.slice(prefix.length));

/** A refusal, with the HTTP status it is answered with. */
export class WorkerError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    readonly code: string,
    message: string,
    readonly field?: string,
  ) {
    super(message);
  }
}

/** What a worker says in its heartbeat. */
export interface HeartbeatReport {
  jobs?: { id: string; token: string }[];
  free: number;
  images?: WorkerImage[];
  /** AFS-338: its spool and snapshot cache. */
  health?: WorkerHealth & { instance?: string };
  /** AFS-338: the first heartbeat of a new worker process (its paused runs cannot go on). */
  restarted?: boolean;
  diskFreeMb?: number;
  version?: string;
  engine?: string;
  os?: string;
}

export interface HeartbeatAnswer {
  drain: boolean;
  /** Per job it named: whether its lease holds, and whether to stop it. */
  jobs: { id: string; ok: boolean; cancel: boolean }[];
  /** A new worker token (rotation): from now on it sends this one. */
  token?: string;
  /** The server's version: a worker of another takes no job (update needed). */
  serverVersion: string;
  /** AFS-331: the jobs it may run at once (its slots, as set on its page). */
  slots: number;
  /**
   * AFS-331 (ADR-0041 §1.4): the fingerprints of the server's certificates a pinned worker may
   * trust: the one in use, and the one before it for 7 days after a change.
   */
  fingerprints?: string[];
  settings: { heartbeatSec: number; leaseSec: number; runTimeoutMinutes?: number };
  /** AFS-473: the worker's name now (it may have been renamed since it registered). */
  name?: string;
  /**
   * AFS-473: what this server takes of a worker besides the first protocol: `not-ready`
   * (`health.notReady`), `instance` (`health.instance`, AFS-499). A worker sends such a thing only to a server that names it.
   */
  features?: string[];
}

export const FEATURES = ['not-ready', 'instance'];

/** AFS-331: what the heartbeat answers per job, from the queue. */
export type JobBeats = (
  worker: { id: string; name: string },
  jobs: { id: string; token: string }[],
) => Promise<{ id: string; ok: boolean; cancel: boolean }[]>;

/** A worker's health as kept: whole numbers, none below zero. */
const healthOf = (h: Partial<WorkerHealth>): WorkerHealth => {
  const n = (v: unknown) => (typeof v === 'number' && v > 0 ? Math.floor(v) : 0);
  return {
    unsent: n(h.unsent),
    spoolMb: n(h.spoolMb),
    spoolMaxMb: n(h.spoolMaxMb),
    cacheMb: n(h.cacheMb),
    cacheMaxMb: n(h.cacheMaxMb),
    ...(typeof h.notReady === 'string' && h.notReady.trim()
      ? { notReady: h.notReady.trim().slice(0, 200) }
      : {}),
  };
};

/** Why a heartbeat carried a new token, for the audit log. */
export type Rotation = 'schedule' | 'asked' | 'again';

const parse = <T>(text: string | null, fallback: T): T => {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
};

export interface RegistryOptions {
  /** This server's version: workers of another are "update needed". */
  version: string;
  /** The built-in worker's slots (AFS_MAX_RUNS). */
  builtInSlots: number;
  /** AFS-331: keeps the leases a heartbeat names (the queue); without it none holds. */
  jobBeats?: JobBeats;
  /** AFS-331: the certificate fingerprints a pinned worker may trust now. */
  fingerprints?: () => string[];
  /** AFS-331: the run timeout workers enforce themselves (AFS_RUN_TIMEOUT_MINUTES). */
  runTimeoutMinutes?: () => number;
  /** AFS-338: the built-in worker's tags now (AFS_BUILTIN_WORKER_TAGS); default `server`. */
  builtInTags?: () => string[];
  /** AFS-338: the built-in worker is turned off now (AFS_BUILTIN_WORKER=off). */
  builtInOff?: () => boolean;
}

export class WorkerRegistry {
  private builtIn: Promise<void> | undefined;
  private readonly jumps = new JumpWatch();

  constructor(
    private readonly db: Db,
    readonly options: RegistryOptions,
  ) {}

  /**
   * The built-in worker's row, made once if it is not there (a new database, or one restored
   * from a backup made before workers). Another server node making it at once is no error.
   */
  ensureBuiltIn(now = new Date()): Promise<void> {
    this.builtIn ??= (async () => {
      const at = now.toISOString();
      await this.db
        .insertInto('worker')
        .values({
          id: BUILT_IN_ID,
          name: BUILT_IN_ID,
          built_in: 1,
          tags_json: JSON.stringify(['server']),
          workspaces_json: null,
          slots: null,
          state: 'active',
          token_hash: null,
          prev_token_hash: null,
          prev_until: null,
          rotated_at: null,
          rotate_due: 0,
          version: null,
          engine: null,
          os: null,
          address: null,
          registered_at: null,
          last_seen_at: null,
          free_slots: null,
          disk_free_mb: null,
          images_json: null,
          health_json: null,
          offline_told_at: null,
          created_by: null,
          created_at: at,
          updated_at: at,
        })
        .onConflict((c) => c.doNothing())
        .execute();
    })().catch((e: unknown) => {
      this.builtIn = undefined;
      throw e;
    });
    return this.builtIn;
  }

  /** The health of one worker in one word (types.ts). */
  stateOf(row: Row, used: number, now = new Date()): WorkerState {
    if (row.built_in) return this.options.builtInOff?.() ? 'offline' : 'online';
    if (row.state === 'revoked') return 'revoked';
    if (row.state === 'waiting') return 'waiting';
    const seen = row.last_seen_at ? Date.parse(row.last_seen_at) : 0;
    if (!seenNow(seen, now)) return 'offline';
    if (row.version !== this.options.version) return 'update-needed';
    if (row.state === 'draining') return used > 0 ? 'draining' : 'drained';
    return 'online';
  }

  private slotsOf(row: Row): number {
    return row.built_in ? this.options.builtInSlots : (row.slots ?? DEFAULT_SLOTS);
  }

  /** The built-in worker's jobs are the runs going here; a remote one's, as it last said. */
  private async usedOf(rows: Row[]): Promise<Map<string, number>> {
    const used = new Map<string, number>();
    for (const row of rows)
      if (!row.built_in && row.state !== 'revoked' && row.state !== 'waiting')
        used.set(row.id, Math.max(0, this.slotsOf(row) - (row.free_slots ?? this.slotsOf(row))));
    if (rows.some((r) => r.built_in)) {
      const going = await this.db
        .selectFrom('run')
        .select((eb) => eb.fn.countAll().as('n'))
        .where('state', '=', 'running')
        .executeTakeFirst();
      used.set(BUILT_IN_ID, Number(going?.n ?? 0));
    }
    return used;
  }

  private async infosOf(rows: Row[], withImages: boolean, now = new Date()): Promise<WorkerInfo[]> {
    const used = await this.usedOf(rows);
    const ids = [...new Set(rows.flatMap((r) => parse<string[]>(r.workspaces_json, [])))];
    const spaces = ids.length
      ? await this.db
          .selectFrom('workspace')
          .select(['id', 'key', 'name'])
          .where('id', 'in', ids)
          .execute()
      : [];
    const pending = await this.db
      .selectFrom('worker_registration')
      .select(['worker_id', 'expires_at'])
      .where('used_at', 'is', null)
      .where(
        'worker_id',
        'in',
        rows
          .filter((r) => r.state === 'waiting')
          .map((r) => r.id)
          .concat(['']),
      )
      .execute();
    const creators = [...new Set(rows.map((r) => r.created_by).filter((x): x is string => !!x))];
    const people = creators.length
      ? await this.db
          .selectFrom('user_account')
          .select(['id', 'login'])
          .where('id', 'in', creators)
          .execute()
      : [];
    return rows.map((row) => {
      const workspaceIds = parse<string[] | null>(row.workspaces_json, null);
      const images = parse<WorkerImage[]>(row.images_json, []);
      const n = used.get(row.id) ?? 0;
      const expires = pending
        .filter((p) => p.worker_id === row.id)
        .map((p) => p.expires_at)
        .sort()
        .at(-1);
      const creator = people.find((p) => p.id === row.created_by)?.login;
      const info: WorkerInfo = {
        id: row.id,
        name: row.name,
        builtIn: row.built_in === 1,
        ...(row.built_in && this.options.builtInOff?.() ? { off: true } : {}),
        state: this.stateOf(row, n, now),
        draining: row.state === 'draining',
        // AFS-338: the built-in worker's tags are a setting, not its row's.
        tags: row.built_in
          ? (this.options.builtInTags?.() ?? [BUILT_IN_ID])
          : parse<string[]>(row.tags_json, []),
        allWorkspaces: workspaceIds === null,
        workspaces: (workspaceIds ?? []).flatMap((id) => {
          const w = spaces.find((s) => s.id === id);
          return w ? [{ id: w.id, key: w.key, name: w.name }] : [];
        }),
        slots: this.slotsOf(row),
        used: n,
        createdAt: row.created_at,
        ...(creator ? { createdBy: creator } : {}),
        ...(row.built_in
          ? { version: this.options.version }
          : {
              ...(row.version ? { version: row.version } : {}),
              ...(row.engine ? { engine: row.engine } : {}),
              ...(row.os ? { os: row.os } : {}),
            }),
        ...(row.registered_at ? { registeredAt: row.registered_at } : {}),
        ...(row.last_seen_at ? { lastSeenAt: row.last_seen_at } : {}),
        ...(row.address && !row.built_in ? { address: row.address } : {}),
        ...(row.disk_free_mb !== null ? { diskFreeMb: row.disk_free_mb } : {}),
        ...(row.rotated_at ? { tokenAt: row.rotated_at } : {}),
        ...(row.rotate_due ? { rotationDue: true } : {}),
        ...(row.state === 'waiting' && expires ? { registrationExpiresAt: expires } : {}),
        ...(row.built_in ? {} : { imageCount: images.length }),
        ...(withImages && !row.built_in ? { images } : {}),
        ...(row.health_json && !row.built_in
          ? { health: healthOf(parse<Partial<WorkerHealth>>(row.health_json, {})) }
          : {}),
      };
      return info;
    });
  }

  private async row(id: string): Promise<Row | undefined> {
    await this.ensureBuiltIn();
    return this.db.selectFrom('worker').selectAll().where('id', '=', id).executeTakeFirst();
  }

  private async found(id: string): Promise<Row> {
    const row = await this.row(id);
    if (!row) throw new WorkerError(404, 'not_found', 'No such worker');
    return row;
  }

  private static notBuiltIn(row: Row): void {
    if (row.built_in)
      throw new WorkerError(
        409,
        'built_in',
        'The built-in worker is set by the server (AFS_MAX_RUNS and its settings), not here',
      );
  }

  /** Every worker, the built-in one first, then by name. */
  async list(now = new Date()): Promise<WorkerInfo[]> {
    await this.ensureBuiltIn();
    const rows = await this.db
      .selectFrom('worker')
      .selectAll()
      .orderBy('built_in', 'desc')
      .orderBy('name')
      .execute();
    return this.infosOf(rows, false, now);
  }

  /** One worker, with the images it holds. */
  async get(id: string, now = new Date()): Promise<WorkerInfo | undefined> {
    const row = await this.row(id);
    return row ? (await this.infosOf([row], true, now))[0] : undefined;
  }

  /** Checks a registration's or a change's fields; resolves workspace keys to ids. */
  private async checked(
    input: WorkerInput,
    selfId?: string,
  ): Promise<Partial<Pick<Row, 'name' | 'tags_json' | 'workspaces_json' | 'slots'>>> {
    const out: Partial<Pick<Row, 'name' | 'tags_json' | 'workspaces_json' | 'slots'>> = {};
    if (input.name !== undefined) {
      const name = input.name.trim().toLowerCase();
      if (!NAME.test(name))
        throw new WorkerError(
          400,
          'invalid',
          'A worker name is 1 to 63 lower-case letters, digits, dots, dashes or underscores',
          'name',
        );
      if (name === BUILT_IN_ID)
        throw new WorkerError(400, 'invalid', 'The name server is the built-in worker’s', 'name');
      const taken = await this.db
        .selectFrom('worker')
        .select('id')
        .where('name', '=', name)
        .executeTakeFirst();
      if (taken && taken.id !== selfId)
        throw new WorkerError(409, 'taken', `A worker named ${name} exists`, 'name');
      out.name = name;
    }
    if (input.tags !== undefined) {
      const tags = [...new Set(input.tags.map((t) => t.trim().toLowerCase()))];
      if (tags.length > MAX_TAGS)
        throw new WorkerError(400, 'invalid', `A worker has at most ${MAX_TAGS} tags`, 'tags');
      const bad = tags.map(tagProblem).find(Boolean);
      if (bad !== undefined) throw new WorkerError(400, 'invalid', bad, 'tags');
      out.tags_json = JSON.stringify(tags.sort());
    }
    if (input.workspaces !== undefined) {
      if (input.workspaces === 'all') out.workspaces_json = null;
      else {
        const asked = [...new Set(input.workspaces)];
        if (!asked.length)
          throw new WorkerError(
            400,
            'invalid',
            'Name the workspaces it may run, or all',
            'workspaces',
          );
        const rows = await this.db
          .selectFrom('workspace')
          .select(['id', 'key'])
          .where((eb) => eb.or([eb('id', 'in', asked), eb('key', 'in', asked)]))
          .execute();
        const missing = asked.find((a) => !rows.some((r) => r.id === a || r.key === a));
        if (missing !== undefined)
          throw new WorkerError(
            400,
            'invalid',
            `No workspace ${missing.slice(0, 64)}`,
            'workspaces',
          );
        out.workspaces_json = JSON.stringify([...new Set(rows.map((r) => r.id))].sort());
      }
    }
    if (input.slots !== undefined) {
      if (!Number.isInteger(input.slots) || input.slots < MIN_SLOTS || input.slots > MAX_SLOTS)
        throw new WorkerError(
          400,
          'invalid',
          `A worker has ${MIN_SLOTS} to ${MAX_SLOTS} slots`,
          'slots',
        );
      out.slots = input.slots;
    }
    return out;
  }

  private async newRegistrationOf(
    workerId: string,
    by: string | undefined,
    now: Date,
  ): Promise<{ token: string; expiresAt: string }> {
    const token = newToken(REGISTRATION_PREFIX);
    const expiresAt = new Date(now.getTime() + REGISTRATION_MS).toISOString();
    await this.db
      .insertInto('worker_registration')
      .values({
        id: randomUUID(),
        token_hash: hashOf(token),
        worker_id: workerId,
        expires_at: expiresAt,
        used_at: null,
        created_by: by ?? null,
        created_at: now.toISOString(),
      })
      .execute();
    return { token, expiresAt };
  }

  /** Registers a worker: it waits to start until its registration token is spent. */
  async register(
    input: WorkerInput & { name: string },
    by?: string,
    now = new Date(),
  ): Promise<WorkerRegistration> {
    const fields = await this.checked({ tags: [], workspaces: 'all', ...input });
    const id = randomUUID();
    const at = now.toISOString();
    await this.db
      .insertInto('worker')
      .values({
        id,
        name: fields.name as string,
        built_in: 0,
        tags_json: fields.tags_json ?? '[]',
        workspaces_json: fields.workspaces_json ?? null,
        slots: fields.slots ?? DEFAULT_SLOTS,
        state: 'waiting',
        token_hash: null,
        prev_token_hash: null,
        prev_until: null,
        rotated_at: null,
        rotate_due: 0,
        version: null,
        engine: null,
        os: null,
        address: null,
        registered_at: null,
        last_seen_at: null,
        free_slots: null,
        disk_free_mb: null,
        images_json: null,
        health_json: null,
        offline_told_at: null,
        created_by: by ?? null,
        created_at: at,
        updated_at: at,
      })
      .execute();
    const registration = await this.newRegistrationOf(id, by, now);
    return { worker: (await this.get(id, now)) as WorkerInfo, registration };
  }

  /** "New token" of a worker that waits to start: the registrations before it stop working. */
  async newRegistration(
    id: string,
    by?: string,
    now = new Date(),
  ): Promise<{ token: string; expiresAt: string }> {
    const row = await this.found(id);
    WorkerRegistry.notBuiltIn(row);
    if (row.state !== 'waiting')
      throw new WorkerError(
        409,
        'started',
        'This worker has started already: a registration is only for one that waits to start',
      );
    await this.db
      .updateTable('worker_registration')
      .set({ expires_at: now.toISOString() })
      .where('worker_id', '=', id)
      .where('used_at', 'is', null)
      .execute();
    return this.newRegistrationOf(id, by, now);
  }

  /** Changes name, tags, workspaces or slots. Lowering slots stops no job that runs. */
  async change(
    id: string,
    input: WorkerInput,
    now = new Date(),
  ): Promise<{ before: WorkerInfo; after: WorkerInfo }> {
    const row = await this.found(id);
    WorkerRegistry.notBuiltIn(row);
    const before = (await this.get(id, now)) as WorkerInfo;
    const fields = await this.checked(input, id);
    if (Object.keys(fields).length)
      await this.db
        .updateTable('worker')
        .set({ ...fields, updated_at: now.toISOString() })
        .where('id', '=', id)
        .execute();
    return { before, after: (await this.get(id, now)) as WorkerInfo };
  }

  private async setState(id: string, state: string, now: Date): Promise<void> {
    await this.db
      .updateTable('worker')
      .set({ state, updated_at: now.toISOString() })
      .where('id', '=', id)
      .execute();
  }

  /** It takes no new job and ends the ones it has. */
  async drain(id: string, now = new Date()): Promise<WorkerInfo> {
    const row = await this.found(id);
    WorkerRegistry.notBuiltIn(row);
    if (row.state === 'revoked')
      throw new WorkerError(409, 'revoked', 'This worker is revoked: it takes no job anyway');
    if (row.state === 'waiting')
      throw new WorkerError(409, 'waiting', 'This worker has not started: remove it instead');
    if (row.state !== 'draining') await this.setState(id, 'draining', now);
    return (await this.get(id, now)) as WorkerInfo;
  }

  async resume(id: string, now = new Date()): Promise<WorkerInfo> {
    const row = await this.found(id);
    WorkerRegistry.notBuiltIn(row);
    if (row.state === 'revoked')
      throw new WorkerError(409, 'revoked', 'A revoked worker cannot resume: register it again');
    if (row.state === 'draining') await this.setState(id, 'active', now);
    return (await this.get(id, now)) as WorkerInfo;
  }

  /**
   * AFS-331: the runs a worker holds now (claimed or started, in contact or not): what a revoke
   * would lose (the started ones) or give back to the queue.
   */
  async heldRuns(
    id: string,
  ): Promise<{ id: string; number: number; flow: string; started: boolean }[]> {
    const rows = await this.db
      .selectFrom('run')
      .select(['id', 'number', 'flow_name', 'events_seq'])
      .where('state', '=', 'running')
      .where('worker_id', '=', id)
      .orderBy('created_at')
      .execute();
    // AFS-338: a started one is lost at a revoke; one not started yet goes back to the queue.
    return rows.map((r) => ({
      id: r.id,
      number: r.number,
      flow: r.flow_name,
      started: r.events_seq !== null,
    }));
  }

  /**
   * AFS-338 (mock-up `worker`): the runs a worker holds now, and the last ones it ended (the
   * built-in worker's include runs from before workers, which ran on the server).
   */
  async jobs(id: string, recent = 10): Promise<WorkerJobs | undefined> {
    const row = await this.row(id);
    if (!row) return undefined;
    const columns = [
      'id',
      'number',
      'flow_name',
      'config_name',
      'mode',
      'state',
      'events_seq',
      'step_json',
      'step_paused',
      'contact_lost_at',
      'claimed_at',
      'started_at',
      'ended_at',
      'error',
      'late_report_json',
      'host_count',
      'failed_count',
      'kind',
    ] as const;
    const mine = this.db
      .selectFrom('run')
      .where((eb) =>
        row.built_in
          ? eb.or([eb('worker_id', '=', id), eb('worker_id', 'is', null)])
          : eb('worker_id', '=', id),
      );
    const running = await mine
      .select(columns)
      .where('state', '=', 'running')
      .orderBy('claimed_at')
      .execute();
    // Which ones first, from the index alone, and then those: a run's view may be of megabytes,
    // and in SQLite the newer columns stand behind it (AFS-567).
    const last = await mine
      .select('id')
      .where('state', 'in', ['succeeded', 'failed', 'cancelled', 'lost'])
      .orderBy('ended_at', 'desc')
      .limit(Math.min(Math.max(recent, 1), 50))
      .execute();
    const ended = last.length
      ? await this.db
          .selectFrom('run')
          .select(columns)
          .where(
            'id',
            'in',
            last.map((r) => r.id),
          )
          .orderBy('ended_at', 'desc')
          .execute()
      : [];
    const of = (r: (typeof running)[number]): WorkerJobRow => {
      let debug = false;
      try {
        debug = !!r.step_json && !!(JSON.parse(r.step_json) as { debug?: boolean }).debug;
      } catch {}
      return {
        id: r.id,
        number: r.number,
        ...(r.kind === 'scenarios' ? { kind: 'scenarios' as const } : {}),
        flow: r.flow_name,
        ...(r.config_name ? { operation: r.config_name } : {}),
        mode: r.mode,
        state: r.state,
        // A remote job has started once its start was taken (events_seq set); the built-in
        // worker's start is its start time.
        ...(r.state === 'running' && (row.built_in ? !r.started_at : r.events_seq === null)
          ? { preparing: true }
          : {}),
        ...(r.step_paused ? { pausedAt: r.step_paused } : {}),
        ...(debug ? { debug } : {}),
        ...(r.contact_lost_at ? { outOfContactSince: r.contact_lost_at } : {}),
        ...(r.claimed_at ? { claimedAt: r.claimed_at } : {}),
        ...(r.started_at ? { startedAt: r.started_at } : {}),
        ...(r.ended_at ? { endedAt: r.ended_at } : {}),
        ...(r.error && r.state !== 'running' ? { error: r.error } : {}),
        ...(contactOf(r.late_report_json).late ? { lateReport: true } : {}),
        ...(r.host_count !== null ? { hosts: r.host_count } : {}),
        ...(r.failed_count !== null ? { failedHosts: r.failed_count } : {}),
      };
    };
    return { running: running.map(of), recent: ended.map(of) };
  }

  /** Its token stops working at once (the one before a rotation too), and its registrations. */
  async revoke(id: string, now = new Date()): Promise<WorkerInfo> {
    const row = await this.found(id);
    WorkerRegistry.notBuiltIn(row);
    const at = now.toISOString();
    await this.db
      .updateTable('worker')
      .set({
        state: 'revoked',
        token_hash: null,
        prev_token_hash: null,
        prev_until: null,
        rotate_due: 0,
        updated_at: at,
      })
      .where('id', '=', id)
      .execute();
    await this.db
      .updateTable('worker_registration')
      .set({ expires_at: at })
      .where('worker_id', '=', id)
      .where('used_at', 'is', null)
      .execute();
    return (await this.get(id, now)) as WorkerInfo;
  }

  /** Asks for a new token: the worker's next heartbeat carries it. */
  async rotate(id: string, now = new Date()): Promise<WorkerInfo> {
    const row = await this.found(id);
    WorkerRegistry.notBuiltIn(row);
    if (row.state === 'revoked' || row.state === 'waiting')
      throw new WorkerError(
        409,
        row.state,
        row.state === 'revoked'
          ? 'This worker is revoked: it has no token'
          : 'This worker has not started: it has no token yet (make a new registration instead)',
      );
    await this.db
      .updateTable('worker')
      .set({ rotate_due: 1, updated_at: now.toISOString() })
      .where('id', '=', id)
      .execute();
    return (await this.get(id, now)) as WorkerInfo;
  }

  /**
   * Removes a worker that holds no job: revoked, drained, or one that never started. Its runs
   * keep its name (they name it, not this row).
   */
  async remove(id: string, now = new Date()): Promise<WorkerInfo> {
    const row = await this.found(id);
    WorkerRegistry.notBuiltIn(row);
    const info = (await this.get(id, now)) as WorkerInfo;
    if (!['revoked', 'drained', 'waiting'].includes(info.state))
      throw new WorkerError(
        409,
        'in_use',
        'Only a revoked or drained worker, or one that never started, can be removed: drain or revoke it first',
      );
    if ((await this.heldRuns(id)).length)
      throw new WorkerError(409, 'in_use', 'This worker still holds jobs');
    await this.db.deleteFrom('worker_command').where('worker_id', '=', id).execute();
    await this.db.deleteFrom('worker_registration').where('worker_id', '=', id).execute();
    await this.db.deleteFrom('worker').where('id', '=', id).execute();
    return info;
  }

  /**
   * A worker spends its registration: it gets its id and its worker token (this once). Undefined
   * when the token is unknown, spent or out of date, or its worker was revoked or removed.
   */
  async spend(
    registration: string,
    about: { version: string; engine: string; os: string; address: string },
    now = new Date(),
  ): Promise<{ id: string; name: string; token: string } | undefined> {
    if (!looksLike(REGISTRATION_PREFIX, registration)) return undefined;
    const at = now.toISOString();
    const token = newToken(WORKER_TOKEN_PREFIX);
    return this.db.transaction().execute(async (trx) => {
      // Spent here, in one statement: two workers with one token cannot both get through.
      const spent = await trx
        .updateTable('worker_registration')
        .set({ used_at: at })
        .where('token_hash', '=', hashOf(registration))
        .where('used_at', 'is', null)
        .where('expires_at', '>', at)
        .executeTakeFirst();
      if (Number(spent.numUpdatedRows) !== 1) return undefined;
      const reg = await trx
        .selectFrom('worker_registration')
        .select('worker_id')
        .where('token_hash', '=', hashOf(registration))
        .executeTakeFirstOrThrow();
      const worker = await trx
        .selectFrom('worker')
        .select(['id', 'name', 'state'])
        .where('id', '=', reg.worker_id)
        .executeTakeFirst();
      if (worker?.state !== 'waiting') return undefined;
      await trx
        .updateTable('worker')
        .set({
          state: 'active',
          token_hash: hashOf(token),
          rotated_at: at,
          registered_at: at,
          last_seen_at: at,
          version: about.version.slice(0, 64),
          engine: about.engine.slice(0, 100),
          os: about.os.slice(0, 100),
          address: about.address.slice(0, 64),
          updated_at: at,
        })
        .where('id', '=', worker.id)
        .execute();
      return { id: worker.id, name: worker.name, token };
    });
  }

  /**
   * The worker a token is: its current token, or the one before a rotation while that still
   * works. Undefined for anything else (revoked, removed, unknown).
   *
   * AFS-531: the token before works for as long as the new one was never used: the answer that
   * carried it may have been lost, and the worker cut off for hours after. The first use of the
   * new one starts the 10 minutes.
   */
  async authenticate(
    token: string,
    now = new Date(),
  ): Promise<{ row: Row; previous: boolean } | undefined> {
    if (!looksLike(WORKER_TOKEN_PREFIX, token)) return undefined;
    const hash = hashOf(token);
    const row = await this.db
      .selectFrom('worker')
      .selectAll()
      .where((eb) => eb.or([eb('token_hash', '=', hash), eb('prev_token_hash', '=', hash)]))
      .executeTakeFirst();
    if (!row || row.built_in || row.state === 'revoked' || row.state === 'waiting')
      return undefined;
    if (row.token_hash === hash) {
      if (row.prev_token_hash && !row.prev_until)
        await this.db
          .updateTable('worker')
          .set({ prev_until: new Date(now.getTime() + OVERLAP_MS).toISOString() })
          .where('id', '=', row.id)
          .where('token_hash', '=', hash)
          .where('prev_until', 'is', null)
          .execute();
      return { row, previous: false };
    }
    if (!row.prev_until || row.prev_until > now.toISOString()) return { row, previous: true };
    return undefined;
  }

  /**
   * A heartbeat: what the worker says is kept, and the answer says whether to drain and carries a
   * new token when one is due. A worker that sent the token before a rotation missed the answer
   * that carried the new one: it gets another (the one it missed stops working).
   */
  async heartbeat(
    auth: { row: Row; previous: boolean },
    report: HeartbeatReport,
    address: string,
    now = new Date(),
  ): Promise<{ answer: HeartbeatAnswer; rotated?: Rotation; copied?: string }> {
    const { row } = auth;
    const at = now.toISOString();
    const kept = parse<Partial<WorkerHealth> & { instances?: Instances }>(row.health_json, {});
    const instance = report.health?.instance;
    const instances = heardFrom(
      kept.instances ?? {},
      instance ? { id: instance, address: address.slice(0, 64) } : undefined,
      now,
    );
    const copied = copiedWords(instances);
    const images = (report.images ?? []).slice(0, MAX_IMAGES).map((i) => ({
      name: i.name.slice(0, 300),
      ...(i.digest ? { digest: i.digest.slice(0, 100) } : {}),
    }));
    const set: Partial<Row> = {
      last_seen_at: at,
      free_slots: Math.max(0, Math.min(MAX_SLOTS, Math.floor(report.free))),
      address: address.slice(0, 64),
      // Back from an outage: the next one is told again.
      offline_told_at: null,
      updated_at: at,
      ...(report.images ? { images_json: JSON.stringify(images) } : {}),
      ...(report.health
        ? {
            health_json: JSON.stringify({
              ...healthOf({ ...report.health, ...(copied ? { notReady: copied } : {}) }),
              instances,
            }),
          }
        : {}),
      ...(report.diskFreeMb !== undefined ? { disk_free_mb: Math.floor(report.diskFreeMb) } : {}),
      ...(report.version ? { version: report.version.slice(0, 64) } : {}),
      ...(report.engine ? { engine: report.engine.slice(0, 100) } : {}),
      ...(report.os ? { os: report.os.slice(0, 100) } : {}),
    };
    let rotated: Rotation | undefined;
    if (auth.previous) rotated = 'again';
    else if (row.rotate_due) rotated = 'asked';
    else if (!row.rotated_at || now.getTime() - Date.parse(row.rotated_at) >= ROTATE_MS)
      rotated = 'schedule';
    let token: string | undefined;
    if (rotated) {
      token = newToken(WORKER_TOKEN_PREFIX);
      set.token_hash = hashOf(token);
      set.rotate_due = 0;
      // No end yet: `authenticate` sets it when the new one is first used.
      set.prev_until = null;
      // AFS-584: the new one was used already, so this may be a late request of a worker that has
      // it: that one goes on working until the one given now is used.
      if (rotated !== 'again' || row.prev_until) set.prev_token_hash = row.token_hash;
      if (rotated !== 'again') set.rotated_at = at;
    }
    await this.db.updateTable('worker').set(set).where('id', '=', row.id).execute();
    const named = report.jobs ?? [];
    const jobs = this.options.jobBeats
      ? await this.options.jobBeats({ id: row.id, name: row.name }, named)
      : named.map((j) => ({ id: j.id, ok: false, cancel: false }));
    const fingerprints = this.options.fingerprints?.() ?? [];
    const timeout = this.options.runTimeoutMinutes?.();
    return {
      answer: {
        drain: row.state === 'draining',
        jobs,
        ...(token ? { token } : {}),
        serverVersion: this.options.version,
        slots: this.slotsOf(row),
        ...(fingerprints.length ? { fingerprints } : {}),
        name: row.name,
        features: FEATURES,
        settings: {
          heartbeatSec: HEARTBEAT_SEC,
          leaseSec: LEASE_MS / 1000,
          ...(timeout ? { runTimeoutMinutes: timeout } : {}),
        },
      },
      ...(rotated ? { rotated } : {}),
      // Said once, as it begins.
      ...(copied && !kept.instances?.copied ? { copied } : {}),
    };
  }

  /**
   * The workers offline for 10 minutes whose outage nobody was told of yet: marked told, so each
   * outage is told once (a heartbeat clears the mark).
   */
  async offlineDue(at?: Date): Promise<WorkerInfo[]> {
    const now = at ?? new Date();
    // Just after a jump of the clock every worker looks long gone, until it is heard again.
    if (!at && this.jumps.jumped(now.getTime(), performance.now(), 2 * ONLINE_MS)) return [];
    const before = new Date(now.getTime() - OFFLINE_ALERT_MS).toISOString();
    const rows = await this.db
      .selectFrom('worker')
      .selectAll()
      .where('built_in', '=', 0)
      .where('state', 'in', ['active', 'draining'])
      .where('last_seen_at', '<', before)
      .where('offline_told_at', 'is', null)
      .execute();
    const told: Row[] = [];
    for (const row of rows) {
      const marked = await this.db
        .updateTable('worker')
        .set({ offline_told_at: now.toISOString() })
        .where('id', '=', row.id)
        .where('offline_told_at', 'is', null)
        .executeTakeFirst();
      // Another server node may have told it first.
      if (Number(marked.numUpdatedRows) === 1) told.push(row);
    }
    return told.length ? this.infosOf(told, false, now) : [];
  }
}

/** The worker token in an Authorization header (`Bearer afsw_…`), if it carries one. */
export function workerTokenOf(header: string | undefined): string | undefined {
  const token = /^Bearer\s+(\S+)$/i.exec(header ?? '')?.[1];
  return token?.startsWith(WORKER_TOKEN_PREFIX) ? token : undefined;
}
