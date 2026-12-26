// AFS-332 (ADR-0041 §3): a run whose remote worker fell silent. While the run is out of contact
// the server knows only what the worker said before; when it is lost (the contact limit passed,
// someone gave up on it, the worker was revoked) its page says how far it got, per host; a report
// that comes after that is kept beside it, and hosts that a run again changed as well are said on
// both runs.
//
// Pure: the words and the reading of a run's view, no database and no files. The pages import the
// types, so this file imports nothing of the server.

/** Why a run was lost. `stopped`: the server itself stopped while its built-in worker ran it. */
export type LostReason = 'limit' | 'given-up' | 'revoked' | 'stopped';

/**
 * Where a host was when contact was lost (or, in a late report, where it ended):
 *   in           in the step the run was in, not through it: it may be part-way
 *   not-reached  nothing was heard of it. In a late report the run ended before it came to it;
 *                when contact was lost nobody knows whether the run went on to it since
 *   changed      a task of its last step changed it, and it went on
 *   ran          it went through its last step, which reported no change
 *   failed       it failed at a step and went no further
 */
export type HostPlaceKind = 'in' | 'not-reached' | 'changed' | 'ran' | 'failed';

export interface HostPlace {
  host: string;
  place: HostPlaceKind;
  /** The step's title. */
  step?: string;
  /** Through what the run would do to it: neither part-way nor not reached. */
  finished: boolean;
  /** When its last change was made (the end of that step), for "changed at 22:16". */
  at?: string;
  /** AFS-515: whether it was changed is not known: the run said nothing of it. */
  changeUnknown?: true;
}

/** How far a lost run got: the step it was in, and each host, those that may be part-way first. */
export interface LostReport {
  step?: string;
  hosts: HostPlace[];
}

/** A report that came after the run was lost (ADR-0041 §3, late reports). */
export interface LateReport {
  worker: string;
  /** When the first of it came. */
  receivedAt: string;
  /** Event batches taken. */
  events: number;
  /** The worker's end of the run, when it came. */
  endedAt?: string;
  outcome?: 'succeeded' | 'failed' | 'cancelled';
  error?: string;
  /** Where each host ended, by the report. */
  hosts?: HostPlace[];
  counts?: { total: number; changed: number; failed: number };
  /** The run again that had been started before the report came. */
  afterRunAgain?: { id: string; number: number; at: string; worker?: string };
}

/** Hosts this run and another both changed: the other run, and per host when each changed it. */
export interface ChangedTwice {
  run: { id: string; number: number };
  /** `here` this run's change, `there` the other's (times, when known); `late`: this run's report came late. */
  hosts: { host: string; here?: string; there?: string }[];
  late: 'here' | 'there';
}

/** What a run keeps of being out of contact and lost (the run's `late_report_json`). */
export interface ContactRecord {
  lost?: {
    reason: LostReason;
    at: string;
    /** Who gave up on it (login), and by name. */
    by?: string;
    byName?: string;
    lastContact?: string;
    /** The contact limit it had. */
    limit?: string;
    worker?: string;
    /** AFS-505: given up on because its container engine did not answer (since `lastContact`). */
    engine?: true;
    /** How far it got as contact was lost, kept once a late report replaces the view. */
    report?: LostReport;
    /** A step-by-step or debug run paused then: before (or after) this step, no host in one. */
    paused?: { step: string; after?: true };
  };
  late?: LateReport;
  changedTwice?: ChangedTwice[];
  /** AFS-464: since when the container engine of its worker has not answered, while it runs. */
  engineAway?: { since: string };
}

/** The part of a run's view summary this reads (the designer's RunSummary). */
export interface SummaryOfPlaces {
  hosts?: string[];
  nodes?: Record<string, Record<string, string[]>>;
  exits?: Record<string, Record<string, string[]>>;
  failures?: { host: string; node?: string }[];
  problems?: Record<string, Record<string, { status?: string }>>;
  timings?: Record<string, { start: number; end: number }>;
  changed?: Record<string, string[]>;
  running?: string;
  outcome?: Record<string, string>;
}

const part = (p: HostPlace) => (p.place === 'in' ? 0 : p.place === 'not-reached' ? 1 : 2);
/** Those that may be part-way first, then those not reached, then the rest as they were. */
export const sorted = (hosts: HostPlace[]): HostPlace[] =>
  hosts
    .map((p, i) => [p, i] as const)
    .sort(([a, i], [b, j]) => part(a) - part(b) || i - j)
    .map(([p]) => p);

interface EventOfRun {
  event?: string;
  node?: string | null;
  /** The steps a play is of that names none itself: a playbook a step runs (AFD-484). */
  steps?: string[];
  name?: string;
  host?: string;
}

function* eventsIn(text: string): Generator<EventOfRun> {
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as EventOfRun;
      if (e && typeof e === 'object') yield e;
    } catch {}
  }
}

const stepOf = (e: EventOfRun) => e.node ?? e.steps?.at(-1);
const ROUTE = /^\[[^\]]*\]\s*(.*): route$/;

/**
 * A step's title by its node id, from the designer's events: each play is "[key] Title". The plays
 * of a playbook a step runs carry its author's names; the step's own title comes with the route
 * play after them ("[key] Title: route").
 */
export function titlesOf(events: string): Map<string, string> {
  const out = new Map<string, string>();
  const authors = new Set<string>();
  for (const e of eventsIn(events)) {
    const step = e.event === 'play' ? stepOf(e) : undefined;
    if (!step || !e.name) continue;
    const route = e.node ? undefined : ROUTE.exec(e.name)?.[1];
    if (out.has(step) && !(route && authors.has(step))) continue;
    out.set(step, route ?? e.name.replace(/^\[[^\]]*\]\s*/, ''));
    if (e.node || route) authors.delete(step);
    else authors.add(step);
  }
  return out;
}

/**
 * AFS-469: a report of the last view kept, set right by the run's events, which reach further: the
 * view is kept every few seconds and not at all by a worker that died at once. A host the events
 * have in a step the view did not come to is in it, and one the view does not name was reached.
 * The events do not say that a host left a step, so the safe word is used: it may be part-way.
 */
export function reachedBy(
  report: LostReport,
  events: string,
  titles: ReadonlyMap<string, string>,
  /** Hosts that are not devices (the controller): not added when the view does not name them. */
  except: ReadonlySet<string> = new Set(),
): LostReport {
  let step: string | undefined;
  let going = false;
  const last = new Map<string, string>();
  for (const e of eventsIn(events)) {
    if (e.event === 'play') {
      step = stepOf(e);
      going = !!step;
    } else if (e.event === 'stats') going = false;
    else if ((e.event === 'host' || e.event === 'result') && e.host && step) last.set(e.host, step);
  }
  const at = going && step ? titles.get(step) : undefined;
  const behind = at !== undefined && report.step !== at;
  const placed = (host: string, was?: HostPlace): HostPlace | undefined => {
    const id = last.get(host);
    if (!id) return was;
    const inIt: HostPlace = { host, place: 'in', step: titles.get(id) ?? id, finished: false };
    if (!was || was.place === 'not-reached') return inIt;
    if (was.place === 'failed') return was;
    return behind && id === step ? inIt : was;
  };
  const named = new Set(report.hosts.map((h) => h.host));
  return {
    ...(at !== undefined ? { step: at } : report.step ? { step: report.step } : {}),
    hosts: sorted([
      ...report.hosts.map((h) => placed(h.host, h) as HostPlace),
      ...[...last.keys()]
        .filter((h) => !named.has(h) && !except.has(h))
        .map((h) => placed(h) as HostPlace),
    ]),
  };
}

/**
 * AFS-515: the hosts each step changed, from the run's events (every segment of it). A view kept
 * just after an approval has no `changed`: it is not known until the segment after it has spoken,
 * though the segments before did say. Undefined when no result says whether it changed its host.
 */
export function changesIn(events: string): Record<string, string[]> | undefined {
  let out: Record<string, string[]> | undefined;
  let play: string | undefined;
  for (const line of events.split('\n')) {
    try {
      const e = JSON.parse(line) as {
        event?: string;
        node?: string | null;
        steps?: string[];
        host?: string;
        status?: string;
        changed?: boolean;
      };
      if (e?.event === 'play') play = e.node ?? e.steps?.at(-1);
      if (e?.event !== 'result' || typeof e.changed !== 'boolean') continue;
      out ??= {};
      const step = e.node ?? play;
      if (!step || !e.host || !e.changed || e.status !== 'ok') continue;
      out[step] = [...new Set([...(out[step] ?? []), e.host])];
    } catch {}
  }
  return out;
}

const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

/**
 * Where each host of a run is by its view: those that may be part-way through first, then those
 * not reached, then the rest in the run's order. `named`: hosts the run was for that the view may
 * not name (a run again's hosts); `titles`: the steps' titles (`titlesOf`). A step the events do
 * not name (the start, the routing plays) is not a place.
 *
 * A host in the step the run was in that has not left it is "in" it, also when its batch had not
 * begun there: the events say results, not where Ansible was about to go, so the safe word is used.
 *
 * `stopped`: the run did not go to its end (it was lost, or its late report says it stopped). A
 * summary of such a run may name no running step (a stopped run's last view); the step it was in
 * is then the last one that began (AFS-349: a host stopped in it was read as finished).
 */
export function hostPlaces(
  summary: SummaryOfPlaces | undefined,
  titles: ReadonlyMap<string, string>,
  named: readonly string[] = [],
  stopped = false,
  /**
   * AFS-517: the hosts already at an end of the flow (`endedHosts`), with the step a failed one
   * failed at: they are not in the step the others went on to.
   */
  ended: ReadonlyMap<string, { node?: string; title?: string } | undefined> = new Map(),
): LostReport {
  const s = summary ?? {};
  const hosts = [...(s.hosts ?? [])];
  const began = Object.keys(s.timings ?? {}).filter((n) => titles.has(n));
  const lastBegun = began.sort(
    (a, b) => (s.timings?.[b]?.start ?? 0) - (s.timings?.[a]?.start ?? 0),
  )[0];
  const running = s.running && titles.has(s.running) ? s.running : stopped ? lastBegun : undefined;
  const left = (node: string, host: string) =>
    [s.nodes?.[node], s.exits?.[node]]
      .flatMap((ports) => Object.values(ports ?? {}))
      .some((list) => list.includes(host));
  const start = (node: string) => s.timings?.[node]?.start ?? 0;
  const latest = (nodes: string[]) => nodes.sort((a, b) => start(b) - start(a))[0];
  const failedAt = (host: string): string | undefined => {
    const listed = s.failures?.find((f) => f.host === host);
    if (listed?.node) return listed.node;
    if (s.outcome?.[host]) return undefined;
    const unrouted = Object.entries(s.problems ?? {})
      .filter(([node, byHost]) => byHost[host] && !left(node, host) && node !== running)
      .map(([node]) => node);
    return unrouted.length ? latest(unrouted) : undefined;
  };
  const out: HostPlace[] = [];
  for (const host of hosts) {
    const failed = failedAt(host);
    if (failed) {
      out.push({ host, place: 'failed', step: titles.get(failed) ?? failed, finished: true });
      continue;
    }
    const wrong = ended.get(host);
    if (wrong) {
      const step = wrong.title ?? (wrong.node && (titles.get(wrong.node) ?? wrong.node));
      out.push({ host, place: 'failed', ...(step ? { step } : {}), finished: true });
      continue;
    }
    if (running && !ended.has(host) && !left(running, host)) {
      out.push({ host, place: 'in', step: titles.get(running) as string, finished: false });
      continue;
    }
    const changedAt = latest(
      Object.entries(s.changed ?? {})
        .filter(([node, list]) => list.includes(host) && titles.has(node))
        .map(([node]) => node),
    );
    const through = latest(
      Object.keys({ ...s.nodes, ...s.exits }).filter((n) => titles.has(n) && left(n, host)),
    );
    if (changedAt) {
      const end = s.timings?.[changedAt]?.end;
      out.push({
        host,
        place: 'changed',
        step: titles.get(changedAt) as string,
        finished: true,
        ...(end ? { at: iso(end) } : {}),
      });
    } else if (through)
      out.push({
        host,
        place: 'ran',
        step: titles.get(through) as string,
        finished: true,
        ...(s.changed ? {} : { changeUnknown: true as const }),
      });
    else out.push({ host, place: 'not-reached', finished: false });
  }
  for (const host of named)
    if (host && !hosts.includes(host)) out.push({ host, place: 'not-reached', finished: false });
  return { ...(running ? { step: titles.get(running) } : {}), hosts: sorted(out) };
}

/** One host's place in words: "changed at Apply config", "in Apply config when contact was lost". */
export function placeWords(p: HostPlace, late = false, time = ''): string {
  // AFS-515: a lost run's host that had more to do: nobody heard what happened to it since.
  const since = p.finished || late ? '' : '; what it did after that is not known';
  switch (p.place) {
    case 'in':
      return late ? `in ${p.step ?? 'a step'}` : `in ${p.step ?? 'a step'} when contact was lost`;
    case 'not-reached':
      return late ? 'not reached' : 'nothing was heard of it: whether it changed is not known';
    case 'changed':
      return `${p.step ? `changed at ${p.step}` : 'changed'}${time && ` (${time})`}${since}`;
    case 'ran':
      return `${p.step ? `through ${p.step}` : 'ran'}, ${p.changeUnknown ? 'whether it changed is not known' : 'no change reported'}${since}`;
    default:
      return p.step ? `failed at ${p.step}` : 'failed';
  }
}

/**
 * AFS-362 (R1E3-1): a report of a run that stopped short, set right by where the flow says each
 * host stopped (`stopped`: hosts that reached no end of the flow, with the step they stopped at).
 * The view's summary may not time the step a host was on its way into (a play cut in its first
 * task), so a host read as "through" the step before is not finished: it is in the step it
 * stopped at, as the run's host list says. A host changed on the way keeps its change, unfinished.
 */
export function stoppedShort(
  places: readonly HostPlace[],
  stopped: readonly { host: string; title?: string }[],
): HostPlace[] {
  const where = new Map(stopped.map((h) => [h.host, h.title] as const));
  return places.map((p) => {
    if (!p.finished || p.place === 'failed' || !where.has(p.host)) return p;
    const step = where.get(p.host);
    if (p.place === 'ran' && step) return { host: p.host, place: 'in', step, finished: false };
    return { ...p, finished: false };
  });
}

/**
 * AFS-515: how far a lost run got, by the flow: only a host at one of its ends is finished
 * (`stopped`: the others, with the step each was on its way to). The server may not have heard of
 * that step, so the report's own last step is not said when no host is in it.
 */
export function asFarAsKnown(
  report: LostReport,
  stopped: readonly { host: string; title?: string }[],
): LostReport {
  const hosts = sorted(stoppedShort(report.hosts, stopped));
  const steps = new Set(hosts.flatMap((h) => (h.place === 'in' && h.step ? [h.step] : [])));
  const step =
    !steps.size || (report.step && steps.has(report.step))
      ? report.step
      : steps.size === 1
        ? [...steps][0]
        : undefined;
  return { ...(step ? { step } : {}), hosts };
}

/**
 * The hosts that may be half changed when contact was lost: in a step, on their way to the next
 * one, or not heard of yet, as the run went on without anybody hearing of it (AFS-515, AFS-516).
 */
export const partWayHosts = (report: LostReport | undefined): string[] =>
  (report?.hosts ?? []).filter((h) => !h.finished).map((h) => h.host);

/** The hosts not finished: in progress or not reached (Run again on another worker starts with these). */
export const notFinished = (report: LostReport | undefined): string[] =>
  (report?.hosts ?? []).filter((h) => !h.finished).map((h) => h.host);

/** Each host a run changed, with when it last did (the end of that step), from its view. */
export function changedHosts(
  summary: SummaryOfPlaces | undefined,
): Map<string, string | undefined> {
  const out = new Map<string, { at?: number }>();
  for (const [node, list] of Object.entries(summary?.changed ?? {})) {
    const end = summary?.timings?.[node]?.end;
    for (const host of list) {
      const was = out.get(host);
      if (!was || (end !== undefined && (was.at === undefined || end > was.at)))
        out.set(host, end !== undefined ? { at: end } : {});
    }
  }
  return new Map([...out].map(([h, v]) => [h, v.at !== undefined ? iso(v.at) : undefined]));
}

/** The hosts both runs changed, each with when each run changed it. */
export function bothChanged(
  here: SummaryOfPlaces | undefined,
  there: SummaryOfPlaces | undefined,
): { host: string; here?: string; there?: string }[] {
  const a = changedHosts(here);
  const b = changedHosts(there);
  return [...a]
    .filter(([host]) => b.has(host))
    .map(([host, at]) => {
      const other = b.get(host);
      return { host, ...(at ? { here: at } : {}), ...(other ? { there: other } : {}) };
    });
}

/** Why a run was lost, in words: "the contact limit passed", "Dana Whitfield gave up on it". */
export function lostWords(
  lost: Pick<NonNullable<ContactRecord['lost']>, 'reason' | 'by' | 'byName' | 'worker'>,
): string {
  if (lost.reason === 'given-up') return `${lost.byName ?? lost.by ?? 'someone'} gave up on it`;
  if (lost.reason === 'revoked')
    return `its worker${lost.worker ? ` ${lost.worker}` : ''} was revoked`;
  if (lost.reason === 'stopped') return 'the server stopped while it was going';
  return 'nothing came by the contact limit';
}

/** A record kept as JSON, read leniently: a broken one is no record. */
export function contactOf(json: string | null | undefined): ContactRecord {
  if (!json) return {};
  try {
    const parsed = JSON.parse(json) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as ContactRecord) : {};
  } catch {
    return {};
  }
}
