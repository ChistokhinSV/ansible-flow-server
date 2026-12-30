// AFS-569: what an AWX schedule sets for its runs beside its variables and its limit, and what an
// import makes of it. Designers after 2.0.0-rc.10 read it (`ScheduleSource.own`); for the ones
// before, it is read here from the same answer or file.
import type { ScheduleSource } from '@ansible-flow/core/awx/schedules';
import type { AwxReader, WorkflowSource } from '@ansible-flow/core/awx/workflow';

export interface ScheduleOwn {
  jobType?: 'run' | 'check';
  tags?: string;
  skipTags?: string;
  inventory?: string;
  branch?: string;
  environment?: string;
  other?: string[];
}

type Raw = Record<string, unknown> & { name?: string; rrule?: string };

const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const nameOf = (v: unknown) => text((v as { name?: unknown } | null | undefined)?.name);

function read(raw: Raw): ScheduleOwn {
  const named = (key: string) =>
    nameOf((raw.summary_fields as Record<string, unknown> | undefined)?.[key]) ??
    nameOf(raw[key]) ??
    (raw[key] ? `#${typeof raw[key] === 'object' ? '?' : raw[key]}` : undefined);
  const other = [
    ...(typeof raw.diff_mode === 'boolean' ? [`diff mode ${raw.diff_mode ? 'on' : 'off'}`] : []),
    ...(typeof raw.verbosity === 'number' ? [`verbosity ${raw.verbosity}`] : []),
    ...(typeof raw.forks === 'number' ? [`forks ${raw.forks}`] : []),
    ...(typeof raw.job_slice_count === 'number' ? [`job slicing ${raw.job_slice_count}`] : []),
    ...(typeof raw.timeout === 'number' ? [`timeout ${raw.timeout} s`] : []),
  ];
  return {
    jobType: raw.job_type === 'check' || raw.job_type === 'run' ? raw.job_type : undefined,
    tags: text(raw.job_tags),
    skipTags: text(raw.skip_tags),
    inventory: named('inventory'),
    branch: text(raw.scm_branch),
    environment: named('execution_environment'),
    other: other.length ? other : undefined,
  };
}

/** The reader, keeping each schedule it reads as AWX gave it. */
export function keepingSchedules(api: AwxReader): { reader: AwxReader; raw: Raw[] } {
  const raw: Raw[] = [];
  const all = async <T>(path: string) => {
    const list = await api.all<T>(path);
    if (/\/schedules\//.test(path)) raw.push(...(list as Raw[]));
    return list;
  };
  return { reader: { get: <T>(path: string) => api.get<T>(path), all }, raw };
}

/** The schedules of one template in an export file: under it, and in the file's own list. */
export function schedulesInFile(file: unknown, name: string, kind: 'job' | 'workflow'): Raw[] {
  const f = file as Record<string, unknown[] | undefined>;
  const type = kind === 'job' ? 'job_template' : 'workflow_job_template';
  const under = (f[`${type}s`] ?? []).flatMap((t) =>
    nameOf(t) === name ? ((t as { related?: { schedules?: Raw[] } }).related?.schedules ?? []) : [],
  );
  const listed = ((f.schedules ?? []) as Raw[]).filter((s) => {
    const owner = s?.unified_job_template as { name?: string; type?: string } | undefined;
    return owner?.name === name && (!owner.type || owner.type === type);
  });
  return [...under, ...listed].filter((s) => s && typeof s === 'object');
}

/** Each schedule with its own settings. Two of one name and rule may differ: then all are looked at. */
export function withOwn(
  schedules: ScheduleSource[],
  raw: readonly Raw[],
): (ScheduleSource & { own?: ScheduleOwn })[] {
  return schedules.map((s) => {
    if ((s as { own?: ScheduleOwn }).own) return s;
    const same = raw.filter((r) => r.name === s.name && r.rrule === s.rrule);
    const own: ScheduleOwn = Object.assign(
      {},
      ...same.map((r) => JSON.parse(JSON.stringify(read(r)))),
    );
    return Object.keys(own).length ? { ...s, own } : s;
  });
}

export interface OwnMade {
  /** AWX runs it as a check: it gets an operation of its own, which stays in mode Check. */
  check?: true;
  /** Why it is not made: its runs would do more, or reach other hosts, than AWX's. */
  unsupported?: string;
  /** Settings that are left out, in words. */
  leftSettings?: string[];
}

/**
 * What an import makes of a schedule's own settings. An operation here has a mode, a limit and an
 * inventory, but always runs the whole flow at its branch.
 */
export function madeOfOwn(own: ScheduleOwn | undefined, src: WorkflowSource): OwnMade {
  if (!own) return {};
  const job = src.nodes.length === 1 ? src.nodes[0]?.job : undefined;
  const part = (job as { part?: { check?: boolean; tags?: string; skipTags?: string } } | undefined)
    ?.part;
  const cannot = [
    ...(own.tags && own.tags !== part?.tags ? [`with only the tasks tagged ${own.tags}`] : []),
    ...(own.skipTags && own.skipTags !== part?.skipTags
      ? [`without the tasks tagged ${own.skipTags}`]
      : []),
    ...(own.inventory && own.inventory !== src.inventory
      ? [`on the inventory ${own.inventory}`]
      : []),
    ...(own.branch ? [`from the branch ${own.branch}`] : []),
    ...(own.jobType === 'run' && part?.check ? ['for real, where its template is a check'] : []),
  ];
  const left = [
    ...(own.environment ? [`execution environment ${own.environment}`] : []),
    ...(own.other ?? []),
  ];
  return {
    ...(cannot.length
      ? { unsupported: `AWX runs it ${cannot.join(', ')}, which a schedule here cannot say` }
      : {}),
    ...(own.jobType === 'check' && !part?.check ? { check: true as const } : {}),
    ...(left.length ? { leftSettings: left } : {}),
  };
}
