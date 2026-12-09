// AFS-200 (ADR-0041 §4): Govern › Settings, for administrators. Every setting of the server with
// its value, where it comes from (the environment, this page, the default) and its range; the
// parts with their own page first. Changes pile up until Save, which checks them all as the server
// checks its environment at start and refuses all of them with each problem named. A setting that
// needs a restart is saved as pending and shown beside the value in use.
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import type { SettingChange, SettingsView, SettingView } from '../server/settings/types';
import { SETTING_GROUPS } from '../server/settings/types';
import { ApiError, api } from './api';
import { useHash, useUnsaved } from './router';
import { useSaveKey } from './saveKey';
import { partsMatching, ServerParts } from './serverPage';
import { Loading, messageOf, PageHead, Time, useFocusLanding, useLoad } from './ui';

/** A group's place on the page, for links from related pages ("#runs"). */
export const groupAnchor = (group: string) =>
  group
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
/** The words of a value: the default's words when it is unset. */
const shown = (s: SettingView, value: string | null | undefined) =>
  value === null || value === undefined || value === ''
    ? `default${s.default !== undefined ? ` (${s.default})` : s.defaultWords ? ` (${s.defaultWords})` : ''}`
    : value;
const editable = (s: SettingView) => !s.fixed && (s.kind === 'now' || s.kind === 'restart');

/** The value its field starts from: one waiting for the restart, else the one in use. */
const startValue = (s: SettingView): string =>
  s.pending !== undefined ? (s.pending ?? s.default ?? '') : (s.running ?? '');

/**
 * AFS-370 (R3E5-1): a setting of ticks (Last resort condition) with none ticked: not a change to
 * the default, as the bar said, but something to fix (Register says the same).
 */
const noneTicked = (s: SettingView, change: SettingChange | undefined) =>
  s.type === 'choices' && change === '';
const TICK_ONE = 'Tick at least one.';

/** What a change does, in words, for the save bar. */
function changeWords(s: SettingView, change: SettingChange): string {
  if (change !== null && typeof change === 'object') return `${s.label}: drop the saved value`;
  if (noneTicked(s, change)) return `${s.label}: none ticked`;
  const before = s.pending !== undefined ? s.pending : (s.running ?? null);
  return `${s.label} ${shown(s, before)} → ${shown(s, change)}`;
}

/** Where people find the server after a restart with these changes, when they change it. */
function addressAfter(view: SettingsView, changes: Record<string, SettingChange>): string[] {
  const value = (name: string) => {
    const s = view.settings.find((x) => x.name === name);
    const c = changes[name];
    if (!s) return undefined;
    if (c !== undefined && (c === null || typeof c === 'string')) return c ?? s.default;
    return s.pending !== undefined ? (s.pending ?? s.default) : s.running;
  };
  const touched = ['AFS_PORT', 'AFS_HOST', 'AFS_TLS'].some((n) => changes[n] !== undefined);
  if (!touched) return [];
  const tls = value('AFS_TLS') ?? 'on';
  const port = value('AFS_PORT') ?? (tls === 'off' ? '8080' : '8443');
  const words = [
    `After the restart the server answers at ${tls === 'off' ? 'http' : 'https'}://${window.location.hostname}:${port}${value('AFS_PUBLIC_URL') ? ', behind the public address' : ''}.`,
  ];
  if (tls === 'off')
    words.push('With HTTPS off, people and runs need a proxy in front that does HTTPS.');
  return words;
}

/** AFS-360 (R1E5-3): a setting row's own control, else the row itself (one with no field). */
const rowFocus = (name: string) => {
  const row = document.getElementById(name);
  return row?.querySelector<HTMLElement>('input, select, button') ?? row;
};

function SettingField({
  s,
  value,
  onChange,
  problem,
}: {
  s: SettingView;
  value: string;
  onChange(value: string): void;
  problem?: string;
}) {
  const id = `setting-${s.name}`;
  const common = {
    id,
    name: s.name,
    'aria-label': s.label,
    'aria-invalid': problem ? true : undefined,
    'aria-describedby': `${id}-src`,
  };
  if (s.type === 'choice')
    return (
      <select {...common} value={value} onChange={(e) => onChange(e.target.value)}>
        {s.default === undefined && <option value="">{shown(s, null)}</option>}
        {s.choices?.map((c) => (
          <option key={c} value={c}>
            {c}
          </option>
        ))}
      </select>
    );
  if (s.type === 'choices') {
    const on = new Set(value.split(',').filter(Boolean));
    return (
      <fieldset className="setting-choices" aria-describedby={`${id}-src`}>
        <legend className="sr-only">{s.label}</legend>
        {s.choices?.map((c) => (
          <label key={c} className={`chip${on.has(c) ? ' on' : ''}`}>
            <input
              type="checkbox"
              name={s.name}
              checked={on.has(c)}
              onChange={(e) => {
                const next = new Set(on);
                if (e.target.checked) next.add(c);
                else next.delete(c);
                onChange(s.choices?.filter((x) => next.has(x)).join(',') ?? '');
              }}
            />
            {c.replace('-', ' ')}
          </label>
        ))}
      </fieldset>
    );
  }
  return (
    <span className="setting-input">
      <input
        {...common}
        className={s.type === 'number' ? 'setting-number' : undefined}
        type={s.type === 'number' ? 'number' : 'text'}
        inputMode={s.type === 'number' ? 'numeric' : undefined}
        min={s.min}
        max={s.max}
        spellCheck={false}
        value={value}
        placeholder={s.default === undefined ? shown(s, null) : undefined}
        onChange={(e) => onChange(e.target.value)}
      />
      {s.unit && <span className="muted">{s.unit}</span>}
    </span>
  );
}

function SettingRow({
  s,
  change,
  setChange,
  problem,
  replacing,
  setReplacing,
  landed,
}: {
  s: SettingView;
  change: SettingChange | undefined;
  setChange(change: SettingChange | undefined): void;
  problem?: string;
  replacing: boolean;
  setReplacing(on: boolean): void;
  /** A link (the search) led here: the row is marked. */
  landed?: boolean;
}) {
  const id = `setting-${s.name}`;
  const discarding = change !== null && typeof change === 'object';
  const value = typeof change === 'string' ? change : change === null ? '' : startValue(s);
  const range =
    s.min !== undefined && s.max !== undefined
      ? `${s.min} to ${s.max}${s.unit ? ` ${s.unit}` : ''}. `
      : '';
  const who = s.changed ? (
    <>
      {' '}
      by {s.changed.by} on <Time at={s.changed.at} />
    </>
  ) : null;

  let field: ReactNode;
  let source: ReactNode;
  let badge: ReactNode;
  let action: ReactNode = null;
  if (s.kind === 'environment') {
    // AFS-360 (R1E5-6): unset, the server uses its default: said as the default, not "not set".
    field = (
      <span className="setting-fixed">
        {s.running ?? (s.default !== undefined || s.defaultWords ? shown(s, null) : 'not set')}
      </span>
    );
    source = 'Environment only: the server needs it before it can read stored settings.';
    badge = <span className="badge">environment only</span>;
  } else if (s.fixed) {
    field = <span className="setting-fixed">{s.running ?? 'set'}</span>;
    source = (
      <>
        set by <code>{s.name}</code> in the environment, which wins. Remove it there and restart to
        change it here.
      </>
    );
    badge = <span className="badge">environment</span>;
  } else if (s.kind === 'secret') {
    field = replacing ? (
      <input
        id={id}
        type="password"
        autoComplete="new-password"
        aria-label={`New ${s.label.toLowerCase()}`}
        aria-describedby={`${id}-src`}
        value={typeof change === 'string' ? change : ''}
        onChange={(e) => setChange(e.target.value)}
      />
    ) : (
      <span className="setting-fixed">{change === null ? 'removed when saved' : s.running}</span>
    );
    source = 'Its value is never shown. Replace writes a new one.';
    badge = <span className="badge">{s.source === 'page' ? 'set here' : s.source}</span>;
    action = replacing ? (
      <button
        type="button"
        className="link"
        aria-label={`Cancel replacing ${s.label}`}
        onClick={() => {
          setReplacing(false);
          setChange(undefined);
        }}
      >
        Cancel
      </button>
    ) : (
      <>
        <button
          type="button"
          className="link"
          aria-label={`Replace ${s.label}…`}
          onClick={() => setReplacing(true)}
        >
          Replace…
        </button>
        {s.running === 'set' && change !== null && (
          <button
            type="button"
            className="link"
            aria-label={`Remove ${s.label}`}
            onClick={() => setChange(null)}
          >
            Remove
          </button>
        )}
      </>
    );
  } else {
    field = discarding ? (
      <span className="setting-fixed">{s.running ?? shown(s, null)}</span>
    ) : (
      <SettingField
        s={s}
        value={value}
        problem={problem ?? (noneTicked(s, change) ? TICK_ONE : undefined)}
        onChange={(next) => setChange(next === startValue(s) ? undefined : next)}
      />
    );
    const saved =
      s.source === 'page' ? <>Set here{who}.</> : <>Default{s.default ? ` ${s.default}` : ''}.</>;
    if (s.pending !== undefined && !discarding)
      source = (
        <>
          <b>Running: {s.running ?? shown(s, null)}</b> · Saved: {shown(s, s.pending)}
          {who}, <b>applies at the next start</b>.
        </>
      );
    else if (change !== undefined && !discarding)
      source = (
        <>
          {range}Now: {shown(s, s.pending !== undefined ? s.pending : (s.running ?? null))}.{' '}
          {s.kind === 'restart' ? 'Saved for the next start.' : saved}
        </>
      );
    else
      source = (
        <>
          {range}
          {saved}
          {s.kind === 'restart' && ' Changes apply at the next start.'}
        </>
      );
    badge =
      change !== undefined ? (
        <span className="badge setting-changed">{discarding ? 'discard' : 'changed'}</span>
      ) : s.pending !== undefined ? (
        <span className="badge warn">pending restart</span>
      ) : (
        <span className="badge">{s.source === 'page' ? 'set here' : 'default'}</span>
      );
    action =
      change !== undefined ? (
        <button
          type="button"
          className="link"
          aria-label={`Undo ${s.label}`}
          onClick={() => setChange(undefined)}
        >
          Undo
        </button>
      ) : s.pending !== undefined ? (
        <button
          type="button"
          className="link"
          aria-label={`Discard ${s.label}`}
          onClick={() => setChange({ discard: true })}
        >
          Discard
        </button>
      ) : s.source === 'page' ? (
        <button
          type="button"
          className="link"
          aria-label={`Reset ${s.label}`}
          onClick={() => setChange(null)}
        >
          Reset
        </button>
      ) : null;
  }
  return (
    <div
      className={`setting${change !== undefined || s.pending !== undefined ? ' setting-marked' : ''}${landed ? ' setting-landed' : ''}`}
      id={s.name}
      data-setting={s.name}
      tabIndex={-1}
    >
      <div className="setting-name">
        <label className="setting-label" htmlFor={editable(s) || replacing ? id : undefined}>
          {s.label}
        </label>
        <div className="muted setting-help">{s.help}</div>
        <code className="setting-var">{s.name}</code>
      </div>
      <div className="setting-value">
        {field}
        <div className="setting-source" id={`${id}-src`}>
          {source}
        </div>
        {s.refused && <p className="setting-refused warn-text">{s.refused}</p>}
        {(problem ?? (noneTicked(s, change) ? TICK_ONE : undefined)) && (
          <p className="setting-problem bad-text" role="alert">
            {problem ?? TICK_ONE}
          </p>
        )}
      </div>
      <div className="setting-mark">
        {badge}
        {action}
      </div>
    </div>
  );
}

export function SettingsPage() {
  const load = useLoad(api.settings, []);
  const [view, setView] = useState<SettingsView>();
  const [changes, setChanges] = useState<Record<string, SettingChange>>({});
  const [replacing, setReplacing] = useState<Record<string, boolean>>({});
  const [query, setQuery] = useState('');
  const [problems, setProblems] = useState<{ field?: string; message: string }[]>([]);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<string>();
  // AFS-361 (R2E5-1): the hash landed on last; a new one (the menu's search, on this page) lands.
  const landed = useRef<string>(undefined);
  const hash = useHash();
  const [landedOn, setLandedOn] = useState<string>();
  const land = useFocusLanding();
  useEffect(() => {
    if (load.data) setView(load.data);
  }, [load.data]);

  const count = Object.keys(changes).length;
  useUnsaved(count > 0);

  // A link to one setting ("#AFS_RUN_TIMEOUT_MINUTES", from the search) or a group ("#runs")
  // lands on it once the settings are read.
  useEffect(() => {
    if (!view || landed.current === hash) return;
    landed.current = hash;
    const target = decodeURIComponent(hash.slice(1));
    // A mark from an earlier landing goes with it.
    setLandedOn(undefined);
    if (!target) return;
    const place = document.getElementById(target);
    place?.scrollIntoView?.({ block: 'start' });
    // AFS-360 (R1E5-5): a setting the environment fixes has no field: the row itself takes the
    // focus, and a setting's row is marked either way, not only the page's heading focused.
    if (place?.hasAttribute('data-setting')) {
      setLandedOn(target);
      rowFocus(target)?.focus({ preventScroll: true });
    } else
      place?.querySelector<HTMLElement>('input, select, button')?.focus({ preventScroll: true });
  }, [view, hash]);

  const setChange = (name: string, change: SettingChange | undefined) => {
    setSaved(undefined);
    setChanges((before) => {
      const next = { ...before };
      if (change === undefined) delete next[name];
      else next[name] = change;
      return next;
    });
  };

  const save = async () => {
    if (!count || saving) return;
    if (
      Object.entries(changes).some(([name, c]) => {
        const s = view?.settings.find((x) => x.name === name);
        return !!s && noneTicked(s, c);
      })
    )
      return;
    setSaving(true);
    setProblems([]);
    try {
      const next = await api.saveSettings(changes);
      setView(next);
      setChanges({});
      setReplacing({});
      setSaved(`Saved ${plural(count, 'change', 'changes')}.`);
    } catch (e) {
      const details = e instanceof ApiError ? (e.details.problems ?? []) : [];
      setProblems(details.length ? details : [{ message: messageOf(e) }]);
    } finally {
      setSaving(false);
    }
  };
  useSaveKey(count ? () => void save() : undefined);

  const shownSettings = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    // AFS-370 (R3E5-2): a section's name finds its settings too ("retention", "logs").
    return (view?.settings ?? []).filter((s) =>
      words.every((w) => `${s.group} ${s.label} ${s.name} ${s.help}`.toLowerCase().includes(w)),
    );
  }, [view, query]);

  if (!view)
    return (
      <div className="settings-page">
        <PageHead title="Settings" help="configuration.md" />
        <Loading state={load} />
        <ServerParts />
      </div>
    );
  const byName = new Map(view.settings.map((s) => [s.name, s]));
  const pendingRows = view.settings.filter((s) => s.pending !== undefined && !s.fixed);
  const changeList = Object.entries(changes).flatMap(([name, c]) => {
    const s = byName.get(name);
    return s ? [{ s, c }] : [];
  });
  const restartChanges = changeList.some(({ s }) => s.kind === 'restart');
  const unticked = changeList.filter(({ s, c }) => noneTicked(s, c)).map(({ s }) => s.label);
  const address = addressAfter(view, changes);
  const problemOf = (name: string) =>
    problems
      .filter((p) => p.field === name)
      .map((p) => p.message)
      .join(' ') || undefined;
  const general = problems.filter((p) => !p.field || !byName.has(p.field));

  return (
    <div className="settings-page">
      <PageHead title="Settings" help="configuration.md" />
      {pendingRows.length > 0 && (
        <p className="notice warn settings-restart" role="status">
          {plural(pendingRows.length, 'saved setting waits', 'saved settings wait')} for a restart:{' '}
          {pendingRows.map((s, i) => (
            <span key={s.name}>
              {i > 0 && ', '}
              <b>{s.label}</b> (running {s.running ?? 'the default'}, saved {shown(s, s.pending)})
            </span>
          ))}
          . The server does not restart by itself.
        </p>
      )}
      <div className="settings-search">
        <input
          type="search"
          aria-label="Search settings"
          placeholder="Search settings: name, variable or help"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <span className="muted">A setting given by the environment wins over this page.</span>
      </div>
      {/* AFS-370 (R3E5-2): the parts with their own page are filtered by the same words. */}
      <ServerParts query={query} />
      {SETTING_GROUPS.map((group) => {
        const rows = shownSettings.filter((s) => s.group === group);
        if (!rows.length) return null;
        const after = rows.every((s) => s.kind === 'restart');
        return (
          <section
            key={group}
            className="ledger settings-group"
            id={groupAnchor(group)}
            aria-labelledby={`${groupAnchor(group)}-head`}
          >
            <div className="ledger-head">
              <h2 id={`${groupAnchor(group)}-head`}>
                {group}
                {after ? ' (after a restart)' : ''}
              </h2>
            </div>
            {rows.map((s) => (
              <SettingRow
                key={s.name}
                s={s}
                change={changes[s.name]}
                setChange={(c) => {
                  setChange(s.name, c);
                  // Undo, Reset or Discard swap the button pressed for another (or none).
                  land(() => rowFocus(s.name));
                }}
                problem={problemOf(s.name)}
                replacing={!!replacing[s.name]}
                setReplacing={(on) => setReplacing((r) => ({ ...r, [s.name]: on }))}
                landed={landedOn === s.name}
              />
            ))}
          </section>
        );
      })}
      {query && shownSettings.length === 0 && partsMatching(query).length === 0 && (
        <p className="empty">No setting matches.</p>
      )}
      {saved && !count && (
        <p className="notice ok" role="status">
          {saved}
        </p>
      )}
      {count > 0 && (
        <section className="settings-bar" aria-label="Unsaved settings">
          <div className="settings-bar-words">
            <b>{plural(count, 'change', 'changes')}</b>{' '}
            <span className="muted">
              {changeList.map(({ s, c }) => changeWords(s, c)).join(', ')}.{' '}
              {restartChanges
                ? 'Settings marked for a restart apply at the next start; the rest from the next run.'
                : 'Used from the next run.'}{' '}
              Audited.
            </span>
            {address.map((line) => (
              <span key={line} className="settings-bar-note warn-text">
                {line}
              </span>
            ))}
            {general.map((p) => (
              <span key={p.message} className="bad-text" role="alert">
                {p.message}
              </span>
            ))}
            {unticked.length > 0 && (
              <span className="bad-text" role="alert">
                Not saved yet: tick at least one for {unticked.join(', ')}.
              </span>
            )}
            {problems.length > 0 && general.length === 0 && (
              <span className="bad-text" role="alert">
                Not saved: {plural(problems.length, 'problem', 'problems')}, said at each setting.
              </span>
            )}
          </div>
          <div className="actions">
            <button
              type="button"
              disabled={saving}
              onClick={() => {
                // The bar goes with its buttons: the focus goes to the first row it changed.
                const first = changeList[0]?.s.name;
                setChanges({});
                setReplacing({});
                setProblems([]);
                land(() => (first ? rowFocus(first) : undefined));
              }}
            >
              Discard
            </button>
            <button
              type="button"
              className="primary"
              disabled={saving || unticked.length > 0}
              onClick={() => void save()}
            >
              {saving ? 'Saving…' : `Save ${plural(count, 'change', 'changes')}`}
            </button>
          </div>
        </section>
      )}
    </div>
  );
}
