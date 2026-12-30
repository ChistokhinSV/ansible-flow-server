// AFS-214, AFS-44, AFS-213 (ADR-0038 §2): the hosts of a run that ended, in sets, from its view's
// summary (the designer's RunSummary), and where each one went wrong:
//
//   failed       ended badly: the outcome play failed it (an open fail port, a failed end) or a
//                failure nothing rescued (the run stopped there, or the host dropped out)
//   unreachable  Ansible dropped it as unreachable with no route
//   stopped      the run ended before the host reached an end (Stop, a pause nobody answered, the
//                server stopping, Stop while it waited for an approval): neither failed nor at an
//                end. Only a run that ended before its outcome play has these: once the outcome
//                play ran, a host it did not fail went well (AFS-247: hosts at a success end are
//                not in `nodes`, which counts the ports hosts leave by, so they cannot be looked
//                for there)
//   handled      had a problem, but a wired fail port took it to an end that did not fail: the flow
//                handled it, so it went well (left out of not-ok unless asked for)
//   not-ok       failed + unreachable + stopped: what "the hosts that did not go well" are
//
// A host whose failure was Ansible's UNREACHABLE is unreachable, also where a play failed it
// for that (an unreachable port that is not enabled). A host an approval did not let on (rejected,
// or nobody decided in time) that an end then failed is failed, "not approved" at that approval.
//
// AFS-256, from the real engine's records: in a stopped run, a host that failed the step the run
// stopped after (Stop at a failure pause, after Retry too) failed there, whether or not its fail
// port is wired: it never went on. One that left that step by a port stopped after it; one that
// left an earlier step by a port stopped before the step that port leads to (a failed host on its
// way to Rollback); one that reached an approval the run was stopped at stopped at it. The engine
// names the hosts that failed at the pause by name (`step.stopped.failed`); a set never holds a
// host with no name.
//
// Hosts the run never reached are not in the summary: Run again adds them from the run's results
// (`notReached`); a run stopped before its first step names the hosts waiting there (its step
// state).
//
// Where a host went wrong is its earliest failing node: inside a subflow the inner step (a pause
// point works there), except in a rolling subflow, which is one play: the subflow itself.
import type { FlowDocument, Ulid } from '@ansible-flow/core/flow/types';
import type { RunSummary } from '@ansible-flow/core/run/events';
import { readWork } from '@ansible-flow/core/run/work';
import type { StepRequest } from '../launch/prepare';

/** The part of a flow's nodes this reads: titles, ends, subflows and their rolling setting. */
export interface FlowStep {
  id: string;
  key?: string;
  title?: string;
  type?: string;
  /** An end: whether it fails the run. */
  outcome?: string;
  settings?: { rolling?: string | number } & Record<string, unknown>;
  subflow?: { nodes?: FlowStep[]; edges?: FlowEdge[] };
}

interface Problem {
  task?: string;
  status?: string;
  msg?: string;
}

interface PauseFailure {
  host: string;
  task?: string;
  msg?: string;
  unreachable?: boolean;
}

/** The part of a run's view this reads (the designer's RunView). */
export interface ViewOfHosts {
  summary?: {
    hosts?: string[];
    nodes?: Record<string, Record<string, string[]>>;
    outcome?: Record<string, string>;
    failures?: { host: string; node?: string; task?: string; msg?: string }[];
    unreachable?: string[];
    stoppedEarly?: boolean;
    timings?: Record<string, { start: number; end: number }>;
    problems?: Record<string, Record<string, Problem>>;
    exits?: Record<string, Record<string, string[]>>;
    /** Hosts Ansible gave up on because of another one, and went on or ended without. */
    dropped?: string[];
    /** Per step with a target of its own, the target's hosts it failed on. */
    targetFailed?: Record<string, string[]>;
    /** What each step did on each host, as the designer reads it. */
    work?: RunSummary['work'];
  };
  step?: {
    /**
     * Stopped at a step boundary. AFD-375: Stop at a failure pause says `after` (the hosts had
     * run the step: they stop after it) and the hosts that failed it (`failed`, left out of
     * `hosts`).
     */
    stopped?: {
      node?: string;
      hosts?: string[];
      after?: boolean;
      /** The hosts that failed at the pause: by name (the engine), or with the task (older). */
      failed?: (string | PauseFailure)[];
    };
  };
  stoppedAt?: string;
  /** The run's approvals, by node: a decided one lets its hosts go on by its port. */
  approvals?: Record<string, { status?: string }>;
}

/** One host of a set, with the step it went wrong at (its id, as a pause point, and title). */
export interface HostAt {
  host: string;
  node?: string;
  title?: string;
  /** The task that failed, and Ansible's message, when the run says them. */
  task?: string;
  msg?: string;
  /** A stopped host that had passed `node` (it stopped after it, before the next step). */
  after?: true;
  /** AFS-256: a stopped host that waited at `node`, an approval, when the run was stopped. */
  waiting?: true;
  /** AFD-494: a stopped host that had started `node` and not finished it. */
  inside?: true;
  /** AFS-256: a failed host that `node`, an approval, did not let on (rejected or timed out). */
  notApproved?: 'rejected' | 'timed out';
}

/** A wire of the flow's top level: which hosts reach an end (a stopped run's finished hosts). */
export interface FlowEdge {
  from: { node: string; port: string };
  to: { node: string; port?: string };
}

export interface HostSets {
  /** The hosts the run reached. */
  total: number;
  failed: HostAt[];
  unreachable: HostAt[];
  stopped: HostAt[];
  handled: HostAt[];
  /** AFS-516: the hosts it was for and never came to (batches that had not started). */
  notReached?: HostAt[];
  /** failed + unreachable + stopped + not reached, by name. */
  notOk: string[];
}

export const HOST_CHOICES = ['all', 'not-ok', 'failed', 'unreachable', 'stopped'] as const;
export type HostChoice = (typeof HOST_CHOICES)[number];

/** AFS-256: a host name a set or a limit may hold: never a missing or empty one. */
export function named(host: unknown): host is string {
  return typeof host === 'string' && host.trim() !== '';
}

/** The steps of every level, each with the rolling subflow it runs in (the outermost one). */
function index(
  nodes: readonly FlowStep[],
  rolling?: string,
  out = new Map<string, { step: FlowStep; rolling?: string }>(),
) {
  for (const n of nodes) {
    out.set(n.id, { step: n, ...(rolling ? { rolling } : {}) });
    const inner = rolling ?? (n.subflow && n.settings?.rolling ? n.id : undefined);
    if (n.subflow?.nodes) index(n.subflow.nodes, inner, out);
  }
  return out;
}

/**
 * AFS-322: the hosts of a run that ended before its outcome play (stopped, or stopped early) that
 * Ansible could not reach at a step and that went on from it by no wire: the outcome play would
 * have said "unreachable" for them, as it does when the run goes to its end. The engine records
 * such a host on the step's unreachable port (wired or not), with an UNREACHABLE problem there.
 * `nodes`, `edges`: the flow's top level; the wires of inner levels are read from its subflows.
 * Without wires every such host is taken as unreachable.
 */
export function droppedUnreachable(
  view: ViewOfHosts | undefined,
  nodes: readonly FlowStep[] = [],
  edges: readonly FlowEdge[] = [],
): string[] {
  const s = view?.summary ?? {};
  const wired = new Set<string>();
  const collect = (level: readonly FlowEdge[], inner: readonly FlowStep[]) => {
    for (const e of level) wired.add(`${e.from.node} ${e.from.port}`);
    for (const n of inner) if (n.subflow) collect(n.subflow.edges ?? [], n.subflow.nodes ?? []);
  };
  collect(edges, nodes);
  /** The host went on from the step by a port that is wired to another step. */
  const wentOn = (node: string, host: string) =>
    [s.nodes?.[node], s.exits?.[node]]
      .flatMap((ports) => Object.entries(ports ?? {}))
      .some(([port, list]) => list.includes(host) && wired.has(`${node} ${port}`));
  const out = new Set<string>();
  for (const [node, byHost] of Object.entries(s.problems ?? {}))
    for (const [host, p] of Object.entries(byHost))
      if (p?.status === 'unreachable' && named(host) && !wentOn(node, host)) out.add(host);
  return [...out];
}

/** Every step id of a flow, inner levels too (pause points are checked against these). */
export function stepIds(nodes: readonly FlowStep[]): Set<string> {
  return new Set(index(nodes).keys());
}

/**
 * The host sets of a run. `nodes`, `edges`: the flow's top level at the run's commit (titles, end
 * nodes, rolling subflows, the wires into its ends); without them steps are named by id and a
 * stopped run counts every host that did not fail as stopped. `stopped`: the run itself was
 * stopped (its state is cancelled).
 */
export function hostSets(
  view: ViewOfHosts | undefined,
  nodes: readonly FlowStep[] = [],
  stopped = false,
  edges: readonly FlowEdge[] = [],
): HostSets {
  const summary = view?.summary ?? {};
  // AFS-322: a run that ended before its outcome play did not say which hosts Ansible could not
  // reach; stopping it does not change how they ended.
  const dropped = summary.stoppedEarly || stopped ? droppedUnreachable(view, nodes, edges) : [];
  const s = dropped.length
    ? { ...summary, unreachable: [...new Set([...(summary.unreachable ?? []), ...dropped])] }
    : summary;
  const stepStopped = view?.step?.stopped;
  // AFS-256: the engine names the hosts that failed at the pause; older designers said more.
  const failedAtPause = (stepStopped?.failed ?? [])
    .map((f): Partial<PauseFailure> => (typeof f === 'string' ? { host: f } : (f ?? {})))
    .filter((f): f is PauseFailure => named(f.host));
  // A run stopped before its first step has no host in its summary: the hosts waiting there.
  const hosts = [
    ...new Set(
      [
        ...(s.hosts ?? []),
        ...(stepStopped?.hosts ?? []),
        ...failedAtPause.map((f) => f.host),
      ].filter(named),
    ),
  ];
  const steps = index(nodes);
  /** The pause point for a step: the step, or the rolling subflow it is in. */
  const point = (id: string | undefined) => (id ? (steps.get(id)?.rolling ?? id) : undefined);
  const title = (id: string | undefined) => {
    const step = id ? steps.get(id)?.step : undefined;
    return step ? step.title || step.key : undefined;
  };
  const at = (host: string, node: string | undefined, p?: Problem): HostAt => {
    const where = point(node);
    const named = title(where);
    return {
      host,
      ...(where ? { node: where } : {}),
      ...(named ? { title: named } : {}),
      ...(p?.task ? { task: p.task } : {}),
      ...(p?.msg ? { msg: p.msg } : {}),
    };
  };
  /** The host left the step by one of its ports (its own, or one out of its subflow). */
  const left = (node: string, host: string) =>
    [s.nodes?.[node], s.exits?.[node]]
      .flatMap((ports) => Object.values(ports ?? {}))
      .some((list) => list.includes(host));
  const byStart = ([a]: [string, unknown], [b]: [string, unknown]) =>
    (s.timings?.[a]?.start ?? 0) - (s.timings?.[b]?.start ?? 0);
  type Found = { node: string; problem: Problem };
  /** The host's first problem (failed or unreachable, rescued or not), by when its step began. */
  const first = (host: string): Found | undefined => {
    const found = Object.entries(s.problems ?? {})
      .filter(([, byHost]) => byHost[host])
      .sort(byStart)[0];
    return found ? { node: found[0], problem: found[1][host] as Problem } : undefined;
  };
  /** The host's first problem that nothing routed: it left that step by no port. */
  const unrouted = (host: string): Found | undefined => {
    const found = Object.entries(s.problems ?? {})
      .filter(([node, byHost]) => byHost[host] && !left(node, host))
      .sort(byStart)[0];
    return found ? { node: found[0], problem: found[1][host] as Problem } : undefined;
  };

  /**
   * AFS-256: the step a host was on its way to: where the port it last left a top-level step by
   * leads (not an end). Undefined when no wire says.
   */
  const nextStep = (host: string): string | undefined => {
    const last = Object.entries(s.nodes ?? {})
      .flatMap(([node, ports]) =>
        Object.entries(ports)
          .filter(([, list]) => list.includes(host))
          .map(([port]) => [node, port] as const),
      )
      .sort(([a], [b]) => (s.timings?.[b]?.start ?? 0) - (s.timings?.[a]?.start ?? 0))[0];
    if (!last) return undefined;
    const along = (node: string, port: string) =>
      edges.find((e) => e.from.node === node && e.from.port === port)?.to.node;
    let to = along(last[0], last[1]);
    // AFS-515: past an approval that was decided, though no step after it was heard of yet.
    for (const seen = new Set<string>(); to && !seen.has(to); ) {
      seen.add(to);
      const status = view?.approvals?.[to]?.status;
      if (to === view?.stoppedAt || !status || status === 'waiting') break;
      const next = along(to, status === 'timed out' ? 'timeout' : status);
      if (!next) break;
      to = next;
    }
    return to && steps.get(to)?.step.type !== 'end' ? to : undefined;
  };
  /** The approval that did not let the host on, and how: rejected, or nobody decided in time. */
  const notLetOn = (host: string): HostAt | undefined => {
    for (const [node, ports] of Object.entries(s.nodes ?? {})) {
      if (steps.get(node)?.step.type !== 'approval') continue;
      const how = ports.rejected?.includes(host)
        ? 'rejected'
        : ports.timeout?.includes(host)
          ? 'timed out'
          : undefined;
      if (how) return { ...at(host, node), notApproved: how };
    }
    return undefined;
  };

  /**
   * AFS-575: the step of a host the outcome play failed though no task of it did (its role ended
   * it, `meta: end_host`): the one it was on its way to, else the flow's first.
   */
  const endedIn = (host: string): string | undefined => {
    if (Object.keys(s.nodes ?? {}).some((node) => left(node, host))) return nextStep(host);
    const start = nodes.find((n) => n.type === 'start')?.id;
    const to = edges.find((e) => e.from.node === start)?.to.node;
    return to && steps.get(to)?.step.type !== 'end' ? to : undefined;
  };

  const unreachable = new Map<string, HostAt>();
  for (const host of s.unreachable ?? []) {
    const p = first(host);
    unreachable.set(host, p ? at(host, p.node, p.problem) : { host });
  }
  const failed = new Map<string, HostAt>();
  /** A host that went wrong: unreachable when Ansible's word for it was UNREACHABLE. */
  const wrong = (host: string, p: Found | undefined, or: HostAt) => {
    if (failed.has(host) || unreachable.has(host)) return;
    if (p?.problem.status === 'unreachable') unreachable.set(host, at(host, p.node, p.problem));
    else failed.set(host, p ? at(host, p.node, p.problem) : or);
  };
  for (const f of s.failures ?? []) {
    const own = f.node ? s.problems?.[f.node]?.[f.host] : undefined;
    const p = f.node && own ? { node: f.node, problem: own } : first(f.host);
    wrong(f.host, p, at(f.host, f.node, { task: f.task, msg: f.msg }));
  }
  // A step with a target of its own: it went wrong on these, and the flow sent on the others.
  for (const [node, targets] of Object.entries(s.targetFailed ?? {}).sort(byStart))
    for (const host of targets) {
      const problem = s.problems?.[node]?.[host];
      const goesOn = Object.values(s.nodes ?? {}).some((ports) =>
        Object.values(ports).some((list) => list.includes(host)),
      );
      if (!goesOn) wrong(host, problem && { node, problem }, at(host, node));
    }
  for (const [host, why] of Object.entries(s.outcome ?? {})) {
    const p = unrouted(host) ?? first(host);
    const against = p ? undefined : notLetOn(host);
    if (against && !failed.has(host) && !unreachable.has(host)) failed.set(host, against);
    else wrong(host, p, { ...at(host, endedIn(host)), msg: why });
  }

  // AFD-494: whether the host had started the step, by the designer's own rule, so that the
  // header and the host's line say the same. Older runs do not tell.
  const work = s.work?.told
    ? readWork({ nodes, edges } as unknown as FlowDocument, s as RunSummary)
    : undefined;
  const started = (node: string, host: string) => !!work?.of(node as Ulid, host)?.cut;

  // AFS-247: once the outcome play ran, a host it did not fail went well: only a run that ended
  // before it (stopped, or stopped early) has hosts that stopped before the end.
  let stoppedHosts: string[] = [];
  if (s.stoppedEarly || stopped) {
    // AFD-375: a host that failed a step nothing rescued failed there, also when the run was
    // stopped at the failure's pause.
    for (const f of failedAtPause) {
      const own = stepStopped?.node ? s.problems?.[stepStopped.node]?.[f.host] : undefined;
      const p =
        stepStopped?.node && own
          ? { node: stepStopped.node, problem: own }
          : stepStopped?.node
            ? {
                node: stepStopped.node,
                problem: {
                  task: f.task,
                  msg: f.msg,
                  status: f.unreachable ? 'unreachable' : 'failed',
                },
              }
            : undefined;
      wrong(f.host, p, {
        host: f.host,
        ...(f.task ? { task: f.task } : {}),
        ...(f.msg ? { msg: f.msg } : {}),
      });
    }
    for (const host of hosts) {
      const p = unrouted(host);
      if (p) wrong(host, p, { host });
    }
    // The hosts already at one of the flow's ends (the wires into them, as the canvas counts).
    const finished = reached(nodes, edges, s.nodes ?? {}, hosts, view?.stoppedAt);
    // AFS-517: at an end that fails the run it went wrong, as the outcome play would have said:
    // at the step that sent it there.
    const failing = nodes.filter((n) => n.type !== 'end' || n.outcome === 'failed');
    for (const host of reached(failing, edges, s.nodes ?? {}, hosts, view?.stoppedAt) ?? []) {
      const p = first(host);
      const against = p ? undefined : notLetOn(host);
      if (against && !failed.has(host) && !unreachable.has(host)) failed.set(host, against);
      else wrong(host, p, { host });
    }
    stoppedHosts = hosts.filter((h) => !failed.has(h) && !unreachable.has(h) && !finished?.has(h));
  }
  // Ansible gave up on them with another host, also when it went on to its end with the rest.
  const givenUp = (s.dropped ?? []).filter(
    (h) => named(h) && !failed.has(h) && !unreachable.has(h) && !stoppedHosts.includes(h),
  );
  stoppedHosts = [...stoppedHosts, ...givenUp];
  const bad = new Set([...failed.keys(), ...unreachable.keys(), ...stoppedHosts]);
  return {
    total: hosts.length,
    failed: [...failed.values()],
    unreachable: [...unreachable.values()],
    stopped: stoppedHosts.map((host) => {
      // AFS-256: a host waiting where the run stopped stopped there; one that went on by a port
      // of an earlier step stopped before the step it leads to (a failed host on its way to
      // Rollback); else where the run stopped.
      const there = !!stepStopped?.node && (stepStopped.hosts ?? []).includes(host);
      const next = there ? undefined : nextStep(host);
      const node = there
        ? stepStopped?.node
        : (next ?? view?.stoppedAt ?? [...steps.keys()].find((id) => started(id, host)));
      // AFD-375: a host that had passed that step (a failure pause is after it) stopped after it:
      // as the engine says it, or as the ports it left the step by show.
      const after = !!node && ((there && !!stepStopped?.after) || (!next && left(node, host)));
      const waiting = !after && !!node && steps.get(node)?.step.type === 'approval';
      return {
        ...at(host, node),
        ...(after ? { after: true as const } : {}),
        ...(waiting ? { waiting: true as const } : {}),
        ...(!after && !waiting && node && started(node, host) ? { inside: true as const } : {}),
      };
    }),
    handled: hosts
      .filter((h) => !bad.has(h))
      .flatMap((host) => {
        const p = first(host);
        return p ? [at(host, p.node, p.problem)] : [];
      }),
    notOk: hosts.filter((h) => bad.has(h)),
  };
}

/**
 * The hosts at one of the flow's ends (its top level), as the designer's canvas counts them: the
 * hosts that left by a port wired to an end (all hosts from Start); through the approved port of
 * an approval that records no port (a check run approves by itself), the hosts that reached it,
 * unless the run was stopped while it waited there (AFS-256). Undefined when the flow's ends or
 * wires are not known.
 */
function reached(
  nodes: readonly FlowStep[],
  edges: readonly FlowEdge[],
  ports: Record<string, Record<string, string[]>>,
  all: readonly string[],
  stoppedAt?: string,
): Set<string> | undefined {
  const types = new Map(nodes.map((n) => [n.id, n.type]));
  const ends = nodes.filter((n) => n.type === 'end').map((n) => n.id);
  if (!ends.length || !edges.length) return undefined;
  const arrivals = (node: string, seen: Set<string>): string[] => {
    if (seen.has(node)) return [];
    seen.add(node);
    return edges
      .filter((e) => e.to.node === node)
      .flatMap((e) => {
        const from = e.from.node;
        if (types.get(from) === 'start') return [...all];
        if (types.get(from) === 'approval' && !ports[from])
          return e.from.port === 'approved' && from !== stoppedAt ? arrivals(from, seen) : [];
        return ports[from]?.[e.from.port] ?? [];
      });
  };
  return new Set(ends.flatMap((end) => arrivals(end, new Set())));
}

/**
 * AFS-517: the hosts of a run that ended short which were already at an end of the flow, each with
 * the step it went wrong at when that end fails the run. None without the flow.
 */
export function endedHosts(
  view: ViewOfHosts | undefined,
  nodes: readonly FlowStep[],
  edges: readonly FlowEdge[],
): Map<string, HostAt | undefined> {
  const hosts = (view?.summary?.hosts ?? []).filter(named);
  const at = reached(nodes, edges, view?.summary?.nodes ?? {}, hosts, view?.stoppedAt);
  if (!at?.size) return new Map();
  const wrong = new Map(hostSets(view, nodes, true, edges).failed.map((h) => [h.host, h]));
  return new Map([...at].map((h) => [h, wrong.get(h)]));
}

/** The hosts a choice takes, in the run's order; `includeHandled` adds the handled ones. */
export function chosenHosts(
  sets: HostSets,
  choice: Exclude<HostChoice, 'all'>,
  includeHandled = false,
): string[] {
  const names = (list: HostAt[]) => list.map((h) => h.host);
  const base =
    choice === 'not-ok'
      ? sets.notOk
      : choice === 'failed'
        ? names(sets.failed)
        : choice === 'unreachable'
          ? names(sets.unreachable)
          : names(sets.stopped);
  return [...new Set([...base, ...(includeHandled ? names(sets.handled) : [])])];
}

/**
 * AFS-438 (test/contract/relaunch-reasons.json): why a host is offered by Run again, one reason a
 * host. `not-ok` lumps them together; a person picks reasons, and sees the hosts each one takes.
 */
export const REASON_CODES = [
  'failed',
  'unreachable',
  'stopped',
  'not-reached',
  'rolled-back',
  'recovery-failed',
  'not-approved',
  'handled',
] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

/**
 * Taken unless someone unticks them: a step failed on the host, or Ansible could not reach it.
 * A rollback, a missing approval, a stop or a host the run never came to needs a new decision.
 */
export const PRESELECTED: readonly ReasonCode[] = ['failed', 'unreachable'];

export interface HostReason {
  code: ReasonCode;
  hosts: HostAt[];
  preselected: boolean;
}

/**
 * Each host of a run's sets under one reason. `back`: the hosts a rollback ran for, with what is
 * known of their recovery; `notReached`: a lost run's hosts that had not finished when contact
 * was lost (its late report, or the last word of its worker). Reasons with no host are left out.
 */
export function reasonsOf(
  sets: HostSets,
  back: ReadonlyMap<string, 'verified' | 'failed' | 'not verified' | undefined>,
  notReached: readonly string[] = [],
): HostReason[] {
  const by = new Map<ReasonCode, HostAt[]>();
  const seen = new Set<string>();
  const put = (code: ReasonCode, h: HostAt) => {
    if (seen.has(h.host)) return;
    seen.add(h.host);
    by.set(code, [...(by.get(code) ?? []), h]);
  };
  // Only Ansible's own word makes a host unreachable; it is said first.
  for (const h of sets.unreachable) put('unreachable', h);
  for (const h of sets.failed) if (h.notApproved) put('not-approved', h);
  for (const h of [...sets.failed, ...sets.stopped, ...sets.handled])
    if (back.has(h.host))
      put(back.get(h.host) === 'verified' ? 'rolled-back' : 'recovery-failed', h);
  for (const name of notReached) put('not-reached', { host: name });
  for (const h of sets.failed) put('failed', h);
  for (const h of sets.stopped) put('stopped', h);
  for (const h of sets.handled) put('handled', h);
  return REASON_CODES.flatMap((code) => {
    const hosts = by.get(code);
    return hosts?.length ? [{ code, hosts, preselected: PRESELECTED.includes(code) }] : [];
  });
}

/** The hosts the reasons take, each once, in the order of the reasons. */
export function hostsOfReasons(reasons: readonly HostReason[], codes: readonly string[]): string[] {
  return [
    ...new Set(
      reasons.filter((r) => codes.includes(r.code)).flatMap((r) => r.hosts.map((h) => h.host)),
    ),
  ];
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Where a stopped host stopped, as a word before the step: after, at (an approval), in, before. */
export function stoppedWord(
  h: Pick<HostAt, 'after' | 'waiting' | 'inside'>,
): 'after' | 'at' | 'in' | 'before' {
  return h.after ? 'after' : h.waiting ? 'at' : h.inside ? 'in' : 'before';
}

/**
 * AFS-213: how the hosts of a run went, in one line: "3 of 40 hosts did not go well: 2 failed at
 * Apply config, 1 unreachable"; "; 1 more had a failure the flow handled" when some were handled.
 * Undefined for a run whose hosts are not known.
 */
export function outcomeLine(sets: HostSets): string | undefined {
  if (!sets.total) return undefined;
  const n = sets.notOk.length;
  const handled = sets.handled.length
    ? `${n ? '; ' : ', '}${sets.handled.length} ${n ? 'more ' : ''}had a failure the flow handled`
    : '';
  if (n === 0)
    return `${sets.total === 1 ? 'The host' : `All ${sets.total} hosts`} went well${handled}`;
  const byStep = new Map<string, number>();
  for (const f of sets.failed) {
    const what = !f.notApproved
      ? 'failed'
      : f.notApproved === 'rejected'
        ? 'not approved'
        : 'not decided in time';
    const step = f.title ?? f.node;
    const where = `${what}${step ? ` at ${step}` : ''}`;
    byStep.set(where, (byStep.get(where) ?? 0) + 1);
  }
  const parts = [...byStep].map(([where, c]) => `${c} ${where}`);
  if (sets.unreachable.length) parts.push(`${sets.unreachable.length} unreachable`);
  if (sets.stopped.length) {
    // "3 stopped before the end (after Push baseline)"; where they differ, each place counted:
    // "(3 before Validate, 1 before Rollback)".
    const byPlace = new Map<string, number>();
    for (const h of sets.stopped) {
      const place = h.title ? `${stoppedWord(h)} ${h.title}` : '';
      byPlace.set(place, (byPlace.get(place) ?? 0) + 1);
    }
    const places = [...byPlace];
    const where =
      places.length === 1
        ? places[0]?.[0]
          ? ` (${places[0][0]})`
          : ''
        : places.every(([p]) => p)
          ? ` (${places.map(([p, c]) => `${c} ${p}`).join(', ')})`
          : '';
    parts.push(`${sets.stopped.length} stopped before the end${where}`);
  }
  const head =
    n === sets.total
      ? // AFS-309: "None of the 4 hosts went well", not "All 4 hosts did not go well".
        n === 1
        ? 'The host did not go well'
        : n === 2
          ? 'Neither host went well'
          : `None of the ${n} hosts went well`
      : `${n} of ${plural(sets.total, 'host')} did not go well`;
  return `${head}: ${parts.join(', ')}${handled}`;
}

/** At most this many hosts in a relaunch's limit file. */
export const MAX_LIMIT_HOSTS = 5000;

const BACKSLASH = String.fromCharCode(92);
/**
 * One line of a limit file (`--limit @file`) for one host name. Ansible reads each line as one
 * pattern, never split on `,` or `:`; but a pattern with `[ ] * ?` is matched as a wildcard, and a
 * leading `! & ~ @` means exclude, intersect, regex or file (a host named `!x` would make every
 * host of the inventory run). Those names, and names with outer spaces, become an anchored regex
 * with ASCII punctuation escaped; every other name is written as it is, so `localhost` and plain
 * names match as Ansible matches them on the command line.
 */
export function limitLine(name: string): string {
  const plain = !/[[\]*?]/.test(name) && !/^[!&~@]/.test(name) && name.trim() === name;
  if (plain) return name;
  const escaped = name.replace(/[^A-Za-z0-9_]/g, (c) =>
    c.charCodeAt(0) < 128 ? BACKSLASH + c : c,
  );
  return `~^${escaped}$`;
}

/** The text of a limit file: one line per host (AFS-256: never an empty line). */
export const limitFile = (hosts: readonly string[]): string =>
  `${hosts.filter(named).map(limitLine).join('\n')}\n`;

/** AFS-240: the body of POST /runs/:id/relaunch (relaunch.ts); `{}` is 1.1's Run again. */
export interface RelaunchBody {
  /**
   * Which hosts: all (default), a set of the run's, or names (each a host of the run). AFS-332:
   * `not-finished`, of a run lost with its worker: those in progress or not reached then.
   */
  hosts?: HostChoice | 'not-finished' | string[];
  /** AFS-332: a lost run's run again goes to another worker than the one it was lost with. */
  avoidWorker?: boolean;
  /** Add the hosts whose failure the flow handled through a wired fail port. */
  includeHandled?: boolean;
  /**
   * AFS-438: the hosts of these reasons (the offer's `reasons`), in place of `hosts`. None that
   * the run has: refused, never all.
   */
  reasons?: ReasonCode[];
  /** Default: the run's mode. */
  mode?: 'check' | 'real';
  /** null: not step by step; absent: as the run was asked. */
  step?: StepRequest | null;
  /** AFS-436: the fingerprint of the plan the caller was shown (`relaunch/check`). */
  expect?: string;
  /** The run's commit (default), or the newest of its branch. */
  commit?: 'same' | 'newest';
}

/** What GET /runs/:id/relaunch answers. */
export interface RelaunchOffer {
  /** How the hosts went: absent for a run that reached no host (or never ran). */
  sets?: HostSets;
  /** "3 of 40 hosts did not go well: 2 failed at Apply config, 1 unreachable". */
  line?: string;
  /** AFS-438: the hosts by why they are offered; `preselected` ones are ticked to start with. */
  reasons?: HostReason[];
  /** What a host limit changes in this flow (steps on other hosts, run_once, percentages). */
  risks: string[];
  /** The flow's approvals, by title: a run again asks each again. */
  approvals: string[];
  /** AFS-253: what the person asking may do (absent from servers before it: offer it all). */
  may?: RelaunchMay;
}

/** AFS-253: what one person may do with Run again ▾ on a run. */
export interface RelaunchMay {
  /** Run again, and Only the hosts that did not go well. */
  again: boolean;
  /** AFS-570: not all of it (`why`), but its hosts that did not go well, as they ran. */
  failed?: boolean;
  /** False: a check run that this person may not run for real. */
  real?: boolean;
  /** Change and run: the launch form of its configuration. */
  change: boolean;
  /** Debug this failure. */
  debug: boolean;
  /** AFS-570: Change and run keeps the run's commit: the published one. */
  commit?: boolean;
  /** Why they may not run it again, in words. */
  why?: string;
}
