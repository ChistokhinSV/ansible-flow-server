// AFS-330 (ADR-0041 §2): where a run goes. An operation names an ordered list of
// targets: a main one, then up to four fallbacks, each a named worker or a set of tags (every
// worker with all of them). A fallback is used when the target before it has met one of its
// conditions (offline, busy, draining, update-needed) for its wait without a break. After the last
// comes the server's last resort, unless the configuration turned it off. A run moves forward one
// target at a time and never back, and every target it reached stays open to it.
//
// Pure functions over what the queue reads from the database (runs/queue.ts), so the rules are
// tested without a clock or a database.
import { LAST_RESORT_CONDITIONS, type LastResortCondition } from '../config';

export const CONDITIONS = LAST_RESORT_CONDITIONS;
export type Condition = LastResortCondition;
export const MAX_FALLBACKS = 4;
/** A new fallback's condition and wait (ADR-0041 §2, decided). */
export const DEFAULT_WHEN: readonly Condition[] = ['offline'];
export const DEFAULT_WAIT_MINUTES = 5;
export const MAX_WAIT_MINUTES = 1440;
/** The built-in worker's id and name. */
export const BUILT_IN = 'server';
/** As the worker registry says it: online with a heartbeat in the last 45 seconds. */
export const ONLINE_MS = 45_000;
/**
 * Whether a worker last heard at `seen` is in contact. A time well ahead of now is one of a clock
 * that was set back since: a worker that lives says another within seconds.
 */
export const seenNow = (seen: number, now: Date): boolean =>
  Math.abs(now.getTime() - seen) <= ONLINE_MS;
/** A tag, as the worker registry takes them. */
export const TAG = /^[a-z0-9][a-z0-9._:-]{0,39}$/;
export const MAX_TAGS = 16;

/** A target as an operation keeps it: a worker (its id) or tags; a fallback's rule. */
export interface TargetSpec {
  worker?: string;
  tags?: string[];
  when?: Condition[];
  waitMinutes?: number;
}

/**
 * A target as a run keeps it: the worker's name as it was at launch (a renamed worker is still
 * found by its id), and whether it is the server's last resort. A last resort that names a worker
 * nobody registered has a name and no id: it is never online.
 */
export interface RunTarget extends TargetSpec {
  name?: string;
  lastResort?: true;
}

/**
 * AFS-338: a configuration's targets now, each with its workers that may run the workspace: how
 * many there are, how many take jobs now (online, not draining, of the server's version), and
 * their slots and free slots; `off`: the built-in worker, turned off.
 */
export interface WhereNow {
  targets: RunTarget[];
  states: { workers: number; online: number; slots: number; free: number; off?: boolean }[];
  /** The remote worker a launch's inventory would be read on now; absent: this server. */
  reader?: string;
  /**
   * AFS-358 (R1E3-3): a launch now would be refused, and why (no target, the last resort
   * included, has a worker that may run the workspace): the form says so, not "waits".
   */
  refused?: string;
  /**
   * AFS-362 (R1E3-11): the server's last resort, also when it is a target already (then the
   * targets carry no entry of it): the configuration's words name it, for anyone who reads them.
   */
  lastResort?: RunTarget;
}

/** One move along the targets: from and to (indexes), the condition that held, for how long. */
export interface Move {
  from: number;
  to: number;
  condition: Condition;
  minutes: number;
  at: string;
}

/** A worker as the queue sees it at one moment. */
export interface WorkerSnap {
  id: string;
  name: string;
  builtIn: boolean;
  /** AFS-338: the built-in worker, turned off (AFS_BUILTIN_WORKER=off): offline to the queue. */
  off?: boolean;
  tags: string[];
  /** null: every workspace. */
  workspaces: string[] | null;
  slots: number;
  /** Runs it holds now. */
  used: number;
  /** Registered and not revoked (it may be waiting to start, or offline). */
  registered: boolean;
  online: boolean;
  draining: boolean;
  updateNeeded: boolean;
  /** AFS-571: it has been heard from: one only added on the Workers page is not in use. */
  heard?: boolean;
  /** AFS-464: online, and takes no run now: why, as words after its name. */
  waits?: string;
  /** AFS-473: heard from, but it can run nothing now: why. `online` is false then. */
  notReady?: string;
}

/** What about a job decides who may take it. */
export interface JobFacts {
  workspace: string;
  /**
   * The environment whose image the job names, when that image is built on the server only (not
   * pushed to a registry): only the built-in worker can run it.
   */
  localImage?: string;
}

/** The server's settings the targets are resolved with (AFS_DEFAULT_WORKER_TAGS, AFS_LAST_RESORT…). */
export interface TargetSettings {
  defaultTags: string[];
  /** `worker:<name>`, `tags:<a,b>` or `none`. */
  lastResort: string;
  lastResortWhen: readonly Condition[];
  lastResortWaitMinutes: number;
}

export const DEFAULT_SETTINGS: TargetSettings = {
  defaultTags: [BUILT_IN],
  lastResort: `worker:${BUILT_IN}`,
  lastResortWhen: DEFAULT_WHEN,
  lastResortWaitMinutes: DEFAULT_WAIT_MINUTES,
};

const sameTags = (a: string[], b: string[]) =>
  a.length === b.length && [...a].sort().join(',') === [...b].sort().join(',');

/** The two say the same place: the same worker, or the same set of tags. */
export function sameTarget(a: RunTarget, b: RunTarget): boolean {
  if (a.worker || b.worker) return a.worker === b.worker;
  if (a.tags?.length && b.tags?.length) return sameTags(a.tags, b.tags);
  return !!a.name && a.name === b.name;
}

export function inTarget(w: WorkerSnap, t: RunTarget): boolean {
  if (t.worker) return w.id === t.worker;
  return !!t.tags?.length && t.tags.every((tag) => w.tags.includes(tag));
}

export const mayRunWorkspace = (w: WorkerSnap, workspace: string) =>
  w.workspaces === null || w.workspaces.includes(workspace);

/** The built-in worker uses the server's own images; a remote one only pulls from a registry. */
const imageOk = (w: WorkerSnap, job: JobFacts) => w.builtIn || !job.localImage;

/** The registered workers of a target that may run the job's workspace. */
const membersOf = (t: RunTarget, workers: WorkerSnap[], job: JobFacts) =>
  workers.filter((w) => w.registered && inTarget(w, t) && mayRunWorkspace(w, job.workspace));

/**
 * The conditions that hold of a target for a job now, about its workers that may run the job. A
 * worker that cannot run the job's image counts as not online for it.
 */
export function conditionsOf(t: RunTarget, workers: WorkerSnap[], job: JobFacts): Condition[] {
  const online = membersOf(t, workers, job).filter((w) => w.online && imageOk(w, job));
  if (!online.length) return ['offline'];
  const holds: Condition[] = [];
  if (online.every((w) => w.draining)) holds.push('draining');
  if (online.every((w) => w.updateNeeded)) holds.push('update-needed');
  const usable = online.filter((w) => !w.draining && !w.updateNeeded);
  if (usable.length && usable.every((w) => w.used >= w.slots)) holds.push('busy');
  return holds;
}

/** May this worker take the job now: it is in a target the run reached, and can run it. */
export const mayTake = (
  w: WorkerSnap,
  targets: RunTarget[],
  reached: number,
  job: JobFacts,
): boolean => w.used < w.slots && takesJobsOf(w, targets, reached, job);

/** The same with its slots left out: it would take the job once it has a free one. */
export function takesJobsOf(
  w: WorkerSnap,
  targets: RunTarget[],
  reached: number,
  job: JobFacts,
): boolean {
  return (
    w.registered &&
    w.online &&
    !w.draining &&
    !w.updateNeeded &&
    imageOk(w, job) &&
    mayRunWorkspace(w, job.workspace) &&
    targets.slice(0, reached + 1).some((t) => inTarget(w, t))
  );
}

/** A target in words: the worker's name, or its tags in backticks. */
export function labelOf(t: RunTarget): string {
  if (t.worker || !t.tags?.length) return t.name ?? 'a removed worker';
  return t.tags.map((tag) => `\`${tag}\``).join(' + ');
}

const WAS: Record<Condition, string> = {
  offline: 'offline',
  busy: 'busy',
  draining: 'draining',
  'update-needed': 'out of date',
};

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** A time limit in words: `1 minute`, `90 minutes`. */
export const minutesOf = (ms: number): string => plural(Math.round(ms / 60_000), 'minute');

/** The last resort setting read: a worker by its name, tags, or none. */
export function parseLastResort(text: string): { worker: string } | { tags: string[] } | undefined {
  const worker = /^worker:(.+)$/.exec(text.trim());
  if (worker?.[1]) return { worker: worker[1].trim().toLowerCase() };
  const tags = /^tags:(.+)$/.exec(text.trim());
  if (tags?.[1])
    return {
      tags: [
        ...new Set(
          tags[1]
            .split(',')
            .map((t) => t.trim().toLowerCase())
            .filter(Boolean),
        ),
      ],
    };
  return undefined;
}

/**
 * The targets a run is launched with: the configuration's (or the default tags), each fallback
 * with its condition and wait, then the last resort unless it is turned off or is one of them.
 */
export function resolveTargets(
  specs: TargetSpec[] | null,
  noLastResort: boolean,
  settings: TargetSettings,
  workers: { id: string; name: string }[],
): RunTarget[] {
  const nameOf = (id: string) => workers.find((w) => w.id === id)?.name;
  const given: TargetSpec[] = specs?.length ? specs : [{ tags: settings.defaultTags }];
  const targets: RunTarget[] = given.map((spec, i) => {
    const place: RunTarget = spec.worker
      ? { worker: spec.worker, name: nameOf(spec.worker) ?? spec.worker }
      : { tags: [...(spec.tags ?? [])] };
    return i === 0
      ? place
      : {
          ...place,
          when: [...(spec.when?.length ? spec.when : DEFAULT_WHEN)],
          waitMinutes: spec.waitMinutes ?? DEFAULT_WAIT_MINUTES,
        };
  });
  const resort = noLastResort ? undefined : lastResortOf(settings, workers);
  if (resort && !targets.some((t) => sameTarget(t, resort))) targets.push(resort);
  return targets;
}

/** The server's last resort as a target, with its condition and wait; undefined: none. */
export function lastResortOf(
  settings: TargetSettings,
  workers: { id: string; name: string }[],
): RunTarget | undefined {
  const resort = parseLastResort(settings.lastResort);
  if (!resort) return undefined;
  const found = 'worker' in resort ? workers.find((w) => w.name === resort.worker) : undefined;
  const place: RunTarget =
    'worker' in resort
      ? found
        ? { worker: found.id, name: found.name }
        : { name: resort.worker }
      : { tags: resort.tags };
  return {
    ...place,
    when: [...(settings.lastResortWhen.length ? settings.lastResortWhen : DEFAULT_WHEN)],
    waitMinutes: settings.lastResortWaitMinutes,
    lastResort: true,
  };
}

/**
 * Whether the run moves on now: the next target's condition holds of the reached one, and has
 * for its wait. `heldSince` is when it began to hold (kept by the queue); a break clears it.
 */
export function nextStep(
  targets: RunTarget[],
  reached: number,
  heldSince: string | null,
  workers: WorkerSnap[],
  job: JobFacts,
  now: Date,
): { heldSince: string | null; move?: { to: number; condition: Condition; minutes: number } } {
  const at = targets[reached];
  const next = targets[reached + 1];
  if (!at || !next) return { heldSince: null };
  const when = next.when?.length ? next.when : DEFAULT_WHEN;
  const holds = conditionsOf(at, workers, job).filter((c) => when.includes(c));
  const condition = holds[0];
  if (!condition) return { heldSince: null };
  const since = heldSince ?? now.toISOString();
  const minutes = (now.getTime() - Date.parse(since)) / 60_000;
  if (minutes >= (next.waitMinutes ?? DEFAULT_WAIT_MINUTES))
    return {
      heldSince: null,
      move: { to: reached + 1, condition, minutes: Math.round(minutes) },
    };
  return { heldSince: since };
}

/** What holds of a target, in words, for why a run waits. */
function stateWords(t: RunTarget, workers: WorkerSnap[], job: JobFacts): string {
  const members = membersOf(t, workers, job);
  const online = members.filter((w) => w.online);
  const label = labelOf(t);
  const pool = !t.worker;
  if (job.localImage && online.length && online.every((w) => !imageOk(w, job)))
    return `${job.localImage} is built on the server only: push it to a registry`;
  const holds = conditionsOf(t, workers, job);
  if (holds.includes('offline')) {
    if (!pool && !members.length) return `${label} is not registered or may not run this workspace`;
    // Only the built-in worker can be off: a pool of it alone is that worker.
    if (members.length && members.every((w) => w.off))
      return pool
        ? `the only worker tagged ${label}, server, is turned off (AFS_BUILTIN_WORKER=off)`
        : `${label} is turned off (AFS_BUILTIN_WORKER=off)`;
    // AFS-473: heard from, but without its engine or its disk: what to look at is said.
    const cannot = members.filter((w) => w.notReady);
    if (cannot.length) {
      const why = cannot.map((w) => `${w.name} can run nothing now (${w.notReady})`).join(', ');
      return pool ? `no worker tagged ${label} can take it: ${why}` : why;
    }
    return pool ? `no worker tagged ${label} is online` : `${label} is offline`;
  }
  if (holds.includes('draining'))
    return pool ? `every worker tagged ${label} is draining` : `${label} is draining`;
  if (holds.includes('update-needed'))
    return pool ? `every worker tagged ${label} needs an update` : `${label} needs an update`;
  if (holds.includes('busy')) {
    const usable = online.filter((w) => !w.draining && !w.updateNeeded && imageOk(w, job));
    const used = usable.reduce((n, w) => n + w.used, 0);
    const slots = usable.reduce((n, w) => n + w.slots, 0);
    return pool
      ? `waiting for a slot: the workers tagged ${label} run ${used} of ${slots}`
      : `waiting for a slot: ${label} runs ${used} of ${slots}`;
  }
  return `waiting for ${pool ? `a worker tagged ${label}` : label}`;
}

export interface WaitContext {
  targets: RunTarget[];
  reached: number;
  heldSince: string | null;
  moves: Move[];
  workers: WorkerSnap[];
  job: JobFacts;
  now: Date;
  /**
   * Set when the run's project runs as many runs as it may: it waits where it is. `checks`: it is
   * a scenario check, and the project checks one at a time.
   */
  projectFull?: { name: string; limit: number; checks?: true };
}

/** Why a queued run waits, in one line (the queue view and the run's page say it). */
export function waitReason(c: WaitContext): string {
  const takers = c.workers.filter((w) => mayTake(w, c.targets, c.reached, c.job));
  const taking = takers.filter((w) => !w.waits);
  const waiting = taking.length ? '' : takers.map((w) => `${w.name} ${w.waits}`).join('; ');
  if (c.projectFull) {
    const n = c.projectFull.limit;
    const full = c.projectFull.checks
      ? `the project ${c.projectFull.name} checks one flow's scenarios at a time`
      : `the project ${c.projectFull.name} runs ${n} of ${n} at once (AFS_MAX_RUNS_PER_PROJECT)`;
    // AFS-571: with no worker for it either, its queue wait counts, so that is said too.
    const target = c.targets[c.reached];
    if (target && !c.workers.some((w) => takesJobsOf(w, c.targets, c.reached, c.job)))
      return `${full}; ${stateWords(target, c.workers, c.job)}`;
    // AFS-464: a free place in the project alone would not start it.
    return waiting ? `${full}; ${waiting}` : full;
  }
  const parts: string[] = [];
  const last = c.moves.at(-1);
  const lastFrom = last ? c.targets[last.from] : undefined;
  const lastTo = last ? c.targets[last.to] : undefined;
  if (last && lastFrom && lastTo && c.reached > 0)
    parts.push(
      `moved to ${labelOf(lastTo)} after ${plural(last.minutes, 'minute')}: ${labelOf(lastFrom)} was ${WAS[last.condition]}`,
    );
  const at = c.targets[c.reached];
  if (taking.length)
    parts.push(`next in line for ${taking.map((w) => w.name).join(', ')}: older runs go first`);
  else if (waiting) parts.push(waiting);
  else if (at) parts.push(stateWords(at, c.workers, c.job));
  const next = c.targets[c.reached + 1];
  if (at && next) {
    const when = next.when?.length ? next.when : DEFAULT_WHEN;
    const wait = next.waitMinutes ?? DEFAULT_WAIT_MINUTES;
    const holds = conditionsOf(at, c.workers, c.job).filter((x) => when.includes(x));
    const held = holds[0];
    if (c.heldSince && held) {
      const left = Math.max(
        0,
        Math.ceil(wait - (c.now.getTime() - Date.parse(c.heldSince)) / 60_000),
      );
      parts.push(`moves to ${labelOf(next)} in ${plural(left, 'minute')} if it stays ${WAS[held]}`);
    } else if (!takers.length)
      parts.push(
        `moves to ${labelOf(next)} if ${labelOf(at)} is ${when.map((x) => WAS[x]).join(' or ')} for ${plural(wait, 'minute')}`,
      );
  } else if (!takers.length) {
    const resort = c.targets.some((t) => t.lastResort);
    parts.push(
      c.targets.length === 1
        ? `no fallback${resort ? '' : ', no last resort'}`
        : `no target after it${resort ? '' : ', no last resort'}`,
    );
  }
  return parts.join('; ');
}

/** Why a run failed when no target took it within the queue wait. */
export function queueWaitFailure(
  minutes: number,
  targets: RunTarget[],
  reached: number,
  workers: WorkerSnap[],
  job: JobFacts,
  /** AFS-571: its first part ran, before an approval. */
  begun = false,
): string {
  const each = targets.map((t, i) => {
    if (i > reached) return `${labelOf(t)} (not reached)`;
    const holds = conditionsOf(t, workers, job);
    return `${labelOf(t)} (${holds[0] ? WAS[holds[0]] : 'online'})`;
  });
  const all = `No target took it in ${plural(minutes, 'minute')}: ${each.join(', ')}`;
  return begun ? `${all}. Its steps before the approval had run, none after it did` : all;
}

/**
 * Why no target of a launch can ever run it: none has a registered worker that may run the
 * workspace (the launch is refused, 422). Undefined when one has.
 */
export function noWorkerProblem(
  targets: RunTarget[],
  workers: WorkerSnap[],
  job: JobFacts,
  noLastResort: boolean,
): string | undefined {
  if (targets.some((t) => membersOf(t, workers, job).length)) return undefined;
  const why = targets.map((t) => {
    if (t.worker || !t.tags?.length) {
      const known = workers.some((w) => w.registered && inTarget(w, t));
      return known ? `${labelOf(t)} may not run this workspace` : `${labelOf(t)} is not registered`;
    }
    return `no worker that may run this workspace has the tags ${labelOf(t)}`;
  });
  const resort = targets.some((t) => t.lastResort);
  return `No worker can run this: ${why.join(', ')}${resort ? '' : noLastResort ? ', and the operation has no last resort' : ', and there is no last resort'}`;
}

/**
 * AFS-337 (ADR-0041 §6): a run's targets in one line, for the audit of its launch: each in order
 * with the condition and wait that move a run to it, the last resort said as such.
 */
export function targetsWords(targets: RunTarget[]): string {
  return targets
    .map((t, i) => {
      const name = `${labelOf(t)}${t.lastResort ? ' (last resort)' : ''}`;
      if (i === 0) return name;
      const when = (t.when?.length ? t.when : DEFAULT_WHEN).map((c) => WAS[c]).join(' or ');
      return `${name} if ${when} for ${plural(t.waitMinutes ?? DEFAULT_WAIT_MINUTES, 'minute')}`;
    })
    .join('; ');
}

/**
 * AFS-333 (ADR-0041 §3): where a launch's inventory is read: on a worker of the first target, in
 * order, that has one online that may run the job (slots do not count: a probe is short), the
 * built-in worker first among them. Undefined: none of its targets has a worker online.
 */
export function probeWorker(
  targets: RunTarget[],
  workers: WorkerSnap[],
  job: JobFacts,
): WorkerSnap | undefined {
  for (const t of targets) {
    const ready = workers.filter(
      (w) =>
        w.registered &&
        w.online &&
        !w.draining &&
        !w.updateNeeded &&
        imageOk(w, job) &&
        mayRunWorkspace(w, job.workspace) &&
        inTarget(w, t),
    );
    const best =
      ready.find((w) => w.builtIn) ??
      ready.sort((a, b) => b.slots - b.used - (a.slots - a.used))[0];
    if (best) return best;
  }
  return undefined;
}
