// AFS-462, AFS-465: which runs ended before their flow did, and what can then be said of their
// hosts. Ansible that is killed (out of memory, `docker kill`, a crash, a server that stopped)
// writes no last word: a run whose view shows no failed host is then not a run that went well.
// The run's results, Run again and a late report read it here, so they say it alike.
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import { type Effect, hostEffects } from '@ansible-flow/core/run/effect';
import type { RunSummary } from '@ansible-flow/core/run/events';
import type { HostOutcome } from '@ansible-flow/core/run/outcome';

/** The designer's error for a run that ended and wrote no events. */
export const NO_EVENTS = 'The run produced no events';

/**
 * AFS-571: the image of an environment was never anywhere but on the machine it was built on, so an
 * engine that does not have it (a restore on a new machine, a clean-up) asks a public registry and
 * speaks of a login. Said is what helps; undefined: the engine's words are about something else.
 */
export function imageGone(lines: readonly string[]): string | undefined {
  for (const line of lines) {
    const image = /(?<![\w./-])(?:docker\.io\/|localhost\/)?(afs-ee\/[\w.-]+(?::[\w.-]+)?)/.exec(
      line,
    )?.[1];
    if (
      image &&
      /pull|denied|unable to find|no such image|not (found|known)|does not exist/i.test(line)
    )
      return `the environment's image ${image} is not on this machine`;
  }
  return undefined;
}

/** How the report of a worker that restarted while the run was going begins. */
export const WORKER_RESTARTED = 'The worker restarted while the run was going';

/** AFS-458: the error of a run whose segment ended before its hosts reached the approval. */
const BEFORE_APPROVAL = /^The segment .+ ended before its hosts reached the approval$/;
/** AFS-110: stopped while it waited (in the queue, at an approval): no step was running. */
const BETWEEN_SEGMENTS = /^Stopped by .+ before it went on$/;

/** What a run's view says of how it ended, as this file reads it. */
export interface ViewOfEnd {
  state?: string;
  rc?: number;
  error?: string;
  errorCode?: string;
  stoppedAt?: string;
  /** The worker saw Ansible end without its last word (its events have no `stats`). */
  cutOff?: boolean;
  /** The run was ended while it was paused between two steps. */
  endedPaused?: boolean;
  step?: { stopped?: { after?: boolean } };
  summary?: Partial<RunSummary>;
}

/** Codes that say Ansible did not start: the engine's own, bad options, no playbook to read. */
const NEVER_RAN = [1, 4, 5, 125, 126, 127];
export const neverRan = (rc: number | undefined): boolean =>
  rc !== undefined && NEVER_RAN.includes(rc);

/**
 * It left no events, and Ansible ran or may have run (the disk was full, say): what it did to its
 * devices is not known. `cutOff`: the worker saw that it may have, whatever the exit code says.
 */
export const leftNoWord = (view: ViewOfEnd | undefined): boolean =>
  !!view?.error?.startsWith(NO_EVENTS) &&
  (view.cutOff === true || (view.rc !== undefined && !neverRan(view.rc)));

/** Exit codes Ansible does not end with by itself: interrupted, killed, or the engine's own. */
const killed = (rc: number | undefined) => rc !== undefined && (rc === 99 || rc >= 125);

/**
 * True when a failed run's view says it was cut off: Ansible did not get to its end. Runs of
 * earlier releases have no `cutOff`: their exit code, or that the runner was stopped, says it.
 */
export function endedShort(view: ViewOfEnd | undefined): boolean {
  if (!view) return false;
  return (
    view.cutOff === true ||
    // Its last word came while it went: nobody saw its end.
    view.state === 'running' ||
    view.errorCode === 'cancelled' ||
    // A newer designer says why after it.
    !!view.error?.startsWith('The run could not be started') ||
    !!view.error?.startsWith(NO_EVENTS) ||
    killed(view.rc)
  );
}

/** How a run that did not go to its end stopped. */
export interface Cut {
  /** The step it stopped at, when it is known. */
  stoppedAt?: string;
  /** The flow's approval it stopped at: every stopped host is said to be there. */
  approval?: true;
  /**
   * No step was running when it ended (a pause, an approval): what its steps reported is all they
   * did. Otherwise a host may be part-way through a step that never said how it went.
   */
  between: boolean;
  /** It ran and recorded nothing: that a host has no result does not say it was not reached. */
  blind?: true;
}

/**
 * How a run that ended stopped short, or undefined for one that went to its end. AFS-349: a lost
 * run did not; AFS-444, AFS-458: nor did a failed one that ended before its approval.
 */
export function cutOf(
  run: { state: string; error?: string },
  view: ViewOfEnd | undefined,
  nodes: readonly { id: string; type?: string }[],
): Cut | undefined {
  const stoppedAt = view?.stoppedAt;
  const at = stoppedAt ? { stoppedAt } : {};
  if (run.state === 'lost') return { ...at, between: false };
  if (run.state === 'cancelled')
    return {
      ...at,
      between:
        !!view?.step?.stopped ||
        view?.endedPaused === true ||
        BETWEEN_SEGMENTS.test(view?.error ?? ''),
    };
  if (run.state !== 'failed') return undefined;
  const isApproval = (id: string) => nodes.find((n) => n.id === id)?.type === 'approval';
  if (endedShort(view)) {
    // A release before this one named the approval ahead, not the step Ansible was killed in.
    const known = stoppedAt && (view?.cutOff || !isApproval(stoppedAt)) ? { stoppedAt } : {};
    const blind = leftNoWord(view);
    return { ...known, between: view?.endedPaused === true, ...(blind ? { blind } : {}) };
  }
  if (stoppedAt) return { stoppedAt, approval: true, between: true };
  if (!BEFORE_APPROVAL.test(run.error ?? '')) return undefined;
  // AFS-458: a run of an earlier release kept only its error: the flow's approval, when it has
  // exactly one.
  const approvals = nodes.filter((n) => n.type === 'approval');
  const only = approvals.length === 1 ? approvals[0]?.id : undefined;
  return { ...(only ? { stoppedAt: only } : {}), approval: true, between: true };
}

type Level = { id: string; subflow?: { nodes?: unknown[] } };

/** A step and every step inside it, or every step of the flow. */
function inside(nodes: readonly Level[], of?: string): string[] {
  return nodes.flatMap((n) => {
    const inner = (n.subflow?.nodes ?? []) as Level[];
    return of === undefined || n.id === of ? [n.id, ...inside(inner)] : inside(inner, of);
  });
}

/**
 * Each host's effect for a run that may have been cut off. A host of a cut run may be inside a
 * step that never said how it went, so where such a step may change it the effect is unknown and
 * a recovery checked before is not a recovery now, whatever its finished steps reported.
 */
export function effectsOf(
  doc: FlowDocument,
  summary: RunSummary,
  mode: 'check' | 'real',
  cut: Cut | undefined,
  lost: boolean,
): (o: HostOutcome) => { effect: Effect; recovery?: HostOutcome['recovery'] } {
  const effect = hostEffects(doc, summary, mode);
  // The designer's rule for one step, asked of a host nothing is known of: a host stopped inside a
  // step that may act has an unknown effect.
  const blank = hostEffects(
    doc,
    { outcome: {}, failures: [], unreachable: [], hosts: [], stoppedEarly: false, nodes: {} },
    mode,
  );
  const known = new Map<string, boolean>();
  const mayAct = (id: string) => {
    let acts = known.get(id);
    if (acts === undefined) {
      const step = { id, key: id, title: id };
      acts = blank({ name: '', outcome: 'stopped', stoppedWhere: 'before', step }) === 'unknown';
      known.set(id, acts);
    }
    return acts;
  };
  const nodes = doc.nodes as unknown as Level[];
  const all = inside(nodes);
  const left = (id: string, host: string) =>
    [summary.nodes[id], summary.exits?.[id]].some((ports) =>
      Object.values(ports ?? {}).some((hosts) => hosts.includes(host)),
    );
  const running = summary.running ?? cut?.stoppedAt;
  return (o) => {
    const same = (e: Effect) => ({ effect: e, ...(o.recovery ? { recovery: o.recovery } : {}) });
    if (cut?.blind && o.outcome === 'not reached')
      return same(all.some(mayAct) ? 'unknown' : effect(o));
    if (!cut || o.outcome !== 'stopped') return same(effect(o));
    // Stopped between two steps: it is inside none, so its finished steps say all.
    if (cut.between) return same(effect({ ...o, stoppedWhere: 'at' }));
    // Nobody heard a lost run's last steps, and without a step to name it may be in any.
    const at =
      lost || !running
        ? all
        : [...(o.step ? inside(nodes, o.step.id) : []), ...inside(nodes, running)];
    if (!at.some((id) => !left(id, o.name) && mayAct(id))) return same(effect(o));
    return { effect: 'unknown', ...(o.recovery ? { recovery: worse(o.recovery) } : {}) };
  };
}

const worse = (r: NonNullable<HostOutcome['recovery']>) => (r === 'verified' ? 'not verified' : r);
