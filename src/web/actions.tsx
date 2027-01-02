// AFS-175: actions (ADR-0036): approved launches for people who do not read flows. The Actions
// page (cards), an action's short form (only what it asks, what will happen in words, Run), and
// the plain progress view of a run of it. No canvas, no YAML, no Ansible words. And the action's
// settings, links and grants (AFS-201: on its own page, /operations/<id>/edit).

import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react';
import {
  actionEditAddress,
  EMPTY_PARAM,
  type PublishedStanding,
  publishedWords,
  runnersWords,
  UNSAVED_WORDS,
} from '../server/actions/types';
import { hostNames, hostText } from '../server/launch/hostNames';
import { givenTexts, runsWhenEmpty } from '../server/launch/values';
import { ActionLinks, ValueLink } from './actionLinks';
import {
  type Action,
  type ActionCard,
  type ActionField,
  type ActionForm as ActionFormData,
  type ActionHosts,
  type ActionProgress,
  type ActionSettings,
  ApiError,
  answerLost,
  api,
  type LaunchableOperation,
  type LaunchRequest,
} from './api';
import { useChangedSince, wasOf } from './changedSince';
import { ask } from './confirm';
import { launchHeld } from './heldDevices';
import { midnight, runAddress } from './home';
import { type HostOutcomeLine, HostOutcomes } from './hostOutcomes';
import { launchAddress } from './launch';
import { LiveStream } from './liveStream';
import { OlderState } from './lostCommits';
import { formChangedWords } from './planWords';
import { UPDATE_LATEST } from './publishedValues';
import { holdUnsaved, Link, navigate, useHash, useSearch, useUnsaved } from './router';
import { statusWords } from './runReport';
import { StateBadge, useMarkFailedRead } from './runs';
import { useHere } from './startHold';
import {
  ago,
  Copyable,
  Icon,
  Labelled,
  Loading,
  messageOf,
  PageHead,
  Scroll,
  useFocusLanding,
  useLoad,
  WorkspaceFilter,
} from './ui';

/** Where an action's form and a run's progress are. */
export const actionAddress = (id: string) => `/operations/${encodeURIComponent(id)}`;
export { actionEditAddress };

/**
 * AFS-201: the full link to an action with these values filled in, to hand to someone. An empty one
 * is left for the person who opens it, unless it has a start value: emptied, it is named as empty
 * (EMPTY_PARAM), or that value would come back. An action never asks a secret, so none is in it.
 */
export function linkWithValues(
  origin: string,
  id: string,
  values: Record<string, string>,
  starts: Record<string, string> = {},
): string {
  const query = queryOf(values, starts);
  return `${origin}/a/${encodeURIComponent(id)}${query ? `?${query}` : ''}`;
}

function queryOf(values: Record<string, string>, starts: Record<string, string>): string {
  const given = Object.entries(values).map(([name, value]) => [name, value.trim()] as const);
  const query = new URLSearchParams(given.filter(([, v]) => v).map(([n, v]) => [n, v]));
  const emptied = given.filter(([n, v]) => !v && starts[n]?.trim()).map(([n]) => n);
  if (emptied.length) query.set(EMPTY_PARAM, emptied.join(','));
  return query.toString();
}

export const progressAddress = (run: string) => `/operations/runs/${encodeURIComponent(run)}`;

const names = hostNames;
/** Choices as typed: between commas, of an input of any kind. */
const choiceNames = (text: string) =>
  text
    .split(',')
    .map((n) => n.trim())
    .filter(Boolean);
/** A chip pressed: in or out of the list; AFS-207: for a list of one host, it takes the place. */
export const toggle = (text: string, name: string, one = false) => {
  const have = names(text);
  if (have.includes(name)) return hostText(have.filter((n) => n !== name));
  return hostText(one ? [name] : [...have, name]);
};

/** AFS-207: what a host list takes, in words: "one host", "up to 3 hosts". */
const takesWords = (max: number) => (max === 1 ? 'one host' : `up to ${max} hosts`);
/** AFS-254: a sentence typed without its full stop gets one, so the next does not run on. */
export const sentence = (text: string) => {
  const t = text.trim();
  return !t || /[.!?:;…]$/.test(t) ? t : `${t}.`;
};

/** AFS-207: a host list's value with how many hosts it names, when it is more than its names. */
export function valueWords(field: ActionField, value: string, count?: number): string {
  if (!value) return runsWhenEmpty(field, value) ?? '(none)';
  if (field.type !== 'host_list' || count === undefined || count === names(value).length)
    return value;
  return `${value} (${count === 1 ? 'one host' : `${count} hosts`})`;
}

/**
 * AFS-215: a host list in the confirm: "Switch on 1 host: sw-edge-02". AFS-305: a group is named
 * as one ("on 1 host: localhost, group local"), not as a host.
 */
export function hostsLine(
  label: string,
  value: string,
  count?: number,
  sizes: Record<string, number> = {},
): string {
  const picked = names(value);
  const n = count ?? picked.length;
  const named = picked.map((x) => (sizes[x] !== undefined ? `group ${x}` : x));
  return `${label} on ${n === 1 ? '1 host' : `${n} hosts`}: ${named.join(', ')}`;
}

/**
 * AFS-305: what a picker holds: "2 hosts picked", "1 host and 1 group picked". A host and a group
 * that holds it are not counted as two hosts.
 */
export function pickedWords(picked: readonly string[], sizes: Record<string, number>): string {
  const groups = picked.filter((n) => sizes[n] !== undefined).length;
  const hosts = picked.length - groups;
  const of = (k: number, one: string) => `${k} ${one}${k === 1 ? '' : 's'}`;
  if (!groups) return `${of(hosts, 'host')} picked`;
  if (!hosts) return `${of(groups, 'group')} picked`;
  return `${of(hosts, 'host')} and ${of(groups, 'group')} picked`;
}

/** AFS-207: how many hosts a host list's value names, from the group sizes the form read. */
function countOf(value: string, hosts: ActionHosts | undefined): number | undefined {
  if (!hosts?.sizes || hosts.dynamic || hosts.unread) return undefined;
  let n = 0;
  for (const name of names(value)) n += hosts.sizes[name] ?? 1;
  return n;
}

/** The actions this person may run (empty for who has none). */
export const useActions = () => useLoad(() => api.actions().catch(() => [] as ActionCard[]), []);

/**
 * AFS-212: as one's Home, the inbox of one's own runs: those that failed or wait for someone's
 * decision (an action-only person has no other inbox).
 */
function YourRuns() {
  const inbox = useLoad(() => api.inbox(midnight()), []);
  const items = inbox.data?.items.filter((i) => i.run) ?? [];
  if (!items.length) return null;
  return (
    <section aria-labelledby="your-runs" className="your-runs">
      <h2 id="your-runs">Your runs</h2>
      <ul className="list">
        {items.map((i) =>
          i.run ? (
            <li key={`${i.kind}:${i.run.id}`}>
              <Link to={runAddress(i.run)}>
                <span className="two">
                  <span className="title">{i.title}</span>
                  <span className="sub">
                    {[i.workspace?.name, i.failure?.error, ago(i.since)]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </span>
              </Link>
            </li>
          ) : null,
        )}
      </ul>
    </section>
  );
}

/** AFS-620: All or Published, kept in the address beside the workspace. */
function showPublished(only: boolean) {
  const query = new URLSearchParams(window.location.search);
  if (only) query.set('show', 'published');
  else query.delete('show');
  const rest = query.toString();
  navigate(`${window.location.pathname}${rest ? `?${rest}` : ''}`, { replace: true });
}

/** AFS-409: how many of one's last-run operations Recent lists. */
export const RECENT = 5;

/** AFS-409: an operation matches a search when every word is in its title or summary. */
export function catalogMatches(
  card: Pick<ActionCard, 'title' | 'summary'>,
  query: string,
): boolean {
  const text = `${card.title} ${card.summary}`.toLocaleLowerCase();
  return query
    .toLocaleLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => text.includes(word));
}

/** AFS-409: the titles more than one shown operation has: those cards say where each is. */
export function sharedTitles(cards: readonly Pick<ActionCard, 'title'>[]): Set<string> {
  const seen = new Map<string, number>();
  for (const c of cards) {
    const t = c.title.toLocaleLowerCase();
    seen.set(t, (seen.get(t) ?? 0) + 1);
  }
  return new Set([...seen].filter(([, n]) => n > 1).map(([t]) => t));
}

/** AFS-409: one's last-run operations, newest first. */
export function recentOf<C extends Pick<ActionCard, 'lastRun'>>(cards: readonly C[]): C[] {
  return cards
    .filter((c) => c.lastRun)
    .sort((a, b) => (b.lastRun?.createdAt ?? '').localeCompare(a.lastRun?.createdAt ?? ''))
    .slice(0, RECENT);
}

/** AFS-409: the cards by workspace, then project, in the order they come (by title). */
function grouped(cards: readonly LaunchableOperation[]) {
  const out = new Map<
    string,
    { name: string; projects: Map<string, { name: string; cards: LaunchableOperation[] }> }
  >();
  for (const c of cards) {
    const ws = out.get(c.workspace.key) ?? { name: c.workspace.name, projects: new Map() };
    out.set(c.workspace.key, ws);
    const p = ws.projects.get(c.project.key) ?? { name: c.project.name, cards: [] };
    ws.projects.set(c.project.key, p);
    p.cards.push(c);
  }
  return [...out].sort(([, a], [, b]) => a.name.localeCompare(b.name));
}

function OperationCard({
  card,
  where,
  mark,
  onStar,
}: {
  card: LaunchableOperation;
  /** AFS-620: say that it is published: the page lists others too. */
  mark: boolean;
  /** Say its workspace, project, inventory and mode: another shown card has its title. */
  where: boolean;
  onStar(card: ActionCard): void;
}) {
  const a = card;
  const star = a.favourite ? `Unstar ${a.title}` : `Star ${a.title}`;
  return (
    <li className="op-card">
      {/* AFS-620: a published one opens its form, another its Launch page. */}
      <Link
        to={a.published ? actionAddress(a.id) : launchAddress(a.workspace.key, a.project.key, a.id)}
        className="card"
      >
        <strong>{a.title}</strong>
        {a.summary && <span>{a.summary}</span>}
        {/* AFS-260: switched off, it stays here, said so, with whom to ask. */}
        {a.off && <span className="notice warn small">{a.off}</span>}
        {a.flowGone && <span className="notice warn small">{a.flowGone}</span>}
        {where && (
          <span className="op-where small" data-op-where>
            {[
              a.workspace.name,
              a.project.name,
              a.inventory,
              a.mode === 'real' ? 'real run' : 'check run',
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
        )}
        <span className="muted">
          {/* AFS-274: each names its workspace, as every Work page's rows do. */}
          {where ? '' : `${a.workspace.name} · `}
          {a.lastRun ? (
            <>
              You ran it {ago(a.lastRun.createdAt)}: {a.lastRun.words}
            </>
          ) : (
            'You have not run it yet'
          )}
        </span>
        <span className="op-marks">
          {a.mode === 'real' ? (
            <span className="real-mark">For real · changes hosts</span>
          ) : (
            // AFS-439: never "changes nothing": steps set to run in a check (check_mode: false)
            // still run, and the approvals a real run waits for pass by themselves.
            <span
              className="check-mark"
              title="Ansible's check mode: it reports what would change, where a step supports it. Steps set to run even in a check still run, and approvals pass by themselves."
            >
              Check · shows what would change
            </span>
          )}
          {a.approval && (
            <span className="approval-mark" data-asks-approval>
              asks for approval
            </span>
          )}
          {mark && a.published && (
            <span
              className="approval-mark"
              title="It has a form, for the people and groups it is published to"
              data-published
            >
              published
            </span>
          )}
        </span>
      </Link>
      {a.published && (
        <button
          type="button"
          className={`icon-button op-star${a.favourite ? ' on' : ''}`}
          aria-label={star}
          title={star}
          aria-pressed={!!a.favourite}
          onClick={() => onStar(a)}
        >
          <Icon name="star" />
        </button>
      )}
      {/* AFS-207: one's last run opens from its card. */}
      {a.lastRun && (
        <Link
          to={
            a.published
              ? progressAddress(a.lastRun.id)
              : `/runs/${encodeURIComponent(a.lastRun.id)}`
          }
          className="card-run small"
        >
          Your last run (#{a.lastRun.number})
        </Link>
      )}
    </li>
  );
}

/**
 * AFS-409: the operations one may run, as a catalog: a search over titles and summaries, one's
 * starred and last-run operations on top, then every one by workspace and project. `home`: the
 * page is one's home (their runs that need them come first). AFS-620: every operation one may
 * launch: the published ones are marked and open their form, the others open their Launch page.
 */
export function ActionsPage({ home }: { home?: boolean }) {
  const actions = useLoad(api.operations, []);
  const search = new URLSearchParams(useSearch());
  // AFS-274: every workspace's actions; `?workspace=<key>` narrows to one. The choices are the
  // actions' own workspaces: someone who only runs actions sees no workspace otherwise.
  const chosen = search.get('workspace') ?? undefined;
  const publishedOnly = search.get('show') === 'published';
  const [query, setQuery] = useState('');
  const [stars, setStars] = useState<Record<string, boolean>>({});
  const [problem, setProblem] = useState('');
  // A star pressed here counts at once; the server's list says it next time it is read.
  const all: LaunchableOperation[] = (actions.data ?? []).map((a) => {
    const on = stars[a.id] ?? !!a.favourite;
    const { favourite: _, ...rest } = a;
    return on ? { ...rest, favourite: true } : rest;
  });
  all.sort((a, b) => a.title.localeCompare(b.title));
  // Who may only run published operations has no others: no choice to make, and no mark.
  const mixed = all.some((a) => !a.published);
  const cards = publishedOnly ? all.filter((a) => a.published) : all;
  const workspaces = [
    ...new Map((actions.data ?? []).map((a) => [a.workspace.key, a.workspace])).values(),
  ];
  const inPlace = cards.filter((a) => !chosen || a.workspace.key === chosen);
  const searching = query.trim().length > 0;
  const shown = searching ? inPlace.filter((a) => catalogMatches(a, query)) : inPlace;
  // One operation is said once: its card with its star, not three times under three headings.
  const once = searching || inPlace.length === 1;
  const favourites = once ? [] : shown.filter((a) => a.favourite);
  const recent = once ? [] : recentOf(shown);
  const shared = sharedTitles(shown);
  const star = async (card: ActionCard) => {
    const on = !card.favourite;
    setStars((s) => ({ ...s, [card.id]: on }));
    setProblem('');
    try {
      await api.star(card.id, on);
    } catch (e) {
      // AFS-575: refused, or not known: the server's list says which it is.
      setStars(({ [card.id]: _asked, ...others }) => others);
      setProblem(messageOf(e));
      if (answerLost(e)) actions.reload();
    }
  };
  const list = (items: readonly LaunchableOperation[]) => (
    <ul className="cards action-cards">
      {items.map((a) => (
        <OperationCard
          key={a.id}
          card={a}
          where={shared.has(a.title.toLocaleLowerCase())}
          mark={mixed}
          onStar={star}
        />
      ))}
    </ul>
  );
  return (
    <>
      <PageHead title="Operations" help="actions.md">
        <WorkspaceFilter workspaces={workspaces} chosen={chosen} />
      </PageHead>
      {home && <YourRuns />}
      <Loading state={actions} />
      {actions.data?.length === 0 && (
        <p className="empty">
          No operations for you yet. An operation is made on a flow's page, with its{' '}
          <strong>Operations</strong> button, by someone who may edit the flow; it is listed here
          for everyone who may launch it.
        </p>
      )}
      {!!actions.data?.length && (
        <div className="op-search">
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search operations"
            aria-label="Search operations by title or description"
            data-op-search
          />
          {(mixed || publishedOnly) && (
            <fieldset className="op-show">
              <legend className="sr-only">Show</legend>
              {(
                [
                  [false, 'All'],
                  [true, 'Published'],
                ] as const
              ).map(([only, label]) => (
                <button
                  key={label}
                  type="button"
                  aria-pressed={publishedOnly === only}
                  onClick={() => showPublished(only)}
                >
                  {label}
                </button>
              ))}
            </fieldset>
          )}
        </div>
      )}
      {problem && (
        <p className="error" role="alert">
          {problem}
        </p>
      )}
      {!!actions.data?.length && inPlace.length === 0 && (
        <p className="empty">
          {publishedOnly && all.some((a) => !chosen || a.workspace.key === chosen)
            ? "No published operation here. An operation is published in its Settings, under Operation's form."
            : 'No operation of yours in this workspace.'}
        </p>
      )}
      {searching && inPlace.length > 0 && shown.length === 0 && (
        <p className="empty" role="status">
          No operation matches “{query.trim()}”.
        </p>
      )}
      {favourites.length > 0 && (
        <section aria-labelledby="op-favourites" className="op-section" data-op-favourites>
          <h2 id="op-favourites">Favourites</h2>
          {list(favourites)}
        </section>
      )}
      {recent.length > 0 && (
        <section aria-labelledby="op-recent" className="op-section" data-op-recent>
          <h2 id="op-recent">Recent</h2>
          {list(recent)}
        </section>
      )}
      {shown.length > 0 && (
        <section aria-labelledby="op-all" className="op-section" data-op-all>
          <h2
            id="op-all"
            className={favourites.length || recent.length || searching ? undefined : 'sr-only'}
          >
            {searching ? `${shown.length} found` : 'All operations'}
          </h2>
          {grouped(shown).map(([key, ws]) => (
            <section key={key} className="op-workspace" aria-label={ws.name}>
              <h3>{ws.name}</h3>
              {[...ws.projects].map(([pk, p]) => (
                <div key={pk} className="op-project">
                  <h4>{p.name}</h4>
                  {list(p.cards)}
                </div>
              ))}
            </section>
          ))}
        </section>
      )}
    </>
  );
}

/** AFS-207: the hosts a host list offers to pick: groups with their size, then hosts. */
interface Picks {
  names: string[];
  /** Hosts per group: a name with a size is a group. */
  sizes?: Record<string, number>;
  why?: string;
  /** AFS-215: a dynamic source finds hosts when it runs: other names may be typed. */
  dynamic?: boolean;
  /** Why a part of the inventory could not be read here: other names may be typed too. */
  unread?: string;
  /** The file and line at which Ansible stops reading the inventory. */
  stops?: string;
}

/** AFS-215: how many names the picker lists at once; a search narrows the rest. */
const PICKER_MOST = 50;

/**
 * AFS-215 (ADR-0040 §5): a host input's picker. A searchable list of the hosts and groups the
 * action allows (a group marked, with its size), each pick a chip, and how many it takes. A
 * one-host input shows groups but does not take them. Names come from the inventory only, unless
 * a dynamic source (or an inventory that cannot be read) leaves them to the run to check.
 */
function HostPicker({
  field,
  value,
  onChange,
  problem,
  hosts,
  hint,
}: {
  field: ActionField;
  value: string;
  onChange(value: string): void;
  problem?: string | undefined;
  hosts: Picks | 'reading' | undefined;
  hint: string;
}) {
  const id = useId();
  const [query, setQuery] = useState('');
  const one = field.max === 1;
  const picked = names(value);
  const p = hosts && hosts !== 'reading' ? hosts : undefined;
  const all = p?.names ?? [];
  const sizes = p?.sizes ?? {};
  // Free names: a source that finds hosts when it runs, or nothing to pick from.
  const free = !!p && (!!p.dynamic || !!p.unread || (!all.length && !!p.why));
  const typed = query.trim();
  const q = typed.toLowerCase();
  const matching = all.filter((n) => !q || n.toLowerCase().includes(q));
  const shown = matching.slice(0, PICKER_MOST);
  const takesGroup = (n: string) => !(one && sizes[n] !== undefined);
  const offerTyped =
    free && !!typed && !typed.includes(',') && !all.includes(typed) && !picked.includes(typed);
  const pick = (n: string) => {
    if (!takesGroup(n)) return;
    if (picked.includes(n)) onChange(hostText(picked.filter((x) => x !== n)));
    else onChange(hostText(one ? [n] : [...picked, n]));
    setQuery('');
  };
  const counter = field.max ? `${picked.length} of ${field.max}` : pickedWords(picked, sizes);
  // AFS-312: a chip's × goes with its chip: the focus goes to the next chip's × (else the one
  // before, else the search), not to the page's body.
  const land = useFocusLanding();
  const box = useRef<HTMLFieldSetElement>(null);
  const takeOut = (n: string) => {
    const at = picked.indexOf(n);
    const rest = picked.filter((x) => x !== n);
    onChange(hostText(rest));
    const next = rest[at] ?? rest[at - 1];
    land(() =>
      next
        ? [...(box.current?.querySelectorAll('[data-picked]') ?? [])]
            .find((chip) => chip.getAttribute('data-picked') === next)
            ?.querySelector<HTMLButtonElement>('.chip-x')
        : box.current?.querySelector<HTMLInputElement>('input[type=search]'),
    );
  };
  const described = [`${id}-count`, hint && `${id}-hint`, problem && `${id}-problem`]
    .filter(Boolean)
    .join(' ');
  return (
    <fieldset
      className={`field host-picker${problem ? ' invalid' : ''}`}
      aria-describedby={described}
      data-picker={field.name}
      ref={box}
    >
      <legend>
        {field.label}
        {!field.required && <span className="muted"> (optional)</span>}
      </legend>
      <div className="picked">
        {picked.map((n) => (
          <span key={n} className="chip on" data-picked={n}>
            {n}
            {sizes[n] !== undefined && <span className="chip-size"> · group of {sizes[n]}</span>}
            <button
              type="button"
              className="chip-x"
              aria-label={`Take out ${n}`}
              title={`Take out ${n}`}
              onClick={() => takeOut(n)}
            >
              ×
            </button>
          </span>
        ))}
        <span className="muted small" id={`${id}-count`} aria-live="polite">
          {counter}
        </span>
      </div>
      <input
        type="search"
        autoComplete="off"
        spellCheck={false}
        aria-label={`Search the hosts and groups for ${field.label}`}
        placeholder={free ? 'Search, or type a name' : 'Search hosts and groups'}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && query) {
            e.preventDefault();
            setQuery('');
          }
          if (e.key !== 'Enter') return;
          // Enter picks the only match, or the name typed: it never runs the form from here.
          e.preventDefault();
          const takeable = matching.filter(takesGroup);
          if (offerTyped && !takeable.length) pick(typed);
          else if (takeable.length === 1) pick(takeable[0] as string);
        }}
      />
      {hosts === 'reading' ? (
        <small className="muted">Reading the names you can pick…</small>
      ) : (
        <ul className="picker-list" aria-label={`Hosts and groups for ${field.label}`}>
          {offerTyped && (
            <li>
              <button type="button" onClick={() => pick(typed)}>
                Add {typed} <span className="muted">· checked when the run starts</span>
              </button>
            </li>
          )}
          {shown.map((n) => {
            const size = sizes[n];
            const on = picked.includes(n);
            const groupOnly = !takesGroup(n);
            return (
              <li key={n}>
                <button
                  type="button"
                  aria-pressed={on}
                  disabled={groupOnly}
                  className={on ? 'on' : undefined}
                  {...(size !== undefined
                    ? {
                        'aria-label': `${n}: group of ${size === 1 ? 'one host' : `${size} hosts`}${groupOnly ? ': pick one host' : ''}`,
                      }
                    : {})}
                  onClick={() => pick(n)}
                >
                  <span className="pick-name">{n}</span>
                  {size !== undefined && (
                    <span className="muted">
                      {' '}
                      · {groupOnly ? 'a group' : 'group'},{' '}
                      {size === 1 ? 'one host' : `${size} hosts`}
                      {groupOnly ? ': pick one host' : ''}
                    </span>
                  )}
                  {on && <span className="badge ok">picked</span>}
                </button>
              </li>
            );
          })}
          {!shown.length && !offerTyped && (
            <li className="muted small">
              {q ? `No host or group matches ${typed}.` : (p?.why ?? 'Nothing to pick.')}
            </li>
          )}
        </ul>
      )}
      {matching.length > shown.length && (
        <small className="muted">
          {matching.length - shown.length} more: search to narrow the list.
        </small>
      )}
      {(hint || free) && (
        <small className="muted" id={`${id}-hint`}>
          {hint}
          {free
            ? `${hint ? ' ' : ''}${p?.unread ? `The inventory could not be read here: ${p.unread}. Other names may be typed: they are checked when the run starts.` : p?.dynamic ? 'Names the inventory finds when it runs may be typed: they are checked when the run starts.' : `${p?.why ?? ''}.`}`
            : ''}
        </small>
      )}
      {p?.stops && all.length > 0 && (
        <small className="bad-text">
          A run will not start: Ansible stops reading the inventory at {p.stops}.
        </small>
      )}
      {problem && (
        <small className="bad-text" id={`${id}-problem`} role="alert">
          {problem}
        </small>
      )}
    </fieldset>
  );
}

/** One field of a launch form: its label and help, choices, or the host picker (AFS-401: the
 * Launch tab's too). */
export function ActionInput({
  field,
  value,
  onChange,
  problem,
  hosts,
}: {
  field: ActionField;
  value: string;
  onChange(value: string): void;
  problem?: string;
  hosts?: Picks | 'reading';
}) {
  const label = (
    <>
      {field.label}
      {!field.required && <span className="muted"> (optional)</span>}
    </>
  );
  const many = field.type === 'host_list';
  const one = field.max === 1;
  const sizes = hosts && hosts !== 'reading' ? hosts.sizes : undefined;
  // AFS-207: how many it takes, said with the help line.
  const uses = runsWhenEmpty(field, value);
  const hint = [
    field.help ? sentence(field.help) : undefined,
    uses ? `Empty: it runs with ${uses}.` : undefined,
    field.max ? `It takes ${takesWords(field.max)}.` : undefined,
  ]
    .filter(Boolean)
    .join(' ');
  /** A chip: a group says it is one, and how many hosts it has. */
  const chip = (n: string, extra?: { name: string }) => {
    const on = names(value).includes(n);
    const size = sizes?.[n];
    return (
      <button
        key={n}
        type="button"
        {...extra}
        className={`chip${on ? ' on' : ''}${size !== undefined ? ' group' : ''}`}
        aria-pressed={on}
        {...(size !== undefined
          ? { 'aria-label': `${n}: group of ${size === 1 ? 'one host' : `${size} hosts`}` }
          : {})}
        onClick={() => onChange(toggle(value, n, one))}
      >
        {n}
        {size !== undefined && <span className="chip-size"> · group of {size}</span>}
      </button>
    );
  };
  // AFS-215: a host input without choices is picked from the inventory, not typed.
  if (many && !field.choices?.length)
    return (
      <HostPicker
        field={field}
        value={value}
        onChange={onChange}
        problem={problem}
        hosts={hosts}
        hint={hint}
      />
    );
  if (many && field.choices?.length)
    return (
      <fieldset className={`field pick${problem ? ' invalid' : ''}`} aria-describedby={undefined}>
        <legend>{label}</legend>
        <div className="name-chips">{field.choices.map((c) => chip(c, { name: field.name }))}</div>
        {hint && <small className="muted">{hint}</small>}
        {problem && <small className="bad-text">{problem}</small>}
      </fieldset>
    );
  return (
    <Labelled label={label} hint={hint || undefined} problem={problem}>
      {(props) =>
        field.choices?.length ? (
          <select
            {...props}
            name={field.name}
            value={value}
            onChange={(e) => onChange(e.target.value)}
          >
            <option value="">(choose)</option>
            {field.choices.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        ) : field.type === 'boolean' ? (
          <select
            {...props}
            name={field.name}
            value={value}
            onChange={(e) => onChange(e.target.value)}
          >
            <option value="">(choose)</option>
            <option value="true">Yes</option>
            <option value="false">No</option>
          </select>
        ) : (
          <input
            {...props}
            name={field.name}
            type="text"
            autoComplete="off"
            spellCheck={false}
            value={value}
            onChange={(e) => onChange(e.target.value)}
          />
        )
      }
    </Labelled>
  );
}

/**
 * AFS-207: an action that cannot be opened, said with a title, why, and the way back: a bare
 * "No such action" left someone from a NetBox link stuck.
 */
export function ActionRefused({ message }: { message: string }) {
  const bare = /^No such published operation\.?$/.test(message);
  return (
    <>
      <PageHead title="This operation cannot be run" help="actions.md" />
      <section className="panel action-form" aria-label="Why">
        <p className="notice warn" role="alert">
          {bare
            ? 'There is no such operation for you: it was removed, or it is not yours to run. Whoever sent you here, or an administrator, can tell you which.'
            : message}
        </p>
        <div className="actions">
          <Link to="/operations" className="button">
            Back to operations
          </Link>
        </div>
      </section>
    </>
  );
}

/** AFS-207: the values a page's address gives an action's form ("Run it again"), by name. */
function valuesOfAddress(form: ActionFormData): Record<string, string> {
  const query = new URLSearchParams(window.location.search);
  return Object.fromEntries(
    form.fields.flatMap((f) => {
      const v = query.get(f.name);
      return v === null ? [] : [[f.name, v]];
    }),
  );
}

/**
 * AFS-413: what a published operation runs and who may run it, in one line, and the flow's
 * unsaved changes when it has some.
 */
export function StandingLine({ standing }: { standing: PublishedStanding }) {
  return (
    <>
      <p className="muted" data-published-standing>
        {publishedWords(standing)} ·{' '}
        <span data-runners>{runnersWords(standing.runners, standing.byRole)}</span>
      </p>
      {standing.unsaved && (
        <p className="warn-text" data-unsaved-flow>
          {UNSAVED_WORDS}
        </p>
      )}
    </>
  );
}

/**
 * AFS-413: publishing ends here, on the operation's form as its runners see it: one line says
 * it is published, how many may run it, and leads to who may run it.
 */
function JustPublished({ id }: { id: string }) {
  const state = useLoad(() => api.configAction(id), [id]);
  const place = state.data?.place;
  const standing = state.data?.standing;
  if (!standing) return null;
  return (
    <div className="notice ok" role="status" data-just-published>
      <p>It is published: this is its form as its runners see it.</p>
      <StandingLine standing={standing} />
      {place && (
        <p>
          <Link
            to={`/w/${encodeURIComponent(place.workspaceKey)}/${encodeURIComponent(place.projectKey)}/launch/${encodeURIComponent(id)}/settings#launch-form`}
          >
            Who may run it, and its NetBox and Zabbix links
          </Link>
        </p>
      )}
    </div>
  );
}

export function ActionPage({ id }: { id: string }) {
  const form = useLoad(() => api.action(id), [id]);
  const [published] = useState(() => window.location.hash === '#published');
  if (form.error) return <ActionRefused message={form.error} />;
  if (!form.data) return <Loading state={form} />;
  return (
    <>
      <PageHead title={form.data.title} lead={form.data.summary} help="actions.md" />
      {published && <JustPublished id={id} />}
      <ActionFormView key={id} id={id} form={form.data} start={valuesOfAddress(form.data)} />
    </>
  );
}

/** AFS-176: the host names a host list offers: its group's hosts when the action narrows it. */
export function picksFor(
  field: ActionField,
  hosts: { loading?: boolean; data?: ActionHosts | undefined },
): Picks | 'reading' {
  if (hosts.loading) return 'reading';
  const data = hosts.data;
  if (!data) return { names: [], why: 'The names cannot be read now' };
  if (field.group) {
    const inGroup = data.inGroup?.[field.group];
    return inGroup?.length
      ? { names: inGroup }
      : {
          names: [],
          why: data.unread
            ? `Who is in ${field.group} cannot be told: the inventory could not be read here (${data.unread})`
            : data.stops
              ? `A run will not start: Ansible stops reading the inventory at ${data.stops}`
              : `The inventory names no hosts in ${field.group}`,
        };
  }
  return {
    names: [...data.groups, ...data.hosts],
    ...(data.sizes ? { sizes: data.sizes } : {}),
    ...(data.why ? { why: data.why } : {}),
    ...(data.dynamic ? { dynamic: true } : {}),
    ...(data.unread ? { unread: data.unread } : {}),
    ...(data.stops ? { stops: data.stops } : {}),
  };
}

/**
 * AFS-207: starts an action's run; when the same values ran a moment ago, asks whether to run
 * again or open that run. Resolves with the progress page to open; throws the other refusals.
 */
export async function startAction(
  /** Of the page it is asked for on (useHere). */
  signal: AbortSignal,
  id: string,
  values: Record<string, string>,
  from?: { link: true; reply?: string | undefined },
  /**
   * AFS-481: the form the page showed, by its fingerprint: moved since, nothing starts. AFS-505:
   * and whether it runs for real, for the question.
   */
  shown?: Pick<ActionFormData, 'seen' | 'mode'>,
): Promise<string> {
  // AFS-422: a pick that only partly survives is confirmed first, then run with those devices.
  const run = (again?: boolean) =>
    launchHeld(id, {} as { devices?: string[] }, (_id, body) =>
      api.runAction(signal, id, values, from, again, body.devices, shown?.seen),
    );
  try {
    return progressAddress((await run()).id);
  } catch (e) {
    const twin = e instanceof ApiError && e.code === 'duplicate' ? e.details.run : undefined;
    if (!twin) throw e;
    // AFS-505: the run before may have been the other kind (the operation changed since): the
    // question says which kind this one is, and a real run is not the default answer.
    const real = shown?.mode === 'real';
    const how = !shown?.mode ? 'again' : real ? 'again, for real' : 'again, as a check';
    if (
      !(await ask(`${messageOf(e)}. Run it ${how}?`, {
        yes: real ? 'Run again for real' : 'Run again',
        no: 'Open that run',
        ...(real ? { cancelFirst: true } : {}),
      }))
    )
      return progressAddress(twin.id);
    return progressAddress((await run(true)).id);
  }
}

/** AFS-481: the operation as it is now, when a run was refused because its page showed another. */
export const movedForm = (e: unknown): ActionFormData | undefined =>
  e instanceof ApiError && e.code === 'operation_changed'
    ? (e.details.form as unknown as ActionFormData | undefined)
    : undefined;

/**
 * An action's short form: its asked inputs, what will happen, and Run. AFS-176: a link's page
 * gives it the link's values (`start`), shows only the fields still to fill (`only`; the others
 * are listed as given), and says the run came by a link (`from`).
 */
export function ActionFormView({
  id,
  form: opened,
  start,
  only: onlyAtFirst,
  problems: firstProblems,
  from,
}: {
  id: string;
  form: ActionFormData;
  start?: Record<string, string>;
  only?: string[];
  problems?: Record<string, string>;
  from?: { link: true; reply?: string | undefined };
}) {
  // AFS-481: the form a refused run came back with. It replaces the one the page opened with, all
  // its fields are shown, and the next press asks again about what is on the screen then.
  const [fresh, setFresh] = useState<ActionFormData>();
  const f = fresh ?? opened;
  const only = fresh ? undefined : onlyAtFirst;
  /** What was typed or picked; a field not touched has its start value. */
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [problems, setProblems] = useState<Record<string, string>>(firstProblems ?? {});
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<string>();
  // AFS-312: the link to copy by hand when the browser refuses the clipboard.
  const [byHand, setByHand] = useState<string>();
  // AFS-312: Run is disabled while it checks and asks: "Not now" (or Escape) gives the focus back
  // to it once it is enabled again, not to the page's body.
  const land = useFocusLanding();
  const runButton = useRef<HTMLButtonElement>(null);
  const shown = only ? f.fields.filter((x) => only.includes(x.name)) : f.fields;
  const needsHosts = shown.some((x) => x.hosts);
  const hosts = useLoad(
    async () => (needsHosts ? api.actionHosts(id) : undefined),
    [id, needsHosts, fresh?.seen],
  );
  const values = Object.fromEntries(
    f.fields.map((x) => [x.name, typed[x.name] ?? start?.[x.name] ?? x.text]),
  );
  const given = only ? f.fields.filter((x) => !only.includes(x.name)) : [];
  // AFS-575: what was typed or picked is asked about before the page is left, as on other forms.
  const release = useUnsaved(f.fields.some((x) => values[x.name] !== (start?.[x.name] ?? x.text)));

  const showMoved = (now: ActionFormData) => {
    setError(formChangedWords(f, now));
    setFresh(now);
  };

  const here = useHere();
  const run = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const on = here();
    setError(undefined);
    const empty = f.fields.filter((x) => x.required && !values[x.name]?.trim());
    if (empty.length) {
      setProblems(Object.fromEntries(empty.map((x) => [x.name, `${x.label} is needed`])));
      return;
    }
    setProblems({});
    setBusy(true);
    try {
      // AFS-207: the values are checked as the run would check them, before the confirm: a host
      // outside the group or the inventory, more hosts than it takes. And how many hosts a
      // group is, for the question.
      let counts: Record<string, number> | undefined;
      if (f.fields.some((x) => x.type === 'host_list')) {
        const query = queryOf(values, Object.fromEntries(f.fields.map((x) => [x.name, x.text])));
        const checked = await api.actionLink(id, query).catch(() => undefined);
        if (f.seen && checked?.form.seen && checked.form.seen !== f.seen) {
          showMoved(checked.form);
          return;
        }
        const wrong = Object.fromEntries(
          (checked?.problems ?? []).map((p) => [p.field, p.message]),
        );
        if (Object.keys(wrong).length) {
          setProblems(wrong);
          return;
        }
        counts =
          checked?.counts ??
          Object.fromEntries(
            f.fields.flatMap((x) => {
              const n =
                x.type === 'host_list' ? countOf(values[x.name] ?? '', hosts.data) : undefined;
              return n === undefined ? [] : [[x.name, n]];
            }),
          );
      }
      if (f.confirm) {
        // AFS-215: a host list names its hosts and how many: "Switch on 1 host: sw-edge-02".
        const chosen = f.fields
          .map((x) =>
            x.type === 'host_list' && values[x.name]?.trim()
              ? hostsLine(x.label, values[x.name] as string, counts?.[x.name], hosts.data?.sizes)
              : `${x.label}: ${valueWords(x, values[x.name] ?? '', counts?.[x.name])}`,
          )
          .join('; ');
        // AFS-207: the question repeats whether it changes things.
        const how = f.mode === 'real' ? 'for real' : 'as a check';
        if (
          !(await ask(`Run "${f.title}" ${how} now?${chosen ? ` ${chosen}.` : ''}`, {
            yes: f.mode === 'real' ? 'Run for real' : 'Run the check',
            no: 'Not now',
            cancelFirst: f.mode === 'real',
          }))
        ) {
          land(() => runButton.current);
          return;
        }
      }
      const progress = await startAction(on, id, givenTexts(values, f.fields), from, f);
      release();
      navigate(progress);
    } catch (e) {
      const now = movedForm(e);
      if (now) {
        showMoved(now);
        return;
      }
      const field = e instanceof ApiError ? e.details.field : undefined;
      const each = e instanceof ApiError ? (e.details.problems ?? []) : [];
      const at = Object.fromEntries(
        [...each, ...(field ? [{ field, message: messageOf(e) }] : [])]
          .filter((p) => p.field && f.fields.some((x) => x.name === p.field))
          .map((p) => [p.field as string, p.message]),
      );
      setProblems(at);
      if (!Object.keys(at).length) setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="panel action-form" aria-label="Run this operation">
      {f.blocked ? (
        <p className="notice warn" role="status">
          {f.blocked}.{f.ask.length ? ` Ask ${f.ask.join(' or ')}.` : ''}
        </p>
      ) : (
        <form className="form" noValidate onSubmit={run}>
          {given.length > 0 && (
            <>
              <h2>From the link</h2>
              <dl className="facts">
                {given.map((x) => (
                  <div key={x.name}>
                    <dt>{x.label}</dt>
                    <dd>{values[x.name] || <span className="muted">(none)</span>}</dd>
                  </div>
                ))}
              </dl>
              <h2>Still to fill in</h2>
            </>
          )}
          {f.fields.length === 0 && <p className="muted">It asks nothing: Run is all.</p>}
          {shown.map((x) => (
            <ActionInput
              key={x.name}
              field={x}
              value={values[x.name] ?? ''}
              problem={problems[x.name]}
              onChange={(v) => {
                setTyped({ ...typed, [x.name]: v });
                if (problems[x.name]) setProblems({ ...problems, [x.name]: '' });
              }}
              {...(x.hosts ? { hosts: picksFor(x, hosts) } : {})}
            />
          ))}
          <OlderState lost={f.commitsLost} project={f.operationPage?.split('/launch/')[0]} />
          <div className="happens">
            <h2>What will happen</h2>
            <ul>
              {f.happens.map((h) => (
                <li key={h}>{h}</li>
              ))}
            </ul>
          </div>
          {error && (
            <p className="notice error" role="alert">
              {error}
            </p>
          )}
          <div className="actions">
            <button type="submit" className="primary" disabled={busy} ref={runButton}>
              {busy ? 'Starting…' : 'Run'}
            </button>
            {/* AFS-201: a person shares the action with what they filled in. */}
            {f.fields.length > 0 && (
              <button
                type="button"
                onClick={async () => {
                  const link = linkWithValues(
                    window.location.origin,
                    id,
                    values,
                    Object.fromEntries(f.fields.map((x) => [x.name, x.text])),
                  );
                  setByHand(undefined);
                  try {
                    await navigator.clipboard.writeText(link);
                    setCopied('Copied: the link opens this operation with these values.');
                  } catch {
                    setCopied('The link could not be copied here: copy it from below.');
                    setByHand(link);
                  }
                }}
              >
                Copy a link with these values
              </button>
            )}
          </div>
          {copied && (
            <p className="muted small" role="status">
              {copied}
            </p>
          )}
          {byHand && <Copyable text={byHand} label="the link" />}
        </form>
      )}
      {f.ask.length > 0 && (
        <p className="muted small">Questions about it: ask {f.ask.join(' or ')}.</p>
      )}
      <p className="links">
        {!f.blocked && <Link to="/operations">Back to operations</Link>}
        {f.operationPage && <Link to={f.operationPage}>Its operation</Link>}
        {f.editPage && <Link to={f.editPage}>Change this operation</Link>}
      </p>
    </section>
  );
}

const STEP_MARK: Record<ActionProgress['steps'][number]['state'], string> = {
  done: 'Done',
  running: 'Running',
  waiting: 'Waiting',
  failed: 'Failed',
  // AFS-207: a step the run did not get to.
  'not run': 'Not reached',
  'to do': 'To do',
};

/** A run's progress, live: its stream says it again whenever it changes. */
function useProgress(run: string) {
  const first = useLoad(() => api.actionProgress(run), [run]);
  const [live, setLive] = useState<ActionProgress>();
  useEffect(() => {
    setLive(undefined);
    if (typeof EventSource === 'undefined') return;
    const events = new LiveStream({
      url: () => `/api/v2/operations/published/runs/${encodeURIComponent(run)}/events`,
      on: { progress: (now) => setLive(now as ActionProgress), end: () => undefined },
      end: 'end',
    });
    return () => events.close();
  }, [run]);
  return { ...first, data: live ?? first.data };
}

function ProgressSteps({ steps }: { steps: ActionProgress['steps'] }) {
  return (
    <ol className="progress-steps">
      {steps.map((s) => (
        <li key={s.id} className={`step-${s.state.replace(' ', '-')}`}>
          <span className="step-mark">{STEP_MARK[s.state]}</span>
          <span>{s.title}</span>
        </li>
      ))}
    </ol>
  );
}

export function ActionRunPage({ run }: { run: string }) {
  const progress = useProgress(run);
  const p = progress.data;
  // AFS-299: who only runs the action opens their failed run here: its inbox item is read.
  useMarkFailedRead(run, p?.run.state, !!p);
  if (!p) return <Loading state={progress} />;
  const ended = !['queued', 'running', 'waiting'].includes(p.run.state);
  // AFS-411: the same status words as the run's Report: the step of how many and the devices,
  // the approval with who, since and until when.
  const status = ended
    ? undefined
    : statusWords({
        state: p.run.state,
        ...(p.stepAt ? { stepAt: p.stepAt } : {}),
        ...(p.devices ? { devices: p.devices } : {}),
        ...(p.waiting ? { waiting: p.waiting } : {}),
      });
  return (
    <>
      <PageHead
        title={p.published.title}
        lead={`Run #${p.run.number}, started by ${p.run.startedBy} ${ago(p.run.createdAt)}`}
        help="actions.md"
      />
      <section className="panel progress" aria-label="How it goes">
        {/* AFS-176: an action that runs as its link opens says what the link started. */}
        {new URLSearchParams(window.location.search).get('started') === 'link' && (
          <p className="notice ok">
            The link started {p.published.title} (run #{p.run.number}).
          </p>
        )}
        {/* AFS-207: the link opened again a moment later (Back, a second tab) started nothing. */}
        {new URLSearchParams(window.location.search).get('started') === 'twin' && (
          <p className="notice info">
            Opened again with the same values: it did not start another run (showing run #
            {p.run.number}).
          </p>
        )}
        <p className="progress-headline" role="status" aria-live="polite">
          <StateBadge state={p.run.state} />
          <span data-status-words={status ? true : undefined}>{status ?? p.headline}</span>
        </p>
        {p.total > 0 && (
          <>
            <div
              className="progress-bar"
              role="progressbar"
              aria-label="Steps done"
              aria-valuemin={0}
              aria-valuemax={p.total}
              aria-valuenow={p.done}
            >
              <span style={{ width: `${Math.round((100 * p.done) / p.total)}%` }} />
            </div>
            <p className="muted">
              {p.done} of {p.total} {p.total === 1 ? 'step' : 'steps'} done
              {p.run.mode === 'check' ? ' · check' : ''}
            </p>
            {/* AFS-213: the steps are a detail once the run ended: the hosts lead. */}
            {ended ? (
              <details className="fold oc-steps">
                <summary>Details: the steps</summary>
                <ProgressSteps steps={p.steps} />
              </details>
            ) : (
              <ProgressSteps steps={p.steps} />
            )}
          </>
        )}
        {/* AFS-213: once it ended, how each host went, in plain words. */}
        {ended && p.hosts?.length ? (
          <HostOutcomes
            data={{
              hosts: p.hosts as HostOutcomeLine[],
              ...(p.counts ? { counts: p.counts } : {}),
              total: p.hosts.length + (p.hostsMore ?? 0),
              page: 1,
            }}
          />
        ) : null}
        {p.waiting && !status && (
          <p className="notice warn">
            Waiting since {ago(p.waiting.since)} for{' '}
            {p.waiting.by.length ? p.waiting.by.join(' or ') : 'an approver'} to decide{' '}
            {p.waiting.step}.
          </p>
        )}
        {p.failed && (
          <div className="notice error" role="alert">
            <p>{p.failed}.</p>
            {p.ask.length > 0 && <p>Ask {p.ask.join(' or ')} what to do next.</p>}
          </div>
        )}
        {p.inputs.length > 0 && (
          <>
            <h2>What it was asked</h2>
            <dl className="facts">
              {p.inputs.map((i) => (
                <div key={i.label}>
                  <dt>{i.label}</dt>
                  <dd>{i.value || <span className="muted">(none)</span>}</dd>
                </div>
              ))}
            </dl>
          </>
        )}
        <div className="actions">
          {ended && p.again && (
            <Link to={p.again} className="button">
              Run it again
            </Link>
          )}
          <Link to="/operations">All operations</Link>
          {p.runPage && <Link to={p.runPage}>The full run page</Link>}
        </div>
        {!p.failed && p.ask.length > 0 && (
          <p className="muted small">Questions about it: ask {p.ask.join(' or ')}.</p>
        )}
      </section>
    </>
  );
}

// --- on the action's own page (AFS-201; it was on its operation's Settings tab)

interface FlowInput {
  name: string;
  type?: string | undefined;
  secret: boolean;
  description?: string | undefined;
  /** AFS-201: the value it runs with now (the configuration's), as the launch form says it. */
  text?: string | undefined;
}

interface AskedRow {
  on: boolean;
  label: string;
  help: string;
  choices: string;
  /** AFS-176: a host list's inventory group. */
  group: string;
  /** AFS-207: a host list's start value (empty: the runner picks). */
  start: string;
  /** AFS-207: how many hosts it takes: '' any, '1' one, else up to that many. */
  max: string;
}

/**
 * AFS-436: the commit a publication with real runs runs, and what "Update to latest" brings:
 * the commits and files since, read first, then the one commit looked at.
 */
function PublicationCommit({
  config,
  action,
  onChange,
}: {
  config: string;
  action: Action;
  onChange: () => void;
}) {
  const state = useLoad(() => api.publicationUpdate(config), [config, action.commit]);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const land = useFocusLanding();
  const box = useRef<HTMLDivElement>(null);
  const at = (what: string) => () => box.current?.querySelector<HTMLElement>(what);
  const data = state.data;
  // AFS-575: the notice on the values (publishedValues.tsx) leads here with the preview open.
  const asked = useHash() === `#${UPDATE_LATEST}` && !!data?.pinned && data.latest !== data.pinned;
  useEffect(() => {
    if (!asked) return;
    setOpen(true);
    box.current?.scrollIntoView?.({ block: 'center' });
    land(() => box.current?.querySelector<HTMLElement>('[data-update-to]'));
  }, [asked, land]);
  /** Done or cancelled: the address no longer asks, so the same link opens it again. */
  const close = () => {
    setOpen(false);
    if (window.location.hash === `#${UPDATE_LATEST}`)
      window.history.replaceState(
        window.history.state,
        '',
        `${window.location.pathname}${window.location.search}`,
      );
  };
  if (!data) return null;
  const pinTo = async (to: string) => {
    setBusy(true);
    setError(undefined);
    try {
      await api.updatePublication(config, to);
      close();
      onChange();
      land(at('[data-commit-words]'));
    } catch (e) {
      setError(messageOf(e));
      state.reload();
    } finally {
      setBusy(false);
    }
  };
  const short = (c: string) => c.slice(0, 12);
  if (!data.pinned)
    return (
      <div className="publication-commit" data-publication-commit="follows">
        <p className="muted">
          {action.follow
            ? `Real runs use the newest commit of ${data.branch ?? 'its branch'}, as chosen.`
            : `Real runs use the newest commit of ${data.branch ?? 'its branch'}: it was published before publications ran one commit.`}
        </p>
        {data.latest && (
          <button type="button" disabled={busy} onClick={() => pinTo(data.latest as string)}>
            Run only {short(data.latest)}
          </button>
        )}
        {error && (
          <p className="notice warn" role="alert">
            {error}
          </p>
        )}
      </div>
    );
  const behind = data.latest && data.latest !== data.pinned;
  return (
    <div className="publication-commit" data-publication-commit="pinned" ref={box}>
      <p className="muted" tabIndex={-1} data-commit-words>
        {behind
          ? `${data.branch ?? 'Its branch'} has moved on to ${short(data.latest as string)}${
              data.commits.length
                ? ` (${data.commits.length}${data.more ? '+' : ''} newer commit${data.commits.length === 1 && !data.more ? '' : 's'})`
                : ''
            }.`
          : `That is the newest commit of ${data.branch ?? 'its branch'} now. A later one is taken only when you choose it here.`}
      </p>
      {behind && !open && (
        <button
          type="button"
          onClick={() => {
            setOpen(true);
            land(at('[data-update-to]'));
          }}
          data-update-latest
        >
          Update to latest
        </button>
      )}
      {behind && open && (
        <div className="update-latest" data-update-preview>
          {data.onBranch === false && (
            <p className="warn-text">
              The commit it runs is no longer on {data.branch ?? 'its branch'}: the branch was
              rewritten.
            </p>
          )}
          {data.commits.length > 0 && (
            <ul className="plain" aria-label="Commits it brings">
              {data.commits.map((c) => (
                <li key={c.commit}>
                  <code>{c.commit.slice(0, 7)}</code> {c.subject}{' '}
                  <span className="muted">· {c.author}</span>
                </li>
              ))}
            </ul>
          )}
          {data.more && <p className="muted">And older ones.</p>}
          {!!data.gone?.length && (
            <p className="warn-text" data-form-loses>
              The form stops asking for {data.gone.map((g) => `${g.label} (${g.name})`).join(', ')}:
              the flow at {short(data.latest as string)} has no such input
              {data.added?.length ? ` (its new inputs: ${data.added.join(', ')})` : ''}. Runners can
              no longer give it, so a run uses what the flow does without it. Change the form after
              the update to ask for the new name.
            </p>
          )}
          {!!data.unused?.length && (
            <p className="warn-text" data-unused-values>
              Start values with no input there: {data.unused.join(', ')}. The form does not run at
              that commit until they are removed or moved to another input.
            </p>
          )}
          {data.unread && (
            <p className="warn-text">
              The flow at {short(data.latest as string)} cannot be read: {data.unread}
            </p>
          )}
          <p>
            {data.files.length
              ? `Files it changes: ${data.files.map((f) => `${f.file} (${f.change})`).join(', ')}${
                  data.moreFiles ? `, and ${data.moreFiles} more` : ''
                }.`
              : 'It changes no files.'}
          </p>
          <div className="actions">
            <button
              type="button"
              className="primary"
              data-update-to
              disabled={busy}
              onClick={() => pinTo(data.latest as string)}
            >
              Update to {short(data.latest as string)}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                close();
                land(at('[data-update-latest]'));
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      {error && (
        <p className="notice warn" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

const NEW: ActionSettings = {
  title: '',
  summary: '',
  asked: [],
  mode: 'check',
  confirm: true,
  enabled: true,
  reply: null,
};

const SYSTEM_WORDS = { netbox: 'NetBox', zabbix: 'Zabbix' } as const;

/**
 * AFS-232: the groups of a configuration's inventory and how many hosts each has (the groups
 * `all` and `ungrouped` left out); undefined when the inventory cannot be read.
 */
export async function inventoryGroupSizes(
  config: string,
): Promise<Record<string, number> | undefined> {
  try {
    const r = await api.launchFacts(config, { inputs: {}, groups: true } as LaunchRequest);
    return Object.fromEntries(
      (r.groups ?? [])
        .filter((g) => g !== 'all' && g !== 'ungrouped')
        .map((g) => [g, r.groupHosts?.[g]?.count ?? 0]),
    );
  } catch {
    return undefined;
  }
}

const PUBLICATION_LABELS: Record<string, string> = {
  title: 'Title',
  summary: 'What it does',
  asked: 'What it asks',
  mode: 'It runs',
  confirm: 'Asks to confirm',
  enabled: 'Enabled',
  scope: 'Device scope',
  reply: 'Result back',
  commit: 'The commit it runs',
  follow: 'Follows its branch',
};

const scopeWords = (s: { allow: string[]; max: number }) =>
  `${s.allow.join(', ')}, at most ${s.max === 1 ? 'one device' : `${s.max} devices`}`;

/** The action of a configuration: make it one, change its words, and who may run it. */
export function ConfigActionSection({
  config,
  name,
  inputs,
  workspace,
  onChange,
  values,
  heading = 'Settings',
}: {
  config: string;
  name: string;
  /** AFS-401: what the section is called where it is one of several (a configuration's Settings). */
  heading?: string;
  /** The flow's inputs (the launch form's fields). */
  inputs: FlowInput[];
  /** AFS-176: the workspace's key, for its NetBox and Zabbix credentials. */
  workspace?: string;
  /** AFS-254: told when the action is saved or removed (the page's heading names it). */
  onChange?: () => void;
  /** AFS-201: the action's Values, shown under its Settings once it is an action. */
  values?: (action: Action) => ReactNode;
}) {
  const id = useId();
  // AFS-254: typing not saved yet is asked about before the page is left, as on other forms.
  const [self] = useState(() => ({}));
  useEffect(() => () => holdUnsaved(self, false), [self]);
  // AFS-485: the form and the button that opens it take each other's place: the focus goes on to
  // the form's first field, and back to the button.
  const land = useFocusLanding();
  const panel = useRef<HTMLElement>(null);
  const close = () => {
    holdUnsaved(self, false);
    setEditing(false);
    land(() => panel.current?.querySelector<HTMLElement>('.panel-head button'));
  };
  const state = useLoad(() => api.configAction(config), [config]);
  const action = state.data?.publication ?? undefined;
  const manage = !!state.data?.mayManage;
  const [editing, setEditing] = useState(false);
  // AFS-232: every group of the configuration's inventory with its number of hosts, for "Only
  // hosts of group", read as the Launch tab reads them, once the settings open with a host list:
  // before the action is saved too, and not narrowed to the group chosen.
  const hostLists = inputs.some((i) => i.type === 'host_list' && !i.secret);
  const [askGroups, setAskGroups] = useState(false);
  if (editing && hostLists && !askGroups) setAskGroups(true);
  const inventory = useLoad(
    async () => (askGroups ? inventoryGroupSizes(config) : undefined),
    [config, askGroups],
  );
  const [settings, setSettings] = useState<ActionSettings>(NEW);
  const [scopeAllow, setScopeAllow] = useState('');
  const [scopeMax, setScopeMax] = useState('');
  const [rows, setRows] = useState<Record<string, AskedRow>>({});
  const [saved, setSaved] = useState<string>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const hostList = (n: string) => inputs.find((i) => i.name === n)?.type === 'host_list';
  /** What the form sends, as it stands. */
  const bodyOf = (
    settings: ActionSettings,
    rows: Record<string, AskedRow>,
    allow: string[],
    max: number,
  ) => ({
    ...settings,
    asked: Object.entries(rows)
      .filter(([, r]) => r.on)
      .map(([n, r]) => ({
        name: n,
        label: r.label.trim(),
        ...(r.help.trim() ? { help: r.help.trim() } : {}),
        ...(choiceNames(r.choices).length ? { choices: choiceNames(r.choices) } : {}),
        ...(r.group.trim() ? { group: r.group.trim() } : {}),
        ...(hostList(n) && r.start.trim() ? { start: hostText(names(r.start)) } : {}),
        ...(hostList(n) && Number(r.max) > 0 ? { max: Number(r.max) } : {}),
      })),
    scope: allow.length ? { allow, max } : null,
  });
  const body = () => bodyOf(settings, rows, names(scopeAllow), Number(scopeMax));
  /** AFS-575: the publication as it was when the form was opened, and what untouched it sends. */
  const [base, setBase] = useState<{
    was: Record<string, unknown>;
    opened: Record<string, unknown>;
  }>({ was: {}, opened: {} });
  const changed = useChangedSince({
    body: () => ({ ...body() }),
    ...base,
    whole: true,
    send: (b) => {
      // Unpublished meanwhile: published again as it stands here, not half of it.
      const all: Record<string, unknown> = b.title ? b : { ...body(), was: b.was };
      // AFS-572: only turned off, it keeps what it asks, also what the flow no longer has.
      if (all.enabled === false && JSON.stringify(all.asked) === JSON.stringify(base.opened.asked))
        all.asked = action?.asked ?? all.asked;
      return api.setConfigAction(config, all as unknown as ActionSettings);
    },
    done: (now) => {
      setSaved(action ? 'The published operation is changed.' : 'It is published now.');
      close();
      state.reload();
      onChange?.();
      // AFS-413: a first publish ends on the operation's form as its runners see it. AFS-575: a
      // person may stay (typing elsewhere on this page), so the section is read again first.
      if (!action && now.enabled) navigate(`/operations/${encodeURIComponent(config)}#published`);
    },
    drop: () => {
      close();
      state.reload();
    },
    labels: PUBLICATION_LABELS,
    // The form shows the inputs the flow has: another field asked for is no change of it.
    asSent: (field, value) =>
      field === 'asked' && Array.isArray(value)
        ? value.filter((a: { name: string }) => inputs.some((i) => i.name === a.name && !i.secret))
        : value,
    words: (field, value) =>
      field === 'mode' && value
        ? value === 'real'
          ? 'for real'
          : 'as a check'
        : field === 'commit' && typeof value === 'string'
          ? value.slice(0, 12)
          : field === 'scope' && value
            ? scopeWords(value as NonNullable<Action['scope']>)
            : undefined,
  });

  const start = (a: Action | undefined) => {
    const settings: ActionSettings = a
      ? {
          title: a.title,
          summary: a.summary,
          asked: a.asked,
          mode: a.mode,
          confirm: a.confirm,
          enabled: a.enabled,
          reply: a.reply ?? null,
          // AFS-436: as it is; one made before pins keeps following until this is changed.
          ...(a.commit ? { follow: false } : a.follow ? { follow: true } : {}),
        }
      : { ...NEW, title: name };
    setSettings(settings);
    // AFS-437: the scope as typed: its groups or hosts, and how many at most.
    setScopeAllow(a?.scope?.allow.join(', ') ?? '');
    setScopeMax(a?.scope ? String(a.scope.max) : '');
    setSaved(undefined);
    const rows = Object.fromEntries(
      inputs
        .filter((i) => !i.secret)
        .map((i) => {
          const asked = a?.asked.find((x) => x.name === i.name);
          return [
            i.name,
            {
              on: !!asked,
              label: asked?.label ?? i.name,
              help: asked?.help ?? i.description ?? '',
              choices: asked?.choices?.join(', ') ?? '',
              group: asked?.group ?? '',
              start: asked?.start ?? '',
              max: asked?.max ? String(asked.max) : '',
            },
          ];
        }),
    );
    setRows(rows);
    setBase({
      // Not published: a publication somebody made meanwhile is not saved over.
      was: a ? wasOf(a, Object.keys(PUBLICATION_LABELS)) : { title: null },
      opened: { ...bodyOf(settings, rows, a?.scope?.allow ?? [], a?.scope?.max ?? 0) },
    });
    setError(undefined);
    setEditing(true);
    land(() => panel.current?.querySelector<HTMLElement>('input[name="title"]'));
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setError(undefined);
    setSaved(undefined);
    // AFS-232: an empty field by its label on the form, not by the API's name ("Summary").
    if (!settings.title.trim()) {
      setError('Title is needed: what the runners call it, in a few words.');
      return;
    }
    if (!settings.summary.trim()) {
      setError('What it does is needed: one sentence, as a runner would say it.');
      return;
    }
    // AFS-207: said here, in words, not as the server's "not the right kind of value".
    if (settings.reply && !settings.reply.credential) {
      setError(
        `Choose a ${SYSTEM_WORDS[settings.reply.system]} token credential under Result back, or Tell nobody.`,
      );
      return;
    }
    // AFS-254: a group and choices do not go together; neither is dropped without a word.
    const both = Object.values(rows).find(
      (r) => r.on && r.group.trim() && choiceNames(r.choices).length,
    );
    if (both) {
      setError(
        `${both.label.trim() || 'A host list'}: give Choices or Only hosts of group, not both. A group narrows the hosts to its own; choices name them.`,
      );
      return;
    }
    // AFS-437: a scope bounds something, or there is none: never half of one.
    const allow = names(scopeAllow);
    const max = Number(scopeMax);
    if (allow.length && !(Number.isInteger(max) && max >= 1)) {
      setError('Device scope: say how many devices one run may reach at most (1 or more).');
      return;
    }
    if (!allow.length && scopeMax.trim()) {
      setError('Device scope: name the groups or hosts it may run on, or clear the count.');
      return;
    }
    setBusy(true);
    try {
      await changed.save();
    } catch (e) {
      setError(messageOf(e));
      land(() => panel.current?.querySelector<HTMLElement>('button[type="submit"]'));
    } finally {
      setBusy(false);
    }
  };

  if (!state.data) return <Loading state={state} />;
  if (!manage && !action) return null;
  /** A host list's line under Hosts: what narrows it, or how many it takes, or its start. */
  const hostLine = (a: Action['asked'][number]) =>
    a.group || a.max || a.start || (a.choices?.length && hostList(a.name));
  return (
    <>
      <section className="panel" aria-labelledby={`${id}-action`} ref={panel}>
        <div className="panel-head">
          <h2 id={`${id}-action`}>{heading}</h2>
          {manage && !editing && (
            <button type="button" onClick={() => start(action)}>
              {action ? 'Change the form' : 'Publish it'}
            </button>
          )}
        </div>
        {saved && (
          <p className="notice ok" role="status">
            {saved}
          </p>
        )}
        {action && !editing && state.data.standing && (
          <StandingLine standing={state.data.standing} />
        )}
        {action && !editing && manage && action.mode === 'real' && (
          <PublicationCommit
            config={config}
            action={action}
            onChange={() => {
              state.reload();
              onChange?.();
            }}
          />
        )}
        {!action && !editing && (
          <p className="muted" data-no-launch-form>
            Not published. Publish it and the people you choose run it from a short form with the
            values you pick, without seeing the flow.
          </p>
        )}
        {action && !editing && (
          <dl className="facts">
            <div>
              <dt>Title</dt>
              <dd>
                {action.title}
                {!action.enabled && (
                  <>
                    {' '}
                    <span className="badge warn">off</span>
                  </>
                )}
              </dd>
            </div>
            <div>
              <dt>What it does</dt>
              <dd>{action.summary}</dd>
            </div>
            <div>
              <dt>It asks</dt>
              <dd>
                {action.asked.length
                  ? action.asked.map((a) => `${a.label} (${a.name})`).join(', ')
                  : 'nothing'}
                {!!state.data.standing?.gone?.length && (
                  <p className="warn-text" data-gone-fields>
                    Not on the form: {state.data.standing.gone.map((g) => g.label).join(', ')}. The
                    flow it runs has no input{' '}
                    {state.data.standing.gone.map((g) => g.name).join(', ')}. Change the form to ask
                    for what the flow takes now.
                  </p>
                )}
              </dd>
            </div>
            <div>
              <dt>Runs</dt>
              <dd>
                {action.mode === 'real' ? 'for real' : 'as a check'}
                {action.confirm ? ', asks to confirm' : ''}
              </dd>
            </div>
            {action.asked.some((a) => hostLine(a)) && (
              <div>
                <dt>Hosts</dt>
                <dd>
                  {action.asked
                    .filter((a) => hostLine(a))
                    .map(
                      (a) =>
                        // AFS-254: its choices are said too.
                        `${a.label}: ${a.max ? takesWords(a.max) : 'any number of hosts'}${a.group ? ` of group ${a.group}` : ''}${a.choices?.length ? ` from ${a.choices.join(', ')}` : ''}, ${a.start ? `starts with ${a.start}` : 'starts empty'}`,
                    )
                    .join('; ')}
                </dd>
              </div>
            )}
            <div>
              <dt>Device scope</dt>
              <dd data-scope-line>
                {action.scope
                  ? `${scopeWords(action.scope)} a run`
                  : 'none: a run reaches any device its form lets a runner pick'}
              </dd>
            </div>
            <div>
              <dt>Result back</dt>
              <dd>
                {action.reply
                  ? `to ${SYSTEM_WORDS[action.reply.system]}, ${action.reply.when === 'failed' ? 'when a run from its link did not go well' : 'when a run from its link ends'}`
                  : 'nowhere'}
              </dd>
            </div>
            {action.owner && (
              <div>
                <dt>Set up by</dt>
                <dd>{action.owner.name}</dd>
              </div>
            )}
            <div>
              <dt>Its page</dt>
              <dd>
                {/* AFS-207: a name, not the raw address. */}
                <Link to={actionAddress(action.id)}>Open the form its runners see</Link>
              </dd>
            </div>
          </dl>
        )}
        {editing && (
          <form
            className="form"
            onSubmit={save}
            onChange={() => holdUnsaved(self, true)}
            noValidate
          >
            <Labelled label="Title" hint="What the runners call it, in a few words.">
              {(props) => (
                <input
                  {...props}
                  name="title"
                  maxLength={100}
                  value={settings.title}
                  onChange={(e) => setSettings({ ...settings, title: e.target.value })}
                />
              )}
            </Labelled>
            <Labelled label="What it does" hint="One sentence, as a runner would say it.">
              {(props) => (
                <input
                  {...props}
                  name="summary"
                  maxLength={300}
                  value={settings.summary}
                  onChange={(e) => setSettings({ ...settings, summary: e.target.value })}
                />
              )}
            </Labelled>
            <fieldset className="choices">
              <legend>What it asks</legend>
              <p className="muted small">
                Unchecked inputs keep the operation's values; secret inputs are never asked.
              </p>
              {inputs.filter((i) => !i.secret).length === 0 && (
                <p className="muted">The flow takes no inputs.</p>
              )}
              {inputs
                .filter((i) => !i.secret)
                .map((i) => {
                  const r = rows[i.name];
                  if (!r) return null;
                  const set = (change: Partial<AskedRow>) =>
                    setRows({ ...rows, [i.name]: { ...r, ...change } });
                  return (
                    <div key={i.name} className="asked-row">
                      <label className="choice">
                        <input
                          type="checkbox"
                          checked={r.on}
                          onChange={(e) => set({ on: e.target.checked })}
                        />
                        Ask for <code>{i.name}</code>
                        {i.type ? <span className="muted"> · {i.type}</span> : null}
                      </label>
                      {r.on && (
                        <div className="pair">
                          <Labelled label="Label">
                            {(props) => (
                              <input
                                {...props}
                                maxLength={80}
                                value={r.label}
                                onChange={(e) => set({ label: e.target.value })}
                              />
                            )}
                          </Labelled>
                          <Labelled label="Help line">
                            {(props) => (
                              <input
                                {...props}
                                maxLength={200}
                                value={r.help}
                                onChange={(e) => set({ help: e.target.value })}
                              />
                            )}
                          </Labelled>
                          {i.type !== 'dict' && i.type !== 'list' && (
                            <Labelled
                              label="Choices"
                              hint={
                                i.type === 'host_list'
                                  ? 'Empty: any host or group of the inventory, picked by name.'
                                  : 'Empty: anything is typed.'
                              }
                            >
                              {(props) => (
                                <input
                                  {...props}
                                  value={r.choices}
                                  onChange={(e) => set({ choices: e.target.value })}
                                />
                              )}
                            </Labelled>
                          )}
                          {/* AFS-254: kept in sight while it holds a group, so it is not lost. */}
                          {i.type === 'host_list' &&
                            (!choiceNames(r.choices).length || !!r.group) && (
                              <Labelled
                                label="Only hosts of group"
                                hint="An inventory group: the form offers only its hosts, and takes no others. Empty: any."
                              >
                                {(props) => (
                                  <>
                                    <input
                                      {...props}
                                      maxLength={200}
                                      spellCheck={false}
                                      list={`${id}-groups`}
                                      value={r.group}
                                      onChange={(e) => set({ group: e.target.value })}
                                    />
                                    {/* AFS-207: the inventory's groups, offered as one types. */}
                                    <datalist id={`${id}-groups`}>
                                      {Object.entries(inventory.data ?? {}).map(([g, n]) => (
                                        <option key={g} value={g}>
                                          {`${n} ${n === 1 ? 'host' : 'hosts'}`}
                                        </option>
                                      ))}
                                    </datalist>
                                  </>
                                )}
                              </Labelled>
                            )}
                          {i.type === 'host_list' && (
                            <Labelled
                              label="How many hosts"
                              hint="A group counts by its hosts: with one host, a group of four is refused."
                            >
                              {(props) => (
                                <select
                                  {...props}
                                  value={r.max === '' || r.max === '1' ? r.max : 'n'}
                                  onChange={(e) =>
                                    set({ max: e.target.value === 'n' ? '5' : e.target.value })
                                  }
                                >
                                  <option value="">any number</option>
                                  <option value="1">one host</option>
                                  <option value="n">up to a number</option>
                                </select>
                              )}
                            </Labelled>
                          )}
                          {i.type === 'host_list' && r.max !== '' && r.max !== '1' && (
                            <Labelled label="Up to">
                              {(props) => (
                                <input
                                  {...props}
                                  type="number"
                                  min={2}
                                  max={1000}
                                  value={r.max}
                                  onChange={(e) => set({ max: e.target.value })}
                                />
                              )}
                            </Labelled>
                          )}
                          {i.type === 'host_list' && (
                            <Labelled
                              label="Starts with"
                              hint="Empty (best): the runner picks. Never the operation's value."
                            >
                              {(props) => (
                                <input
                                  {...props}
                                  maxLength={2000}
                                  spellCheck={false}
                                  value={r.start}
                                  onChange={(e) => set({ start: e.target.value })}
                                />
                              )}
                            </Labelled>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
            </fieldset>
            <fieldset className="choices">
              <legend>It runs</legend>
              {(['check', 'real'] as const).map((m) => (
                <label key={m} className="inline">
                  <input
                    type="radio"
                    name={`${id}-mode`}
                    checked={settings.mode === m}
                    onChange={() => setSettings({ ...settings, mode: m })}
                  />
                  {m === 'check' ? 'as a check (shows what would change)' : 'for real'}
                </label>
              ))}
            </fieldset>
            {settings.mode === 'real' && (
              <label className="choice">
                <input
                  type="checkbox"
                  data-follow-branch
                  checked={settings.follow ?? (!!action && !action.commit)}
                  onChange={(e) => setSettings({ ...settings, follow: e.target.checked })}
                />
                Follow its branch: real runs use its newest commit (off: they run the commit it runs
                now, until you choose Update to latest)
              </label>
            )}
            <label className="choice">
              <input
                type="checkbox"
                checked={settings.confirm}
                onChange={(e) => setSettings({ ...settings, confirm: e.target.checked })}
              />
              Run asks to confirm first
            </label>
            <fieldset className="scope-fields">
              <legend>Device scope</legend>
              <p className="hint">
                Every run of this operation stays inside it: this form, links, the API, schedules,
                Run again. A launch outside it is refused before it starts. A scope needs both
                fields; both empty: no scope.
              </p>
              <label>
                Groups, hosts or patterns it may run on
                <input
                  data-scope-allow
                  value={scopeAllow}
                  placeholder="edge, fw-0?"
                  onChange={(e) => setScopeAllow(e.target.value)}
                />
              </label>
              <label>
                At most this many devices in one run
                <input
                  data-scope-max
                  type="number"
                  min={1}
                  max={1000}
                  value={scopeMax}
                  onChange={(e) => setScopeMax(e.target.value)}
                />
              </label>
            </fieldset>
            <ReplyFields
              workspace={workspace}
              reply={settings.reply ?? null}
              onChange={(reply) => setSettings({ ...settings, reply })}
            />
            <label className="choice">
              <input
                type="checkbox"
                checked={settings.enabled}
                onChange={(e) => setSettings({ ...settings, enabled: e.target.checked })}
              />
              Enabled (off: nobody can run it; its settings and grants are kept)
            </label>
            {changed.notice}
            {error && (
              <p className="notice error" role="alert">
                {error}
              </p>
            )}
            <div className="actions">
              <button type="submit" className="primary" disabled={busy}>
                {busy ? 'Saving…' : action ? 'Save the form' : 'Publish it'}
              </button>
              <button type="button" onClick={close} disabled={busy}>
                Cancel
              </button>
              {action && (
                <button
                  type="button"
                  className="danger"
                  disabled={busy}
                  onClick={async () => {
                    if (
                      !(await ask(
                        `Unpublish "${action.title}"? Its runners lose it, and who may run it is forgotten. The operation stays.`,
                        { yes: 'Unpublish', danger: true },
                      ))
                    )
                      return;
                    try {
                      await api.removeConfigAction(config);
                      setSaved('It is not published any more.');
                      close();
                      state.reload();
                      onChange?.();
                    } catch (e) {
                      setError(messageOf(e));
                    }
                  }}
                >
                  Unpublish
                </button>
              )}
            </div>
          </form>
        )}
      </section>
      {/* AFS-201 (ADR-0040 §5): every input's value, changed in place (Runs with, before). */}
      {action && !editing && values?.(action)}
      {action && manage && (
        <section className="panel" aria-labelledby={`${id}-links`}>
          <h2 id={`${id}-links`}>Links</h2>
          {/* AFS-201: the full link with values, to hand to a person. */}
          <ValueLink action={action} />
          <ActionLinks
            config={config}
            action={action}
            types={Object.fromEntries(inputs.map((i) => [i.name, i.type]))}
            tokens={state.data.tokens ?? []}
            onChange={state.reload}
          />
        </section>
      )}
      {action && manage && (
        <section className="panel" aria-labelledby={`${id}-grants`}>
          <ActionGrants
            id={`${id}-grants`}
            config={config}
            title={action.title}
            onChange={state.reload}
            grants={state.data.grants ?? []}
            {...(state.data.people ? { people: state.data.people } : {})}
          />
        </section>
      )}
    </>
  );
}

/**
 * AFS-176: where a run started from a NetBox or Zabbix link tells how it ended: the system, a
 * credential of the workspace with its address and token, and when.
 */
function ReplyFields({
  workspace,
  reply,
  onChange,
}: {
  workspace?: string | undefined;
  reply: NonNullable<ActionSettings['reply']> | null;
  onChange(reply: NonNullable<ActionSettings['reply']> | null): void;
}) {
  const id = useId();
  const creds = useLoad(async () => (workspace ? api.credentials(workspace) : []), [workspace]);
  const system = reply?.system ?? '';
  const mine = (creds.data ?? []).filter((c) => c.kind === system);
  return (
    <fieldset className="choices">
      <legend>Result back</legend>
      <p className="muted small">
        Writes a NetBox journal entry or Zabbix problem message using a workspace token credential.
      </p>
      <div className="pair">
        <div className="field">
          <label htmlFor={`${id}-system`}>Tell</label>
          <select
            id={`${id}-system`}
            value={system}
            onChange={(e) => {
              const to = e.target.value as '' | 'netbox' | 'zabbix';
              onChange(to ? { system: to, credential: '', when: reply?.when ?? 'ended' } : null);
            }}
          >
            <option value="">nobody</option>
            <option value="netbox">NetBox</option>
            <option value="zabbix">Zabbix</option>
          </select>
        </div>
        {reply && (
          <div className="field">
            <label htmlFor={`${id}-cred`}>With the credential</label>
            <select
              id={`${id}-cred`}
              value={reply.credential}
              onChange={(e) => onChange({ ...reply, credential: e.target.value })}
            >
              <option value="">(choose)</option>
              {mine.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
            {creds.data && !mine.length && (
              <small className="muted">
                The workspace has no {SYSTEM_WORDS[reply.system]} token yet: add one on its
                Credentials tab.
              </small>
            )}
          </div>
        )}
        {reply && (
          <div className="field">
            <label htmlFor={`${id}-when`}>When</label>
            <select
              id={`${id}-when`}
              value={reply.when}
              onChange={(e) => onChange({ ...reply, when: e.target.value as 'ended' | 'failed' })}
            >
              <option value="ended">every run that ends</option>
              <option value="failed">only when it did not go well</option>
            </select>
          </div>
        )}
      </div>
    </fieldset>
  );
}

function ActionGrants({
  id: headId,
  config,
  title,
  grants,
  people,
  onChange,
}: {
  /** AFS-201: its heading's id: it is a panel of the action's page. */
  id: string;
  config: string;
  title: string;
  grants: NonNullable<Awaited<ReturnType<typeof api.configAction>>['grants']>;
  /** AFS-206: the workspace's people and groups: whom it may be given to. */
  people?: Awaited<ReturnType<typeof api.configAction>>['people'];
  onChange(): void;
}) {
  const id = useId();
  const [who, setWho] = useState('');
  const [kind, setKind] = useState<'user' | 'group'>('user');
  const [note, setNote] = useState<{ ok: boolean; text: string }>();
  const [busy, setBusy] = useState(false);
  const give = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !who.trim()) return;
    setBusy(true);
    setNote(undefined);
    try {
      // AFS-575: a person's full name, as the list beside it shows, stands for their login when it
      // is one person's.
      const typed = who.trim();
      const named = people?.users.some((u) => u.login === typed)
        ? []
        : (people?.users.filter((u) => u.name.toLowerCase() === typed.toLowerCase()) ?? []);
      const login = named.length === 1 && named[0] ? named[0].login : typed;
      const g = await api.grantAction(config, kind === 'user' ? { user: login } : { group: typed });
      setNote({
        ok: true,
        text: `${g.principal.type === 'group' ? `Group ${g.principal.name}` : g.principal.name} may run ${title} now.`,
      });
      setWho('');
      onChange();
    } catch (e) {
      setNote({ ok: false, text: messageOf(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <h2 id={headId}>Who may run it</h2>
      <p className="muted small">
        Grants access to this operation and the runs they start; flow operators and administrators
        can already run it.
      </p>
      {grants.length === 0 ? (
        <p className="muted">No extra grants yet.</p>
      ) : (
        <ul className="list plain">
          {grants.map((g) => {
            const name =
              g.principal.type === 'group' ? `group ${g.principal.name}` : g.principal.name;
            return (
              <li key={g.id} className="row-line">
                <span>{name}</span>
                <button
                  type="button"
                  className="danger"
                  aria-label={`Take back ${title} from ${name}`}
                  onClick={async () => {
                    if (
                      !(await ask(`Take back "${title}" from ${name}? It ends at once.`, {
                        yes: 'Take back',
                        danger: true,
                      }))
                    )
                      return;
                    try {
                      await api.ungrantAction(config, g.id);
                      setNote({ ok: true, text: `Took back ${title} from ${name}.` });
                    } catch (e) {
                      setNote({ ok: false, text: messageOf(e) });
                    }
                    onChange();
                  }}
                >
                  Take back
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <form className="form" onSubmit={give}>
        <div className="pair">
          <div className="field">
            <label htmlFor={`${id}-kind`}>Give to</label>
            <select
              id={`${id}-kind`}
              value={kind}
              onChange={(e) => setKind(e.target.value as 'user' | 'group')}
            >
              <option value="user">a person (login)</option>
              <option value="group">a group (name)</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor={`${id}-who`}>{kind === 'user' ? 'Login' : 'Group'}</label>
            <input
              id={`${id}-who`}
              value={who}
              autoComplete="off"
              spellCheck={false}
              list={`${id}-people`}
              onChange={(e) => setWho(e.target.value)}
            />
            {/* AFS-206: offered from the workspace's people, not the server's. */}
            <datalist id={`${id}-people`}>
              {kind === 'user'
                ? people?.users.map((u) => (
                    <option key={u.id} value={u.login}>
                      {u.name}
                    </option>
                  ))
                : people?.groups.map((g) => <option key={g.id} value={g.name} />)}
            </datalist>
          </div>
        </div>
        {note && (
          <p className={`notice ${note.ok ? 'ok' : 'error'}`} role={note.ok ? 'status' : 'alert'}>
            {note.text}
          </p>
        )}
        <div className="actions">
          <button type="submit" disabled={busy || !who.trim()}>
            {busy ? 'Giving…' : 'Let them run it'}
          </button>
        </div>
      </form>
    </>
  );
}

/**
 * AFS-175, AFS-206: the workspace's Access tab: every action of the workspace and who may run it,
 * those nobody was given yet too (operators of the flow and administrators may run every one).
 */
export function WorkspaceActions({ workspace }: { workspace: string }) {
  const actions = useLoad(() => api.workspaceActions(workspace), [workspace]);
  return (
    <>
      <h3>Published operations</h3>
      <p className="muted small">
        Who may run a published operation is set in its Settings, under Operation's form; flow
        operators and administrators can run every one.
      </p>
      <Loading state={actions} />
      {actions.data?.length === 0 && (
        <p className="muted">No published operation in this workspace yet.</p>
      )}
      {!!actions.data?.length && (
        <Scroll>
          <table>
            <thead>
              <tr>
                <th scope="col">Operation</th>
                <th scope="col">Runs the flow</th>
                <th scope="col">Who may run it</th>
              </tr>
            </thead>
            <tbody>
              {actions.data.map((a) => (
                <tr key={a.operation}>
                  <td>
                    <Link to={actionEditAddress(a.operation)}>{a.title}</Link>
                    {!a.enabled && <span className="muted"> · off</span>}
                  </td>
                  <td>
                    {a.operationName} <span className="muted">in {a.projectName}</span>
                  </td>
                  <td>
                    {a.grants.map((g) => (
                      <div key={g.id}>
                        {g.principal.type === 'group'
                          ? `group ${g.principal.name}`
                          : g.principal.name}
                      </div>
                    ))}
                    <div className="muted">operators of the flow, administrators</div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Scroll>
      )}
    </>
  );
}
