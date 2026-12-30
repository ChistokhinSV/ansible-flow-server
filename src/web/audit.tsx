// The audit log: who did what, newest first, filtered, a page at
// a time, and taken away as CSV or JSON with the same filter.
import { type FormEvent, Fragment, useEffect, useId, useRef, useState } from 'react';
import { auditActionWords, AUDIT_KINDS as OBJECTS } from '../server/audit/kinds';
import type { AuditRef } from '../server/audit/refs';
import { type AuditEntry, type AuditFilter, api, auditExport } from './api';
import { Link, useQueryChoices } from './router';
import { Loading, messageOf, PageHead, Scroll, useFocusLanding } from './ui';

const SOURCE_LABEL: Record<string, string> = {
  ui: 'pages',
  api: 'API',
  mcp: 'agent (MCP)',
  git: 'git',
  cli: 'server command',
  server: 'server',
};

/** AFS-273: the entries by the day they were made, in this browser's time zone, newest first. */
function byDay(entries: AuditEntry[]): [string, AuditEntry[]][] {
  const days = new Map<string, AuditEntry[]>();
  for (const e of entries) {
    const day = new Date(e.at).toLocaleDateString('en-CA');
    days.set(day, [...(days.get(day) ?? []), e]);
  }
  return [...days];
}

const zoneOf = (date: Date) =>
  new Intl.DateTimeFormat(undefined, { timeZoneName: 'short' })
    .formatToParts(date)
    .find((p) => p.type === 'timeZoneName')?.value;

/**
 * A day's heading: the date in words, and the zone the times of its rows are in (AFS-139); both
 * on a day the clocks change.
 */
function dayWords(entries: AuditEntry[]): string {
  const dates = entries.map((e) => new Date(e.at));
  const zones = [...new Set(dates.map(zoneOf).filter(Boolean))];
  const words = (dates[0] ?? new Date()).toLocaleDateString(undefined, {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
  return zones.length ? `${words} · times in ${zones.join(' and ')}` : words;
}

/** The time of day of an entry (its day is its group's heading); the exact UTC time on hover. */
function TimeOfDay({ at }: { at: string }) {
  const date = new Date(at);
  return (
    <time dateTime={at} title={`${date.toISOString().slice(0, 19).replace('T', ' ')} UTC`}>
      {date.toLocaleTimeString(undefined, {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      })}
    </time>
  );
}

/** The day after a date input's day: a filter "to" a day includes that day. */
const dayAfter = (day: string) =>
  new Date(Date.parse(`${day}T00:00:00`) + 24 * 60 * 60 * 1000).toISOString();

function Who({ entry, people }: { entry: AuditEntry; people: Record<string, string> }) {
  // AFS-195: by name, as every other page; the login stays at hand.
  const name = entry.actor?.id ? people[entry.actor.id] : undefined;
  if (entry.actor)
    return name && name !== entry.actor.login ? (
      <span title={entry.actor.login}>{name}</span>
    ) : (
      <span className="login">{entry.actor.login}</span>
    );
  const os = entry.detail?.osUser;
  if (entry.source === 'cli')
    return <span className="muted">on the server{typeof os === 'string' ? ` (${os})` : ''}</span>;
  const tried = entry.detail?.login;
  // AFS-153: nobody was signed in: the login someone typed, said as such.
  if (typeof tried === 'string')
    return (
      <>
        <span className="login">{tried}</span> ·{' '}
        <span className="muted">login typed, not signed in</span>
      </>
    );
  return <span className="muted">nobody</span>;
}

/** AFS-145: the token an action was done with, by its name (older entries have its id only). */
function TokenUsed({ entry }: { entry: AuditEntry }) {
  const name = entry.detail?.token;
  if (typeof name === 'string')
    return (
      <>
        {' · '}
        <span className="muted">token {name}</span>
      </>
    );
  if (!entry.token) return null;
  return (
    <>
      {' · '}
      <span className="muted" title={entry.token}>
        token {entry.token.slice(0, 8)}…
      </span>
    </>
  );
}

type Refs = Record<string, AuditRef>;

/** The kinds the server names by id (server/audit/refs.ts): one missing from `refs` is gone. */
// 'launch-config': the key an entry written before 1.4 names its operation by.
const NAMED = new Set(['workspace', 'project', 'operation', 'launch-config', 'run']);

/** AFS-106: what an id names: its name, linked to its page while it exists. */
function Named({ id, type, name, refs }: { id: string; type: string; name?: string; refs: Refs }) {
  const ref = refs[id];
  if (ref) return <Link to={ref.path}>{name ?? ref.name}</Link>;
  if (name) return <>{name}</>;
  return (
    <span className="muted" title={id}>
      {`${id.slice(0, 8)}…${NAMED.has(type) ? ' (deleted)' : ''}`}
    </span>
  );
}

/** A pushed branch: `main: 37e668ed → 71595cb5`, made or deleted. */
const refLine = (r: { ref?: unknown; from?: unknown; to?: unknown }) => {
  const short = (v: unknown) => (typeof v === 'string' ? v.slice(0, 8) : undefined);
  const ref = String(r.ref ?? '').replace(/^refs\/heads\//, '');
  const from = short(r.from);
  const to = short(r.to);
  return `${ref}: ${from && to ? `${from} → ${to}` : to ? `new at ${to}` : from ? `deleted (was ${from})` : '?'}`;
};

/** One value of an entry's detail, as words: names for ids, branches for a push, lists joined. */
function Value({ k, v, refs }: { k: string; v: unknown; refs: Refs }) {
  if (typeof v === 'string' && (refs[v] || (NAMED.has(k) && /^[0-9a-f-]{36}$/i.test(v))))
    return <Named id={v} type={k} refs={refs} />;
  if (k === 'refs' && Array.isArray(v))
    return (
      <>
        {v.map((r, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a push's branches, in order.
          <div key={i} className="mono">
            {refLine(r as Record<string, unknown>)}
          </div>
        ))}
      </>
    );
  // AFS-141: an empty list (nobody added, no field changed) says so.
  if (Array.isArray(v) && v.length === 0) return <span className="muted">none</span>;
  if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return <>{v.join(', ')}</>;
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
    return <>{String(v)}</>;
  return <>{JSON.stringify(v)}</>;
}

/**
 * The detail of an entry, short (`key: value`, names for ids) on one line (AFS-273), and all of it
 * on demand: the line is cut at the cell's edge.
 */
function Detail({ detail, refs }: { detail?: Record<string, unknown>; refs: Refs }) {
  if (!detail) return null;
  // The token is said beside the source (TokenUsed).
  // AFS-170: a relaunch's new run by its number: said with the run (as `#12` once it is gone).
  const number = typeof detail.number === 'number' && typeof detail.run === 'string';
  // AFS-361 (R2E5-3): a value written as "[object Object]" (an object sent where words go, before
  // the server checked) says nothing: left out.
  const shown = Object.entries(detail).filter(
    ([k, v]) =>
      k !== 'osUser' &&
      k !== 'login' &&
      k !== 'token' &&
      !(number && k === 'number') &&
      v !== '[object Object]',
  );
  if (shown.length === 0) return null;
  return (
    // AFS-141: a box of its own width, so a long detail does not leave the page.
    <div className="audit-detail">
      <span className="audit-facts">
        {shown.map(([k, v], i) => (
          <Fragment key={k}>
            {i ? ' · ' : ''}
            <span>
              <span className="muted">{k}:</span>{' '}
              {number && k === 'run' && !refs[v as string] ? (
                <>#{String(detail.number)}</>
              ) : (
                <Value k={k} v={v} refs={refs} />
              )}
            </span>
          </Fragment>
        ))}
      </span>
      <details className="audit-all">
        <summary>All of it</summary>
        <pre>{JSON.stringify(detail, null, 2)}</pre>
      </details>
    </div>
  );
}

/** AFS-153: the filter in the address, so it stays on a reload and in a shared link. */
const KEYS = ['who', 'about', 'result', 'from', 'since', 'until'] as const;
type Choices = Record<(typeof KEYS)[number], string>;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function choicesInAddress(): Choices {
  const query = new URLSearchParams(window.location.search);
  const one = (k: string) => (query.get(k) ?? '').slice(0, 64);
  const day = (k: string) => (DAY.test(one(k)) ? one(k) : '');
  return {
    who: one('who'),
    about: Object.hasOwn(OBJECTS, one('about')) ? one('about') : '',
    result: ['ok', 'refused', 'failed'].includes(one('result')) ? one('result') : '',
    from: Object.hasOwn(SOURCE_LABEL, one('from')) ? one('from') : '',
    since: day('since'),
    until: day('until'),
  };
}

const filterOf = (c: Choices): AuditFilter => ({
  ...(c.who.trim() ? { actor: c.who.trim().toLowerCase() } : {}),
  ...(c.about ? { action: c.about } : {}),
  ...(c.result ? { result: c.result as AuditFilter['result'] } : {}),
  ...(c.from ? { source: c.from as AuditFilter['source'] } : {}),
  ...(c.since ? { from: new Date(`${c.since}T00:00:00`).toISOString() } : {}),
  ...(c.until ? { to: dayAfter(c.until) } : {}),
});

const EXPORTED =
  'The newest 50,000 entries of this filter at most: with more, the file’s name says of how many';

export function AuditPage() {
  const [choices, setChoices] = useState<Choices>(choicesInAddress);
  const filter = filterOf(choices);
  const ids = useId();
  const [who, setWho] = useState(choices.who);
  const [from, setFrom] = useState(choices.since);
  const [to, setTo] = useState(choices.until);
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [refs, setRefs] = useState<Refs>({});
  const [people, setPeople] = useState<Record<string, string>>({});
  const [next, setNext] = useState<string | undefined>();
  const [state, setState] = useState<{ loading: boolean; error?: string }>({ loading: true });

  // AFS-485: Audit log in the menu is the whole log, also from a filtered one.
  const write = useQueryChoices(() => {
    const now = choicesInAddress();
    setChoices(now);
    setWho(now.who);
    setFrom(now.since);
    setTo(now.until);
  });
  // AFS-485: Older entries goes away while it reads and after the last page: the focus goes on to
  // it, or to the line that says there is no more.
  const land = useFocusLanding();
  const olderButton = useRef<HTMLButtonElement>(null);
  const oldest = useRef<HTMLParagraphElement>(null);
  const [older, setOlder] = useState(false);

  const load = async (before?: string) => {
    setOlder(!!before);
    setState({ loading: true });
    try {
      const page = await api.audit({ ...filter, ...(before ? { before } : {}), limit: 100 });
      setEntries((shown) => (before ? [...shown, ...page.entries] : page.entries));
      setRefs((known) => (before ? { ...known, ...page.refs } : (page.refs ?? {})));
      setPeople((known) => (before ? { ...known, ...page.people } : (page.people ?? {})));
      setNext(page.next);
      setState({ loading: false });
    } catch (e) {
      setState({ loading: false, error: messageOf(e) });
    }
  };
  const key = JSON.stringify(choices);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new filter is a new first page
  useEffect(() => {
    void load();
    // The router reads the path only, so the filter can live in the query.
    const query = new URLSearchParams(
      Object.entries(choices).filter(([, v]) => v !== ''),
    ).toString();
    write(query);
  }, [key]);

  const set = (k: keyof Choices, value: string) => setChoices((c) => ({ ...c, [k]: value }));
  const apply = (event: FormEvent) => {
    event.preventDefault();
    setChoices((c) => ({ ...c, who: who.trim(), since: from, until: to }));
  };

  return (
    <>
      <PageHead help="audit.md" title="Audit log">
        {/* AFS-200: how long entries are kept. */}
        <Link className="button" to="/admin/settings#retention">
          Retention
        </Link>
        <a
          className="button"
          href={auditExport({ ...filter, format: 'csv' })}
          title={EXPORTED}
          download
        >
          Export CSV
        </a>
        <a
          className="button"
          href={auditExport({ ...filter, format: 'json' })}
          title={EXPORTED}
          download
        >
          Export JSON
        </a>
      </PageHead>
      <form
        className="filter-grid audit-filters"
        onSubmit={apply}
        aria-label="Filter the audit log"
      >
        <label>
          Who
          <input
            value={who}
            onChange={(e) => setWho(e.target.value)}
            placeholder="Login or name"
            title="Part of a login or name finds it too"
            aria-describedby={`${ids}-who`}
          />
        </label>
        <span id={`${ids}-who`} className="sr-only">
          Part of a login or name finds it too
        </span>
        <label>
          About
          <select value={choices.about} onChange={(e) => set('about', e.target.value)}>
            <option value="">everything</option>
            {Object.entries(OBJECTS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Result
          <select value={choices.result} onChange={(e) => set('result', e.target.value)}>
            <option value="">all</option>
            <option value="ok">ok</option>
            <option value="refused">refused</option>
            <option value="failed">failed</option>
          </select>
        </label>
        <label>
          From
          <select value={choices.from} onChange={(e) => set('from', e.target.value)}>
            <option value="">anywhere</option>
            {Object.entries(SOURCE_LABEL).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        {/* AFS-101: the dates of one range stay on one line when the row wraps. */}
        <span className="range">
          <label>
            Since
            <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </label>
          <label>
            Until
            <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </label>
        </span>
        <button type="submit">Show</button>
      </form>
      {!state.loading && !state.error && entries.length === 0 && (
        <p className="empty">
          {/* AFS-312: dates the wrong way round are said, not met with an empty log. */}
          {choices.since && choices.until && choices.since > choices.until
            ? 'Since is after Until: no entry can be in between. Swap the dates.'
            : 'Nothing in the log matches.'}
        </p>
      )}
      {entries.length > 0 && (
        // AFS-273 (ADR-0039 §7): the entries by day, each on one line; the time alone in its row,
        // the day and the time zone in the day's heading.
        <div className="ledger">
          <div className="ledger-head">
            <h2>
              Entries{' '}
              <span className="ledger-count">
                {entries.length}
                {next ? '+' : ''}
              </span>
            </h2>
          </div>
          <Scroll>
            <table className="audit-table">
              <thead>
                <tr>
                  <th scope="col" className="c-time">
                    Time
                  </th>
                  <th scope="col" className="c-who">
                    Who
                  </th>
                  <th scope="col">What</th>
                  <th scope="col" className="c-from">
                    From
                  </th>
                  <th scope="col" className="c-result">
                    Result
                  </th>
                  <th scope="col" className="c-detail">
                    Detail
                  </th>
                </tr>
              </thead>
              {byDay(entries).map(([day, list]) => (
                <tbody key={day}>
                  <tr className="ledger-day">
                    <th colSpan={6} scope="rowgroup">
                      {dayWords(list)}
                    </th>
                  </tr>
                  {list.map((e) => (
                    <tr key={e.id}>
                      <td>
                        <TimeOfDay at={e.at} />
                      </td>
                      <td className="audit-who">
                        <Who entry={e} people={people} />
                      </td>
                      <td
                        className="what"
                        // The whole line on hover, where the cell cuts it, with the action's code
                        // (what the filter takes): one title for the cell, none inside it.
                        title={`${[auditActionWords(e.action, e.result) ?? e.action, e.object.name]
                          .filter(Boolean)
                          .join(' · ')} (${e.action})`}
                      >
                        {/* AFS-206: in words; the code (what the filter takes) on hover. */}
                        {/* AFS-232: a refused one does not read as done. */}
                        {auditActionWords(e.action, e.result) ? (
                          <span>{auditActionWords(e.action, e.result)}</span>
                        ) : (
                          <code>{e.action}</code>
                        )}
                        {e.object.id || e.object.name ? ' · ' : ''}
                        {e.object.id ? (
                          <Named
                            id={e.object.id}
                            type={e.object.type}
                            refs={refs}
                            // A run's entry names it by number: its flow and number say more.
                            {...(e.object.name && e.object.type !== 'run'
                              ? { name: e.object.name }
                              : {})}
                          />
                        ) : (
                          (e.object.name ?? '')
                        )}
                      </td>
                      <td>
                        {SOURCE_LABEL[e.source] ?? e.source}
                        {e.ip && <span className="muted"> · {e.ip}</span>}
                        <TokenUsed entry={e} />
                      </td>
                      <td>
                        <span
                          // AFS-195: refused in the warning colour, never close to ok.
                          className={`badge ${e.result === 'ok' ? 'ok' : e.result === 'failed' ? 'bad' : 'warn'}`}
                        >
                          {e.result}
                          {/* AFS-261: a failure answered with 200 (a provider test) shows no 200. */}
                          {e.status && e.status >= 400 && e.result !== 'ok' ? ` ${e.status}` : ''}
                        </span>
                      </td>
                      <td className="detail">
                        <Detail detail={e.detail} refs={refs} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              ))}
            </table>
          </Scroll>
        </div>
      )}
      <Loading state={state} />
      {next && !state.loading && (
        <button
          type="button"
          ref={olderButton}
          onClick={() =>
            void load(next).then(() => land(() => olderButton.current ?? oldest.current))
          }
        >
          Older entries
        </button>
      )}
      {older && !next && !state.loading && !state.error && (
        <p className="muted small" ref={oldest} tabIndex={-1}>
          No older entries.
        </p>
      )}
    </>
  );
}
