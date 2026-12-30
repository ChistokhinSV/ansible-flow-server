// AFS-213 (ADR-0040 §5): how each host of a run that ended went, one plain line per host:
// "sw-edge-01: changed", "sw-edge-04: failed at Apply config, rollback ran · recovery not
// verified", "fw-01: unreachable", "not reached". The words are the designer's `hostOutcomes`,
// read from the flow at the run's commit and the run's summary; the server does not guess what a
// rollback is.
//
// AFS-407: and the run's hosts counted once each by where they ended, adding up to the total
// ("5 hosts: 2 upgraded · 1 rolled back · 2 skipped"), by the designer's `outcomeCounts`: an end
// counts by its result label (else its title), a host a rollback ran for as rolled back whatever
// end it reached. "Put back as it was" promised what nothing checked, so it is not said; a
// rollback says what is known of the device afterwards (recovery verified, failed, not verified).
// The counts are kept with the run when it ends (or, for a run that ended before, the first time
// they are read), so lists and notifications say them without reading the flow.
//
//   GET /api/v1/runs/:id/hosts?page=   {hosts: [{name, outcome, ok, step?, end?, rolledBack?,
//                                       recovery?, error?}], counts, total, page, next?}, 500 a page
//
// The run's hosts are those its summary names, those a stop left waiting and every device of its
// limit file (AFS-432: localhost there is the controller): a host the run never reached is listed only
// when it was named, since a group in the targets is not a host. Errors are masked with the run's
// secret inputs, on top of the masking its output had when it was written.
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import type { Effect } from '@ansible-flow/core/run/effect';
import type { RunSummary } from '@ansible-flow/core/run/events';
import {
  type HostOutcome,
  hostOutcomes,
  outcomeCounts,
  outcomeText,
  recoveryText,
} from '@ansible-flow/core/run/outcome';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import { signedIn } from '../auth/guards';
import type { Schema } from '../db/schema';
import { flowAt } from '../launch/configs';
import { NOT_CHECKED } from '../launch/wrapped';
import type { Git } from '../projects/git';
import { eventsOf, lostReportOf, neverReachedOf } from './contactRoutes';
import { CONTROLLER_NAMES, devicesOnly } from './controller';
import { countsText, type OutcomeCount } from './counts';
import { type Cut, cutOf, effectsOf, type ViewOfEnd } from './cut';
import { hide } from './hide';
import {
  droppedUnreachable,
  endedHosts,
  type FlowEdge,
  type FlowStep,
  hostSets,
  stoppedWord,
  type ViewOfHosts,
} from './hostSets';
import { changeUnsaid } from './playbookChanges';
import { neverReached } from './playHosts';
import { ACTIVE, type Run, type RunQueue } from './queue';

/** One host's line, as the API gives it. */
export interface HostOutcomeLine {
  name: string;
  outcome: HostOutcome['outcome'];
  /**
   * It went well. AFS-407: a host a rollback ran for did not, whatever end it reached: the change
   * did not land.
   */
  ok: boolean;
  /** Where it went wrong (or stopped). */
  step?: { key: string; title: string };
  /**
   * AFS-362: a stopped host's place against `step`, as the run's header says it: before the step
   * it had not started, in the one it had started and not finished, after the one a failure pause
   * was stopped at, at an approval.
   */
  stoppedWhere?: 'before' | 'after' | 'at' | 'in';
  /** AFS-407: the end of the flow it reached, and the word its count shows (`label`). */
  end?: { key: string; title: string; label: string; failed: boolean };
  /** AFS-407: a rollback step ran for it. */
  rolledBack?: true;
  /**
   * AFS-407: what is known of the device after its rollback: verified (a step that verifies the
   * recovery then went well for it), failed, or not verified.
   */
  recovery?: 'verified' | 'failed' | 'not verified';
  /** The first failed task's message, masked, at most 300 characters. */
  error?: string;
  /**
   * AFS-439: what is known of its effect on the device, apart from what its steps reported to
   * Ansible (`outcome` changed or not changed): verified, none expected or unknown.
   */
  effect?: Effect;
  /**
   * AFS-509: a check run skipped every task its playbook has for this device (commands, shells,
   * scripts): the check says nothing about it.
   */
  notChecked?: true;
  /** AFS-305: it failed because its approval let it go no further. */
  notApproved?: 'rejected' | 'timed out';
  /**
   * AFS-438: why it did not go well, in one masked line: what the failing task reported
   * (`reported`), or, where Ansible said only that a command failed, the honest `generic` line
   * pointing at the step's output. Never stderr.
   */
  reason?: { kind: 'reported' | 'generic'; text: string };
}

/**
 * AFS-438: what Ansible says when a task failed without saying why: the cause is in the task's
 * output (stdout, stderr), which a reason line never carries.
 */
const GENERIC =
  /non-zero return code|^MODULE FAILURE|see stdout\/stderr|^failed$|^Ansible ended before the host reached an end/i;
export const GENERIC_REASON = 'The step failed; see its output';
export const UNREACHABLE_REASON = "Ansible could not reach it; see the step's output";

export const NOT_IN_INVENTORY = 'Not in the inventory Ansible read, so nothing ran there';

/** The reason line of a host that did not go well; none for one that did, or that stopped. */
export function reasonOf(line: HostOutcomeLine): HostOutcomeLine['reason'] {
  if (line.notApproved) return undefined;
  if (line.outcome !== 'failed' && line.outcome !== 'unreachable') return undefined;
  const said = line.error?.trim();
  if (said && !GENERIC.test(said)) return { kind: 'reported', text: said };
  return {
    kind: 'generic',
    text: line.outcome === 'unreachable' ? UNREACHABLE_REASON : GENERIC_REASON,
  };
}

/** What `runResults` reads: each host's line and the counts. */
export interface RunResults {
  lines: HostOutcomeLine[];
  counts: OutcomeCount[];
  /**
   * AFS-411: the ends of the flow its hosts reached, in the counts' order, with how many: one
   * block each on the Report (`id` finds the end's summary in the run's view).
   */
  ends: EndReached[];
  /** AFS-411: the flow's outputs, per host (the run's secrets masked). */
  outputs?: Record<string, Record<string, unknown>>;
}

export interface EndReached {
  id: string;
  key: string;
  title: string;
  label: string;
  count: number;
  failed?: true;
}

export { countsText, type OutcomeCount };

export const OUTCOME_PAGE = 500;

/** The part of a run's view this reads. */
interface ViewOfOutcomes extends Omit<ViewOfEnd, 'summary' | 'step'> {
  summary?: RunSummary;
  step?: { stopped?: { hosts?: string[]; failed?: string[]; after?: boolean } };
  /** AFS-509: devices a check run learned nothing about. */
  notChecked?: string[];
  /** Devices a check run skipped a task for and looked at with another one. */
  partlyChecked?: string[];
  /** AFS-569: what the run was for and the inventory Ansible read did not have. */
  notInInventory?: string[];
  onlyRead?: string[];
}

/** The lines of a run that ended, or undefined while it goes or when it never reached a host. */
export async function runOutcomes(
  deps: { git: Git; queue: RunQueue },
  run: Run,
  view?: unknown,
): Promise<HostOutcomeLine[] | undefined> {
  return (await runResults(deps, run, view))?.lines;
}

/**
 * The lines and counts of a run that ended, or undefined while it goes or when it never reached a
 * host. AFS-407: the counts are kept with the run the first time they are read.
 */
export async function runResults(
  deps: { git: Git; queue: RunQueue },
  run: Run,
  view?: unknown,
  /**
   * AFS-571: the approval (its step's id) this run waits at: read as a run that stopped there, so
   * the hosts that fell out before it say where and why.
   */
  waitsAt?: string,
): Promise<RunResults | undefined> {
  if (ACTIVE.includes(run.state) && !waitsAt) return undefined;
  let v = (view ?? (await deps.queue.view(run.id))) as ViewOfOutcomes | undefined;
  // AFS-469: lost before its first view was kept (the server killed in its first seconds): its
  // events name the devices, else its launch does, and that is all that is known of them.
  const lost = run.state === 'lost' ? ((await lostReportOf(deps.queue, run))?.hosts ?? []) : [];
  if (run.state === 'lost' && !v?.summary && lost.length)
    v = {
      ...(v ?? {}),
      summary: {
        outcome: {},
        failures: [],
        unreachable: [],
        hosts: [],
        stoppedEarly: true,
        nodes: {},
      },
    } as ViewOfOutcomes;
  const seen = v?.summary;
  v = devicesOnly(v, run.controllerSteps);
  if (!v?.summary) return undefined;
  // AFS-571: what went wrong on the controller is why the devices left that step by its fail port.
  const why =
    run.controllerSteps && seen
      ? (({ failures, problems, targetFailed }: RunSummary & { targetFailed?: unknown }) => ({
          ...(failures ? { failures } : {}),
          ...(problems ? { problems } : {}),
          ...(targetFailed ? { targetFailed } : {}),
        }))(seen)
      : {};
  const flow = await flowAt(deps.git, run.project, run.commit, run.flow.file).catch(
    () => undefined,
  );
  const doc: FlowDocument | undefined = flow && 'doc' in flow ? flow.doc : undefined;
  if (!doc) return undefined;
  // AFS-569: what the server took for a device and Ansible did not have is none.
  const skipped = new Set([...(run.skippedTargets ?? []), ...(v.onlyRead ?? [])]);
  // AFS-569: a device the run was for is a line of its results, though its inventory lacked it.
  const lacking = new Set(run.state === 'succeeded' ? [] : (v.notInInventory ?? []));
  // AFS-432: every device of the limit file, read in full: `hostLimit` keeps 20 names for the
  // pages, so a 21st host never reached went missing, and localhost (there for a wrapped
  // playbook's controller plays) counted as a device.
  const limited = run.hostLimit ? await deps.queue.limitDevicesOf(run.id) : [];
  const hosts = [
    ...new Set([
      ...(v.summary.hosts ?? []),
      ...(v.step?.stopped?.hosts ?? []),
      ...(v.step?.stopped?.failed ?? []),
      ...limited,
      // AFS-516: the devices of batches that never started, which the summary does not name.
      ...(await neverReachedBy(deps.queue, run, v)),
      ...lacking,
      ...lost.map((h) => h.host),
    ]),
  ].filter(
    (h) =>
      h && (!skipped.has(h) || lacking.has(h)) && !(run.controllerSteps && CONTROLLER_NAMES.has(h)),
  );
  // The values of the inputs it shows as ***: what an error must not say either.
  const secrets = await deps.queue.secretsOf(run.id).catch(() => []);
  // AFS-349: a run lost with its worker did not go to its end either: its hosts read as a stop
  // does (stopped at the step they were in), never "went well" or "not changed" on a guess. A
  // late report's end is said beside the run, not as its hosts' outcome.
  // AFS-444: a failed run that names where it stopped (a segment that ended before its approval)
  // did not go to its end either.
  // AFS-458: a run that ended so before 2.0.0-rc.2 kept no stoppedAt, only its error; it is read
  // the same way, stopped at the flow's approval when it has one only.
  // AFS-462: nor did a run whose Ansible was killed.
  const short: Cut | undefined = waitsAt
    ? { stoppedAt: waitsAt, approval: true, between: true }
    : cutOf(run, v as ViewOfEnd, doc.nodes);
  const cut = !!short;
  // AFS-322: a stopped run's hosts Ansible could not reach read unreachable, as they do when the
  // run goes to its end (its outcome play says so then).
  const dropped =
    cut || v.summary.stoppedEarly
      ? droppedUnreachable(
          v as ViewOfHosts,
          doc.nodes as unknown as FlowStep[],
          (doc.edges ?? []) as FlowEdge[],
        )
      : [];
  const summary: RunSummary = dropped.length
    ? { ...v.summary, unreachable: [...new Set([...(v.summary.unreachable ?? []), ...dropped])] }
    : v.summary;
  const approvals = doc.nodes.filter((n) => n.type === 'approval').map((n) => n.id);
  // AFS-305: a host its approval did not let on says so, as the run's header does.
  const notApproved = (line: HostOutcomeLine): HostOutcomeLine => {
    if (line.outcome !== 'failed' || !line.step) return line;
    const node = doc.nodes.find((n) => n.key === line.step?.key);
    if (!node || !approvals.includes(node.id)) return line;
    const ports = summary.nodes[node.id] ?? {};
    const how = ports.rejected?.includes(line.name)
      ? 'rejected'
      : ports.timeout?.includes(line.name)
        ? 'timed out'
        : undefined;
    return how ? { ...line, notApproved: how } : line;
  };
  // AFS-362: where a stopped run stopped (the step it was in, and whether a failure pause after
  // the step was stopped), so its hosts say "stopped before X" as the header does.
  const notChecked = new Set(v.notChecked ?? []);
  // A check looked at part of what the run does to them: "not changed" would be a guess.
  const partly = new Set(v.partlyChecked ?? []);
  const unsaid = changeUnsaid(doc, summary, run.mode);
  const outcomes = hostOutcomes(
    doc,
    { ...summary, ...why },
    {
      hosts,
      stopped: cut,
      ...(short?.approval && short.stoppedAt ? { stoppedAt: short.stoppedAt } : {}),
      ...(cut && v.step?.stopped?.after ? { stoppedAfter: true } : {}),
      secrets,
    },
  )
    // It is said by the devices it failed for, and is no line itself.
    .filter((o) => !(run.controllerSteps && CONTROLLER_NAMES.has(o.name)))
    // AFS-516: "not reached" of a lost run would be a guess: nobody heard how far it went on.
    .map((o) =>
      // Nor did a run that recorded nothing of what it did say so.
      (run.state === 'lost' || short?.blind) && o.outcome === 'not reached'
        ? { ...o, outcome: 'stopped' as const, ok: false }
        : o,
    )
    .map((o) =>
      // AFS-507: no word of a change is not "not changed" where the run could not say it.
      o.outcome === 'not changed' &&
      (unsaid(o.name) || notChecked.has(o.name) || partly.has(o.name))
        ? { ...o, outcome: 'went well' as const }
        : o,
    );
  // AFS-439: the designer's effect model (AFD-476), so the server and the designer say it alike.
  // AFS-465: read once each stopped host has its step: a host stopped inside a step that may
  // change it has an unknown effect.
  const effect = effectsOf(doc, summary, run.mode, short, run.state === 'lost');
  const lines = (cut ? stoppedWhere(failedWhere(outcomes, doc, v, secrets), doc, v) : outcomes)
    .map((o) => ({ ...lineOf(o), ...effect(o) }))
    .map((line) =>
      notChecked.has(line.name)
        ? { ...line, effect: 'unknown' as const, notChecked: true as const }
        : partly.has(line.name) && line.effect === 'none expected'
          ? { ...line, effect: 'unknown' as const }
          : line,
    )
    .map(notApproved)
    .map((line) => {
      const reason =
        lacking.has(line.name) && line.outcome === 'not reached'
          ? { kind: 'reported' as const, text: NOT_IN_INVENTORY }
          : reasonOf(line);
      return reason ? { ...line, reason } : line;
    });
  const reached = countsOf(doc, outcomes);
  const counts = withNotChecked(reached, lines);
  if (!waitsAt && !sameCounts(run.counts, counts))
    await deps.queue.setCounts(run.id, counts).catch(() => {});
  const byKey = new Map(doc.nodes.filter((n) => n.type === 'end').map((n) => [`end:${n.key}`, n]));
  const ends = reached.flatMap((c): EndReached[] => {
    const end = byKey.get(c.key);
    return end && c.count > 0
      ? [
          {
            id: end.id,
            key: end.key,
            title: end.title || end.key,
            label: c.label,
            count: c.count,
            ...(c.failed ? { failed: true as const } : {}),
          },
        ]
      : [];
  });
  const outputs = maskedOutputs(summary.outputs, secrets);
  return {
    lines,
    counts,
    ends,
    ...(outputs ? { outputs } : {}),
  };
}

/**
 * AFS-509: the counts with the devices a check learned nothing about in a count of their own: at
 * the good end they went through, "1 Done" would read as proof that they are fine.
 */
function withNotChecked(
  counts: readonly OutcomeCount[],
  lines: readonly HostOutcomeLine[],
): OutcomeCount[] {
  const out = counts.map((c) => ({ ...c }));
  let moved = 0;
  for (const line of lines) {
    if (!line.notChecked || !line.ok) continue;
    const at = out.find((c) => c.key === (line.end ? `end:${line.end.key}` : 'unknown'));
    if (!at?.count) continue;
    at.count--;
    moved++;
  }
  if (!moved) return out;
  return [
    ...out.filter((c) => c.count > 0),
    { key: 'not checked', label: 'not checked', count: moved },
  ];
}

/** AFS-411: the outputs with the run's secret values masked, as its output masks them. */
function maskedOutputs(
  outputs: Record<string, Record<string, unknown>> | undefined,
  secrets: readonly string[],
): Record<string, Record<string, unknown>> | undefined {
  if (!outputs) return undefined;
  const mask = (value: unknown): unknown => {
    if (!secrets.length) return value;
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    const hidden = hide(text ?? '', secrets);
    return hidden === text ? value : hidden;
  };
  return Object.fromEntries(
    Object.entries(outputs).map(([host, values]) => [
      host,
      Object.fromEntries(Object.entries(values).map(([name, value]) => [name, mask(value)])),
    ]),
  );
}

/**
 * AFS-411: the devices of a run as CSV, a row each as the Report's table has them: outcome, the
 * end it reached, recovery, the step it stopped at, the first error, then one column per output.
 * A cell that a spreadsheet would read as a formula gets a leading quote mark.
 */
export function hostsCsv(results: RunResults): string {
  const cell = (value: unknown): string => {
    let text =
      value === undefined || value === null
        ? ''
        : typeof value === 'string'
          ? value
          : JSON.stringify(value);
    if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  const names = [
    ...new Set(Object.values(results.outputs ?? {}).flatMap((values) => Object.keys(values))),
  ].sort();
  const head = ['device', 'outcome', 'effect', 'end', 'recovery', 'step', 'first error', ...names];
  const rows = results.lines.map((line) => {
    const values = results.outputs?.[line.name] ?? {};
    return [
      line.name,
      outcomePhrase(line),
      line.effect ?? '',
      line.end?.label ?? '',
      line.recovery ? recoveryText(line) : '',
      line.step?.title ?? '',
      // AFS-438: the reason line, never a bare "non-zero return code".
      line.reason?.text ?? line.error ?? '',
      ...names.map((n) => values[n]),
    ]
      .map(cell)
      .join(',');
  });
  return `${[head.map(cell).join(','), ...rows].join('\r\n')}\r\n`;
}

/**
 * AFS-505: the devices the run ended before it came to: as its worker said at its end, else (its
 * worker or its server went away while it was paused or running) by the events it left.
 */
async function neverReachedBy(queue: RunQueue, run: Run, view: ViewOfOutcomes): Promise<string[]> {
  const said = neverReachedOf(run, view);
  const unsaid = (view as { neverReached?: unknown }).neverReached === undefined;
  if (!unsaid || view.errorCode !== 'cancelled' || !['cancelled', 'failed'].includes(run.state))
    return said;
  return neverReached([await eventsOf(queue, run.id)], view.summary?.hosts ?? []);
}

/**
 * AFS-517: a run's counts are kept as it ends, and a lost run made by an earlier version was
 * counted without the devices nobody heard of. Counted again as the server starts; only what
 * differs is written.
 */
export async function recountLost(deps: {
  db: Kysely<Schema>;
  git: Git;
  queue: RunQueue;
}): Promise<void> {
  const rows = await deps.db
    .selectFrom('run')
    .select('id')
    .where('state', '=', 'lost')
    .where('kind', '!=', 'scenarios')
    .orderBy('created_at', 'desc')
    .limit(RECOUNTED)
    .execute();
  for (const { id } of rows) await countEnded(deps, id).catch(() => undefined);
}
/** Lost runs are few: more than this is not a server's usual life. */
const RECOUNTED = 500;

/** AFS-407: counts the hosts of a run that ended and keeps the counts with it. */
export async function countEnded(deps: { git: Git; queue: RunQueue }, id: string): Promise<void> {
  const run = await deps.queue.get(id);
  if (run) await runResults(deps, run);
}

/** AFS-407: the designer's counts, an end keyed by its key (its id says nothing to a reader). */
export function countsOf(doc: FlowDocument, outcomes: readonly HostOutcome[]): OutcomeCount[] {
  const ends = new Map(doc.nodes.filter((n) => n.type === 'end').map((n) => [`end:${n.id}`, n]));
  // AFD-559: a designer before 2.0.0-rc.11 counts a host whose rollback failed as rolled back.
  const lost = outcomes.filter(recoveryFailed);
  const counted = outcomeCounts(
    doc,
    outcomes.filter((o) => !recoveryFailed(o)),
  ).map((c) => {
    const end = ends.get(c.key);
    return {
      key: end ? `end:${end.key}` : c.key,
      label: c.label,
      count: c.hosts.length,
      ...(end?.outcome === 'failed' ? { failed: true as const } : {}),
    };
  });
  if (lost.length) {
    const at = counted.findIndex((c) => !c.key.startsWith('end:') && c.key !== 'rolled back');
    counted.splice(at < 0 ? counted.length : at, 0, {
      key: RECOVERY_FAILED,
      label: RECOVERY_FAILED,
      count: lost.length,
    });
  }
  return counted;
}

const RECOVERY_FAILED = 'recovery failed';
const NOWHERE = ['unreachable', 'stopped', 'not reached'];
/** Its rollback failed, or it failed the check of its recovery: not where it was before. */
const recoveryFailed = (o: { outcome: string; recovery?: string }) =>
  o.recovery === 'failed' && !NOWHERE.includes(o.outcome);

const sameCounts = (a: readonly OutcomeCount[] | undefined, b: readonly OutcomeCount[]) =>
  !!a && JSON.stringify(a) === JSON.stringify(b);

/** A step's key by its id, inner levels too. */
function keyOf(id: string, nodes: readonly FlowStep[]): string | undefined {
  for (const n of nodes) {
    if (n.id === id) return n.key;
    const inner = n.subflow?.nodes ? keyOf(id, n.subflow.nodes) : undefined;
    if (inner) return inner;
  }
  return undefined;
}

/**
 * AFS-517: a host that was at a failed end when its run was cut off is named by the designer as
 * failed at that end: it failed at the step that sent it there, as in a run that went to its end.
 */
function failedWhere(
  lines: HostOutcome[],
  doc: FlowDocument,
  view: ViewOfOutcomes,
  secrets: readonly string[],
): HostOutcome[] {
  const ends = new Set(doc.nodes.filter((n) => n.type === 'end').map((n) => n.id));
  const atEnd = (l: HostOutcome) => l.outcome === 'failed' && !!l.step && ends.has(l.step.id);
  if (!lines.some(atEnd)) return lines;
  const nodes = doc.nodes as unknown as FlowStep[];
  const where = endedHosts(view as ViewOfHosts, nodes, (doc.edges ?? []) as FlowEdge[]);
  return lines.map((line) => {
    const at = atEnd(line) ? where.get(line.name) : undefined;
    const key = at?.node ? keyOf(at.node, nodes) : undefined;
    if (!at?.node || !key) return line;
    const said = at.msg ? hide(at.msg, secrets).replace(/\s+/g, ' ').trim() : '';
    return {
      ...line,
      step: { id: at.node, key, title: at.title ?? key },
      ...(said ? { error: said.length > 300 ? `${said.slice(0, 299)}…` : said } : {}),
    };
  });
}

/**
 * AFS-312: a host of a stopped run that the designer's words leave without a step (the run was
 * stopped while it waited at an approval, where no step runs) stopped where the run's header says
 * it did: the server's host sets know the step it waited at or was on its way to.
 */
function stoppedWhere(
  lines: HostOutcome[],
  doc: FlowDocument,
  view: ViewOfOutcomes,
): HostOutcome[] {
  if (!lines.some((l) => l.outcome === 'stopped' && !l.step)) return lines;
  const sets = hostSets(
    view as ViewOfHosts,
    doc.nodes as unknown as FlowStep[],
    true,
    (doc.edges ?? []) as FlowEdge[],
  );
  const where = new Map(sets.stopped.map((h) => [h.host, h]));
  return lines.map((line) => {
    if (line.outcome !== 'stopped' || line.step) return line;
    const at = where.get(line.name);
    const id = at?.node;
    const key = id ? keyOf(id, doc.nodes as unknown as FlowStep[]) : undefined;
    // AFS-362: in the header's words: at an approval it waited at, after a step a failure pause
    // was stopped at, else before the step it was on its way to.
    const place = at ? stoppedWord(at) : 'before';
    return id && key && at?.title
      ? { ...line, step: { id, key, title: at.title }, stoppedWhere: place }
      : line;
  });
}

const lineOf = (o: HostOutcome): HostOutcomeLine => ({
  name: o.name,
  outcome: o.outcome,
  ok: o.ok && !o.rolledBack,
  ...(o.step ? { step: { key: o.step.key, title: o.step.title } } : {}),
  ...(o.outcome === 'stopped' && o.step ? { stoppedWhere: o.stoppedWhere ?? 'before' } : {}),
  ...(o.end
    ? {
        end: { key: o.end.key, title: o.end.title, label: o.end.label, failed: o.end.failed },
      }
    : {}),
  ...(o.rolledBack ? { rolledBack: true as const } : {}),
  ...(o.recovery ? { recovery: o.recovery } : {}),
  ...(o.error ? { error: o.error } : {}),
});

/**
 * Per step that works on an Inventory target: the step or subflow the arriving hosts leave when the
 * target's hosts are done there.
 */
function targetWorkers(doc: Pick<FlowDocument, 'nodes'>): Map<string, string> {
  const out = new Map<string, string>();
  // `target_mode` is newer than the pinned designer.
  type Settings = { inventory_target?: string; target_mode?: string; rolling?: unknown };
  const visit = (nodes: FlowDocument['nodes'], around?: { own?: string }) => {
    for (const n of nodes) {
      const set = n.settings as Settings | undefined;
      const inner = n.subflow?.nodes;
      const own =
        inner?.length && set?.rolling === undefined && /^(play|job)$/.test(set?.target_mode ?? '');
      const target = set?.inventory_target?.trim() ? (own ? { own: n.id } : {}) : around;
      if (target) out.set(n.id, target.own ?? n.id);
      if (inner) visit(inner, target);
    }
  };
  visit(doc.nodes);
  return out;
}

/**
 * AFS-301: the hosts that failed at a step and reached no end of the flow, although nothing failed
 * them. Ansible can give up on a playbook and end with 0 (a role a step includes is not found: the
 * step's rescue routes its hosts on to a rollback, and no later play runs, the outcome play
 * neither). Those hosts did not go well: the outcome play would have failed them.
 *
 * AFS-571: a host an Inventory target names works for the hosts that arrived and leaves by no wire of
 * the flow. What it had a problem with is over once those have left the step (or the subflow whose
 * target's hosts go through it themselves): the run went on behind it.
 */
export function strandedHosts(doc: Pick<FlowDocument, 'nodes' | 'edges'>, s: RunSummary): string[] {
  const byId = new Map(doc.nodes.map((n) => [n.id, n]));
  const atEnd = new Set<string>();
  for (const e of doc.edges) {
    if (byId.get(e.to.node)?.type !== 'end') continue;
    // Start wired to an end: every host is at an end.
    if (byId.get(e.from.node)?.type === 'start') return [];
    for (const h of s.nodes[e.from.node]?.[e.from.port] ?? []) atEnd.add(h);
  }
  const failed = new Set([
    ...Object.keys(s.outcome),
    ...s.failures.map((f) => f.host),
    ...s.unreachable,
  ]);
  const worker = targetWorkers(doc);
  const left = (id: string) =>
    [s.nodes[id], s.exits?.[id]].some((ports) =>
      Object.values(ports ?? {}).some((hosts) => hosts.length > 0),
    );
  // Only hosts that had a problem: a host a play on localhost names is at no end either.
  const troubled = new Set(
    Object.entries(s.problems ?? {}).flatMap(([id, byHost]) => {
      const at = worker.get(id);
      return at && left(at) ? [] : Object.keys(byHost);
    }),
  );
  return s.hosts.filter((h) => troubled.has(h) && !atEnd.has(h) && !failed.has(h));
}

/**
 * The summary with `hosts` failed as the outcome play would have failed them. AFS-309: and not
 * counted on a wire into a step that never ran: the canvas labelled the fail wire into a rollback
 * "4 hosts" while the rollback said not reached.
 */
export function failStranded(
  s: RunSummary,
  hosts: readonly string[],
  doc?: Pick<FlowDocument, 'nodes' | 'edges'>,
): RunSummary {
  const outcome = { ...s.outcome };
  for (const h of hosts) outcome[h] ??= 'Ansible ended before the host reached an end of the flow';
  if (!doc) return { ...s, outcome };
  const off = new Set(hosts);
  const ran = (id: string) => !!(s.nodes[id] || s.timings?.[id] || s.problems?.[id]);
  const nodes = { ...s.nodes };
  const exits = s.exits ? { ...s.exits } : undefined;
  const strip = (byPort: Record<string, string[]>, port?: string) => {
    const out: Record<string, string[]> = {};
    for (const [p, list] of Object.entries(byPort)) {
      const kept = port === undefined || p === port ? list.filter((h) => !off.has(h)) : list;
      if (kept.length) out[p] = kept;
    }
    return out;
  };
  type Level = { nodes?: FlowDocument['nodes']; edges?: FlowDocument['edges'] };
  const inside = (level: Level): string[] =>
    (level.nodes ?? []).flatMap((n) => [n.id, ...(n.subflow ? inside(n.subflow) : [])]);
  const visit = (level: Level) => {
    for (const e of level.edges ?? []) {
      const from = nodes[e.from.node];
      if (ran(e.to.node) || !from?.[e.from.port]?.some((h) => off.has(h))) continue;
      nodes[e.from.node] = strip(from, e.from.port);
      // Out of a subflow: the steps inside counted them leaving too.
      const sub = (level.nodes ?? []).find((n) => n.id === e.from.node)?.subflow;
      if (exits && sub) for (const id of inside(sub)) if (exits[id]) exits[id] = strip(exits[id]);
    }
    for (const n of level.nodes ?? []) if (n.subflow) visit(n.subflow);
  };
  visit(doc);
  return { ...s, outcome, nodes, ...(exits ? { exits } : {}) };
}

/**
 * "sw-edge-04: failed at Apply config, rollback ran · recovery not verified": a line in words, for
 * agents.
 */
export function outcomeWords(line: HostOutcomeLine): string {
  const recovery = recoveryText(line);
  return `${line.name}: ${outcomePhrase(line)}${recovery ? `, ${recovery}` : ''}`;
}

/** "failed at Apply config", "not approved at Change approval": the outcome, without the host. */
export function outcomePhrase(line: HostOutcomeLine): string {
  if (line.notApproved)
    return `${line.notApproved === 'rejected' ? 'not approved' : 'not decided in time'}${line.step ? ` at ${line.step.title}` : ''}`;
  // AFS-509: nothing was learned of it; a change another step reported is still said.
  if (line.notChecked && line.outcome === 'went well') return NOT_CHECKED;
  // AFS-362: the designer's words, as the run's header says them ("stopped before Hold the host").
  return reportedWords(
    outcomeText({
      outcome: line.outcome,
      ...(line.step ? { step: { id: '', ...line.step } } : {}),
      ...(line.stoppedWhere ? { stoppedWhere: line.stoppedWhere } : {}),
    }),
  );
}

/**
 * AFS-439: "changed" and "not changed" are what the flow's steps reported to Ansible (in a check,
 * what they would change), not an effect checked on the device: said as reported, never as fact.
 * The API's `outcome` keeps its values.
 */
export function reportedWords(words: string): string {
  return words === 'changed'
    ? 'change reported'
    : words === 'not changed'
      ? 'no change reported'
      : words;
}

/**
 * AFS-485: the count a line is in (`counts`' key), as the counts put it: where it ended, once. The
 * pages have the same (hostOutcomes.tsx `countOf`).
 */
export function countKeyOf(line: HostOutcomeLine): string {
  if (NOWHERE.includes(line.outcome)) return line.outcome;
  if (recoveryFailed(line)) return RECOVERY_FAILED;
  if (line.rolledBack) return 'rolled back';
  if (line.notChecked && line.ok) return 'not checked';
  if (line.end) return `end:${line.end.key}`;
  return line.outcome === 'failed' ? 'failed' : 'unknown';
}

export function registerRunHosts(app: FastifyInstance, deps: { git: Git; queue: RunQueue }): void {
  app.get<{ Params: { id: string }; Querystring: { page?: number; count?: string } }>(
    '/api/v1/runs/:id/hosts',
    {
      schema: {
        params: {
          type: 'object',
          properties: { id: { type: 'string', minLength: 1, maxLength: 64 } },
          required: ['id'],
        },
        querystring: {
          type: 'object',
          properties: {
            page: { type: 'integer', minimum: 1, maximum: 10_000 },
            // AFS-485: only the hosts of one count, by its key.
            count: { type: 'string', minLength: 1, maxLength: 200 },
          },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      // ro on the run's flow: checked before (api/catalog.ts).
      if (!signedIn(request, reply)) return reply;
      const run = await deps.queue.get(request.params.id);
      if (!run) return reply.code(404).send({ error: 'not_found', message: 'No such run' });
      const results = await runResults(deps, run);
      const { count } = request.query;
      const lines = (results?.lines ?? []).filter((l) => !count || countKeyOf(l) === count);
      const page = request.query.page ?? 1;
      const from = (page - 1) * OUTCOME_PAGE;
      const hosts = lines.slice(from, from + OUTCOME_PAGE);
      return {
        hosts,
        ...(results ? { counts: results.counts } : {}),
        // AFS-411: the ends reached, for one block each; the outputs, for the table's columns.
        ...(results?.ends.length ? { ends: results.ends } : {}),
        ...(results?.outputs && (page === 1 || count)
          ? { outputs: pick(results.outputs, hosts) }
          : {}),
        total: lines.length,
        page,
        ...(from + OUTCOME_PAGE < lines.length ? { next: page + 1 } : {}),
        ...(ACTIVE.includes(run.state) ? { going: true } : {}),
      };
    },
  );

  // AFS-411: the same rows as a file, for who may read the run (ro on its flow: api/catalog.ts).
  app.get<{ Params: { id: string } }>(
    '/api/v1/runs/:id/hosts.csv',
    {
      schema: {
        params: {
          type: 'object',
          properties: { id: { type: 'string', minLength: 1, maxLength: 64 } },
          required: ['id'],
        },
      },
    },
    async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      const run = await deps.queue.get(request.params.id);
      if (!run) return reply.code(404).send({ error: 'not_found', message: 'No such run' });
      const results = await runResults(deps, run);
      if (!results)
        return reply.code(409).send({
          error: 'conflict',
          message: ACTIVE.includes(run.state)
            ? `Run #${run.number} has not ended: its devices are known when it ends`
            : `Run #${run.number} has no devices to list`,
        });
      reply.header('content-disposition', `attachment; filename="run-${run.number}-devices.csv"`);
      return reply.type('text/csv; charset=utf-8').send(hostsCsv(results));
    },
  );
}

const pick = (outputs: Record<string, Record<string, unknown>>, hosts: HostOutcomeLine[]) =>
  Object.fromEntries(hosts.flatMap((h) => (outputs[h.name] ? [[h.name, outputs[h.name]]] : [])));
