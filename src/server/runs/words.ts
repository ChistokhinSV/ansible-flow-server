// AFS-147: how a run that ended says why, in plain words: hosts that failed and at which step,
// targets the inventory does not have, a limit that leaves no host, who stopped it and where.
import type { RunView } from '@ansible-flow/core/protocol';
import { hostNames } from '../launch/hostNames';
import { CONTROLLER_NAMES } from './controller';

/** Ansible's warning for a target the inventory does not have: the target, or undefined. */
const SKIPPED = /Could not match supplied host pattern, ignoring: (.+?)\s*$/;
/** Ansible's error when the inventory, the targets and the limit leave no host. */
/** Lines Ansible says only once it runs a play. */
export const PLAY_LINE = /^(PLAY|TASK|RUNNING HANDLER) (\[|RECAP)/;
/** The engine's client lost its connection, so what became of the container is not in its code. */
export const LOST_WIRE = /error during connect|error waiting for container/i;
/** Ansible's word that its events could not be written: the disk is full, or fails. */
export const UNRECORDED =
  /callback.*(No space left on device|Disk quota exceeded|Read-only file system|Input\/output error)/i;
export const NO_HOSTS = /leaves us with no hosts to target/i;

export function skippedTarget(line: string): string | undefined {
  return SKIPPED.exec(line)?.[1]?.trim() || undefined;
}

interface Titled {
  id: string;
  title?: string;
  key?: string;
  settings?: { inventory_target?: unknown };
  subflow?: { nodes?: Titled[] };
}

/** A step's title by its id, inner levels too. */
export function titleOf(nodes: readonly Titled[], id: string | undefined): string | undefined {
  if (!id) return undefined;
  for (const n of nodes) {
    if (n.id === id) return n.title || n.key;
    const inner = titleOf(n.subflow?.nodes ?? [], id);
    if (inner) return inner;
  }
  return undefined;
}

/**
 * AFS-205: a step by its path from the top level: "Pre-checks › Read device status" for a step
 * inside a subflow (a pause there says where it is); undefined when the flow does not have it.
 */
export function pathOf(nodes: readonly Titled[], id: string | undefined): string | undefined {
  if (!id) return undefined;
  for (const n of nodes) {
    if (n.id === id) return n.title || n.key;
    const inner = pathOf(n.subflow?.nodes ?? [], id);
    if (inner) return `${n.title || n.key} › ${inner}`;
  }
  return undefined;
}

/** A step's title from its play's name ("[key] Title"). */
export const playTitle = (play: string): string => play.replace(/^\[[^\]]*\]\s*/, '') || play;

/**
 * The step a pause is at: by its path as the run's record keeps it ("Pre-checks › Read facts")
 * when the record is of this pause. The record and the pause come apart: a record of the pause
 * before must not name its step for this one, where the answer would run another.
 */
export function pauseTitle(play: string | undefined, kept: string | undefined): string {
  const title = play ? playTitle(play) : '';
  if (!title) return kept ?? '';
  return kept === title || kept?.endsWith(` › ${title}`) ? kept : title;
}

/**
 * AFS-205: a step-by-step run's own lines in its output, in the pages' words. The designer before
 * 1.1.0 wrote "AFD: paused before [key] Title (2 host(s)); waiting for the driver"; later ones
 * write the plain line themselves. Other lines are returned as they are.
 */
export function plainStepLine(text: string): string {
  const paused =
    /AFD: paused before (?:\[[^\]]*\]\s*)?(.*) \((\d+) host\(s\)\); waiting for the driver/.exec(
      text,
    );
  if (paused) {
    const n = Number(paused[2]);
    return `Paused before ${paused[1]}: ${n === 1 ? '1 host waits' : `${n} hosts wait`} for Step, Continue or Stop`;
  }
  const timeout = /AFD: nobody answered within (\d+) s; the run stops/.exec(text);
  if (timeout) return `Nobody answered the pause for ${timeout[1]} s: the run stops here`;
  return text;
}

const list = (names: readonly string[]) =>
  names.length > 5
    ? `${names.slice(0, 5).join(', ')} and ${names.length - 5} more`
    : names.join(', ');

/** Why a run reached no host: the limit, the targets the inventory lacks, or an empty inventory. */
export function noHostWhy(run: {
  targets: readonly string[];
  limit?: string | undefined;
  inventory?: string | undefined;
  /** The names Ansible said it does not know. */
  skipped?: readonly string[];
  /** The hosts it was held to: run again for some, or devices picked. */
  limitHosts?: readonly string[] | undefined;
}): string {
  const inventory = run.inventory ? `the inventory ${run.inventory}` : 'the inventory';
  const skipped = run.skipped ?? [];
  // A limit that only names targets of the run leaves those, and they had no host.
  const limited = run.limit ? hostNames(run.limit) : [];
  const named = limited.length > 0 && limited.every((n) => run.targets.includes(n));
  if (run.limit && !named && run.targets.some((n) => !skipped.includes(n)))
    return `No host ran: the limit ${run.limit} matched none of the targets (${list(run.targets)}) in ${inventory}`;
  if (!run.targets.length) return 'No host ran: the flow has no targets';
  // AFS-571: only a name Ansible does not know is not there; a group without hosts is.
  const held = run.limitHosts?.length ? run.limitHosts : named ? limited : undefined;
  const asked = held ?? run.targets;
  const gone = asked.filter((n) => skipped.includes(n));
  const rest = asked.filter((n) => !skipped.includes(n));
  const is = (names: readonly string[]) => (names.length === 1 ? 'is' : 'are');
  if (run.limitHosts?.length && gone.length)
    return `No host ran: ${list(gone)} ${is(gone)} not in ${inventory}`;
  if (held && !held.every((n) => run.targets.includes(n)))
    return `No host ran: none of the devices it was held to (${list(held)}) is one of the targets in ${inventory}`;
  if (!rest.length)
    return `No host ran: none of the targets (${list(run.targets)}) is in ${inventory}`;
  const empty = `${list(rest)} ${rest.length === 1 ? 'has' : 'have'} no hosts`;
  return gone.length
    ? `No host ran: ${list(gone)} ${is(gone)} not in ${inventory}, and ${empty} there`
    : `No host ran: ${empty} in ${inventory}`;
}

/** Whether the words of `noHostWhy` already name all of these as not in the inventory. */
export const saysMissing = (error: string, gone: readonly string[]): boolean =>
  gone.length <= 5 &&
  /^No host ran: (.* (is|are) not in |none of the targets \(.*\) is in )/.test(error) &&
  gone.every((n) => error.includes(n));

/** AFS-167: what ansible-playbook's exit codes mean. */
export const EXIT_CODES: Readonly<Record<number, string>> = {
  1: 'Ansible stopped on an error',
  2: 'One or more hosts failed',
  3: 'One or more hosts could not be reached',
  4: 'Ansible could not read the playbook or the inventory, or found no host to run on',
  5: 'Ansible was given options it does not accept',
  99: 'The run was interrupted',
  137: 'Ansible was killed',
  143: 'Ansible was told to end',
  250: 'Ansible stopped on an unexpected error',
};

/** AFS-571: "fw-01: non-zero return code" of a failed task's line, whose rest is its whole result. */
function plainFatal(line: string | undefined): string | undefined {
  const at = /^fatal: \[([^\]]+)\]: FAILED! => \{.*?"msg": "((?:[^"\\]|\\.)+)"/s.exec(line ?? '');
  return at ? `${at[1]}: ${at[2]?.replace(/\\n/g, ' ').replace(/\\(["\\])/g, '$1')}` : line;
}

/**
 * AFS-167: "One or more hosts could not be reached: fatal: [sw-edge-01]: UNREACHABLE! (Ansible
 * ended with code 3)". The meaning of the code, and Ansible's last error line, which names the
 * host or the file, when there is one. AFS-516: not for a code that something outside Ansible gave
 * it (interrupted, killed): what it said last is then no reason, often a failure the flow handled.
 */
export function exitWords(rc: number | undefined, error?: string): string {
  const outside = rc === 99 || (rc !== undefined && rc > 127 && rc < 250);
  const said = outside
    ? undefined
    : plainFatal(error?.replace(/^(ERROR!|\[?error\]?:?)\s*/i, '').trim());
  const code =
    rc === undefined ? 'Ansible ended without an exit code' : `Ansible ended with code ${rc}`;
  const meaning = rc === undefined ? undefined : EXIT_CODES[rc];
  if (!meaning) return said ? `${code}: ${said}` : code;
  return `${meaning}${said ? `: ${said}` : ''} (${code})`;
}

/**
 * AFS-170: " (Ansible ended with code 2: one or more hosts failed)", after the hosts that failed;
 * nothing without a code.
 */
function codeAfter(rc: number | undefined, unreachable = false): string {
  if (rc === undefined) return '';
  // Ansible ends with 4 when hosts could not be reached, too, and with 2 when the flow's outcome
  // play failed them for it (AFS-256): that is what it meant here.
  const meaning = unreachable && (rc === 4 || rc === 2) ? EXIT_CODES[3] : EXIT_CODES[rc];
  const lower = meaning?.startsWith('Ansible ')
    ? meaning
    : meaning && `${meaning.charAt(0).toLowerCase()}${meaning.slice(1)}`;
  const words = lower ? `: ${lower}` : '';
  return ` (Ansible ended with code ${rc}${words})`;
}

/** With what a newer designer says of a step that has a target of its own. */
type Summary = NonNullable<RunView['summary']> & { targetFailed?: Record<string, string[]> };

/** The steps, inner ones too, whose own target (or their subflow's) is the controller. */
function controllerStepIds(nodes: readonly Titled[], around = false, out = new Set<string>()) {
  for (const n of nodes) {
    const target = n.settings?.inventory_target;
    const here =
      typeof target === 'string' && target ? CONTROLLER_NAMES.has(target.trim()) : around;
    if (here) out.add(n.id);
    if (n.subflow?.nodes) controllerStepIds(n.subflow.nodes, here, out);
  }
  return out;
}

/**
 * The steps inside a subflow whose target's hosts go through it themselves: the controller leaves
 * those by their ports too, and is no device for it. A designer before 2.0 has no `target_mode`.
 */
function ownWaySteps(nodes: readonly Titled[], own: ReadonlySet<string>, inside = false): string[] {
  return nodes.flatMap((n) => {
    const target = n.settings?.inventory_target;
    const mode = String((n.settings as { target_mode?: unknown } | undefined)?.target_mode ?? '');
    const here = target ? own.has(n.id) && /^(play|job)$/.test(mode) : inside;
    return [...(inside ? [n.id] : []), ...ownWaySteps(n.subflow?.nodes ?? [], own, here)];
  });
}

/** The steps where these hosts had a problem, by title. */
const titlesAt = (s: Summary, nodes: readonly Titled[], hosts: readonly string[]) => [
  ...new Set(
    [
      ...s.failures.filter((f) => hosts.includes(f.host)).map((f) => f.node),
      ...Object.entries(s.problems ?? {})
        .filter(([, byHost]) => hosts.some((h) => byHost[h]))
        .map(([node]) => node),
    ]
      .map((id) => titleOf(nodes, id))
      .filter((t): t is string => !!t),
  ),
];

/**
 * The controller, where it only did steps of its own: it went on from none, and what went wrong on
 * it was at one of those. A run on localhost alone, or that starts there too, has it as a device.
 */
function asideIn(s: Summary, nodes: readonly Titled[]): string[] {
  const names = s.hosts.filter((h) => CONTROLLER_NAMES.has(h));
  if (!names.length || names.length === s.hosts.length) return [];
  const own = controllerStepIds(nodes);
  if (!own.size) return [];
  const through = new Set(ownWaySteps(nodes, own));
  const at = (h: string) => [
    ...s.failures.filter((f) => f.host === h).map((f) => f.node ?? ''),
    ...Object.entries(s.problems ?? {})
      .filter(([, byHost]) => byHost[h])
      .map(([node]) => node),
    ...Object.entries(s.targetFailed ?? {})
      .filter(([, hosts]) => hosts.includes(h))
      .map(([node]) => node),
  ];
  return names.filter(
    (h) =>
      !Object.entries(s.nodes ?? {}).some(
        ([node, ports]) =>
          !through.has(node) && Object.values(ports).some((list) => list.includes(h)),
      ) && at(h).every((node) => own.has(node)),
  );
}

/**
 * "1 of 4 hosts failed at Pre-checks (Ansible ended with code 2: one or more hosts failed)": a run
 * whose hosts failed, in words.
 */
export function failedWhy(
  view: RunView,
  nodes: readonly Titled[],
  rc: number | undefined,
  error?: string,
): string {
  const s = view.summary as Summary | undefined;
  const code = exitWords(rc, error);
  if (!s) return code;
  const failed = new Set([
    ...Object.keys(s.outcome),
    ...s.failures.map((f) => f.host),
    ...s.unreachable,
    // The step's own target failed: the devices that arrived there leave by its fail port.
    ...Object.values(s.targetFailed ?? {}).flat(),
  ]);
  // AFS-571: the controller did a step of its own beside the devices: named, not counted as one.
  const beside = asideIn(s, nodes);
  const besideFailed = beside.filter((h) => failed.delete(h));
  if (!failed.size) {
    if (!besideFailed.length) return code;
    const where = titlesAt(s, nodes, besideFailed);
    return `The controller (${list(besideFailed)}) failed${where.length ? ` at ${list(where)}` : ''}${codeAfter(rc)}`;
  }
  // AFS-256: a host the outcome play failed because Ansible could not reach it (an unreachable
  // port that is not enabled) was not reached: its problems say UNREACHABLE and nothing else.
  const problemsOf = (host: string) =>
    Object.values(s.problems ?? {}).flatMap((byHost) => (byHost[host] ? [byHost[host]] : []));
  const unreachable = new Set(
    [...failed].filter(
      (h) =>
        s.unreachable.includes(h) ||
        (!s.failures.some((f) => f.host === h) &&
          problemsOf(h).length > 0 &&
          problemsOf(h).every((p) => p.status === 'unreachable')),
    ),
  );
  const failedOnly = new Set([...failed].filter((h) => !unreachable.has(h)));
  const steps = [
    ...new Set(
      [
        ...s.failures.filter((f) => failedOnly.has(f.host)).map((f) => f.node),
        // A problem a step rescued into a port counts where the host then failed.
        ...Object.entries(s.problems ?? {})
          .filter(([, hosts]) => Object.keys(hosts).some((h) => failedOnly.has(h)))
          .map(([node]) => node),
      ]
        .map((id) => titleOf(nodes, id))
        .filter((t): t is string => !!t),
    ),
  ];
  const total = Math.max(s.hosts.length - beside.length, failed.size);
  const where = titlesAt(s, nodes, besideFailed);
  const onIt = besideFailed.length
    ? `, and the controller (${list(besideFailed)})${where.length ? ` at ${list(where)}` : ''}`
    : '';
  const of = (n: number) => `${n} of ${total} ${total === 1 ? 'host' : 'hosts'}`;
  const at = steps.length ? ` at ${list(steps)}` : '';
  // Only unreachable hosts: that, with their names, says more than "failed".
  if (!failedOnly.size)
    return `${of(unreachable.size)} could not be reached: ${list([...unreachable])}${codeAfter(rc, true)}`;
  const notReached = unreachable.size
    ? `, ${unreachable.size} could not be reached (${list([...unreachable])})`
    : '';
  // With 4, Ansible says that a host could not be reached, when the run knows of one.
  return `${of(failedOnly.size)} failed${at}${onIt}${notReached}${codeAfter(rc, rc === 4 && unreachable.size > 0)}`;
}

/** "Stopped by Dana Whitfield during Upgrade", from the worker's "Stopped on request …". */
export function stoppedBy(error: string | undefined, who: string | undefined): string | undefined {
  if (!who || !error?.startsWith('Stopped on request')) return error;
  return `Stopped by ${who}${error.slice('Stopped on request'.length)}`;
}

/**
 * AFS-153: a run's state in the words the pages use (went well, stopped), for whatever tells it
 * outside a page: search, mails, messages.
 */
export const STATE_WORDS: Record<string, string> = {
  queued: 'queued',
  running: 'running',
  waiting: 'waiting for a decision',
  succeeded: 'went well',
  failed: 'failed',
  cancelled: 'stopped',
  lost: 'lost',
};

/** A state in words; an unknown one as it is. */
export const stateWord = (state: string): string => STATE_WORDS[state] ?? state;

/**
 * Why a run, or its next part, did not begin. "Nothing ran on any device" is said only of a run
 * that never had a part before (`later`: it had, so devices may be changed already).
 */
export const notBegun = (why: string, later: boolean, first?: string): string =>
  later
    ? `Stopped before its next part: ${why}. What the parts before it did stands, and nothing after them ran. ${first ? `${first} and look` : 'Look'} at their results before you run it again`
    : `Not started: ${why}, so nothing ran on any device. ${first ? `${first}, then run` : 'Run'} it again`;

/**
 * AFS-571: Ansible gave up by itself before a task started on any device (variables it cannot
 * decrypt, say): its events have a play, and no host that started or answered. Of one that was
 * killed nothing is said: its last lines may not have been written.
 */
export function beforeAnyTask(events: string, rc: number | undefined): boolean {
  if (rc === undefined || rc === 0 || rc >= 99) return false;
  const kinds = new Set([...events.matchAll(/"event":\s*"(\w+)"/g)].map((m) => m[1]));
  return kinds.has('play') && !['host', 'result', 'inputs', 'pause'].some((k) => kinds.has(k));
}
