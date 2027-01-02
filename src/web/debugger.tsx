// AFS-179: a debug run's debugger, in the views of the debug workbench (workbench.tsx, AFS-265):
// why it paused (the reason line), Continue, Step, Retry and Stop, the hosts the pause holds (the
// first failed or matching chosen), the chosen host's variables by scope (opened lazily, Facts on
// request), Watch with "compare across hosts", the pause points and failure filters, and the Debug
// Console (Evaluate, log point lines). The answers come from the run itself
// (POST /runs/:id/inspect), masked there: a masked value says why, never its size.
// Only who launched the run (and administrators) drive it and see values; others watching see the
// reason line and who it waits for, and an operator of the flow has Stop (AFS-253).
// AFS-250: watches are kept by the server for each person (not by the browser).
import { modelOf } from '@ansible-flow/core/flow/model';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import {
  type FailureFilters,
  type InspectAnswer,
  type InspectArgs,
  type InspectOp,
  type MaskKind,
  type PointLog,
  type PointSpec,
  pointNode,
  type StepCommand,
  type StepPause,
  stepPath,
  type VarEntry,
  type VarScope,
} from '@ansible-flow/core/run/step';
import {
  type KeyboardEvent,
  type Ref,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { pauseTitle } from '../server/runs/words';
import { ApiError, api, type Run } from './api';
import { behindSince } from './behind';
import { ask } from './confirm';
import { refusedNow } from './refused';
import {
  type ShownStep,
  StepWords,
  stepKey,
  stepLine,
  stepName,
  stopsIn,
  stopsOthers,
} from './stepBar';
import { typingInField } from './typing';
import { Icon, Time } from './ui';
import { debugStopQuestion, stepAsk } from './viewerRuns';

/** A masked value's reason in words (never its size). */
export const MASK_WORDS: Record<MaskKind, string> = {
  vault: 'vault',
  no_log: 'no_log',
  credential: 'credential',
  external: 'external secret',
  name: 'secret-looking name',
};

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "a, b, c and 2 more": hosts named in a line, the first few. */
export function someHosts(hosts: readonly string[], shown = 3): string {
  if (hosts.length <= shown + 1) return hosts.join(', ');
  return `${hosts.slice(0, shown).join(', ')} and ${hosts.length - shown} more`;
}

/** What the reason line knows besides the pause: all the hosts the pause holds, the point's hits. */
export interface ReasonContext {
  /** AFS-249: every host the pause holds (after a Retry the run names only the retried ones). */
  hosts?: readonly string[];
  /** AFS-249: the pause point's "after N arrivals". */
  hits?: number;
  /** AFS-333: the remote worker the run pauses on (none: the server). */
  worker?: string;
}

/** AFS-310: the first sentence of an explanation, without its asides, at most `room` characters. */
export function briefly(text: string, room = 90): string {
  const first = (text.split(/(?<=[.!?])\s/)[0] ?? text)
    .replace(/\s*\([^)]*\)/g, '')
    .replace(/[.!?]$/, '')
    .trim();
  if (first.length <= room) return first;
  const cut = first.slice(0, room - 1);
  return `${cut.slice(0, cut.lastIndexOf(' ') > room / 2 ? cut.lastIndexOf(' ') : cut.length)}…`;
}

/**
 * The reason line: the step, the count of hosts and why it paused (pause point, step, condition,
 * failure, unreachable), and when it stops by itself. AFS-249: a condition names the hosts it held
 * on; a point that only counts arrivals says so (not "condition held on 0 hosts").
 */
export function reasonLine(
  pause: StepPause,
  title: string,
  nowMs: number,
  context: ReasonContext = {},
): string {
  const all = Math.max(pause.hosts.length, context.hosts?.length ?? 0);
  const point = context.hits
    ? `pause point, after ${plural(context.hits, 'arrival')}`
    : 'pause point';
  let why: string;
  if (pause.kind === 'failure') {
    const failed = pause.failed ?? [];
    const unreachable = failed.filter((f) => f.unreachable).length;
    const words =
      unreachable === failed.length && unreachable > 0
        ? `${unreachable} of ${plural(all, 'host')} unreachable`
        : unreachable
          ? `${failed.length - unreachable} of ${plural(all, 'host')} failed, ${unreachable} unreachable`
          : `${failed.length} of ${plural(all, 'host')} failed`;
    why = `${words} (attempt ${pause.attempt ?? 1})`;
  } else if (pause.kind === 'condition' && pause.matched?.length)
    why = `condition held on ${someHosts(pause.matched)} (${pause.matched.length} of ${plural(all, 'host')})`;
  else if (pause.kind === 'point' || pause.kind === 'condition')
    why = `${point} · ${plural(all, 'host')}`;
  else why = `step · ${plural(all, 'host')}`;
  // The engine's words at a failure pause: "Paused after X: 1 of 4 hosts failed (attempt 2)".
  // AFS-333: a run on a remote worker says which ("Paused before X on dc-east-1").
  const on = context.worker ? ` on ${context.worker}` : '';
  const where =
    pause.kind === 'failure'
      ? `Paused after ${title}${on}: ${why}`
      : `Paused before ${title}${on} · ${why}`;
  // AFS-304: a failure pause that cannot be retried says why here, not only in Retry's tooltip.
  // AFS-310: briefly (its first sentence, without the asides), so the line stays one line; the
  // whole of it is the line's tooltip and Retry's.
  const noRetry =
    pause.kind === 'failure' && pause.retryRefused
      ? ` · no Retry: ${briefly(pause.retryRefused)}`
      : '';
  return `${where}${noRetry} · stops by itself in ${stopsIn(pause, nowMs)}`;
}

/**
 * What the engine says of a run stopped at a step boundary. At a failure pause (`after`) it names
 * the hosts that failed the step and the others, which stopped after it (typed loosely: older
 * engines send only the node, the hosts and the reason).
 */
export type StoppedAt = {
  node: string;
  hosts: string[];
  reason: 'driver' | 'timeout';
  after?: boolean;
  failed?: (string | { host: string; unreachable?: boolean })[];
};

/**
 * "Stopped after Push baseline · 1 host failed, 3 stopped after it" (or "before X · 4 hosts").
 * AFS-297: a host that could not be reached is said so, not failed: the engine names it among the
 * failed ones only by name, so `unreachable` says which (from the pause before, or the run's view).
 */
export function stoppedLine(
  stopped: StoppedAt,
  title: string,
  unreachable: Iterable<string> = [],
): string {
  const out = new Set(unreachable);
  for (const f of stopped.failed ?? []) if (typeof f !== 'string' && f.unreachable) out.add(f.host);
  const failed = (stopped.failed ?? []).map((f) => (typeof f === 'string' ? f : f.host));
  const by = stopped.reason === 'timeout' ? ' (nobody answered the pause)' : '';
  if (stopped.after) {
    // AFS-322: a host Ansible could not reach at the step is said so, also when the engine names
    // it among the hosts that went on (by the step's unreachable port, wired or not).
    const rest = stopped.hosts.filter((h) => !failed.includes(h) && !out.has(h));
    const lost = [...new Set([...failed, ...stopped.hosts])].filter((h) => out.has(h)).length;
    const bad = failed.filter((h) => !out.has(h)).length;
    const parts = [
      ...(bad ? [`${plural(bad, 'host')} failed`] : []),
      ...(lost ? [bad ? `${lost} unreachable` : `${plural(lost, 'host')} unreachable`] : []),
      ...(rest.length ? [`${rest.length} stopped after it`] : []),
    ];
    return `Stopped after ${title}${parts.length ? ` · ${parts.join(', ')}` : ''}${by}`;
  }
  return `Stopped before ${title} · ${plural(stopped.hosts.length, 'host')}${by}`;
}

/** AFS-297: the hosts that could not be reached at a step, as its pauses and the run's view say. */
export function unreachableAt(
  node: string,
  paused: ReadonlyMap<string, ReadonlySet<string>>,
  problems?: Readonly<Record<string, Readonly<Record<string, { status: string }>>>>,
): string[] {
  const viewed = Object.entries(problems?.[node] ?? {})
    .filter(([, p]) => p.status === 'unreachable')
    .map(([host]) => host);
  return [...new Set([...(paused.get(node) ?? []), ...viewed])];
}

/** The host the picker starts at: the first failed, else the first matching, else the first. */
export function firstHost(pause: StepPause): string | undefined {
  return pause.failed?.[0]?.host ?? pause.matched?.[0] ?? pause.hosts[0];
}

/** The hosts a pause names, failed and matched first (`held`: all it holds, AFS-249). */
export function hostOrder(
  pause: StepPause,
  held: readonly string[] = [],
): { host: string; note?: string }[] {
  const failed = new Map((pause.failed ?? []).map((f) => [f.host, f]));
  const matched = new Set(pause.matched ?? []);
  const rank = (h: string) => (failed.has(h) ? 0 : matched.has(h) ? 1 : 2);
  const all = [...new Set([...(pause.failed ?? []).map((f) => f.host), ...pause.hosts, ...held])];
  return all
    .sort((a, b) => rank(a) - rank(b))
    .map((host) => {
      const f = failed.get(host);
      const note = f
        ? f.unreachable
          ? 'unreachable'
          : 'failed'
        : matched.has(host)
          ? 'matched'
          : undefined;
      return note ? { host, note } : { host };
    });
}

/**
 * An expression as the run takes it: without the {{ }} around it. AFS-249: braces typed on one
 * side only ("{{ foo(") go too, so the run answers about the expression, not the braces.
 */
export function bare(expr: string): string {
  let e = expr.trim();
  const opens = e.startsWith('{{');
  const closes = e.endsWith('}}');
  if (opens) e = e.slice(2);
  if (closes && (opens || !e.includes('{{'))) e = e.slice(0, -2);
  return e.trim();
}

/**
 * AFS-314: what Watch says when it dropped braces typed on one side only ("{{ broken"), which it
 * did without a word: the expression it watches instead.
 */
export function watchNote(text: string, doing = 'Watching'): string | undefined {
  const e = text.trim();
  const opens = e.startsWith('{{');
  const closes = e.endsWith('}}');
  const expr = bare(e);
  if (!expr || opens === closes) return undefined;
  return `${doing} ${expr}: the ${opens ? '{{' : '}}'} without its ${opens ? '}}' : '{{'} was left out. Type an expression without {{ }}.`;
}

/** AFS-249: a template's text, as the run sends it ({__afd__: 'template', text}) or plain. */
const templateText = (v: unknown): string =>
  v && typeof v === 'object' && 'text' in v
    ? String((v as { text?: unknown }).text ?? '')
    : String(v ?? '');

/** "64 KB", "168.9 KB", "900 bytes". */
export function sizeWords(bytes: number): string {
  if (bytes < 1024) return plural(bytes, 'byte');
  const kb = bytes / 1024;
  if (kb < 1024) return `${Number.isInteger(kb) ? kb : kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
}

/** A value as the panel shows it: masked parts say why, other markers say what they are. */
export function shownValue(value: unknown): string {
  const marker = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(marker);
    if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      if (o.__afd__ === 'masked') return `masked: ${MASK_WORDS[o.masked as MaskKind] ?? o.masked}`;
      if (o.__afd__ === 'template') return `${String(o.text ?? '')} (template, not rendered)`;
      if (typeof o.__afd__ === 'string') return `(${o.__afd__})`;
      return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, marker(x)]));
    }
    return v;
  };
  const shown = marker(value);
  return typeof shown === 'string' ? JSON.stringify(shown) : (JSON.stringify(shown) ?? 'null');
}

/** One variable's value in words: masked, cut, a container's count, or the value. */
export function entryText(e: VarEntry | InspectAnswer): string {
  if (e.masked) return `masked: ${MASK_WORDS[e.masked] ?? e.masked}`;
  if ('type' in e && e.type === 'template')
    return `${templateText(e.value)} (template, not rendered)`;
  if ((e.type === 'dict' || e.type === 'list') && e.value === undefined)
    return `${e.type === 'dict' ? '{…}' : '[…]'} ${plural(e.count ?? 0, 'item')}`;
  // A scope's list names and sizes its variables without their values.
  if (e.value === undefined && e.type && e.type !== 'null')
    return e.size !== undefined ? `${e.type}, ${e.size} bytes` : e.type;
  const text = shownValue(e.value);
  // AFS-249: `cut` is the whole value's size; what is shown is its start.
  if (!e.cut) return text;
  const shown = new TextEncoder().encode(
    typeof e.value === 'string' ? e.value : (JSON.stringify(e.value) ?? ''),
  ).length;
  return `${text}… (cut at ${sizeWords(shown)} of ${sizeWords(e.cut)})`;
}

const NOT_CLOSED = 'Not a complete expression: a bracket or a quote is not closed';

/**
 * AFS-249: the run's refusal and error words as the Debug Console and Watch say them: "lookups are
 * not allowed in the debugger"; an expression left open is said so, not by the closing braces the
 * run added. AFS-288: "the debugger", not "Evaluate": no control is called that.
 */
export function evalWords(error: string): string {
  const said = error.trim();
  if (
    /^(lookup|query|q)(\(\))? is not allowed\b/i.test(said) ||
    /\blookups? (are|is) not allowed/i.test(said)
  )
    return 'lookups are not allowed in the debugger';
  if (/^Write an expression without/i.test(said))
    return 'The debugger takes an expression: {% %} statements are not allowed';
  const open = /^Not a Jinja expression: ([\s\S]*)$/.exec(said);
  if (open) {
    const why = open[1] ?? '';
    if (/unexpected '\}'|unexpected (the )?end\b|end of template|expected token/i.test(why))
      return NOT_CLOSED;
    return `Not a Jinja expression: ${why}`;
  }
  if (/^an? (bracket|quote|brace) \(.{1,3}\) is not closed/i.test(said)) return NOT_CLOSED;
  return said
    .replace(/ while debugging(: it can read or run things)?/, ' in the debugger')
    .replace(/ in Evaluate\b/, ' in the debugger');
}

/**
 * AFS-258: an expression that cannot be read (a bracket or a quote left open, not Jinja) is a
 * mistake in it, not a refusal: said without "Refused:".
 */
export const syntaxError = (error: string): boolean =>
  /^(Not a Jinja expression|Not a complete expression)\b/.test(evalWords(error));

/** An evaluate's or a watch's answer in words: refused, timed out, an error, or the value. */
export function answerText(a: InspectAnswer): { text: string; bad?: boolean } {
  if (a.error && syntaxError(a.error)) return { text: evalWords(a.error), bad: true };
  if (a.refused)
    return {
      text: `Refused: ${a.error ? evalWords(a.error) : 'not allowed in the debugger'}`,
      bad: true,
    };
  if (a.timeout) return { text: 'Took longer than 2 s: stopped', bad: true };
  if (a.error) return { text: `Error: ${evalWords(a.error)}`, bad: true };
  return { text: entryText(a) };
}

/** A watch's answers grouped by value: "compare across hosts". */
export function compareHosts(
  results: readonly (InspectAnswer & { host: string })[],
): { value: string; hosts: string[] }[] {
  const groups = new Map<string, string[]>();
  for (const r of results) {
    const value = answerText(r).text;
    groups.set(value, [...(groups.get(value) ?? []), r.host]);
  }
  return [...groups].map(([value, hosts]) => ({ value, hosts }));
}

const isContainer = (e: VarEntry) => e.type === 'dict' || e.type === 'list';
const PAGE = 100;
/**
 * AFS-249: the engine's own variables (afd_repo_root and the like) are not the step's inputs or
 * the flow's data: not listed there. AFS-258: nor the host's variables (afd_inputs).
 */
export const internalName = (scope: VarScope | undefined, name: string | number) =>
  (scope === 'inputs' || scope === 'flow' || scope === 'host') &&
  typeof name === 'string' &&
  /^afd_/.test(name);

/** AFS-258: a scope's name, where a kept answer has only its id. */
export const SCOPE_NAMES: Record<VarScope, string> = {
  inputs: 'Step inputs',
  host: 'Host variables',
  flow: 'Flow data',
  facts: 'Facts',
};
/** The variables of a scope or container as the panel lists them. */
const listed = (scope: VarScope, path: readonly unknown[], items: VarEntry[]) =>
  path.length ? items : items.filter((e) => !internalName(scope, e.name));

type Ask = (op: InspectOp, args: InspectArgs) => Promise<InspectAnswer | undefined>;

/**
 * AFS-288: the scopes and variables opened in Variables, by scope and path, per run: they stay
 * open from one pause to the next (Step, Continue), as in VS Code, and are read again there.
 */
const openedKept = new Map<string, Set<string>>();
export const openedIn = (run: string): Set<string> => {
  const had = openedKept.get(run);
  if (had) return had;
  const set = new Set<string>();
  openedKept.set(run, set);
  return set;
};
const openKey = (scope: VarScope, path: readonly (string | number)[]) =>
  [scope, ...path.map(String)].join('\u0000');

/** One variable, its items read when it is opened. */
function VarRow({
  entry,
  scope,
  path,
  inspect,
  opened,
}: {
  entry: VarEntry;
  scope: VarScope;
  path: (string | number)[];
  inspect: Ask;
  opened?: Set<string> | undefined;
}) {
  if (!isContainer(entry) || entry.masked || !entry.count)
    return (
      <li className="dbg-var">
        <span className="dbg-name">{String(entry.name)}</span>
        <span className={entry.masked ? 'dbg-value dbg-masked' : 'dbg-value'}>
          {entryText(entry)}
        </span>
      </li>
    );
  return (
    <li className="dbg-var">
      <Items
        label={String(entry.name)}
        summary={entryText(entry)}
        scope={scope}
        path={[...path, entry.name]}
        inspect={inspect}
        opened={opened}
      />
    </li>
  );
}

/** A scope or a container: its items, a page at a time, read the first time it opens. */
function Items({
  label,
  summary,
  scope,
  path,
  inspect,
  first,
  opened,
}: {
  label: string;
  summary?: string;
  scope: VarScope;
  path: (string | number)[];
  inspect: Ask;
  first?: VarEntry[];
  /** AFS-288: what is open, kept for the next pause; none: each starts closed. */
  opened?: Set<string> | undefined;
}) {
  const [items, setItems] = useState<VarEntry[] | undefined>(first);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string>();
  const key = openKey(scope, path);
  const [openAtFirst] = useState(() => !!opened?.has(key));
  // One first read, however many times the browser says the box opened.
  const asked = useRef(false);
  const read = async (start: number) => {
    if (!start) {
      if (asked.current) return;
      asked.current = true;
    }
    const a = await inspect('vars', { scope, path, start, count: PAGE });
    if (!a || a.error) asked.current = false;
    if (!a) return;
    if (a.error) return setError(a.error);
    setItems((had) => [...(start ? (had ?? []) : []), ...(a.children ?? [])]);
    setMore(!!a.more);
  };
  // AFS-288: open since an earlier pause: read at once (a details drawn open says no toggle).
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when drawn
  useEffect(() => {
    if (openAtFirst && !items) void read(0);
  }, []);
  return (
    <details
      open={openAtFirst || undefined}
      onToggle={(e) => {
        const open = (e.currentTarget as HTMLDetailsElement).open;
        if (open) opened?.add(key);
        else opened?.delete(key);
        if (open && !items) void read(0);
      }}
    >
      <summary>
        <span className="dbg-name">{label}</span>
        {summary && <span className="dbg-value muted"> {summary}</span>}
      </summary>
      {error && <p className="bad-text small">{error}</p>}
      {items && (
        <ul className="dbg-vars">
          {listed(scope, path, items).length === 0 && (
            <li className="muted small">
              {scope === 'facts' && !path.length
                ? 'No facts for this host yet: a step that gathers facts reads them'
                : 'Nothing here'}
            </li>
          )}
          {listed(scope, path, items).map((e) => (
            <VarRow
              key={String(e.name)}
              entry={e}
              scope={scope}
              path={path}
              inspect={inspect}
              opened={opened}
            />
          ))}
        </ul>
      )}
      {more && (
        <button type="button" className="link" onClick={() => void read(items?.length ?? 0)}>
          Show more
        </button>
      )}
    </details>
  );
}

/**
 * AFS-250: 1.2.0-rc.1 kept watches in the browser, where the next person signed in found them and
 * ran them in their own name. The server keeps them per person now; the browser's copy goes.
 */
const OLD_WATCH_KEY = (run: Run) => `afs.watch.${run.project}.${run.flow.file}`;
function forgetBrowserWatches(run: Run) {
  try {
    window.localStorage.removeItem(OLD_WATCH_KEY(run));
  } catch {
    // Nothing kept there.
  }
}

/** AFS-249: the settings of the pause point at a step (its hits), when the run has one. */
function pointAt(points: readonly PointSpec[] | undefined, node: string) {
  const p = points?.find((x) => pointNode(x) === node);
  return p && typeof p !== 'string' ? p : undefined;
}

/**
 * AFS-258: the titles of a run's steps by node id ("Pre-checks › Read device status" inside a
 * subflow), from the flow at the run's commit, read once there are log lines to name. Someone who
 * may not read the flow gets none: the lines then say "Log point".
 */
export function useStepNames(
  run: Pick<Run, 'project' | 'flow' | 'commit'>,
  wanted: boolean,
): ReadonlyMap<string, string> {
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map());
  const { project, commit } = run;
  const file = run.flow.file;
  useEffect(() => {
    // AFS-316: the flow's page gives the workbench a run with no project for a moment (the run it
    // showed is gone, the new one not read yet): no flow to ask for then.
    if (!wanted || !project || !file) return;
    let live = true;
    api.flowView(project, file, commit).then(
      (v) => {
        if (!live || !v.snapshot.doc) return;
        const model = modelOf(v.snapshot.doc as unknown as FlowDocument);
        setNames(new Map([...model.nodes.keys()].map((id) => [id, stepPath(model, id)])));
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [wanted, project, file, commit]);
  return names;
}

/** The log points' lines, newest last: the step, the host, the message or why it failed. */
export function LogLines({
  logs,
  names,
}: {
  logs: readonly PointLog[];
  names?: ReadonlyMap<string, string>;
}) {
  if (!logs.length) return null;
  return (
    <div className="debug-logs" data-debug-logs>
      <h3>Log points</h3>
      <ul className="dbg-vars">
        {logs.map((l, i) => (
          <li
            // biome-ignore lint/suspicious/noArrayIndexKey: lines come in order and never move
            key={i}
            className="dbg-var"
          >
            <span className="dbg-name">
              {names?.get(l.node) ?? 'Log point'}
              {l.host ? ` · ${l.host}` : ''}
            </span>
            <span className={l.error ? 'dbg-value bad-text' : 'dbg-value'}>
              {l.error
                ? `${l.source === 'condition' ? 'The condition' : 'The message'} failed: ${l.error}`
                : l.message}
              {l.masked?.length ? (
                <span className="muted"> (masked: {l.masked.join(', ')})</span>
              ) : null}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * AFS-265: the command a key gives a debug run: F8 Continue or Pause, F10 Step, Shift+F5 Stop, and
 * F5 as F8 (AFS-619: it goes on working, and is named nowhere: in a browser it reloads the page).
 */
export function debugKey(
  e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>,
  paused: boolean,
): StepCommand | undefined {
  if (e.key === 'F5' && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) return 'stop';
  if (e.key === 'F5' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey)
    return paused ? 'continue' : 'pause';
  return stepKey(e, paused);
}

/**
 * AFS-619: the command a key gives a run on the page: a debug run's keys, or a step-by-step run's,
 * which are the same but for F5: that one reloads the page there, as it always did.
 */
export function runKey(
  e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>,
  paused: boolean,
  debug: boolean,
): StepCommand | undefined {
  return debug || e.key !== 'F5' || e.shiftKey ? debugKey(e, paused) : undefined;
}

/** The keys of the run's toolbar, while `on`, pressed anywhere on the page. */
export function useRunKeys(s: DebugSession, on: boolean) {
  // AFS-518: whether it is paused is read at the press, as `send` is: a listener made anew for
  // each state comes a moment after the page is drawn, and until then F10 stepped a run that goes.
  const now = useRef(s);
  now.current = s;
  const debug = !s.steps;
  useEffect(() => {
    if (!on) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      // A debug run's keys work in the Debug Console and in Watch too, as in VS Code.
      const command = runKey(e, now.current.paused, debug);
      if (!command) return;
      e.preventDefault();
      if (!e.repeat) void now.current.send(command);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [on, debug]);
}

/** What a paused run said to one Evaluate: the expression, the host and the answer. */
export interface Said {
  expr: string;
  host: string;
  answer: InspectAnswer;
  /** AFS-365: braces typed on one side only, left out (as Watch says it). */
  note?: string;
  /** AFS-575: the pause it was asked at, and the step the run stood at then. */
  pause?: string;
  at?: string;
}

/**
 * AFS-265: a debug run's state as its views share it (DebugWorkbench): the pause and its hosts,
 * the host chosen, its scopes, the watches and their answers, the Debug Console's lines, and the
 * commands. The answers come from the run itself (POST /runs/:id/inspect), masked there: a masked
 * value says why, never its size. Only who launched the run (and administrators) drive it and see
 * values; an operator of the flow has Stop (AFS-253). AFS-250: watches are kept by the server for
 * each person (not by the browser).
 */
export interface DebugSession {
  run: Run;
  step: ShownStep | undefined;
  pause: StepPause | undefined;
  /** The step the run is paused at, by its path. */
  title: string;
  now: number;
  /** AFS-619: it waits at a pause (by its record, until its view is there). */
  paused: boolean;
  mayDrive: boolean;
  mayStop: boolean;
  /** AFS-619: a step-by-step run that is not debugged; see `Steps`. */
  steps: Steps | undefined;
  /** Continue, Pause, Step and Stop are this person's: of a debug run, or of a step-by-step one. */
  drives: boolean;
  launcher: string;
  busy: boolean;
  /** The run answers questions at this pause. */
  debuggable: boolean;
  /** AFS-249: every host the pause holds (after a Retry the run names only the retried ones). */
  allHosts: string[];
  hosts: { host: string; note?: string }[];
  host: string | undefined;
  setHost(host: string): void;
  scopes: InspectAnswer['scopes'];
  scopeError: string | undefined;
  forHost: Ask;
  watches: string[];
  addWatch(text: string): void;
  dropWatch(expr: string): void;
  watched: InspectAnswer['results'];
  expr: string;
  setExpr(text: string): void;
  said: Said[];
  evaluate(): Promise<void>;
  /** The expressions evaluated at this pause, newest last (the console's history). */
  history: string[];
  logNames: ReadonlyMap<string, string>;
  /** The reason line: why it paused, or where it runs, or where it stopped. */
  reason: string;
  send(command: StepCommand): Promise<void>;
  /**
   * AFS-338: questions to the run not answered yet, and the remote worker that answers them
   * (none: the server): a question to a worker takes a moment, and the views say who is asked.
   */
  asking: number;
  worker: string | undefined;
}

/** AFS-619: who looks at a step-by-step run that is not a debug run. */
export interface Steps {
  /** Operator on the run's flow (or an administrator): may press the buttons. */
  drives: boolean;
  /** They launched it: Stop asks nothing. */
  mine: boolean;
}

/** AFS-258: what was typed in Evaluate and its answers, per run and pause, for this page's life. */
interface ConsoleKept {
  expr: string;
  said: Said[];
}
const consoleKept = new Map<string, ConsoleKept>();
/** The Debug Console's lines kept per pause: the newest. */
const SAID_KEPT = 50;

export function useDebugSession({
  run,
  step,
  mayDrive,
  mayStop = false,
  steps,
  launcher,
  problems,
  onRun,
  onError,
}: {
  run: Run;
  step: ShownStep | undefined;
  /** Who launched it, or an administrator: drives it and sees values. */
  mayDrive: boolean;
  /** AFS-253: an operator of the flow, who may Stop the run though not drive it. */
  mayStop?: boolean;
  /** AFS-619: a step-by-step run: driven by its operators, and nobody looks into its values. */
  steps?: Steps | undefined;
  launcher: string;
  /**
   * AFS-297: the run's view of where hosts went wrong (per step, per host), so a run stopped at a
   * failure pause says which of its hosts could not be reached.
   */
  problems?: Readonly<Record<string, Readonly<Record<string, { status: string }>>>> | undefined;
  onRun(run: Run): void;
  onError(message: string | undefined): void;
}): DebugSession {
  const pause = step?.paused;
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [host, setHost] = useState<string>();
  const [scopes, setScopes] = useState<InspectAnswer['scopes']>();
  const [scopeError, setScopeError] = useState<string>();
  const [watches, setWatches] = useState<string[]>([]);
  const [watched, setWatched] = useState<InspectAnswer['results']>();
  const pauseId = pause?.id;
  // The view (live) says whether it waits; the record only until the view is there.
  const paused = step ? !!pause : !!(run.pausedBefore || run.pausedAfter);
  const drives = mayDrive || !!steps?.drives;
  // AFS-575: one console for the whole run, so before and after a step can be compared.
  const keptKey = run.id;
  const [kept, setKept] = useState<ConsoleKept>(
    () => consoleKept.get(keptKey) ?? { expr: '', said: [] },
  );
  const keep = (next: ConsoleKept) => {
    consoleKept.set(keptKey, next);
    setKept(next);
  };
  // AFS-310: a failure pause's record names the step as pausedAfter (a server before it: before).
  const title = pause ? pauseTitle(pause.play, run.pausedBefore || run.pausedAfter) : '';
  // AFS-249: the hosts each step's pauses held: after a Retry the run names only the retried
  // hosts, but the others still wait there.
  const held = useRef(new Map<string, string[]>());
  const allHosts = useMemo(() => {
    if (!pause) return [];
    const before = held.current.get(pause.node) ?? [];
    const all = [
      ...new Set([...before, ...pause.hosts, ...(pause.failed ?? []).map((f) => f.host)]),
    ];
    held.current.set(pause.node, all);
    return all;
  }, [pause]);
  // AFS-297: the hosts each failure pause said could not be reached: the stop after it names
  // them by name only.
  const lost = useRef(new Map<string, Set<string>>());
  if (pause?.kind === 'failure') {
    const seen = lost.current.get(pause.node) ?? new Set<string>();
    for (const f of pause.failed ?? []) if (f.unreachable) seen.add(f.host);
    lost.current.set(pause.node, seen);
  }
  const hits = pause ? pointAt(run.step?.points, pause.node)?.hits : undefined;
  // The names of the steps the run paused at, for its log points' lines; AFS-258: and of every
  // step of the flow, so a log point where the run did not pause names its step too.
  const names = useRef(new Map<string, string>());
  if (pause) names.current.set(pause.node, title);
  // AFS-294: and of the step a stopped run stopped at, on a page opened after the Stop too.
  const titles = useStepNames(run, (mayDrive && !!step?.logs?.length) || !!step?.stopped);
  // biome-ignore lint/correctness/useExhaustiveDependencies: names grows with each pause
  const logNames = useMemo(() => new Map([...titles, ...names.current]), [titles, pauseId]);

  // AFS-250: this person's watches on the flow, from the server.
  const project = run.project;
  const flowFile = run.flow.file;
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per flow
  useEffect(() => {
    if (!mayDrive || !project || !flowFile) return;
    let live = true;
    forgetBrowserWatches(run);
    api.watches(project, flowFile).then(
      (w) => live && setWatches(w.exprs),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [mayDrive, project, flowFile]);
  const keepWatches = (list: string[]) => {
    setWatches(list);
    api.setWatches(project, flowFile, list).catch((e) => onError((e as Error).message));
  };

  useEffect(() => {
    if (!pause) return;
    const timer = setInterval(() => refusedNow() ?? behindSince() ?? setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, [pause]);

  const [asking, setAsking] = useState(0);
  /** A question to the run; undefined when the pause is over (said once, not as an error). */
  const inspect = useCallback<Ask>(
    async (op, args) => {
      setAsking((n) => n + 1);
      try {
        return await api.inspectRun(run.id, { op, ...args });
      } catch (e) {
        if (e instanceof ApiError && e.status === 410) return undefined;
        return { error: (e as Error).message };
      } finally {
        setAsking((n) => Math.max(0, n - 1));
      }
    },
    [run.id],
  );
  const forHost = useCallback<Ask>(
    (op, args) => inspect(op, { ...args, ...(host ? { host } : {}) }),
    [inspect, host],
  );

  // A new pause starts at its first failed or matching host, and forgets the old answers (the
  // console kept for this pause stays: the views may have been drawn again, AFS-258).
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per pause
  useEffect(() => {
    const had = consoleKept.get(keptKey);
    const last = had?.said.at(-1);
    setHost(last && last.pause === pauseId ? last.host : pause ? firstHost(pause) : undefined);
    setScopes(undefined);
    setWatched(undefined);
    setKept(had ?? { expr: '', said: [] });
  }, [pauseId]);

  const debuggable = !!pause && pause.debug !== false;
  // The host's scopes (names, types, sizes; no values until opened), again at each pause.
  // biome-ignore lint/correctness/useExhaustiveDependencies: asked again at each pause
  useEffect(() => {
    if (!mayDrive || !debuggable || !host) return;
    let live = true;
    setScopes(undefined);
    setScopeError(undefined);
    void inspect('scopes', { host }).then((a) => {
      if (!live || !a) return;
      if (a.error) setScopeError(a.error);
      else setScopes(a.scopes ?? []);
    });
    return () => {
      live = false;
    };
  }, [mayDrive, debuggable, host, pauseId, inspect]);

  // Watches: all the expressions for all paused hosts, in one question per pause and change.
  const watchKey = watches.join('\u0000');
  // biome-ignore lint/correctness/useExhaustiveDependencies: asked again when the list changes
  useEffect(() => {
    if (!mayDrive || !debuggable || watches.length === 0) {
      setWatched(undefined);
      return;
    }
    let live = true;
    void inspect('watch', { exprs: watches.map(bare) }).then((a) => {
      if (live && a) setWatched(a.results ?? (a.error ? [] : undefined));
    });
    return () => {
      live = false;
    };
  }, [mayDrive, debuggable, pauseId, watchKey, inspect]);

  const send = async (command: StepCommand) => {
    if (busy) return;
    // The pause on screen as it was pressed: the question may stay open while the run goes on to
    // another, which must not get this answer.
    const asked = stepAsk(command, pauseId);
    if ('error' in asked) return onError(asked.error);
    if (!drives && !(command === 'stop' && mayStop)) return;
    if (
      command === 'stop' &&
      steps &&
      !steps.mine &&
      !(await ask(stopsOthers(run, launcher, paused), { yes: 'Stop the run', danger: true }))
    )
      return;
    // AFS-253: an operator stopping someone else's debug run is asked first, naming whose.
    if (
      command === 'stop' &&
      !drives &&
      !(await ask(
        debugStopQuestion({
          launcher,
          number: run.number,
          pause: pause ? { after: pause.kind === 'failure', step: title } : undefined,
        }),
        { yes: 'Stop the run', danger: true },
      ))
    )
      return;
    if (
      command === 'retry' &&
      !(await ask(
        `Retry ${title} on ${(pause?.failed ?? []).map((f) => f.host).join(', ')}? The step runs again on those hosts. Changes it made on them are not undone.`,
        { yes: 'Retry' },
      ))
    )
      return;
    setBusy(true);
    try {
      onRun(await api.stepRun(run.id, asked));
      onError(undefined);
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const evaluate = async () => {
    const text = bare(kept.expr);
    if (!text || !host) return;
    const answer = await forHost('eval', { expr: text });
    if (!answer) return;
    const now = consoleKept.get(keptKey) ?? kept;
    const note = watchNote(kept.expr, 'Evaluated');
    keep({
      expr: '',
      said: [
        ...now.said,
        {
          expr: text,
          host,
          answer,
          ...(note ? { note } : {}),
          ...(pauseId ? { pause: pauseId } : {}),
          ...(title ? { at: title } : {}),
        },
      ].slice(-SAID_KEPT),
    });
  };

  const hosts = useMemo(() => (pause ? hostOrder(pause, allHosts) : []), [pause, allHosts]);
  const reason = pause
    ? reasonLine(pause, title, now, {
        hosts: allHosts,
        ...(hits ? { hits } : {}),
        ...(run.ranOn && run.ranOn.id !== 'server' ? { worker: run.ranOn.name } : {}),
      })
    : step?.stopped
      ? stoppedLine(
          step.stopped as StoppedAt,
          names.current.get(step.stopped.node) ??
            titles.get(step.stopped.node) ??
            run.pausedBefore ??
            'the step',
          unreachableAt(step.stopped.node, lost.current, problems),
        )
      : stepLine(run, step, now);
  return {
    run,
    step,
    pause,
    title,
    now,
    paused,
    mayDrive,
    mayStop,
    steps,
    drives,
    launcher,
    busy,
    debuggable,
    allHosts,
    hosts,
    host,
    setHost,
    scopes,
    scopeError,
    forHost,
    watches,
    addWatch: (text) => {
      const expr = bare(text);
      if (expr && !watches.includes(expr)) keepWatches([...watches, expr]);
    },
    dropWatch: (w) => keepWatches(watches.filter((x) => x !== w)),
    watched,
    expr: kept.expr,
    setExpr: (text) => keep({ ...(consoleKept.get(keptKey) ?? kept), expr: text }),
    said: kept.said,
    evaluate,
    asking,
    worker: run.ranOn && run.ranOn.id !== 'server' ? run.ranOn.name : undefined,
    history: kept.said.map((s) => s.expr),
    logNames,
    reason,
    send,
  };
}

/** AFS-265: the Variables view: the chosen host's scopes, read lazily (Facts on request). */
export function VariablesView({ s }: { s: DebugSession }) {
  if (!s.pause) return <p className="muted small wb-empty">The variables show at a pause.</p>;
  if (!s.debuggable)
    return <p className="warn-text small">{s.pause.why ?? 'This run cannot show variables'}</p>;
  const note = s.hosts.find((h) => h.host === s.host)?.note;
  return (
    <div className="debug-scopes" data-debug-scopes>
      <p className="wb-host-line small" data-debug-host-line>
        <span className="mono">{s.host}</span>
        {note && <span className={note === 'matched' ? 'muted' : 'bad-text'}> · {note}</span>}
      </p>
      {s.pause.kind === 'failure' &&
        s.pause.failed
          ?.filter((f) => f.host === s.host)
          .map((f) => (
            <p key={f.host} className="debug-failed small" data-debug-failed>
              At “{f.task}”: {f.msg}
            </p>
          ))}
      {s.scopeError && <p className="bad-text small">{s.scopeError}</p>}
      {!s.scopes && !s.scopeError && (
        <p className="muted small" data-debug-reading>
          <span className="spinner" aria-hidden="true" />{' '}
          {s.worker ? `Asking ${s.worker} for the variables…` : 'Reading the variables…'}
        </p>
      )}
      {/* AFS-338: a value opened or an expression asked waits for the worker's answer (the
          server's own answers at once). The status line keeps the page's only status role. */}
      {!!s.scopes && s.asking > 0 && s.worker && (
        <p className="muted small" data-debug-asking>
          <span className="spinner" aria-hidden="true" /> Asking {s.worker}…
        </p>
      )}
      {s.scopes?.map((scope) => (
        <Items
          key={`${s.host}:${scope.id}`}
          label={scope.name}
          summary={
            scope.expensive
              ? '(read on request)'
              : scope.vars
                ? plural(
                    scope.vars.filter((v) => !internalName(scope.id, v.name)).length,
                    'variable',
                  )
                : undefined
          }
          scope={scope.id}
          path={[]}
          inspect={s.forHost}
          opened={openedIn(s.run.id)}
        />
      ))}
    </div>
  );
}

/**
 * AFS-265: the Watch view: each expression's value for the chosen host, with an inline "compare
 * across hosts" (the values grouped, each with its hosts) and a remove, and a box to add one.
 * AFS-266: Enter adds it (no Add button).
 */
export function WatchView({ s }: { s: DebugSession }) {
  const [text, setText] = useState('');
  const [note, setNote] = useState<string>();
  // AFS-359: the note is about what was typed last: another host (or the next pause) moves on.
  // biome-ignore lint/correctness/useExhaustiveDependencies: said again only after typing
  useEffect(() => setNote(undefined), [s.host, s.pause]);
  // AFS-288: a comparison stays open from one pause to the next, with that pause's values.
  const [comparing, setComparing] = useState<string>();
  return (
    <div className="debug-watch" data-debug-watch>
      {s.watches.length === 0 && (
        <p className="muted small wb-empty">No watch yet: add an expression below.</p>
      )}
      <ul className="dbg-vars">
        {s.watches.map((w) => {
          const mine = s.watched?.find((r) => r.expr === w && r.host === s.host);
          const said = mine ? answerText(mine) : undefined;
          const all = (s.watched ?? []).filter((r) => r.expr === w);
          return (
            <li key={w} className="dbg-watch">
              <code className="dbg-name">{`{{ ${w} }}`}</code>
              <span className={said?.bad ? 'dbg-value bad-text' : 'dbg-value'}>
                {s.pause && s.debuggable ? (said?.text ?? '…') : 'shown at a pause'}
              </span>
              <span className="dbg-watch-actions">
                {s.pause && s.debuggable && (
                  <button
                    type="button"
                    className="icon-button wb-row-button"
                    aria-label={`Compare ${w} across hosts`}
                    title="Compare across hosts"
                    aria-pressed={comparing === w}
                    onClick={() => setComparing(comparing === w ? undefined : w)}
                  >
                    <Icon name="compare" />
                  </button>
                )}
                <button
                  type="button"
                  className="icon-button wb-row-button"
                  aria-label={`Remove the watch ${w}`}
                  title="Remove"
                  onClick={() => s.dropWatch(w)}
                >
                  <Icon name="close" />
                </button>
              </span>
              {comparing === w && (
                <table className="dbg-compare" data-debug-compare>
                  {/* AFS-359: named columns for screen readers; the rows say enough to the eye. */}
                  <caption className="sr-only">{`${w} on each host`}</caption>
                  <thead className="sr-only">
                    <tr>
                      <th scope="col">Value</th>
                      <th scope="col">Hosts</th>
                    </tr>
                  </thead>
                  <tbody>
                    {compareHosts(all).map((g) => (
                      <tr key={g.value}>
                        <td className="mono">{g.value}</td>
                        <td>{g.hosts.join(', ')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </li>
          );
        })}
      </ul>
      <form
        className="debug-add"
        onSubmit={(e) => {
          e.preventDefault();
          setNote(watchNote(text));
          s.addWatch(text);
          setText('');
        }}
      >
        <input
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setNote(undefined);
          }}
          placeholder="Add an expression: Enter"
          aria-label="Expression to watch"
          aria-keyshortcuts="Enter"
          title="An expression, without {{ }}: Enter adds it"
          enterKeyHint="done"
          data-debug-watch-input
        />
      </form>
      {note && (
        <p className="muted small" role="status" data-debug-watch-note>
          {note}
        </p>
      )}
    </div>
  );
}

/**
 * AFS-265: the Hosts view (VS Code's call stack): each host the pause holds, failed and matching
 * first, with its state and where it waits; choosing one sets the host of Variables, Watch and the
 * Debug Console, and marks it on the canvas.
 */
export function HostsView({ s, onHost }: { s: DebugSession; onHost?(host: string): void }) {
  if (!s.pause) return <p className="muted small wb-empty">The hosts show at a pause.</p>;
  const where = `${s.pause.kind === 'failure' ? 'after' : 'before'} ${s.title}`;
  return (
    <ul className="wb-hosts" aria-label="Hosts at the pause" data-debug-hosts>
      {s.hosts.map((h) => (
        <li key={h.host}>
          <button
            type="button"
            className="wb-host"
            aria-current={h.host === s.host ? 'true' : undefined}
            data-debug-host={h.host}
            onClick={() => {
              s.setHost(h.host);
              onHost?.(h.host);
            }}
          >
            <span className="mono">{h.host}</span>
            <span
              className={`small ${h.note === 'failed' || h.note === 'unreachable' ? 'bad-text' : 'muted'}`}
            >
              {h.note ?? 'waiting'} · {where}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

/**
 * AFS-265: the Pause points view: "Pause on failure" and "Pause on unreachable" on top, then each
 * point with a box (cleared, it is taken off; a cleared one stays listed until the page is left, to
 * be put back with its settings) and its step, which shows the step on the canvas.
 * AFS-288: Edit beside a point opens the canvas's own Edit Pause Point… dialog for it. AFS-304: a
 * cleared one keeps its Edit, which turns it back on first (the canvas edits points it has).
 */
export function PointsView({
  points,
  failures,
  names,
  disabled,
  onChange,
  onReveal,
  onEdit,
  selected,
}: {
  points: readonly PointSpec[];
  failures: FailureFilters | undefined;
  names: ReadonlyMap<string, string>;
  /** Readers, and runs that are not debug runs (no failure filters). */
  disabled?: boolean;
  onChange(points: PointSpec[], failures?: FailureFilters): void;
  onReveal(node: string): void;
  /** Opens the canvas's dialog for the point at this step; no Edit button without it. */
  onEdit?: (node: string) => void;
  /** The step chosen on the canvas. */
  selected?: string | undefined;
}) {
  const [off, setOff] = useState<PointSpec[]>([]);
  const on = new Set(points.map(pointNode));
  // AFS-359: a point keeps its place in the list when it is turned off (and on again): the order
  // the points were first listed in, new ones after.
  const seen = useRef<string[]>([]);
  for (const p of points) if (!seen.current.includes(pointNode(p))) seen.current.push(pointNode(p));
  const specOf = new Map<string, PointSpec>([
    ...off.map((p) => [pointNode(p), p] as const),
    ...points.map((p) => [pointNode(p), p] as const),
  ]);
  const listed = seen.current.flatMap((node) => {
    const spec = specOf.get(node);
    return spec ? [spec] : [];
  });
  const failed = failures?.failed ?? true;
  const unreachable = failures?.unreachable ?? false;
  const settingsOf = (p: PointSpec) =>
    typeof p === 'string'
      ? ''
      : [
          p.condition ? `if ${p.condition}` : '',
          p.hits ? `after ${plural(p.hits, 'arrival')}` : '',
          p.log ? `logs “${p.log}”` : '',
        ]
          .filter(Boolean)
          .join(' · ');
  return (
    <div className="wb-points" data-debug-points>
      <fieldset className="wb-filters" disabled={disabled}>
        <legend className="sr-only">Which failures pause the run</legend>
        <label>
          <input
            type="checkbox"
            checked={failed}
            onChange={(e) => onChange([...points], { failed: e.target.checked, unreachable })}
          />{' '}
          Pause on failure
        </label>
        <label>
          <input
            type="checkbox"
            checked={unreachable}
            onChange={(e) => onChange([...points], { failed, unreachable: e.target.checked })}
          />{' '}
          Pause on unreachable
        </label>
      </fieldset>
      {listed.length === 0 && (
        <p className="muted small wb-empty">
          No pause point. Add Pause Point in a step's menu on the canvas adds one.
        </p>
      )}
      <ul className="wb-point-list">
        {listed.map((p) => {
          const node = pointNode(p);
          const name = names.get(node) ?? 'A step';
          const settings = settingsOf(p);
          return (
            <li key={node} aria-current={selected === node ? 'true' : undefined}>
              <input
                type="checkbox"
                checked={on.has(node)}
                disabled={disabled}
                aria-label={`Pause at ${name}`}
                onChange={(e) => {
                  if (e.target.checked) {
                    setOff((was) => was.filter((x) => pointNode(x) !== node));
                    onChange([...points, p], failures);
                  } else {
                    setOff((was) => [...was.filter((x) => pointNode(x) !== node), p]);
                    onChange(
                      points.filter((x) => pointNode(x) !== node),
                      failures,
                    );
                  }
                }}
              />
              <button
                type="button"
                className="link wb-point-name"
                title="Show the step on the canvas"
                onClick={() => onReveal(node)}
              >
                {name}
              </button>
              {onEdit && !disabled && (
                <button
                  type="button"
                  className="icon-button wb-row-button wb-point-edit"
                  aria-label={`Edit pause point at ${name}`}
                  title={on.has(node) ? 'Edit pause point' : 'Turn the pause point on and edit it'}
                  onClick={() => {
                    if (!on.has(node)) {
                      setOff((was) => was.filter((x) => pointNode(x) !== node));
                      onChange([...points, p], failures);
                    }
                    onEdit(node);
                  }}
                >
                  <Icon name="edit" />
                </button>
              )}
              {settings && <span className="muted small wb-point-settings">{settings}</span>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * AFS-265: the Debug Console: the log points' lines, then each expression evaluated at this pause
 * and its answer, and the box for the next one (Enter evaluates, Shift+Enter is a new line,
 * the arrows up and down go through what was evaluated).
 */
export function ConsoleView({ s }: { s: DebugSession }) {
  const [back, setBack] = useState(-1);
  const end = useRef<HTMLDivElement>(null);
  const count = s.said.length;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the newest line in sight
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: 'nearest' });
  }, [count]);
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      setBack(-1);
      void s.evaluate();
      return;
    }
    const single = !e.currentTarget.value.includes('\n');
    if (single && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && s.history.length) {
      e.preventDefault();
      const next =
        e.key === 'ArrowUp' ? Math.min(s.history.length - 1, back + 1) : Math.max(-1, back - 1);
      setBack(next);
      s.setExpr(next < 0 ? '' : (s.history[s.history.length - 1 - next] ?? ''));
    }
  };
  const ready = !!s.pause && s.debuggable;
  return (
    <div className="wb-console" data-debug-eval>
      <LogLines logs={s.step?.logs ?? []} names={s.logNames} />
      <ol className="wb-said" aria-label="Evaluated in this run">
        {s.said.map((said, i) => {
          const a = answerText(said.answer);
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: lines come in order and never move
            <li key={i}>
              {said.at && said.pause !== s.said[i - 1]?.pause && (
                <p className="muted small wb-said-at" data-said-at>
                  Paused at {said.at}
                </p>
              )}
              <code className="wb-said-expr">
                <span className="muted">{said.host} ›</span> {said.expr}
              </code>
              <pre className={a.bad ? 'dbg-result bad-text' : 'dbg-result'} data-debug-result>
                {a.text}
              </pre>
              {said.note && <p className="muted small wb-said-note">{said.note}</p>}
            </li>
          );
        })}
      </ol>
      <div ref={end} />
      {ready ? (
        <div className="wb-prompt">
          <span className="wb-prompt-host mono muted" aria-hidden="true">
            {s.host} ›
          </span>
          <textarea
            rows={1}
            value={s.expr}
            onChange={(e) => s.setExpr(e.target.value)}
            onKeyDown={onKey}
            // AFS-310: short enough for the panel at 1024 px; Shift+Enter is in the title.
            placeholder="A Jinja expression (Enter evaluates)"
            aria-label="Jinja expression to evaluate"
            aria-keyshortcuts="Enter Control+Enter"
            title="Enter evaluates, Shift+Enter is a new line. Read-only: lookups are refused, 2 s at most"
            enterKeyHint="go"
            data-debug-expr
          />
        </div>
      ) : (
        <p className="muted small wb-empty">
          {s.pause
            ? (s.pause.why ?? 'This run cannot evaluate')
            : 'The Debug Console evaluates at a pause.'}
        </p>
      )}
    </div>
  );
}

/**
 * AFS-265: the one toolbar of a run driven by hand, over the canvas: Continue or Pause (F8), Step
 * (F10), Retry (a failure pause only), Stop (Shift+F5), and Restart (Run again, once the run has
 * ended). Readers have none of them; an operator of the flow has Stop (AFS-253). AFS-619: a
 * step-by-step run has the same one.
 * AFS-266: icons only, as VS Code's: each button's name is its aria-label, its title says the key.
 * Why it paused is the status line's alone; Retry's warning is its title.
 */
export function DebugToolbar({
  s,
  going,
  onRestart,
  continueRef,
}: {
  s: DebugSession;
  going: boolean;
  onRestart?: (() => void) | undefined;
  continueRef?: Ref<HTMLButtonElement>;
}) {
  const { paused } = s;
  const button = (
    command: StepCommand,
    label: string,
    options: { key?: string; tip?: string; off?: string; ref?: Ref<HTMLButtonElement> } = {},
  ) => (
    <button
      type="button"
      ref={options.ref}
      className="wb-tool icon-button"
      aria-label={label}
      aria-disabled={s.busy || options.off ? true : undefined}
      title={options.off ?? `${options.tip ?? label}${options.key ? ` (${options.key})` : ''}`}
      aria-keyshortcuts={options.key}
      data-step-command={command}
      onClick={() => {
        if (!options.off) void s.send(command);
      }}
    >
      <Icon name={command} />
    </button>
  );
  const failedHosts = (s.pause?.failed ?? []).map((f) => f.host);
  const drives = going && s.drives;
  const stops = going && !s.drives && s.mayStop;
  const restarts = !going && !!onRestart;
  if (!drives && !stops && !restarts) return null;
  return (
    <div
      className="wb-toolbar"
      role="toolbar"
      aria-label={s.steps ? 'Step by step' : 'Debug'}
      data-debugger
    >
      {drives &&
        (paused
          ? button('continue', 'Continue', {
              key: 'F8',
              ...(continueRef ? { ref: continueRef } : {}),
            })
          : button('pause', 'Pause', { key: 'F8' }))}
      {drives &&
        button('step', 'Step', {
          key: 'F10',
          tip: 'Step to the next step',
          ...(paused ? {} : { off: 'Step (F10): the run is going, Step answers its next pause' }),
        })}
      {drives &&
        s.pause?.kind === 'failure' &&
        button('retry', 'Retry', {
          tip: `Retry the step: runs ${s.title} again on ${failedHosts.join(', ')}. Changes on hosts are not undone.`,
          ...(s.pause.retryRefused ? { off: s.pause.retryRefused } : {}),
        })}
      {drives && button('stop', 'Stop', { key: 'Shift+F5' })}
      {stops && button('stop', 'Stop', { tip: `Stop ${s.launcher}'s run` })}
      {restarts && (
        <button
          type="button"
          className="wb-tool icon-button"
          aria-label="Restart"
          title="Restart: the same commit, inputs and pause points"
          onClick={onRestart}
          data-restart
        >
          <Icon name="restart" />
        </button>
      )}
    </div>
  );
}

/**
 * AFS-619: a step-by-step run over its report, where there is no canvas: its words and the same
 * toolbar, in a row.
 */
export function RunStepBar({
  run,
  step,
  steps,
  launcher,
  onRun,
  onError,
}: {
  run: Run;
  step: ShownStep | undefined;
  steps: Steps;
  launcher: string;
  onRun(run: Run): void;
  onError(message: string | undefined): void;
}) {
  const s = useDebugSession({ run, step, mayDrive: false, steps, launcher, onRun, onError });
  useRunKeys(s, s.drives);
  return (
    <div className={`step-bar${s.paused ? ' paused' : ''}`} data-step-bar>
      <div className="step-says" role="status" aria-live="polite">
        <StepWords run={run} step={step} now={s.now} launcher={launcher} mayDrive={s.drives} />
      </div>
      <DebugToolbar s={s} going />
    </div>
  );
}

type KeptPause = Awaited<ReturnType<typeof api.runDebug>>['pauses'][number];
type KeptEntry = KeptPause['entries'][number];

/**
 * AFS-249: one host's part of a kept pause: each scope with the values it showed when it was
 * opened (else its variables' names and how many), and each watch once, as last answered.
 */
export function keptHosts(pause: KeptPause): {
  host: string;
  scopes: { id: VarScope; name: string; vars: VarEntry[]; opened: boolean }[];
  watches: { expr: string; answer: InspectAnswer }[];
}[] {
  const hosts = new Map<
    string,
    {
      scopes: Map<VarScope, { id: VarScope; name: string; vars: VarEntry[]; opened: boolean }>;
      watches: Map<string, InspectAnswer>;
    }
  >();
  const of = (host: string) => {
    let h = hosts.get(host);
    if (!h) {
      h = { scopes: new Map(), watches: new Map() };
      hosts.set(host, h);
    }
    return h;
  };
  const byTime = [...pause.entries].sort((a, b) => a.at.localeCompare(b.at));
  for (const e of byTime as KeptEntry[]) {
    if (e.op === 'scopes' && e.host)
      for (const s of e.answer.scopes ?? []) {
        const h = of(e.host);
        const had = h.scopes.get(s.id);
        if (!had?.opened)
          h.scopes.set(s.id, {
            id: s.id,
            name: s.name,
            vars: (s.vars ?? []).filter((v) => !internalName(s.id, v.name)),
            opened: false,
          });
      }
    else if (e.op === 'vars' && e.host && e.scope) {
      const h = of(e.host);
      const scope = e.scope;
      h.scopes.set(scope, {
        id: scope,
        name: h.scopes.get(scope)?.name ?? SCOPE_NAMES[scope] ?? scope,
        vars: (e.answer.children ?? []).filter((v) => !internalName(scope, v.name)),
        opened: true,
      });
    } else if (e.op === 'watch')
      // A later answer to the same watch (the list grew) replaces the earlier one.
      for (const r of e.answer.results ?? []) of(r.host).watches.set(r.expr, r);
  }
  return [...hosts].map(([host, h]) => ({
    host,
    scopes: [...h.scopes.values()],
    watches: [...h.watches].map(([expr, answer]) => ({ expr, answer })),
  }));
}

/**
 * AFS-179: what a debug run's pauses showed, kept with the run: read on its page after it ended.
 * AFS-249: values where a scope was opened, each watch once, and pauses at one step told apart.
 */
export function DebugKept({ run, logs }: { run: Run; logs?: readonly PointLog[] }) {
  const [pauses, setPauses] = useState<KeptPause[]>();
  useEffect(() => {
    let live = true;
    api.runDebug(run.id).then(
      (r) => live && setPauses(r.pauses),
      () => live && setPauses([]),
    );
    return () => {
      live = false;
    };
  }, [run.id]);
  const titles = useStepNames(run, !!logs?.length);
  const names = useMemo(
    () =>
      new Map([
        ...titles,
        ...(pauses ?? []).map((p) => [p.node, p.play ? stepName(p.play) : p.node] as const),
      ]),
    [pauses, titles],
  );
  if (!pauses?.length && !logs?.length) return null;
  const atStep = (p: KeptPause) => (pauses ?? []).filter((q) => q.node === p.node);
  return (
    <section aria-labelledby="debug-kept" data-debug-kept>
      <h2 id="debug-kept">What the pauses showed</h2>
      {(pauses ?? []).map((p) => {
        const same = atStep(p);
        const first = [...p.entries].sort((a, b) => a.at.localeCompare(b.at))[0]?.at;
        return (
          <details key={p.pause}>
            <summary>
              {p.play ? stepName(p.play) : p.node}
              {same.length > 1 && (
                <span className="muted">
                  {' '}
                  · pause {same.indexOf(p) + 1} of {same.length} here
                </span>
              )}
              {first && (
                <span className="muted small debug-kept-time">
                  {' '}
                  · <Time at={first} />
                </span>
              )}
            </summary>
            {keptHosts(p).map((h) => (
              <div key={h.host} className="small debug-kept-host">
                <strong>{h.host}</strong>
                {h.scopes.map((s) => (
                  <div key={s.id}>
                    <span className="muted">
                      {s.name}
                      {s.opened ? '' : `: not opened (${plural(s.vars.length, 'variable')})`}
                    </span>
                    {s.opened && (
                      <ul className="dbg-vars">
                        {s.vars.length === 0 && <li className="muted">Nothing here</li>}
                        {s.vars.map((v) => (
                          <li key={String(v.name)} className="dbg-var">
                            <span className="dbg-name">{String(v.name)}</span>
                            <span className={v.masked ? 'dbg-value dbg-masked' : 'dbg-value'}>
                              {entryText(v)}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                ))}
                {h.watches.length > 0 && (
                  <ul className="dbg-vars">
                    {h.watches.map((w) => (
                      <li key={w.expr} className="dbg-var">
                        <span className="dbg-name">{`{{ ${w.expr} }}`}</span>
                        <span className="dbg-value">{answerText(w.answer).text}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ))}
          </details>
        );
      })}
      <LogLines logs={logs ?? []} names={names} />
    </section>
  );
}

/** AFS-250: whether a media query holds now (the page follows the window as it changes). */
export function useNarrow(query: string): boolean {
  const holdsNow = () =>
    typeof window.matchMedia === 'function' && window.matchMedia(query).matches;
  const [holds, setHolds] = useState(holdsNow);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const list = window.matchMedia(query);
    const changed = () => setHolds(list.matches);
    changed();
    list.addEventListener?.('change', changed);
    return () => list.removeEventListener?.('change', changed);
  }, [query]);
  return holds;
}
