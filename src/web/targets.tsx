// AFS-337 (ADR-0041 §2): where runs go, in the pages. An operation's targets editor (a
// main target and up to four fallbacks, each a worker or a set of tags, a fallback's condition
// and wait, No last resort), the words that say where its runs go, Runs › Queue (the queued runs
// with their targets and why each waits; the workers' free slots for administrators), and the
// run page's facts: its targets, the one reached, its moves and the worker it ran on.
import { useId, useRef, useState } from 'react';
import type { ConfigTarget, TargetInput } from '../server/launch/configs';
import type { QueuedRun, TargetWorker, WorkerTargets } from '../server/runs/queue';
import type { Condition, Move, RunTarget, WhereNow } from '../server/runs/targets';
import { apiCall } from './api';
import { ask } from './confirm';
import { Link } from './router';
import { ModeBadge } from './runs';
import {
  Loading,
  PageHead,
  Scroll,
  span,
  Tabs,
  Time,
  useFocusLanding,
  useLoad,
  useRefresh,
} from './ui';
import { stopQuestion } from './viewerRuns';

/** The server's limits (src/server/runs/targets.ts, which the pages do not import). */
export const MAX_FALLBACKS = 4;
const MAX_TAGS = 16;
const MAX_WAIT = 1440;
const DEFAULT_WAIT = 5;
export const CONDITIONS: readonly Condition[] = ['offline', 'busy', 'draining', 'update-needed'];
const WORD: Record<Condition, string> = {
  offline: 'offline',
  busy: 'busy',
  draining: 'draining',
  'update-needed': 'update needed',
};

export const targetsApi = {
  choices: (workspace: string) =>
    apiCall<WorkerTargets>('GET', `/worker-targets?workspace=${encodeURIComponent(workspace)}`),
  queue: () =>
    apiCall<{
      runs: (QueuedRun & { mayStop?: boolean })[];
      /** How many more wait than the oldest ones listed. */
      more?: number;
      workers?: TargetWorker[];
    }>('GET', '/queue'),
};

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "a, b or c". */
const either = (words: string[]) =>
  words.length < 2 ? (words[0] ?? '') : `${words.slice(0, -1).join(', ')} or ${words.at(-1)}`;

/** The server says tags in backticks (`site-a`): each is shown as code. */
export function Said({ text }: { text: string }) {
  const parts = text.split('`');
  return (
    <>
      {parts.map((part, i) =>
        i % 2 ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one fixed text, in order
          <code key={i}>{part}</code>
        ) : (
          part
        ),
      )}
    </>
  );
}

/**
 * A sentence of the server's starts with a capital on the page, unless it starts with a name
 * (AFS-347): worker names are lower case and case-sensitive, "r14-wk is offline" stays as it is.
 */
export const sentence = (text: string, names: readonly (string | undefined)[] = []) =>
  !text || names.some((n) => n && text.startsWith(n))
    ? text
    : text[0]?.toUpperCase() + text.slice(1);

/** The names a run's targets go by: its workers' names and ids, and its tags. */
const namesOf = (targets: readonly RunTarget[] = []) =>
  targets.flatMap((t) => [t.name, t.worker, ...(t.tags ?? [])]);

/** A target by name: the worker, or its tags as code. */
export function TargetName({ target }: { target: Pick<RunTarget, 'worker' | 'tags' | 'name'> }) {
  if (target.tags?.length && !target.worker)
    return (
      <span className="tg-name">
        {target.tags.map((t, i) => (
          <span key={t}>
            {i > 0 && ' + '}
            <code>{t}</code>
          </span>
        ))}
      </span>
    );
  return <b className="tg-name">{target.name ?? target.worker ?? 'a removed worker'}</b>;
}

/**
 * A fallback's condition reads the target just before it: one named worker is "it", the workers
 * of a set of tags are "those" (AFS-358: "those" after a single worker read wrong).
 */
const itOrThose = (before: Pick<RunTarget, 'worker' | 'tags'> | undefined) =>
  before?.tags?.length && !before.worker ? 'those are' : 'it is';

/** A fallback's condition in words: "offline or busy for 5 minutes". */
const conditionWords = (t: { when?: Condition[]; waitMinutes?: number }) =>
  `${either((t.when?.length ? t.when : (['offline'] as Condition[])).map((c) => WORD[c]))} for ${plural(t.waitMinutes ?? DEFAULT_WAIT, 'minute')}`;

/**
 * AFS-368 (R3E3-5): the server's last resort is one of a configuration's own targets (the server
 * worker as its fallback): runs do not get it again at the end, so no "Last:" is said for it.
 */
export function resortIsTarget(
  resort: RunTarget | undefined,
  targets: readonly (ConfigTarget | RunTarget)[],
): boolean {
  if (!resort) return false;
  return targets.some((t) => {
    if ('lastResort' in t && t.lastResort) return false;
    if (t.worker || resort.worker)
      return (
        (!!t.worker && (t.worker === resort.worker || t.worker === resort.name)) ||
        (!!resort.name && 'workerName' in t && t.workerName === resort.name) ||
        (!!resort.name && 'name' in t && t.name === resort.name && !!t.worker)
      );
    return (
      !!t.tags?.length &&
      !!resort.tags?.length &&
      t.tags.length === resort.tags.length &&
      t.tags.every((x) => resort.tags?.includes(x))
    );
  });
}

/** The words for a last resort that is a target already, the same on every page. */
const RESORT_IS_TARGET = (resort: RunTarget) => (
  <>
    No other last resort: the server's, <TargetName target={resort} />, is one of the targets.
  </>
);

/**
 * Where a configuration's runs go, in one paragraph: the main target, each fallback with when it
 * is used, and the last resort (or none).
 */
export function WhereWords({
  targets,
  noLastResort,
  lastResort,
  defaultTags,
}: {
  targets?: (ConfigTarget | RunTarget)[] | undefined;
  noLastResort: boolean;
  /** The server's last resort by name; absent: not known here, said as "the server's". */
  lastResort?: RunTarget | undefined;
  defaultTags?: string[] | undefined;
}) {
  const named = (t: ConfigTarget | RunTarget) => ({
    ...t,
    name: 'workerName' in t ? (t.workerName ?? t.worker) : (t as RunTarget).name,
  });
  const list = targets ?? [];
  return (
    <span className="tg-words">
      {list.length ? (
        <>
          Runs go to {list[0]?.tags?.length && !list[0]?.worker ? 'a worker tagged ' : ''}
          <TargetName target={named(list[0] as ConfigTarget)} />.
          {list.slice(1).map((t, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the targets in their order
            <span key={i}>
              {' '}
              If {itOrThose(list[i])} {conditionWords(t)}:{' '}
              {t.tags?.length && !t.worker ? 'a worker tagged ' : ''}
              <TargetName target={named(t)} />.
            </span>
          ))}
        </>
      ) : (
        <>
          No targets: runs go to a worker tagged{' '}
          {(defaultTags ?? ['server']).map((t, i) => (
            <span key={t}>
              {i > 0 && ' + '}
              <code>{t}</code>
            </span>
          ))}{' '}
          (the server's default tags).
        </>
      )}{' '}
      {noLastResort ? (
        'No last resort: runs that no target takes only wait.'
      ) : lastResort && resortIsTarget(lastResort, list) ? (
        RESORT_IS_TARGET(lastResort)
      ) : lastResort ? (
        <>
          Last: <TargetName target={lastResort} />, if the one before is{' '}
          {conditionWords(lastResort)}.
        </>
      ) : (
        "Last: the server's last resort."
      )}
    </span>
  );
}

/** AFS-338: how a target's workers stand now, in a few words after its name. */
function standsNow(t: RunTarget, s: WhereNow['states'][number] | undefined): string {
  if (!s) return '';
  if (s.off) return ' (turned off)';
  if (!s.workers) return t.worker ? ' (not registered)' : ' (no worker has these tags)';
  if (!s.online) return t.worker ? ' (offline)' : ' (no worker online)';
  const slots = `${s.free} of ${plural(s.slots, 'slot')} free`;
  return t.worker || (s.online === 1 && s.workers === 1)
    ? ` (${slots})`
    : ` (${s.online} of ${s.workers} online, ${slots})`;
}

/**
 * AFS-338 (ADR-0041 §2): where a launch would go now, as the launch form says it: "Runs on
 * dc-east-1 (1 of 2 slots free). If it is offline or busy for 5 minutes: a worker tagged
 * `site-a` (2 of 3 online, 3 of 6 slots free). Last: server." When no worker of the main target
 * takes jobs now, it says so before Launch.
 */
export function WhereNowWords({ where }: { where: WhereNow }) {
  const [main, ...rest] = where.targets;
  if (!main) return null;
  const first = where.states[0];
  const pool = (t: RunTarget) => (t.tags?.length && !t.worker ? 'a worker tagged ' : '');
  return (
    <span className="tg-words" data-where-now>
      Runs on {pool(main)}
      <TargetName target={main} />
      {standsNow(main, first)}.
      {rest.map((t, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the targets in their order
        <span key={i}>
          {' '}
          {t.lastResort ? 'Last' : `If ${itOrThose(where.targets[i])} ${conditionWords(t)}`}
          {t.lastResort ? `, if the one before is ${conditionWords(t)}` : ''}: {pool(t)}
          <TargetName target={t} />
          {standsNow(t, where.states[i + 1])}.
        </span>
      ))}
      {/* AFS-368 (R3E3-5): as the configuration's own words say it. */}
      {where.lastResort &&
        !where.targets.some((t) => t.lastResort) &&
        resortIsTarget(where.lastResort, where.targets) && (
          <span data-resort-is-target> {RESORT_IS_TARGET(where.lastResort)}</span>
        )}
      {where.refused ? (
        // AFS-358 (R1E3-3): no target, the last resort included, may take it: Launch is refused.
        <span className="tg-now-none bad-text" role="note" data-where-refused>
          {' '}
          <Said text={sentence(where.refused, namesOf(where.targets))} />
          {where.refused.endsWith('.') ? '' : '.'} Launch is refused until one can.
        </span>
      ) : (
        first &&
        first.online === 0 && (
          <span className="tg-now-none warn-text" role="note">
            {' '}
            No worker of the main target takes jobs now: the run waits in the queue
            {rest.length ? ', or moves on as its fallbacks say' : ''}.
          </span>
        )
      )}
    </span>
  );
}

// --- The editor ------------------------------------------------------------------------------

/** A target as the form holds it: a worker by what is typed, or tags. */
export interface TargetDraft {
  kind: 'worker' | 'tags';
  /** The worker as typed: its name, or the id kept for one renamed or removed. */
  worker: string;
  /** The id of the worker the configuration named when the form opened, and its name then. */
  keptId?: string;
  keptName?: string;
  tags: string[];
  when: Condition[];
  wait: number;
}

export const draftsOf = (targets?: ConfigTarget[]): TargetDraft[] =>
  (targets ?? []).map((t) => ({
    kind: t.worker ? 'worker' : 'tags',
    worker: t.worker ? (t.workerName ?? t.worker) : '',
    ...(t.worker ? { keptId: t.worker, keptName: t.workerName ?? t.worker } : {}),
    tags: t.tags ?? [],
    when: t.when?.length ? t.when : ['offline'],
    wait: t.waitMinutes ?? DEFAULT_WAIT,
  }));

/** What the API is sent: a worker still as it was named goes by its id (a rename changes nothing). */
export const inputsOf = (drafts: TargetDraft[]): TargetInput[] | null =>
  drafts.length
    ? drafts.map((d, i) => ({
        ...(d.kind === 'worker'
          ? { worker: d.keptId && d.worker.trim() === d.keptName ? d.keptId : d.worker.trim() }
          : { tags: d.tags }),
        ...(i > 0 ? { when: d.when, waitMinutes: d.wait } : {}),
      }))
    : null;

/** The registered workers of the workspace a draft names: none means a warning. */
export function membersOf(d: TargetDraft, choices: WorkerTargets): TargetWorker[] {
  if (d.kind === 'worker') {
    const typed = d.worker.trim().toLowerCase();
    return choices.workers.filter(
      (w) => w.name === typed || w.id === d.worker.trim() || (d.keptId && w.id === d.keptId),
    );
  }
  return d.tags.length
    ? choices.workers.filter((w) => d.tags.every((t) => w.tags.includes(t)))
    : [];
}

const freeWords = (w: TargetWorker) =>
  w.state === 'online' ? (w.free ? `${w.free} of ${w.slots} free` : `0 of ${w.slots} free`) : '';

/** A worker's state as a word and a mark (never colour alone). */
export function WorkerNow({ worker: w }: { worker: TargetWorker }) {
  const mark =
    w.state === 'online'
      ? 'on'
      : w.state === 'offline' && !w.notReady
        ? 'off'
        : w.state === 'draining'
          ? 'ring warn'
          : 'warn';
  return (
    <span className="wk-state">
      <span className={`wk-mark ${mark}`} aria-hidden="true" />
      {w.state === 'online'
        ? freeWords(w)
        : w.state === 'update-needed'
          ? 'update needed'
          : w.notReady
            ? 'not ready'
            : w.state}
    </span>
  );
}

/** Tags as chips: Enter or a comma adds one, Backspace in the empty box removes the last. */
function TagsInput({
  id,
  tags,
  known,
  label,
  onChange,
  describedBy,
}: {
  id: string;
  tags: string[];
  known: string[];
  label: string;
  onChange(tags: string[]): void;
  describedBy?: string;
}) {
  const [typed, setTyped] = useState('');
  const list = useId();
  const add = (text = typed) => {
    const tag = text.trim().toLowerCase();
    setTyped('');
    if (tag && !tags.includes(tag) && tags.length < MAX_TAGS) onChange([...tags, tag]);
  };
  const offered = known.filter((t) => !tags.includes(t));
  return (
    <div className="wk-tag-field tg-tags">
      {tags.map((t) => (
        <span key={t} className="wk-tag">
          {t}
          <button
            type="button"
            className="wk-tag-x"
            aria-label={`Remove the tag ${t}`}
            title={`Remove the tag ${t}`}
            onClick={() => onChange(tags.filter((x) => x !== t))}
          >
            ×
          </button>
        </span>
      ))}
      <input
        id={id}
        value={typed}
        maxLength={40}
        aria-label={label}
        placeholder={tags.length ? '' : 'site-a'}
        spellCheck={false}
        autoComplete="off"
        {...(describedBy ? { 'aria-describedby': describedBy } : {})}
        {...(offered.length ? { list } : {})}
        onChange={(e) => {
          const text = e.target.value;
          if (text.includes(',')) {
            const parts = text.split(',').map((p) => p.trim().toLowerCase());
            const last = parts.pop() ?? '';
            const fresh = parts.filter((p) => p && !tags.includes(p));
            onChange([...tags, ...new Set(fresh)].slice(0, MAX_TAGS));
            setTyped(last);
          } else if (offered.includes(text) && !typed.startsWith(text)) {
            // A pick from the list (not typing that happens to match): added at once.
            add(text);
          } else setTyped(text);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            if (typed.trim()) {
              e.preventDefault();
              add();
            }
          } else if (e.key === 'Backspace' && !typed && tags.length) {
            e.preventDefault();
            onChange(tags.slice(0, -1));
          }
        }}
        onBlur={() => add()}
      />
      {offered.length > 0 && (
        <datalist id={list}>
          {offered.map((t) => (
            <option key={t} value={t} />
          ))}
        </datalist>
      )}
    </div>
  );
}

/** "draining" of the target before: what a fallback's condition reads of it. */
const beforeName = (d: TargetDraft | undefined) =>
  !d
    ? 'the one before'
    : d.kind === 'worker'
      ? d.worker.trim() || 'the worker before'
      : d.tags.length
        ? d.tags.join(' + ')
        : 'the tags before';

/**
 * The targets of an operation, as rows: the main one, the fallbacks (each with when it
 * is used and for how long), and the server's last resort or none. The workers and tags offered
 * are those that may run the workspace (`choices`); without them (no rw on the workspace) a
 * worker is typed by name.
 */
export function TargetsEditor({
  drafts,
  noLastResort,
  choices,
  workspace,
  problem,
  serverOnly,
  onChange,
}: {
  /** AFS-399: the chosen environment's name when its image is only on the server. */
  serverOnly?: string | undefined;
  drafts: TargetDraft[];
  noLastResort: boolean;
  choices?: WorkerTargets | undefined;
  workspace: string;
  problem?: string | undefined;
  onChange(drafts: TargetDraft[], noLastResort: boolean): void;
}) {
  const id = useId();
  // AFS-358 (R1E3-9): Add disabled at the limit and a removed row take their button away: the
  // focus goes to the row added, or to the row now in that place, never to the page's body.
  const land = useFocusLanding();
  const box = useRef<HTMLFieldSetElement>(null);
  const inRow = (i: number, what: string) =>
    box.current?.querySelector<HTMLElement>(`[data-target="${i}"] ${what}`);
  const set = (i: number, change: Partial<TargetDraft>) =>
    onChange(
      drafts.map((d, j) => (j === i ? { ...d, ...change } : d)),
      noLastResort,
    );
  const blank = (main: boolean): TargetDraft => ({
    kind: main && !choices?.workers.length ? 'tags' : 'worker',
    worker: '',
    tags: [],
    when: ['offline'],
    wait: DEFAULT_WAIT,
  });
  const workerList = `${id}-workers`;
  const knownTags = choices?.tags.map((t) => t.tag) ?? [];
  const unmatched = choices
    ? drafts.filter(
        (d) =>
          (d.kind === 'worker' ? d.worker.trim() : d.tags.length) && !membersOf(d, choices).length,
      )
    : [];
  const resort = choices?.lastResort?.target;
  // An existing chain shows; a new configuration starts folded.
  const [folded, setFailover] = useState(drafts.length > 1 || noLastResort);
  const failover = folded || drafts.length > 1 || noLastResort;
  // AFS-399: an environment built on the server and pushed nowhere is on the server only.
  const main = drafts[0];
  const away =
    !!serverOnly &&
    !!main &&
    (choices
      ? membersOf(main, choices).some((w) => !w.builtIn)
      : main.kind === 'worker'
        ? !!main.worker.trim()
        : main.tags.length > 0);
  const rowOf = (d: TargetDraft, i: number) => {
    const row = `${id}-${i}`;
    const role = i === 0 ? 'Main' : `Fallback ${i}`;
    const members = choices ? membersOf(d, choices) : undefined;
    const named = d.kind === 'worker' ? !!d.worker.trim() : d.tags.length > 0;
    return (
      // biome-ignore lint/suspicious/noArrayIndexKey: a row is its place in the order
      <li key={i} className="tg-row" data-target={i}>
        <span className="tg-n" aria-hidden="true">
          {i + 1}
        </span>
        <div className="tg-where">
          <span className="tg-role">{role}</span>
          <div className="tg-pick">
            <select
              aria-label={`${role}: a worker or tags`}
              value={d.kind}
              onChange={(e) => set(i, { kind: e.target.value as TargetDraft['kind'] })}
            >
              <option value="worker">Worker</option>
              <option value="tags">Tags</option>
            </select>
            {d.kind === 'worker' ? (
              <input
                aria-label={`${role}: the worker's name`}
                aria-describedby={`${row}-who`}
                value={d.worker}
                placeholder="fw-01"
                spellCheck={false}
                autoComplete="off"
                maxLength={64}
                {...(choices?.workers.length ? { list: workerList } : {})}
                onChange={(e) => set(i, { worker: e.target.value })}
              />
            ) : (
              <TagsInput
                id={`${row}-tags`}
                label={`${role}: tags a worker must all have`}
                tags={d.tags}
                known={knownTags}
                describedBy={`${row}-who`}
                onChange={(tags) => set(i, { tags })}
              />
            )}
          </div>
          <small
            id={`${row}-who`}
            className={members?.length === 0 && named ? 'warn-text' : 'muted'}
          >
            {!named
              ? d.kind === 'worker'
                ? 'Name a worker.'
                : 'Add a tag: Enter or a comma.'
              : !members
                ? ''
                : members.length
                  ? members.map((w) => w.name).join(', ')
                  : d.kind === 'worker'
                    ? `No registered worker ${d.worker.trim()} may run ${workspace}.`
                    : `No worker that may run ${workspace} has ${d.tags.length === 1 ? 'this tag' : 'all these tags'} yet.`}
          </small>
        </div>
        {i === 0 ? (
          <span className="tg-first muted">First</span>
        ) : (
          <>
            <fieldset className="tg-when">
              <legend>When {beforeName(drafts[i - 1])} is</legend>
              <span className="tg-chips">
                {CONDITIONS.map((c) => (
                  <label key={c} className={`chip tg-chip${d.when.includes(c) ? ' on' : ''}`}>
                    <input
                      type="checkbox"
                      checked={d.when.includes(c)}
                      onChange={(e) =>
                        set(i, {
                          when: e.target.checked
                            ? CONDITIONS.filter((x) => x === c || d.when.includes(x))
                            : d.when.filter((x) => x !== c),
                        })
                      }
                    />
                    {d.when.includes(c) && (
                      <span className="tg-tick" aria-hidden="true">
                        ✓
                      </span>
                    )}
                    {WORD[c]}
                  </label>
                ))}
              </span>
            </fieldset>
            <label className="tg-wait">
              <span>For</span>
              <input
                type="number"
                min={0}
                max={MAX_WAIT}
                step={1}
                value={d.wait}
                aria-label={`${role}: minutes the condition holds first`}
                onChange={(e) =>
                  set(i, {
                    wait: Math.max(0, Math.min(MAX_WAIT, Math.round(Number(e.target.value) || 0))),
                  })
                }
              />
              <span>min</span>
            </label>
          </>
        )}
        <span className="tg-tools">
          {i > 0 && (
            <button
              type="button"
              className="icon-button tg-up"
              aria-label={`Move ${role.toLowerCase()} up`}
              title={`Move ${role.toLowerCase()} up: it is tried before the one above`}
              onClick={() => {
                const next = drafts.map((x) => ({ ...x }));
                const a = next[i - 1] as TargetDraft;
                const b = next[i] as TargetDraft;
                // The places swap; the conditions stay with their place in the order.
                next[i - 1] = { ...b, when: a.when, wait: a.wait };
                next[i] = { ...a, when: b.when, wait: b.wait };
                onChange(next, noLastResort);
              }}
            >
              ↑
            </button>
          )}
          <button
            type="button"
            className="icon-button tg-x"
            aria-label={`Remove ${role.toLowerCase()}`}
            title={
              i === 0 && drafts.length === 1
                ? "Remove the main target: runs go to the server's default tags"
                : `Remove ${role.toLowerCase()}`
            }
            onClick={() => {
              onChange(
                drafts.filter((_, j) => j !== i),
                noLastResort,
              );
              land(
                () =>
                  inRow(Math.min(i, drafts.length - 2), '.tg-x') ??
                  box.current?.querySelector<HTMLElement>('.tg-add button'),
              );
            }}
          >
            ×
          </button>
        </span>
      </li>
    );
  };
  return (
    <fieldset
      ref={box}
      className={`tg-editor${problem ? ' invalid' : ''}`}
      aria-describedby={`${id}-help`}
    >
      <legend>Runs on</legend>
      <small id={`${id}-help`} className="muted">
        The worker, or the tags of the workers, that take the runs. Worker failover adds targets to
        move to, in order, when the one before meets a condition for the wait.
      </small>
      {choices?.workers.length ? (
        <datalist id={workerList}>
          {choices.workers.map((w) => (
            <option key={w.id} value={w.name}>
              {w.tags.join(', ')}
            </option>
          ))}
        </datalist>
      ) : null}
      {drafts.length === 0 && (
        <p className="tg-none muted">
          No targets: runs go to a worker tagged{' '}
          {(choices?.defaultTags ?? ['server']).map((t, i) => (
            <span key={t}>
              {i > 0 && ' + '}
              <code>{t}</code>
            </span>
          ))}
          , the server's default tags.
        </p>
      )}
      {drafts.length > 0 && <ol className="tg-rows">{rowOf(drafts[0] as TargetDraft, 0)}</ol>}
      {drafts.length === 0 ? (
        <div className="tg-add">
          <button
            type="button"
            disabled={drafts.length > MAX_FALLBACKS}
            onClick={() => {
              onChange([...drafts, blank(drafts.length === 0)], noLastResort);
              land(() => inRow(drafts.length, 'select'));
            }}
          >
            {drafts.length ? '+ Add fallback' : '+ Choose a main target'}
          </button>
          <small className="muted">
            {drafts.length
              ? `Up to ${MAX_FALLBACKS}. A new one: offline only, ${DEFAULT_WAIT} minutes.`
              : "Without one, the server's default tags."}
          </small>
        </div>
      ) : (
        // AFS-399: most installs need one choice; the chain is there for who wants failover.
        <details
          className="tg-failover"
          open={failover}
          onToggle={(e) => setFailover(e.currentTarget.open)}
        >
          <summary>
            Worker failover{' '}
            <span className="muted">
              {drafts.length > 1
                ? `${drafts.length - 1} fallback${drafts.length > 2 ? 's' : ''}`
                : 'no fallbacks'}
              {noLastResort ? ', no last resort' : ", then the server's last resort"}
            </span>
          </summary>
          {drafts.length > 1 && (
            <ol className="tg-rows" start={2}>
              {drafts.slice(1).map((d, j) => rowOf(d, j + 1))}
            </ol>
          )}
          <div className="tg-resort">
            <span className="tg-n" aria-hidden="true">
              ∞
            </span>
            <div className="tg-where">
              <span className="tg-role">Last resort</span>
              <span>
                {noLastResort ? (
                  'None: runs that no target takes only wait, then fail.'
                ) : resort ? (
                  <>
                    <TargetName target={resort} />{' '}
                    <span className="muted">
                      when the one before is {conditionWords(resort)} (the server's settings)
                    </span>
                  </>
                ) : (
                  <span className="muted">The server's last resort, from its settings.</span>
                )}
              </span>
            </div>
            <label className="inline tg-no-resort">
              <input
                type="checkbox"
                checked={noLastResort}
                onChange={(e) => onChange(drafts, e.target.checked)}
              />
              No last resort
            </label>
          </div>
          <div className="tg-add">
            <button
              type="button"
              disabled={drafts.length > MAX_FALLBACKS}
              onClick={() => {
                onChange([...drafts, blank(drafts.length === 0)], noLastResort);
                land(() => inRow(drafts.length, 'select'));
              }}
            >
              {drafts.length ? '+ Add fallback' : '+ Choose a main target'}
            </button>
            <small className="muted">
              {drafts.length
                ? `Up to ${MAX_FALLBACKS}. A new one: offline only, ${DEFAULT_WAIT} minutes.`
                : "Without one, the server's default tags."}
            </small>
          </div>
        </details>
      )}
      {unmatched.length > 0 && (
        <p className="notice warn tg-warning" role="status">
          No registered worker matches{' '}
          {unmatched.map((d, i) => (
            <span key={`${d.kind}:${d.worker}:${d.tags.join()}`}>
              {i > 0 && ', '}
              <TargetName
                target={d.kind === 'worker' ? { worker: d.worker.trim() } : { tags: d.tags }}
              />
            </span>
          ))}
          . It can be saved: a worker may be registered later, but until then those targets take no
          run.
        </p>
      )}
      {away && (
        <p className="notice warn tg-warning" role="status" data-server-only>
          <b>{serverOnly}</b> is built on the server and pushed to no registry, so another worker
          cannot pull its image. Give the environment a registry to push to, or run on the server's
          own worker.
        </p>
      )}
      {problem && <small className="bad-text">{problem}</small>}
      {choices && (
        <p className="notice info tg-summary" data-where>
          <WhereWords
            targets={drafts
              .filter((d) => (d.kind === 'worker' ? d.worker.trim() : d.tags.length))
              .map((d) => ({
                ...(d.kind === 'worker' ? { worker: d.worker.trim() } : { tags: d.tags }),
                when: d.when,
                waitMinutes: d.wait,
              }))}
            noLastResort={noLastResort}
            lastResort={resort}
            defaultTags={choices.defaultTags}
          />
        </p>
      )}
      {choices && (
        <details className="tg-workers">
          <summary>
            Workers for {workspace} ({choices.workers.length})
          </summary>
          {choices.workers.length ? (
            <Scroll>
              <table>
                <thead>
                  <tr>
                    <th scope="col">Worker</th>
                    <th scope="col">Tags</th>
                    <th scope="col">Now</th>
                  </tr>
                </thead>
                <tbody>
                  {choices.workers.map((w) => (
                    <tr key={w.id}>
                      <td>
                        {w.name}
                        {w.builtIn && <span className="muted"> built in</span>}
                      </td>
                      <td>
                        <span className="wk-tags">
                          {w.tags.map((t) => (
                            <span key={t} className="wk-tag">
                              {t}
                            </span>
                          ))}
                        </span>
                      </td>
                      <td>
                        <WorkerNow worker={w} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Scroll>
          ) : (
            <p className="muted">No registered worker may run this workspace.</p>
          )}
          <small className="muted">
            Only workers that may run this workspace are offered. A target no worker matches is
            saved with a warning.
          </small>
        </details>
      )}
    </fieldset>
  );
}

/** The editor with its choices read: the workers and tags the workspace may use. */
export function useTargetChoices(workspace: string) {
  // No rw on the workspace (403): the editor works without the lists.
  return useLoad(() => targetsApi.choices(workspace).catch(() => undefined), [workspace]);
}

// --- The run's page --------------------------------------------------------------------------

const WAS: Record<Condition, string> = {
  offline: 'offline',
  busy: 'busy',
  draining: 'draining',
  'update-needed': 'out of date',
};

/** A move in words: "Moved to `site-a` at 21:43: dc-east-1 was busy for 5 minutes". */
function MoveLine({ move, targets }: { move: Move; targets: RunTarget[] }) {
  const from = targets[move.from];
  const to = targets[move.to];
  return (
    <>
      Moved to {to ? <TargetName target={to} /> : 'the next target'} <Time at={move.at} />:{' '}
      {from ? <TargetName target={from} /> : 'the target before'} was {WAS[move.condition]} for{' '}
      {plural(move.minutes, 'minute')}
      {to?.lastResort ? ' (the last resort)' : ''}
    </>
  );
}

/** Only the server, as before workers: the default tag server, then the worker server. */
const asBefore = (targets: RunTarget[]) =>
  targets.every((t) =>
    t.worker ? t.worker === 'server' : t.tags?.length === 1 && t.tags[0] === 'server',
  );

/** The targets in order, the reached ones open and the one reached last marked. */
export function TargetChain({ targets, reached }: { targets: RunTarget[]; reached: number }) {
  // A run of a configuration with no targets goes to the server as before workers: "server",
  // not the default tag server and then the worker server.
  if (asBefore(targets))
    return (
      <span className="tg-chain">
        <b className="tg-name">server</b>
      </span>
    );
  return (
    <span className="tg-chain">
      {targets.map((t, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the targets in their order
        <span key={i} className="tg-step">
          {i > 0 && (
            <span className="tg-arrow" aria-hidden="true">
              →
            </span>
          )}
          <span
            className={`tg-target${i === reached ? ' reached' : i < reached ? ' passed' : ' ahead'}`}
            {...(i === reached ? { title: 'The target it reached' } : {})}
          >
            <TargetName target={t} />
            {i === reached && <span className="sr-only"> (reached)</span>}
            {t.lastResort && <span className="muted"> last resort</span>}
          </span>
        </span>
      ))}
    </span>
  );
}

/**
 * The run page's facts of where it went: its targets with the one reached, why it waits while
 * queued (the queue's words), each move, and the worker it ran on.
 */
export function RunWhereFacts({
  run,
}: {
  run: {
    id: string;
    state: string;
    workerTargets?: RunTarget[];
    targetReached?: number;
    targetReachedAt?: string;
    moves?: Move[];
    ranOn?: { id: string; name: string };
    segmentWorkers?: { segment: string; worker: string }[];
    waits?: { reason: string; since: string };
  };
}) {
  const queued = run.state === 'queued';
  // AFS-358: the run's own answer says why it waits; a server before that is asked its queue.
  const waits = useLoad(
    async () =>
      queued
        ? (run.waits ?? (await targetsApi.queue()).runs.find((r) => r.run.id === run.id))
        : undefined,
    [queued, run.id, run.targetReached, run.waits?.reason],
  );
  useRefresh(waits.poll, queued ? 15_000 : undefined);
  // A run of a configuration that names no targets goes to the server as before workers: its
  // default targets (the tag server, then the worker server) would only say "server" twice.
  const targets =
    !run.moves?.length && asBefore(run.workerTargets ?? []) ? undefined : run.workerTargets;
  if (!targets?.length && !run.ranOn && !(queued && waits.data)) return null;
  const reached = run.targetReached ?? 0;
  return (
    <>
      {!!targets?.length && (
        <>
          <dt>Where it may go</dt>
          <dd data-run-targets>
            <TargetChain targets={targets} reached={reached} />
            {reached > 0 && run.targetReachedAt && (
              <span className="muted">
                {' '}
                · since <Time at={run.targetReachedAt} />
              </span>
            )}
          </dd>
        </>
      )}
      {queued && waits.data && (
        <>
          <dt>Why it waits</dt>
          <dd data-run-waits>
            <Said text={sentence(waits.data.reason, namesOf(run.workerTargets))} />.
          </dd>
        </>
      )}
      {!!run.moves?.length && targets && (
        <>
          <dt>Moves</dt>
          <dd data-run-moves>
            <ul className="tg-moves">
              {run.moves.map((m) => (
                <li key={`${m.from}-${m.to}-${m.at}`}>
                  <MoveLine move={m} targets={targets} />
                </li>
              ))}
            </ul>
          </dd>
        </>
      )}
      {/* AFS-338: an approval's next segment is a job of its own, and may run elsewhere. */}
      {!!run.segmentWorkers?.length && (
        <>
          <dt>Segments ran on</dt>
          <dd data-segment-workers>
            <ul className="tg-moves">
              {run.segmentWorkers.map((s, at) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: segments in order, one name may repeat
                <li key={at}>
                  Segment {s.segment}: <b>{s.worker}</b>
                </li>
              ))}
            </ul>
          </dd>
        </>
      )}
      {run.ranOn && !run.segmentWorkers?.length && (
        <>
          <dt>Ran on</dt>
          <dd data-ran-on>
            <b>{run.ranOn.name}</b>
            {targets?.[reached]?.tags?.length && !targets[reached]?.worker ? (
              <span className="muted">
                {' '}
                (a worker tagged <TargetName target={targets[reached] as RunTarget} />)
              </span>
            ) : null}
          </dd>
        </>
      )}
    </>
  );
}

// --- Runs › Queue ----------------------------------------------------------------------------

/** The tabs of the Runs page: every run, and the queue. */
export function RunsTabs({ current }: { current: '' | 'queue' }) {
  return (
    <Tabs
      label="Runs"
      base="/runs"
      current={current}
      tabs={[
        { key: '', label: 'All runs' },
        { key: 'queue', label: 'Queue' },
      ]}
    />
  );
}

/** A worker of the strip: its state, its slots as boxes and how many are free. */
function SlotChip({ worker: w }: { worker: TargetWorker }) {
  const used = w.slots - w.free;
  const live = w.state !== 'offline';
  return (
    <li className="qu-worker" data-worker={w.name}>
      <span
        className={`wk-mark ${w.state === 'online' ? 'on' : w.state === 'offline' && !w.notReady ? 'off' : w.state === 'draining' ? 'ring warn' : 'warn'}`}
        aria-hidden="true"
      />
      <span className="qu-worker-name" title={w.name}>
        {w.name}
      </span>
      {live && w.slots <= 8 && (
        <span className="wk-boxes" aria-hidden="true">
          {Array.from({ length: w.slots }, (_, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: one box per slot, in order
            <i key={i} className={i < used ? 'used' : undefined} />
          ))}
        </span>
      )}
      <span>
        {w.state === 'offline'
          ? w.notReady
            ? 'not ready'
            : 'offline'
          : w.state === 'update-needed'
            ? 'update needed'
            : w.state === 'draining'
              ? 'draining'
              : w.free
                ? `${w.free} free`
                : 'full'}
      </span>
      <span className="sr-only">
        , {used} of {plural(w.slots, 'slot')} in use
      </span>
    </li>
  );
}

/** Runs › Queue: the queued runs one may see, oldest first, and why each waits. */
export function QueuePage() {
  const queue = useLoad(targetsApi.queue, []);
  // Runs move along their targets on the server's 15 s ticker; waits grow by the minute.
  useRefresh(queue.poll, 10_000);
  const [stopping, setStopping] = useState('');
  const [said, setSaid] = useState<{ ok: boolean; text: string }>();
  const land = useFocusLanding();
  const saidRef = useRef<HTMLParagraphElement>(null);
  const stop = async (q: QueuedRun) => {
    const r = q.run;
    // AFS-358 (R1E3-8): the row goes with its Stop: the focus goes to the next row's Stop (or the
    // one before), else to what the page said, not to the page's body.
    const others = (queue.data?.runs ?? []).filter((x) => x.mayStop);
    const at = others.findIndex((x) => x.run.id === r.id);
    const next = others[at + 1] ?? others[at - 1];
    if (
      r.mode === 'real' &&
      !(await ask(stopQuestion({ number: r.number, flowName: r.flow.name, state: r.state }), {
        yes: 'Stop the run',
        danger: true,
      }))
    )
      return;
    setStopping(r.id);
    try {
      await apiCall('POST', `/runs/${encodeURIComponent(r.id)}/cancel`);
      setSaid({ ok: true, text: `Stopped #${r.number} of ${r.flow.name}.` });
      queue.reload();
    } catch (e) {
      setSaid({ ok: false, text: (e as Error).message });
    } finally {
      setStopping('');
    }
    land(
      () =>
        (next &&
          document.querySelector<HTMLElement>(
            `[data-queued="${next.run.number}"] .qu-stop button`,
          )) ??
        saidRef.current,
    );
  };
  const runs = queue.data?.runs ?? [];
  // AFS-368 (R3E3-8): who may stop none of them has no Stop column.
  const anyStop = runs.some((q) => q.mayStop);
  return (
    <>
      <PageHead help="runs.md" title="Runs" />
      <RunsTabs current="queue" />
      {said && (
        <p
          ref={saidRef}
          tabIndex={-1}
          className={`notice${said.ok ? ' ok' : ' error'}`}
          role={said.ok ? 'status' : 'alert'}
        >
          {said.text}
        </p>
      )}
      {!!queue.data?.workers?.length && (
        <ul className="qu-workers" aria-label="Workers and their free slots">
          {queue.data.workers.map((w) => (
            <SlotChip key={w.id} worker={w} />
          ))}
        </ul>
      )}
      <Loading state={queue} />
      {queue.data && !runs.length && <p className="empty">No run waits in the queue.</p>}
      {!!queue.data?.more && (
        <p className="muted">
          The {runs.length} runs that wait longest. {plural(queue.data.more, 'more run')} behind
          them.
        </p>
      )}
      {runs.length > 0 && (
        <Scroll className="qu-list">
          <table>
            <thead>
              <tr>
                <th scope="col">Run</th>
                <th scope="col">Flow and operation</th>
                <th scope="col">Where it may go</th>
                <th scope="col">Waits</th>
                <th scope="col">Why it waits</th>
                {anyStop && (
                  <th scope="col">
                    <span className="sr-only">Stop</span>
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {runs.map((q) => (
                <tr key={q.run.id} data-queued={q.run.number}>
                  <td>
                    <Link to={`/runs/${encodeURIComponent(q.run.id)}`}>#{q.run.number}</Link>{' '}
                    <ModeBadge mode={q.run.mode} />
                    {/* AFS-362: a debug or step-by-step run is marked here, as in the lists. */}
                    {q.run.step && (
                      <>
                        {' '}
                        <span className="badge" data-debug-badge={q.run.step.debug || undefined}>
                          {q.run.step.debug ? 'debug run' : 'step by step'}
                        </span>
                      </>
                    )}
                  </td>
                  <td>
                    {q.run.flow.name}
                    <div className="muted qu-sub">
                      {q.run.operation ? `${q.run.operation.name} · ` : ''}
                      {q.run.requestedBy.name ?? q.run.requestedBy.login}
                    </div>
                  </td>
                  <td>
                    <TargetChain targets={q.targets} reached={q.reached} />
                  </td>
                  <td className="qu-waits" title={`Since ${q.waitingSince}`}>
                    {span(q.waitingSince)}
                  </td>
                  <td className="qu-why">
                    <Said text={sentence(q.reason, namesOf(q.targets))} />.
                  </td>
                  {anyStop && (
                    <td className="qu-stop">
                      {q.mayStop && (
                        <button
                          type="button"
                          disabled={stopping === q.run.id}
                          onClick={() => void stop(q)}
                          aria-label={`Stop run #${q.run.number}`}
                        >
                          Stop
                        </button>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </Scroll>
      )}
      <p className="muted qu-foot">
        Oldest first. A run nobody can take does not hold back the ones behind it. The marked target
        is the one reached; a run moves on only as its operation says
        {queue.data?.workers ? (
          <>
            {' '}
            (<Link to="/admin/workers">Workers</Link>)
          </>
        ) : null}
        .
      </p>
    </>
  );
}
