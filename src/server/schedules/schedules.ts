// Schedules (AFS-34): an operation run on a cron, in a time zone, or once at a set time.
// Kept in the database with the time each fires next; the scheduler looks every half minute for
// the ones due, and wakes at the next one's time when that comes sooner (AFS-139: a fire on time,
// not up to half a minute late), takes each by moving its next time on (so two servers never fire
// one twice), and launches it as its owner, whose grants are checked then and there, not when it
// was made.
//   Each project's schedules are fired one after another, and no project waits for another one: a
// git host that does not answer holds up only the schedules of its own projects (AFS-572).
//   A fire is marked on the schedule until it ended (AFS-478): one that a stopping server gives
// back, or a killed one leaves, is due again at its own time and goes the way of a missed one.
//   After downtime (a fire found more than two minutes late): one catch-up run, or none (`missed`).
//   While its last run has not ended: skip this fire, or queue another behind it (`overlap`).
//   The commit: the newest on the configuration's branch when it fires, or a pinned one.
// What every fire did is kept on the schedule (its last result) and in the audit log.

import { randomUUID } from 'node:crypto';
import { Cron } from 'croner';
import type { Kysely } from 'kysely';
import { Access, atLeast } from '../access/grants';
import { scopeRefusal } from '../actions/scope';
import {
  changedSettings,
  changersOf,
  forgetChanges,
  inputSettings,
  noteChanges,
} from '../approvals/shapers';
import { recordAudit } from '../audit/store';
import { getUser } from '../auth/users';
import { laterThan, Moved, onNewest, refuseChanged, type Was } from '../changedSince';
import { isOutage } from '../db/outage';
import type { ScheduleTable, Schema } from '../db/schema';
import type { FlowError } from '../flowErrors';
import { type LaunchConfig, LaunchConfigs } from '../launch/configs';
import { keepPlan, planOf } from '../launch/plan';
import {
  type LaunchRequest,
  type PrepareDeps,
  prepareLaunch,
  withoutSecrets,
} from '../launch/prepare';
import { askedToSkip } from '../launch/standing';
import { storedInputNames } from '../launch/storedInputs';
import type { Logger } from '../log';
import type { NotLaunched } from '../notify/notLaunched';
import { whereAfter } from '../projects/changeWords';
import type { FileChange } from '../projects/files';
import { NotKnown, NotOurs } from '../projects/git';
import { getProject } from '../projects/store';
import { ACTIVE, type RunQueue } from '../runs/queue';
import { JumpWatch } from '../runs/silence';
import { unusedBySchedules } from './unused';

type Db = Kysely<Schema>;

import type {
  FireResult,
  MissedPolicy,
  OverlapPolicy,
  Schedule,
  ScheduleInput,
  ScheduleKind,
} from './types';

/** What a change can set, all of it: `was` is compared by these. */
const SETTINGS = Object.keys({
  name: 1,
  kind: 1,
  cron: 1,
  timezone: 1,
  onceAt: 1,
  enabled: 1,
  mode: 1,
  inputs: 1,
  commit: 1,
  missed: 1,
  overlap: 1,
  owner: 1,
} satisfies Record<keyof ScheduleInput | 'owner', 1>);

export type {
  FireResult,
  MissedPolicy,
  OverlapPolicy,
  Schedule,
  ScheduleInput,
  ScheduleKind,
} from './types';

export class ScheduleError extends Error {
  constructor(
    readonly code: 'invalid' | 'not_found',
    message: string,
    readonly field?: string,
  ) {
    super(message);
    this.name = 'ScheduleError';
  }
}

const invalid = (message: string, field?: string) => new ScheduleError('invalid', message, field);
const iso = (d: Date) => d.toISOString();
// AFS-140: short as the pages show it, or full; the launch finds the full id when it runs.
const COMMIT = /^[0-9a-f]{7,40}$/;
/** A fire found later than this is one the server missed (it was down, or busy). */
export const GRACE_MS = 2 * 60 * 1000;
const UPCOMING = 3;

/** The time zone, checked: an unknown one is refused, not taken as UTC. */
function timeZone(tz: string | undefined): string {
  const zone = tz?.trim() || 'UTC';
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
  } catch {
    throw invalid(
      `There is no time zone "${zone.slice(0, 60)}": use one like Europe/Berlin`,
      'timezone',
    );
  }
  return zone;
}

const pattern = (cron: string, tz: string) => {
  try {
    return new Cron(cron, { timezone: tz, paused: true });
  } catch (e) {
    throw invalid(plainCron((e as Error).message), 'cron');
  }
};

/** AFS-140: the parts of a cron, with the values each takes. */
const CRON_PARTS: Record<string, string> = {
  second: '0 to 59',
  minute: '0 to 59',
  hour: '0 to 23',
  day: '1 to 31',
  month: '1 to 12',
  weekday: '0 to 7, Sunday is 0 or 7',
};

/** AFS-140: why a cron cannot be read, in words (the cron library says it its own way). */
export function plainCron(why: string): string {
  const named = /for (second|minute|hour|dayOfWeek|day|month):/i.exec(why)?.[1]?.toLowerCase();
  const part = named === 'dayofweek' ? 'weekday' : named;
  if (part) return `The ${part} part is out of range: it takes ${CRON_PARTS[part]}.`;
  return 'A cron is five parts: minute hour day month weekday, like 0 3 * * 1-5.';
}

/** The next `count` times a cron fires after `from`. */
export function cronTimes(cron: string, tz: string, from: Date, count = 1): Date[] {
  const job = pattern(cron, tz);
  try {
    return job.nextRuns(count, from);
  } finally {
    job.stop();
  }
}

/** A cron, checked: five fields or a nickname, and at most once a minute. */
function checkedCron(cron: string | undefined, tz: string): string {
  const text = cron?.trim() ?? '';
  if (!text) throw invalid('Give a cron expression, like 0 3 * * 1-5', 'cron');
  if (!text.startsWith('@') && text.split(/\s+/).length !== 5)
    throw invalid('A cron expression has five fields: minute hour day month weekday', 'cron');
  const [a, b] = cronTimes(text, tz, new Date(), 2);
  if (!a) throw invalid('This cron expression never fires', 'cron');
  if (b && b.getTime() - a.getTime() < 60_000)
    throw invalid('A schedule fires at most once a minute', 'cron');
  return text;
}

type Row = ScheduleTable;

function of(row: Row, now = new Date()): Schedule {
  // AFS-572: a one-time schedule is on until its run is being queued: it can still be turned off.
  const starting = row.kind === 'once' && !row.enabled ? startingDue(row) : undefined;
  const enabled = row.enabled === 1 || starting !== undefined;
  const next = starting ?? row.next_at;
  const upcoming =
    enabled && row.kind === 'cron' && row.cron
      ? cronTimes(row.cron, row.timezone, now, UPCOMING).map(iso)
      : enabled && next
        ? [next]
        : [];
  return {
    id: row.id,
    operation: row.config_id,
    name: row.name,
    kind: row.kind as ScheduleKind,
    ...(row.cron ? { cron: row.cron } : {}),
    timezone: row.timezone,
    ...(row.once_at ? { onceAt: row.once_at } : {}),
    enabled,
    ...(!enabled && row.off_why ? { offWhy: row.off_why } : {}),
    ...(row.mode ? { mode: row.mode as 'check' | 'real' } : {}),
    inputs: JSON.parse(row.inputs_json) as Record<string, string>,
    ...(row.commit_id ? { commit: row.commit_id } : {}),
    missed: row.missed as MissedPolicy,
    overlap: row.overlap as OverlapPolicy,
    owner: { id: row.owner_id, login: row.owner_login },
    ...(enabled && next ? { next } : {}),
    upcoming,
    ...(row.last_at && row.last_result
      ? {
          last: {
            at: row.last_at,
            result: row.last_result as FireResult,
            ...(row.last_detail ? { detail: row.last_detail } : {}),
            ...(row.last_errors_json
              ? { errors: JSON.parse(row.last_errors_json) as FlowError[] }
              : {}),
            ...(row.last_run_id ? { run: row.last_run_id } : {}),
          },
        }
      : {}),
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** When a schedule fires next after `after`, by its own rule; null: never again. */
export function nextTime(
  row: Pick<Row, 'kind' | 'cron' | 'timezone' | 'once_at'>,
  after: Date,
): string | null {
  if (row.kind === 'once')
    return row.once_at && Date.parse(row.once_at) > after.getTime() ? row.once_at : null;
  const [next] = cronTimes(row.cron as string, row.timezone, after, 1);
  return next ? iso(next) : null;
}

/**
 * The parts of an input that are the schedule's own rule and launch, checked. `past`: a one-time
 * schedule keeps a time that has passed (it is off, or that time has come and it is not started).
 */
function settled(input: ScheduleInput, before?: Row, past = false) {
  const name = input.name.trim();
  if (!name || name.length > 100)
    throw invalid('A schedule has a name of 1 to 100 characters', 'name');
  if (input.kind !== 'cron' && input.kind !== 'once')
    throw invalid('A schedule is cron or once', 'kind');
  const timezone = timeZone(input.timezone ?? before?.timezone);
  let cron: string | null = null;
  let onceAt: string | null = null;
  if (input.kind === 'cron') cron = checkedCron(input.cron, timezone);
  else {
    const at = Date.parse(input.onceAt ?? '');
    if (Number.isNaN(at)) throw invalid('Say when, as a date and time', 'onceAt');
    if (at <= Date.now() && !(past && iso(new Date(at)) === before?.once_at))
      throw invalid('That time has passed', 'onceAt');
    onceAt = iso(new Date(at));
  }
  const mode = input.mode === undefined ? (before?.mode ?? null) : input.mode;
  if (mode !== null && mode !== 'check' && mode !== 'real')
    throw invalid('The mode is check or real', 'mode');
  const commit =
    input.commit === undefined
      ? (before?.commit_id ?? null)
      : input.commit?.trim().toLowerCase() || null;
  if (commit && !COMMIT.test(commit))
    throw invalid('A commit is its id: 7 to 40 hex digits, like c300821e56a6.', 'commit');
  const missed = input.missed ?? (before?.missed as MissedPolicy | undefined) ?? 'once';
  if (missed !== 'once' && missed !== 'skip')
    throw invalid('After downtime: once or skip', 'missed');
  const overlap = input.overlap ?? (before?.overlap as OverlapPolicy | undefined) ?? 'skip';
  if (overlap !== 'skip' && overlap !== 'queue')
    throw invalid('While a run goes: skip or queue', 'overlap');
  const inputs =
    input.inputs ?? (before ? (JSON.parse(before.inputs_json) as Record<string, string>) : {});
  for (const [k, v] of Object.entries(inputs))
    if (typeof v !== 'string') throw invalid(`The input ${k.slice(0, 40)} must be text`, 'inputs');
  return { name, timezone, cron, onceAt, mode, commit, missed, overlap, inputs };
}

/** AFS-210: what a save did to the configurations and schedules of the flows it moved or deleted. */
export interface GoneFlows {
  /** Configurations that follow a moved flow to its new file (asked for with `repoint`). */
  repointed: { id: string; name: string; from: string; to: string }[];
  /** Schedules turned off, each with why. */
  off: { id: string; name: string; why: string }[];
}

const FLOW_FILE = /.flow.ya?ml$/;

/**
 * AFS-187: a save that took flows away (deleted or moved) turns off, in the same step, the
 * schedules of the configurations that ran them from that branch (not pinned to a commit), so
 * they do not fire and fail. Each one turned off is audited, and keeps why for its page (AFS-210).
 * AFS-210: with `repoint`, a configuration whose flow the change set moved to another flow file
 * runs it from there instead, and its schedules stay on.
 */
export async function turnOffGoneFlows(
  db: Db,
  git: { exists(project: string, commit: string, path: string): Promise<boolean> },
  project: { id: string; gitRef: string },
  saved: { branch: string; commit: string; files: string[] },
  by: { id: string; login: string },
  opts: { changes?: readonly FileChange[]; repoint?: boolean } = {},
): Promise<GoneFlows> {
  const done: GoneFlows = { repointed: [], off: [] };
  if (!saved.files.length) return done;
  const configs = await db
    .selectFrom('launch_config')
    .select(['id', 'name', 'flow_file', 'git_ref'])
    .where('project_id', '=', project.id)
    .where('commit_id', 'is', null)
    .where('flow_file', 'in', saved.files)
    .execute();
  for (const config of configs) {
    if ((config.git_ref ?? project.gitRef) !== saved.branch) continue;
    if (await git.exists(project.id, saved.commit, config.flow_file)) continue;
    const to = opts.changes ? whereAfter(config.flow_file, opts.changes) : null;
    const moved = to !== null && to !== config.flow_file;
    if (
      moved &&
      opts.repoint &&
      FLOW_FILE.test(to) &&
      (await git.exists(project.id, saved.commit, to))
    ) {
      await db
        .updateTable('launch_config')
        .set({ flow_file: to, updated_at: iso(new Date()) })
        .where('id', '=', config.id)
        .execute();
      await noteChanges(db, { kind: 'operation', id: config.id }, ['flow_file'], by);
      done.repointed.push({ id: config.id, name: config.name, from: config.flow_file, to });
      await recordAudit(db, {
        actor: by,
        source: 'server',
        action: 'operation.change',
        object: { type: 'operation', id: config.id, name: config.name },
        result: 'ok',
        detail: { changed: ['flowFile'], why: `Its flow ${config.flow_file} was moved to ${to}` },
      });
      continue;
    }
    const why = moved
      ? `Its flow ${config.flow_file} was moved to ${to}`
      : `Its flow ${config.flow_file} was deleted`;
    const rows = await db
      .selectFrom('schedule')
      .select(['id', 'name'])
      .where('config_id', '=', config.id)
      .where('enabled', '=', 1)
      .execute();
    for (const row of rows) {
      await db
        .updateTable('schedule')
        .set({ enabled: 0, next_at: null, off_why: why, updated_at: iso(new Date()) })
        .where('id', '=', row.id)
        .execute();
      done.off.push({ id: row.id, name: row.name, why });
      await recordAudit(db, {
        actor: by,
        source: 'server',
        action: 'schedule.change',
        object: { type: 'schedule', id: row.id, name: row.name },
        result: 'ok',
        detail: { changed: ['enabled'], why },
      });
    }
  }
  return done;
}

/** What a launch of the schedule asks for. */
const requestOf = (s: {
  mode: string | null;
  inputs: Record<string, string>;
  commit: string | null;
}): LaunchRequest => ({
  ...(s.mode ? { mode: s.mode as 'check' | 'real' } : {}),
  ...(Object.keys(s.inputs).length ? { inputs: s.inputs } : {}),
  ...(s.commit ? { commit: s.commit } : {}),
});

export interface ScheduleDeps extends PrepareDeps {
  queue: RunQueue;
  log: Logger;
  /** Whether this server fires them: not beside another one on its database. */
  mayFire?: () => boolean;
  /**
   * AFS-572: a fire launched nothing, and its schedule did not ask for that: people are told
   * (notify/notLaunched.ts). AFS-45: for scenarios that did not pass, once per commit.
   */
  notLaunched?: (told: NotLaunched) => void;
}

/**
 * AFS-478: a fire from the moment it is taken until its result is kept. `beat` is moved on while
 * the server that took it lives; `id` tells that take from any other.
 */
interface Firing {
  id: string;
  due: string;
  beat: string;
  /** When the schedule was last changed, as it was taken: changed since, its new times hold. */
  rev: string;
  /** Its run is being queued: too late to turn it off. */
  queueing?: true;
  /** Cut off once already, and given another go: a second time it is not tried again. */
  again?: true;
}
const BEAT_MS = 10_000;
/** A fire without a sign of life for this long was cut off. */
const CUT_OFF_MS = 45_000;

const firingOf = (row: Pick<Row, 'firing_json'>): Firing | undefined => {
  try {
    return row.firing_json ? (JSON.parse(row.firing_json) as Firing) : undefined;
  } catch {
    return undefined;
  }
};
/** When the fire under way on a schedule was due; undefined without one. */
export const cutOffDue = (row: Pick<Row, 'firing_json'>): string | undefined => firingOf(row)?.due;
/** When a fire that was taken, and whose run is not being queued yet, was due. */
const startingDue = (row: Pick<Row, 'firing_json'>): string | undefined => {
  const firing = firingOf(row);
  return firing?.queueing ? undefined : firing?.due;
};
/** Whether two versions of a schedule fire at other times. */
const otherTimes = (
  a: Pick<Row, 'kind' | 'cron' | 'timezone' | 'once_at'>,
  b: Pick<Row, 'kind' | 'cron' | 'timezone' | 'once_at'>,
): boolean =>
  a.kind !== b.kind ||
  (a.kind === 'once' ? a.once_at !== b.once_at : a.cron !== b.cron || a.timezone !== b.timezone);
const inWords = (at: string) => `${at.slice(0, 16).replace('T', ' ')} UTC`;

/** What a fire did, for `settle`. */
type SettleWords = [
  result: FireResult,
  detail: string,
  run?: string,
  errors?: FlowError[],
  told?: Pick<NotLaunched, 'commit' | 'off'>,
];

/** The fire was given back, or taken as cut off: it must launch nothing any more. */
class GivenBack extends Error {}

/** A fire under way on this server. */
interface Going {
  /** The schedule as it is fired; `next_at`: when it was due. */
  row: Row;
  firing: Firing;
  /** `firing` as the database has it. */
  mark: string;
  settled: boolean;
  queueing: boolean;
  /** Its marks are written one after another. */
  writing: Promise<unknown>;
}

/** The time as it is now, by the clock a look was given (the real one, but in tests). */
type Clock = () => Date;

/** How many projects start their schedules at once, and for how long one counts as starting. */
const LANES = 8;
const LANE_MS = 5_000;
/** How long a schedule being saved waits for a source that could not be read the last time. */
const SOURCE_MS = 15_000;
/** A clock set back by less than this counts as put right by a moment: no time is fired again. */
const MOMENT_MS = 60 * 60_000;
/** A schedule changed again and again while it is started: given up after so many. */
const CHANGES = 10;

export class Schedules {
  private readonly configs: LaunchConfigs;
  private timer?: NodeJS.Timeout;
  /** AFS-139: the look at the next schedule's time, when it comes before the round's. */
  private waking?: NodeJS.Timeout;
  private everyMs = 30_000;
  private ticking?: Promise<void>;
  private stopping = false;
  /** The first time this server looked at its schedules, and whether the clock jumped since the last. */
  private lookedFrom = Number.POSITIVE_INFINITY;
  private readonly jumps = new JumpWatch();
  private jumped = false;
  /** A clock that never jumps, in ms; tests give their own. */
  clock = () => performance.now();
  /** AFS-478: the fires under way here, by schedule. */
  private readonly firings = new Map<string, Going>();
  /** AFS-572: the projects whose schedules are being fired here, one after another in each. */
  private readonly lanes = new Map<string, Promise<number>>();
  /** Projects that count as starting now, and those that wait for a place. */
  private starting = 0;
  private readonly places: (() => void)[] = [];

  constructor(private readonly deps: ScheduleDeps) {
    this.configs = new LaunchConfigs(deps.db, deps.git);
  }

  private get db(): Db {
    return this.deps.db;
  }

  async list(configId: string): Promise<Schedule[]> {
    const rows = await this.db
      .selectFrom('schedule')
      .selectAll()
      .where('config_id', '=', configId)
      .orderBy('name')
      .execute();
    return this.withUnused(configId, await this.withRuns(rows.map((r) => of(r))));
  }

  private async withUnused(configId: string, list: Schedule[]): Promise<Schedule[]> {
    const config = list.length ? await this.configs.get(configId) : undefined;
    if (!config) return list;
    const stored = await storedInputNames(this.db, config.id);
    const unused = await unusedBySchedules(this.deps, config, list, stored);
    return list.map((s, i) => ({
      ...s,
      ...(unused[i]?.own.length ? { unused: unused[i].own } : {}),
      ...(unused[i]?.operation.length ? { operationUnused: unused[i].operation } : {}),
    }));
  }

  /**
   * AFS-139: the last fire's run as it stands now: the fire's own words ("Run 4 queued") are of
   * that moment, and the run went on since.
   */
  private async withRuns(given: Schedule[]): Promise<Schedule[]> {
    const list = await this.withOwnerNames(given);
    const ids = list.flatMap((s) => (s.last?.run ? [s.last.run] : []));
    if (!ids.length) return list;
    const runs = await this.db
      .selectFrom('run')
      .select(['id', 'number', 'state'])
      .where('id', 'in', ids)
      .execute();
    const byId = new Map(runs.map((r) => [r.id, r]));
    return list.map((s) => {
      const run = s.last?.run ? byId.get(s.last.run) : undefined;
      return run && s.last
        ? { ...s, last: { ...s.last, runNumber: run.number, runState: run.state } }
        : s;
    });
  }

  /** AFS-153: owners by their names, as people are shown everywhere else. */
  private async withOwnerNames(list: Schedule[]): Promise<Schedule[]> {
    const ids = [...new Set(list.map((s) => s.owner.id))];
    if (!ids.length) return list;
    const users = await this.db
      .selectFrom('user_account')
      .select(['id', 'name', 'disabled'])
      .where('id', 'in', ids)
      .execute();
    const owners = new Map(users.map((u) => [u.id, u]));
    return list.map((s) => {
      const owner = owners.get(s.owner.id);
      // AFS-572: nobody it could run as: its next times are not when it runs.
      const gone = !owner ? 'deleted' : owner.disabled ? 'disabled' : undefined;
      return {
        ...s,
        owner: {
          ...s.owner,
          ...(owner?.name ? { name: owner.name } : {}),
          ...(gone ? { gone } : {}),
        },
      };
    });
  }

  private row(id: string): Promise<Row | undefined> {
    return this.db.selectFrom('schedule').selectAll().where('id', '=', id).executeTakeFirst();
  }

  async get(id: string): Promise<Schedule | undefined> {
    const row = await this.row(id);
    return row ? (await this.withRuns([of(row)]))[0] : undefined;
  }

  /**
   * A project whose source failed at the last look is looked at again: the source may be back, and
   * the schedule is not refused for what was. One that stays silent is waited for only so long.
   */
  private async sourceBack(projectId: string): Promise<void> {
    const project = await getProject(this.db, projectId);
    if (!project?.gitUrl || project.sync.state !== 'error') return;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>((done) => {
      timer = setTimeout(done, SOURCE_MS);
    });
    try {
      await Promise.race([this.deps.sync.sync(projectId), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Checks that the launch the schedule asks for could run now (the inputs it lacks, a commit
   * that is not there) and names no secret input: a schedule runs with nobody to type one.
   */
  private async launchable(config: LaunchConfig, s: ReturnType<typeof settled>, strict = true) {
    if (strict) await this.sourceBack(config.project);
    const prepared = await prepareLaunch(this.deps, config, requestOf(s), false);
    const fields = prepared.form?.fields ?? [];
    if (!prepared.ok) {
      const inputs = new Set([...Object.keys(s.inputs), ...fields.map((f) => f.name)]);
      // The schedule's own settings; the rest (the flow, its errors, the branch, the inventory,
      // the credentials) is the configuration's.
      const own = (field?: string) =>
        !field
          ? undefined
          : inputs.has(field)
            ? `inputs.${field}`
            : field === 'mode' || (field === 'commit' && s.commit)
              ? field
              : undefined;
      // AFS-187: a change to a schedule (pausing it above all) is refused only for what the
      // schedule itself says; a flow with errors, or gone, is not a reason to keep it firing.
      // AFS-45: nor are scenarios that have not passed yet: they are looked at when it fires.
      const first = strict
        ? prepared.problems.find((p) => p.field !== 'scenarios')
        : prepared.problems.find((p) => own(p.field) !== undefined);
      if (first) throw invalid(first.message ?? 'The launch is not ready', own(first.field));
    }
    // AFS-437: a schedule outside the publication's scope is refused when it is set, too.
    if (strict && prepared.ok) {
      const outside = await scopeRefusal(this.deps, config, prepared);
      if (outside) throw invalid(outside.body.message, 'inputs');
    }
    const secret = fields.filter((f) => f.secret).map((f) => f.name);
    const named = Object.keys(s.inputs).find((k) => secret.includes(k));
    if (named)
      throw invalid(
        `${named} is a secret input: a schedule keeps none (store it on the operation, or give it through a credential)`,
        `inputs.${named}`,
      );
  }

  async create(
    config: LaunchConfig,
    input: ScheduleInput,
    owner: { id: string; login: string },
  ): Promise<Schedule> {
    const s = settled(input);
    await this.launchable(config, s);
    const now = new Date();
    const enabled = input.enabled ?? true;
    const row: Row = {
      id: randomUUID(),
      config_id: config.id,
      name: s.name,
      kind: input.kind,
      cron: s.cron,
      timezone: s.timezone,
      once_at: s.onceAt,
      enabled: enabled ? 1 : 0,
      mode: s.mode,
      inputs_json: JSON.stringify(s.inputs),
      commit_id: s.commit,
      missed: s.missed,
      overlap: s.overlap,
      owner_id: owner.id,
      owner_login: owner.login,
      next_at: enabled
        ? nextTime({ kind: input.kind, cron: s.cron, timezone: s.timezone, once_at: s.onceAt }, now)
        : null,
      last_at: null,
      last_result: null,
      last_detail: null,
      last_run_id: null,
      last_errors_json: null,
      off_why: null,
      firing_json: null,
      created_by: owner.login,
      created_at: iso(now),
      updated_at: iso(now),
    };
    await this.db.transaction().execute(async (trx) => {
      await trx.insertInto('schedule').values(row).execute();
      // AFS-493: handed to a service account, it is still what this person set.
      await noteChanges(trx, { kind: 'schedule', id: row.id }, ['made'], owner, row.created_at);
    });
    this.wake();
    return of(row, now);
  }

  /** Changes a schedule; a change to its rule, or enabling it, works its next time out again. */
  async update(
    id: string,
    change: Partial<ScheduleInput> & { owner?: { id: string; login: string } },
    /** AFS-493: who changes it: they do not decide the approvals of what it then launches. */
    by: { id: string; login: string },
    /** AFS-575: the settings the change was made on: refused when one is another by now. */
    was?: Was,
  ): Promise<Schedule> {
    return onNewest(() => this.updateNow(id, change, by, was));
  }

  /** The whole row is written, so it must still be the one read: else `Moved`, and once more. */
  private async updateNow(
    id: string,
    change: Partial<ScheduleInput> & { owner?: { id: string; login: string } },
    by: { id: string; login: string },
    seen?: Was,
  ): Promise<Schedule> {
    const before = await this.row(id);
    if (!before) throw new ScheduleError('not_found', 'No such schedule');
    refuseChanged(
      'The schedule',
      seen,
      of(before, new Date()),
      SETTINGS,
      (field, value) =>
        // Handed on by id; the login and name are shown with it.
        field === 'owner' && value && typeof value === 'object'
          ? (value as { id?: unknown }).id
          : value,
      // The other kind's time goes with a change of kind.
      {
        ...change,
        // As it is kept.
        ...(change.onceAt && !Number.isNaN(Date.parse(change.onceAt))
          ? { onceAt: iso(new Date(change.onceAt)) }
          : {}),
        ...(change.kind === 'once' ? { cron: null } : {}),
        ...(change.kind === 'cron' ? { onceAt: null } : {}),
      },
    );
    const config = await this.configs.get(before.config_id);
    if (!config) throw new ScheduleError('not_found', 'The schedule’s operation is gone');
    const kind = change.kind ?? (before.kind as ScheduleKind);
    const now = new Date();
    // AFS-572: a time that has come and whose run is not started: still waiting to be taken,
    // or taken and being prepared. It is never dropped without a word.
    const taken = startingDue(before);
    const waiting =
      before.enabled && before.next_at && before.next_at <= iso(now) ? before.next_at : undefined;
    const on = before.enabled === 1 || (before.kind === 'once' && taken !== undefined);
    const enabled = change.enabled ?? on;
    const s = settled(
      {
        name: change.name ?? before.name,
        kind,
        cron: change.cron ?? before.cron ?? undefined,
        timezone: change.timezone ?? before.timezone,
        onceAt: change.onceAt ?? before.once_at ?? undefined,
        ...(change.mode !== undefined ? { mode: change.mode } : {}),
        ...(change.inputs !== undefined ? { inputs: change.inputs } : {}),
        ...(change.commit !== undefined ? { commit: change.commit } : {}),
        ...(change.missed ? { missed: change.missed } : {}),
        ...(change.overlap ? { overlap: change.overlap } : {}),
      },
      before,
      !enabled || (on && (taken ?? waiting) !== undefined),
    );
    // AFS-187: turned on, it must be able to launch, as a new one must; else only what it says.
    // AFS-572: turned off or handed on, it asks for nothing new, so its flow has no say in it.
    const asks = change.inputs !== undefined || change.commit !== undefined || !!change.mode;
    if ((enabled && !on) || asks) await this.launchable(config, s, enabled && !on);
    const rule = { kind, cron: s.cron, timezone: s.timezone, once_at: s.onceAt };
    const due = taken ?? waiting;
    const dropped = due !== undefined && (!enabled || otherTimes(before, rule)) ? due : undefined;
    const why = dropped
      ? `Not run: due at ${inWords(dropped)}, and ${by.login} ${enabled ? 'gave it another time' : 'turned it off'} before it started`
      : undefined;
    // One that is taken has its next time already; a one-time one has none.
    const inHand = taken !== undefined && !dropped && kind === 'once';
    const set: Partial<Row> = {
      name: s.name,
      kind,
      cron: s.cron,
      timezone: s.timezone,
      once_at: s.onceAt,
      enabled: enabled && !inHand ? 1 : 0,
      // AFS-210: turned on or off by someone, the server's reason is over.
      ...(change.enabled !== undefined || enabled ? { off_why: null } : {}),
      mode: s.mode,
      inputs_json: JSON.stringify(s.inputs),
      commit_id: s.commit,
      missed: s.missed,
      overlap: s.overlap,
      next_at: !enabled || inHand ? null : waiting && !dropped ? waiting : nextTime(rule, now),
      updated_at: laterThan(before.updated_at),
      // What was left of a fire cut off before is over; one under way goes on (AFS-478), with the
      // settings as they are saved here, unless it is turned off or given another time.
      ...(dropped || !(firingOf(before)?.due || waiting) ? { firing_json: null } : {}),
      ...(why
        ? {
            last_at: iso(now),
            last_result: 'skipped',
            last_detail: why,
            last_run_id: null,
            last_errors_json: null,
          }
        : {}),
      ...(change.owner ? { owner_id: change.owner.id, owner_login: change.owner.login } : {}),
    };
    await this.db.transaction().execute(async (trx) => {
      const was = await trx
        .selectFrom('schedule')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      const done = await trx
        .updateTable('schedule')
        .set(set)
        .where('id', '=', id)
        .where('updated_at', '=', before.updated_at)
        // Taken, or its run being queued, at this very moment.
        .where('enabled', '=', before.enabled)
        .where('next_at', before.next_at === null ? 'is' : '=', before.next_at)
        .$if(taken !== undefined, (q) => q.where('firing_json', '=', before.firing_json))
        .executeTakeFirst();
      // A fire taken meanwhile moved its next time (or ended a one-time schedule) and is no save.
      const fired = was && (was.enabled !== before.enabled || was.next_at !== before.next_at);
      if (was && (fired || Number(done.numUpdatedRows) !== 1)) throw new Moved();
      const runs = (r: Partial<Row>) => ({
        when: [r.kind, r.cron, r.timezone, r.once_at],
        enabled: r.enabled,
        mode: r.mode,
        commit: r.commit_id,
        ...inputSettings(r.inputs_json),
      });
      if (was)
        await noteChanges(
          trx,
          { kind: 'schedule', id },
          // Turned off, it launches nothing: only turning it on is behind a run.
          changedSettings(runs(was), runs({ ...was, ...set })).filter(
            (s) => s !== 'enabled' || enabled,
          ),
          by,
        );
    });
    if (why) await this.told({ ...before, name: s.name }, 'skipped', why);
    this.wake();
    return (await this.withRuns([of((await this.row(id)) as Row, now)]))[0] as Schedule;
  }

  /** Someone a schedule may be handed to. */
  owner(id: string) {
    return getUser(this.db, id);
  }

  /** The next times a cron fires, or why it cannot be read. */
  preview(cron: string, tz?: string): string[] {
    const zone = timeZone(tz);
    return cronTimes(checkedCron(cron, zone), zone, new Date(), 5).map(iso);
  }

  /**
   * AFS-150: the next times, or every reason they cannot be worked out, each with its field: a
   * time zone and a cron that are both wrong are both said at once (the cron is read in UTC then).
   */
  check(
    cron: string,
    tz?: string,
  ): { times: string[]; problems: { field?: string; message: string }[] } {
    const problems: { field?: string; message: string }[] = [];
    const said = (e: unknown) => {
      if (!(e instanceof ScheduleError)) throw e;
      problems.push({ ...(e.field ? { field: e.field } : {}), message: e.message });
    };
    let zone = 'UTC';
    try {
      zone = timeZone(tz);
    } catch (e) {
      said(e);
    }
    try {
      const times = cronTimes(checkedCron(cron, zone), zone, new Date(), 5).map(iso);
      return { times: problems.length ? [] : times, problems };
    } catch (e) {
      said(e);
      return { times: [], problems };
    }
  }

  async remove(id: string): Promise<void> {
    const done = await this.db.deleteFrom('schedule').where('id', '=', id).executeTakeFirst();
    if (!done.numDeletedRows) throw new ScheduleError('not_found', 'No such schedule');
    await forgetChanges(this.db, 'schedule', [id]);
  }

  // --- firing

  /** Looks for due schedules now, then every `everyMs`, and at the next one's time. */
  start(everyMs = 30_000): void {
    this.everyMs = everyMs;
    this.look();
    this.timer = setInterval(() => this.look(), everyMs);
    this.timer.unref();
  }

  private look(): void {
    const failed = (e: unknown) => this.deps.log.error({ err: e }, 'Firing schedules failed');
    this.ticking ??= this.begin(() => new Date())
      .then(
        // Not waited for: the next look is on time whatever a project's git does.
        (begun) => {
          for (const lane of begun) void lane.catch(failed).finally(() => this.wake());
        },
        failed,
      )
      .finally(() => {
        this.ticking = undefined;
        this.wake();
      });
  }

  /**
   * AFS-139: looks again at the time the next schedule is due, when that comes before the next
   * look of the half-minute round (a cron at 01:50:00 fires then, not at 01:50:21).
   */
  private wake(): void {
    if (!this.timer) return;
    void this.db
      .selectFrom('schedule')
      .innerJoin('launch_config', 'launch_config.id', 'schedule.config_id')
      .select((eb) => eb.fn.min('schedule.next_at').as('next'))
      .where('schedule.enabled', '=', 1)
      // Those of a project under way are looked at by it, and once more when it is through.
      .$if(this.lanes.size > 0, (q) =>
        q.where('launch_config.project_id', 'not in', [...this.lanes.keys()]),
      )
      .executeTakeFirst()
      .then((row) => {
        if (!this.timer) return;
        clearTimeout(this.waking);
        this.waking = undefined;
        const next = row?.next ? Date.parse(String(row.next)) : Number.NaN;
        if (Number.isNaN(next)) return;
        const wait = next - Date.now();
        if (wait >= this.everyMs) return;
        // One due now that the last look did not take (it failed) is looked at again in a second.
        this.waking = setTimeout(() => this.look(), wait > 0 ? wait + 50 : 1000);
        this.waking.unref();
      })
      .catch(() => undefined);
  }

  /**
   * AFS-478: no schedule is taken from here on. A fire that is still being prepared (its project's
   * remote may take longer to answer than the server is given to stop) is given back at once: it
   * is due at the next start. One whose run is being queued ends first.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    clearInterval(this.timer);
    clearTimeout(this.waking);
    this.timer = undefined;
    this.waking = undefined;
    await Promise.all(
      [...this.firings.values()].map(async (going) => {
        await going.writing.catch(() => undefined);
        if (going.queueing || going.settled) return;
        await this.giveBack(going.row, going.mark).then(
          (back) => {
            if (back)
              this.deps.log.info(
                { schedule: going.row.name, due: going.row.next_at },
                'The server stops: this schedule fires after the next start',
              );
          },
          (e) => this.deps.log.error({ err: e }, 'A schedule could not be given back'),
        );
      }),
    );
    await this.ticking?.catch(() => undefined);
    await Promise.allSettled(this.lanes.values());
  }

  /** Fires every schedule due at `now`, and waits for that; resolves with how many it took. */
  async tick(now = new Date()): Promise<number> {
    const ahead = now.getTime() - Date.now();
    const lanes = await this.begin(() => new Date(Date.now() + ahead));
    const done = await Promise.allSettled(lanes);
    const failed = done.find((d) => d.status === 'rejected');
    if (failed) throw failed.reason;
    return done.reduce((n, d) => n + (d.status === 'fulfilled' ? d.value : 0), 0);
  }

  /** Begins to fire what is due, each project for itself; a project still at it is left alone. */
  private async begin(clock: Clock): Promise<Promise<number>[]> {
    if (this.deps.mayFire?.() === false) return [];
    const now = clock();
    this.lookedFrom = Math.min(this.lookedFrom, now.getTime());
    this.jumped = this.jumps.jumped(now.getTime(), this.clock());
    await this.findCutOff(now);
    await this.clockSetBack(now);
    const due = await this.dueAt(now).select('launch_config.project_id as project').execute();
    const begun: Promise<number>[] = [];
    for (const project of new Set(due.map((d) => d.project))) {
      if (this.stopping) break;
      if (this.lanes.has(project)) continue;
      const lane = this.fireAll(project, clock).finally(() => this.lanes.delete(project));
      this.lanes.set(project, lane);
      begun.push(lane);
    }
    return begun;
  }

  /** The schedules due at `now`, the longest due first. */
  private dueAt(now: Date) {
    return this.db
      .selectFrom('schedule')
      .innerJoin('launch_config', 'launch_config.id', 'schedule.config_id')
      .where('schedule.enabled', '=', 1)
      .where('schedule.next_at', '<=', iso(now))
      .orderBy('schedule.next_at')
      .orderBy('schedule.id');
  }

  /**
   * A place to start a project's schedules: many due at one minute do not all fetch at once. It is
   * given up after a moment, so projects whose git does not answer cannot take them all.
   */
  private async place(): Promise<() => void> {
    if (this.starting >= LANES) await new Promise<void>((r) => this.places.push(r));
    else this.starting++;
    let had = true;
    const leave = () => {
      if (!had) return;
      had = false;
      clearTimeout(timer);
      const next = this.places.shift();
      if (next) next();
      else this.starting--;
    };
    const timer = setTimeout(leave, LANE_MS);
    timer.unref();
    return leave;
  }

  /** Fires the due schedules of one project, one after another, each looked at as its turn comes. */
  private async fireAll(project: string, clock: Clock): Promise<number> {
    const leave = await this.place();
    let taken = 0;
    try {
      while (!this.stopping && this.deps.mayFire?.() !== false) {
        const row = await this.dueAt(clock())
          .where('launch_config.project_id', '=', project)
          .selectAll('schedule')
          .limit(1)
          .executeTakeFirst();
        if (!row) break;
        if (await this.fireOne(row, clock)) taken++;
      }
    } finally {
      leave();
    }
    return taken;
  }

  /** Takes a due schedule and fires it; false: another server took it, or it was changed. */
  private async fireOne(row: Row, clock: Clock): Promise<boolean> {
    // A one-time schedule ends when it fires.
    const next = row.kind === 'once' ? null : nextTime(row, clock());
    const firing: Firing = {
      id: randomUUID(),
      due: row.next_at as string,
      beat: iso(new Date()),
      rev: row.updated_at,
      ...(firingOf(row)?.again ? { again: true } : {}),
    };
    const mark = JSON.stringify(firing);
    // Taken by moving its next time on: whoever moves it fires it.
    const claim = await this.db
      .updateTable('schedule')
      .set({ next_at: next, firing_json: mark, ...(next ? {} : { enabled: 0 }) })
      .where('id', '=', row.id)
      .where('next_at', '=', row.next_at)
      .where('enabled', '=', 1)
      .where('updated_at', '=', row.updated_at)
      .executeTakeFirst();
    if (!Number(claim.numUpdatedRows)) return false;
    const going: Going = {
      row,
      firing,
      mark,
      settled: false,
      queueing: false,
      writing: Promise.resolve(),
    };
    this.firings.set(row.id, going);
    const beat = setInterval(() => void this.keep(going).catch(() => false), BEAT_MS);
    beat.unref();
    try {
      // Stopped while it was taken: stop() did not see it.
      if (this.stopping) await this.giveBack(row, mark);
      else await this.take(going, clock);
    } catch (e) {
      if (!(e instanceof GivenBack)) throw e;
    } finally {
      clearInterval(beat);
      this.firings.delete(row.id);
    }
    return true;
  }

  /**
   * AFS-499: a schedule that fired while the server's clock was ahead was moved on to a next time
   * far away, and would say nothing until then once the clock is right. Its next time is by the
   * clock of now again. Only when at least one whole time would be passed over: a clock set back
   * by a moment must not fire the time it just fired once more. R6T4: so too with one time passed
   * over that this schedule never fired at: it was made, or changed, while the clock was ahead.
   */
  private async clockSetBack(now: Date): Promise<void> {
    const rows = await this.db
      .selectFrom('schedule')
      .selectAll()
      .where('enabled', '=', 1)
      .where('kind', '=', 'cron')
      .where('next_at', '>', iso(now))
      .execute();
    for (const row of rows) {
      const next = nextTime(row, now);
      const second = next ? nextTime(row, new Date(next)) : null;
      if (!next || !second) continue;
      const fired =
        firingOf(row) !== undefined ||
        (row.last_at !== null && Date.parse(row.last_at) >= Date.parse(next) - MOMENT_MS);
      if ((row.next_at as string) <= (fired ? second : next)) continue;
      const moved = await this.db
        .updateTable('schedule')
        .set({ next_at: next })
        .where('id', '=', row.id)
        .where('next_at', '=', row.next_at)
        .executeTakeFirst();
      if (Number(moved.numUpdatedRows))
        this.deps.log.warn(
          { schedule: row.name, was: row.next_at, next },
          "This schedule's next time was too far ahead (the server's clock was ahead when it was set): it is set by the clock of now",
        );
    }
  }

  /**
   * Moves the sign of life of a fire on; false: it is not this server's any more. With `rev`, its
   * run is being queued from here on, unless the schedule was changed since that version of it.
   */
  private keep(going: Going, rev?: string): Promise<boolean> {
    const write = async () => {
      if (going.settled) return false;
      const mark = JSON.stringify({
        ...going.firing,
        beat: iso(new Date()),
        ...(rev || going.queueing ? { queueing: true } : {}),
      });
      const kept = await this.db
        .updateTable('schedule')
        .set({ firing_json: mark })
        .where('id', '=', going.row.id)
        .where('firing_json', '=', going.mark)
        .$if(rev !== undefined, (q) => q.where('updated_at', '=', rev as string))
        .executeTakeFirst();
      if (!Number(kept.numUpdatedRows)) return false;
      going.mark = mark;
      if (rev) going.queueing = true;
      return true;
    };
    const written = going.writing.catch(() => undefined).then(write);
    going.writing = written.catch(() => undefined);
    return written;
  }

  /** Why a time was passed over: this server ran at it, or it did not. */
  private whyMissed(due: string): string {
    if (Date.parse(due) < this.lookedFrom) return 'while the server was down';
    return this.jumped
      ? "as the server's clock went past it (it was set ahead, or the machine slept)"
      : 'as the server could not start it in time (its database or the source of the project did not answer, or it was busy)';
  }

  /** Why a fire is started too late for a schedule that skips those; undefined: it is not. */
  private tooLate(row: Row, now: Date): string | undefined {
    const due = row.next_at as string;
    return row.missed === 'skip' && now.getTime() - Date.parse(due) > GRACE_MS
      ? `Missed at ${due} ${this.whyMissed(due)}`
      : undefined;
  }

  private async take(going: Going, clock: Clock): Promise<void> {
    const late = this.tooLate(going.row, clock());
    if (late) return this.settle(going.row, clock(), 'skipped', late);
    await this.fire(going, clock).catch((e) => {
      if (e instanceof GivenBack) throw e;
      // The run may be queued although the database gave no answer: a later look finds out
      // (`findCutOff`), and only then is it fired again or said how it went.
      // R6T8: so it does when the server could not ask it whose the work is, or it is another's.
      if (isOutage(e) || e instanceof NotKnown || e instanceof NotOurs) throw e;
      return this.settle(going.row, clock(), 'failed', (e as Error).message || 'The launch failed');
    });
  }

  /**
   * AFS-478: puts a fire that launched nothing back as it was before it was taken. False when it
   * is not under way any more, or the schedule was changed since (its new times hold).
   */
  private async giveBack(row: Row, mark: string, again = false): Promise<boolean> {
    const back = await this.db
      .updateTable('schedule')
      .set({
        next_at: row.next_at,
        enabled: 1,
        firing_json: again ? JSON.stringify({ again: true }) : row.firing_json,
      })
      .where('id', '=', row.id)
      .where('firing_json', '=', mark)
      .where('updated_at', '=', row.updated_at)
      .executeTakeFirst();
    return Number(back.numUpdatedRows) > 0;
  }

  /**
   * AFS-478: fires whose server ended before they did (killed, or out of time as it stopped). One
   * that had queued its run says so. One that had not is due again at its own time, so the look
   * that follows treats it as every missed one: a catch-up run, or none, as the schedule asks. Cut
   * off twice, or on a schedule changed since, it is not run: it is kept as missed.
   */
  private async findCutOff(now: Date): Promise<void> {
    const rows = await this.db
      .selectFrom('schedule')
      .selectAll()
      .where('firing_json', 'is not', null)
      .execute();
    for (const row of rows) {
      const firing = firingOf(row);
      // Given back already: it waits for its look.
      if (!firing?.due) continue;
      // This server has it: slow, not cut off.
      if (this.firings.has(row.id)) continue;
      // Either way: a clock set back must not hide it. A server that still has it finds out (`keep`).
      if (Math.abs(now.getTime() - Date.parse(firing.beat)) < CUT_OFF_MS) continue;
      const run = await this.db
        .selectFrom('run')
        .select(['id', 'number'])
        .where('schedule_id', '=', row.id)
        // A run it queued was made after the take, and the time it was due before it.
        .where('created_at', '>=', firing.due)
        .orderBy('number', 'desc')
        .executeTakeFirst();
      const mark = row.firing_json as string;
      if (run) {
        await this.settle(row, now, 'ok', `Run ${run.number} queued`, run.id);
        continue;
      }
      const due = inWords(firing.due);
      if (firing.again)
        await this.settle(
          row,
          now,
          'failed',
          `Missed: due at ${due}, and the server or its database stopped twice while it was starting the run. Nothing ran: run the operation yourself if it is still wanted`,
        );
      else if (
        row.updated_at !== firing.rev ||
        !(await this.giveBack({ ...row, next_at: firing.due }, mark, true))
      )
        await this.settle(
          row,
          now,
          'skipped',
          `Missed: due at ${due}, the server or its database stopped while it was starting the run, and the schedule was changed since. Nothing ran`,
        );
      else
        this.deps.log.warn(
          { schedule: row.name, due: firing.due },
          'The server or its database stopped while this schedule was starting its run: it is due again',
        );
    }
  }

  /** Launches a fire; the schedule changed meanwhile, it is prepared again as it is now. */
  private async fire(going: Going, clock: Clock): Promise<void> {
    for (let tries = 0; tries < CHANGES; tries++) {
      if (await this.launched(going, clock)) return;
      const now = await this.row(going.row.id);
      const firing = now && firingOf(now);
      if (!now || firing?.id !== going.firing.id) throw new GivenBack();
      // Still this fire, so not turned off nor given another time.
      going.mark = now.firing_json as string;
      going.firing.rev = now.updated_at;
      going.row = { ...now, next_at: going.row.next_at, firing_json: going.row.firing_json };
    }
    throw new Error('The schedule was changed again and again while it was starting');
  }

  /** False: nothing was launched, as the schedule is not what it was when this began. */
  private async launched(going: Going, clock: Clock): Promise<boolean> {
    const { row } = going;
    const ended = async (...said: SettleWords) => {
      await this.settle(row, clock(), ...said);
      return true;
    };
    const config = await this.configs.get(row.config_id);
    if (!config) return ended('failed', 'The operation is gone');
    const project = await getProject(this.db, config.project);
    if (!project) return ended('failed', 'The project is gone');
    // Its owner's grants as they are now.
    const owner = await getUser(this.db, row.owner_id);
    if (!owner) return ended('refused', `Its owner ${row.owner_login} no longer exists`);
    if (owner.disabled) return ended('refused', `Its owner ${owner.login} is disabled`);
    const access = await Access.of(this.db, owner);
    const level = access.onFlow(project.workspace, project.id, config.flowFile);
    const need = row.commit_id && row.commit_id !== config.commit ? 'rw' : 'operator';
    if (!atLeast(level, need))
      return ended(
        'refused',
        `Its owner ${owner.login} may no longer launch ${config.flowFile} (needs ${need})`,
      );
    if (row.overlap === 'skip') {
      const going = await this.db
        .selectFrom('run')
        .select('number')
        .where('schedule_id', '=', row.id)
        .where('state', 'in', [...ACTIVE])
        .executeTakeFirst();
      if (going) return ended('skipped', `Run ${going.number} has not ended`);
    }
    const prepared = await prepareLaunch(this.deps, config, {
      ...requestOf({
        mode: row.mode,
        inputs: JSON.parse(row.inputs_json) as Record<string, string>,
        commit: row.commit_id,
      }),
      automatic: true,
    });
    if (!prepared.ok) {
      const why = prepared.problems[0]?.message ?? 'The launch is not ready';
      // AFS-45: "Real runs need passing scenarios": refused, and its owner told why.
      if (prepared.status === 409) {
        const commit = prepared.form?.commit;
        return ended('refused', why, undefined, undefined, {
          ...(commit ? { commit } : {}),
        });
      }
      // AFS-150: its flow is gone (deleted on the branch): the schedule is turned off instead of
      // failing at every fire, and says why.
      if (why.startsWith(`There is no flow ${config.flowFile} `)) {
        await this.db
          .updateTable('schedule')
          .set({ enabled: 0, next_at: null, off_why: why })
          .where('id', '=', row.id)
          .execute();
        return ended(
          'failed',
          `${why}: the schedule is turned off. Turn it on again once the flow is back.`,
          undefined,
          undefined,
          { off: true },
        );
      }
      // AFS-170: the flow's errors are kept, for the page to link each to its step.
      return ended('failed', why, undefined, prepared.problems[0]?.errors);
    }
    // AFS-437: each fire is held to the scope on the inventory it runs with then.
    const outside = await scopeRefusal(this.deps, config, prepared);
    if (outside) return ended('refused', outside.body.message);
    // AFS-478: given back meanwhile (the server stops), or taken for cut off after a long stall:
    // the run is queued by whoever fires it next, not by this one too. AFS-572: nor is it queued
    // when the schedule was turned off, deleted or changed while its project's git was slow.
    const late = this.tooLate(row, clock());
    if (late) return ended('skipped', late);
    if (!(await this.keep(going, row.updated_at))) return false;
    const shown = withoutSecrets(prepared.launch, prepared.form.fields).inputs;
    // AFS-493: it launches as its owner; who else set what it runs is kept with the run.
    const changedBy = await changersOf(
      this.db,
      { schedule: row.id, operation: config.id, since: row.created_at },
      owner.id,
    );
    const run = await this.deps.queue.enqueue(
      {
        ...prepared.launch,
        schedule: row.id,
        ...(changedBy.length ? { through: { changedBy } } : {}),
      },
      shown,
      { id: owner.id, login: owner.login },
      config.name,
      // When it is really made, not when it was due.
      clock(),
    );
    // AFS-436: a scheduled run keeps the plan it ran with, as a launched one does.
    await keepPlan(this.db, run.id, planOf(prepared.launch, prepared.form));
    this.deps.log.info(
      {
        schedule: row.name,
        run: run.id,
        number: run.number,
        flow: run.flow.file,
        owner: owner.login,
      },
      'Schedule fired: run queued',
    );
    return ended('ok', `Run ${run.number} queued`, run.id);
  }

  private async settle(
    row: Row,
    now: Date,
    result: FireResult,
    detail: string,
    run?: string,
    errors?: FlowError[],
    told: Pick<NotLaunched, 'commit' | 'off'> = {},
  ) {
    const going = this.firings.get(row.id);
    if (going) {
      if (going.settled) return;
      // Its marks stop moving; one given back while it was refused is not settled either.
      going.settled = true;
      const mine = await this.db
        .selectFrom('schedule')
        .select('firing_json')
        .where('id', '=', row.id)
        .executeTakeFirst();
      if (!run && firingOf(mine ?? { firing_json: null })?.id !== going.firing.id)
        throw new GivenBack();
    }
    await this.db
      .updateTable('schedule')
      .set({
        last_at: iso(now),
        last_result: result,
        last_detail: detail,
        last_run_id: run ?? null,
        last_errors_json: errors?.length ? JSON.stringify(errors) : null,
        firing_json: null,
      })
      .where('id', '=', row.id)
      .execute();
    await this.told(row, result, detail, run);
    if (result !== 'ok' && !askedToSkip(result, detail))
      this.deps.notLaunched?.({ schedule: row.id, why: detail, ...told });
  }

  /** What a fire did, in the log and the audit log. */
  private async told(row: Row, result: FireResult, detail: string, run?: string): Promise<void> {
    if (result !== 'ok')
      this.deps.log.warn({ schedule: row.name, result, detail }, 'Schedule did not launch');
    await recordAudit(this.db, {
      actor: { id: row.owner_id, login: row.owner_login },
      source: 'server',
      action: 'schedule.fire',
      object: { type: 'schedule', id: row.id, name: row.name },
      result: result === 'ok' ? 'ok' : result === 'failed' ? 'failed' : 'refused',
      detail: { outcome: result, why: detail, ...(run ? { run } : {}) },
    });
  }
}
