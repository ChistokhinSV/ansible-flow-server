// R1T6-2: a form left open while somebody else saved the same settings. It sends every field it
// has, with what it was opened with (`was`), and the server refuses to put an old value back over
// theirs. Nothing typed is lost: the form stays as it is, what they changed is said beside it, and
// the person's own changes can be saved on top of theirs, or dropped.
import { type ReactNode, useRef, useState } from 'react';
import { ApiError } from './api';
import { messageOf } from './ui';

type Fields = Record<string, unknown>;

const isMap = (v: unknown): v is Fields => !!v && typeof v === 'object' && !Array.isArray(v);
/** No value: a form has '' or an unticked box where the server leaves the setting out. */
const unset = (v: unknown): boolean =>
  v === undefined ||
  v === null ||
  v === '' ||
  v === false ||
  (Array.isArray(v) && !v.length) ||
  (isMap(v) && !Object.keys(v).length);
const said = (v: unknown): string =>
  JSON.stringify(v, (_key, x: unknown) =>
    isMap(x)
      ? Object.fromEntries(
          Object.entries(x)
            .filter(([, y]) => !unset(y))
            .sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : x,
  );
const alike = (a: unknown, b: unknown): boolean =>
  unset(a) || unset(b) ? unset(a) && unset(b) : said(a) === said(b);

const allText = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === 'string');
/** A list of things by name (what a form asks, the variables of a run) as a map, and back. */
const byName = (v: unknown): Fields | undefined =>
  Array.isArray(v) &&
  v.length > 0 &&
  v.every((x) => isMap(x) && typeof x.name === 'string' && x.name) &&
  new Set(v.map((x) => x.name)).size === v.length
    ? Object.fromEntries(v.map((x) => [x.name as string, x]))
    : undefined;

/**
 * What `mine` changed since `opened`, made on `theirs`: a setting only they changed is theirs, a
 * list gets what was added and loses what was taken out here, a map is taken key by key. A single
 * value both changed is `mine`: the page says so before it is sent.
 */
export function onTheirs(mine: unknown, opened: unknown, theirs: unknown): unknown {
  if (alike(mine, opened)) return theirs;
  if (alike(theirs, opened)) return mine;
  if (allText(mine) && allText(theirs) && (unset(opened) || allText(opened))) {
    const before = (opened as string[] | undefined) ?? [];
    return [
      ...theirs.filter((x) => mine.includes(x) || !before.includes(x)),
      ...mine.filter((x) => !before.includes(x) && !theirs.includes(x)),
    ];
  }
  const [m, o, t] = [byName(mine), unset(opened) ? {} : byName(opened), byName(theirs)];
  if (m && o && t) return Object.values(mapOnTheirs(m, o, t));
  if (isMap(mine) && isMap(theirs) && (unset(opened) || isMap(opened)))
    return mapOnTheirs(mine, (opened as Fields | undefined) ?? {}, theirs);
  return mine;
}

function mapOnTheirs(mine: Fields, opened: Fields, theirs: Fields): Fields {
  const out: Fields = {};
  for (const key of new Set([...Object.keys(theirs), ...Object.keys(mine)])) {
    const value = onTheirs(mine[key], opened[key], theirs[key]);
    if (value !== undefined && value !== null) out[key] = value;
  }
  return out;
}

/** A setting as a person reads it. */
export function settingWords(v: unknown): string {
  if (v === true) return 'on';
  if (unset(v)) return v === false ? 'off' : 'none';
  if (typeof v === 'string') return v.length > 200 ? `${v.slice(0, 200)}…` : v;
  if (allText(v)) return v.join(', ');
  const named = byName(v);
  if (Array.isArray(v) && named)
    return v
      .map(({ name, label, ...rest }: Fields) => {
        const more = settingWords(rest);
        return `${label ?? name}${more === 'none' ? '' : ` (${more})`}`;
      })
      .join('; ');
  if (Array.isArray(v)) return v.map(settingWords).join('; ');
  if (isMap(v))
    return Object.entries(v)
      .filter(([, x]) => !unset(x))
      .map(([k, x]) => `${k}: ${settingWords(x)}`)
      .join(', ');
  return String(v);
}

/** The settings of a thing as it was read, for `was`: one it does not have is null. */
export const wasOf = (thing: object, keys: readonly string[]): Fields =>
  Object.fromEntries(keys.map((k) => [k, (thing as Fields)[k] ?? null]));

export interface ChangedSinceForm<R> {
  /** What the form would send now; may refuse (a field that cannot be read). */
  body: () => Fields;
  /** What it would have sent untouched. */
  opened: Fields;
  /** The same settings as the server gave them (`wasOf`). */
  was: Fields;
  send: (body: Fields & { was: Fields }) => Promise<R>;
  /** Saved; `merged`: with changes of somebody else's, which the form does not show. */
  done: (saved: R, merged: boolean) => unknown;
  /** Drops what is typed here and shows what is saved now. */
  drop: () => void;
  /** The settings by the words of the form; one without is not said. */
  labels: Record<string, string>;
  words?: (field: string, value: unknown) => string | undefined;
  /** The request replaces every setting: one not touched here is sent too, as it is now. */
  whole?: boolean;
  /** A setting of the server's as this form sends it. */
  asSent?: (field: string, value: unknown) => unknown;
}

/**
 * Saves a form of settings on what it was opened with. `save` rejects as the server does; `notice`
 * says what somebody else changed meanwhile, with the two ways on.
 */
export function useChangedSince<R>(form: ChangedSinceForm<R>): {
  save: () => Promise<void>;
  notice: ReactNode;
} {
  const latest = useRef(form);
  latest.current = form;
  /** What is another by now, as the server gave it. */
  const [now, setNow] = useState<Fields>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const attempt = async (over?: Fields) => {
    const { body, opened, was, send, done, whole, asSent = (_f, v) => v } = latest.current;
    const mine = body();
    setError(undefined);
    try {
      const sent = over
        ? {
            ...Object.fromEntries(
              Object.entries(mine)
                // What was not touched here is left as it is there.
                .filter(([k, v]) => whole || !alike(v, opened[k]))
                .map(([k, v]) => [
                  k,
                  k in over ? (onTheirs(v, opened[k], asSent(k, over[k])) ?? null) : v,
                ]),
            ),
            was: { ...was, ...over },
          }
        : { ...mine, was };
      const saved = await send(sent);
      setNow(undefined);
      await done(saved, !!over);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'changed_since') setNow(e.details.now ?? {});
      throw e;
    }
  };

  const rows = now
    ? Object.keys(now)
        .filter((k) => form.labels[k])
        .map((k) => {
          const { asSent = (_f: string, v: unknown) => v } = form;
          const say = (v: unknown) => form.words?.(k, v) ?? settingWords(v);
          let mine: unknown;
          try {
            mine = form.body()[k];
          } catch {
            // The form refuses what is typed now: Save says why.
            mine = form.opened[k];
          }
          const theirs = asSent(k, now[k]);
          const both = !alike(mine, form.opened[k]) && !alike(mine, theirs);
          return {
            key: k,
            label: form.labels[k],
            before: say(form.opened[k]),
            theirs: say(theirs),
            ...(both ? { mine: say(onTheirs(mine, form.opened[k], theirs)) } : {}),
          };
        })
    : [];

  return {
    save: () => attempt(),
    notice: now ? (
      <div className="notice warn" data-changed-since>
        <p>
          Somebody else saved this while it was open here. Nothing of yours is saved yet; what you
          typed is still in the form. They changed:
        </p>
        <ul>
          {rows.map((r) => (
            <li key={r.key} data-changed={r.key}>
              <strong>{r.label}</strong>: {r.before} before, <strong>{r.theirs}</strong> now
              {r.mine !== undefined ? (
                <>. You changed it too: with yours it becomes {r.mine}</>
              ) : (
                ''
              )}
            </li>
          ))}
          {rows.length === 0 && <li>something this form does not show</li>}
        </ul>
        {error && (
          <p className="bad-text" role="alert">
            {error}
          </p>
        )}
        <div className="actions">
          <button
            type="button"
            disabled={busy}
            data-save-mine
            onClick={() => {
              setBusy(true);
              attempt(now)
                .catch((e) => setError(messageOf(e)))
                .finally(() => setBusy(false));
            }}
          >
            {busy ? 'Saving…' : 'Keep their changes and save mine'}
          </button>
          <button
            type="button"
            disabled={busy}
            data-drop-mine
            onClick={() => {
              setNow(undefined);
              latest.current.drop();
            }}
          >
            Drop mine, show what is saved
          </button>
        </div>
      </div>
    ) : null,
  };
}
