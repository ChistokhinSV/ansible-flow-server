// The search field in the top bar (AFS-69): results as you type, from the server
// (GET /api/v1/search) and from the pages themselves (the settings and other fixed pages).
// `/` or Ctrl+K (Cmd+K) puts the cursor in it; arrows move, Enter opens, Esc empties it. A combobox
// with a list of options, as a screen reader expects one.
import { useEffect, useId, useRef, useState } from 'react';
import { pagesFor as menuPagesFor } from '../server/search/pages';
import { api, type SearchHit, type User } from './api';
import { navigate, usePath } from './router';
import { typingInField } from './typing';
import { formatTime } from './ui';

const KIND_LABEL: Record<string, string> = {
  page: 'page',
  workspace: 'workspace',
  project: 'project',
  flow: 'flow',
  operation: 'operation',
  'published-operation': 'published operation',
  run: 'run',
  environment: 'environment',
  user: 'person',
  group: 'group',
  setting: 'setting',
};

/** AFS-142: the message the designer's frame sends when / or Ctrl+K is pressed in it. */
export const SEARCH_KEY = 'afs-search-key';

type Hit = SearchHit | { kind: 'page'; title: string; detail: string; to: string };

/**
 * The fixed pages whose words have every word of the question, found as it is typed (AFS-366: the
 * server's answer adds each workspace's menu pages and Actions).
 */
export function pagesFor(question: string, admin: boolean): Hit[] {
  return menuPagesFor(question, { admin }).map((p) => ({
    kind: 'page' as const,
    title: p.title,
    detail: 'page',
    to: p.to,
  }));
}

/** A page found both here and by the server is listed once. */
const once = (hits: Hit[]): Hit[] => {
  const pages = new Set<string>();
  return hits.filter((h) => {
    if (h.kind !== 'page') return true;
    if (pages.has(h.to)) return false;
    pages.add(h.to);
    return true;
  });
};

/**
 * AFS-289: what is named by the question comes first: a title that starts with it, then one that
 * has its words, then what only matches by other words ("sw" lists sw-edge-01 before My account,
 * whose words have "password"). The order within each is kept.
 */
export function ranked(question: string, hits: Hit[]): Hit[] {
  const q = question.toLowerCase();
  const ws = q.split(/\s+/).filter(Boolean);
  const rank = (h: Hit) => {
    const title = h.title.toLowerCase();
    if (title.startsWith(q)) return 0;
    if (ws.every((w) => title.includes(w))) return 1;
    return 2;
  };
  return hits
    .map((h, i) => ({ h, i, r: rank(h) }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.h);
}

export function SearchBox({ me }: { me: User }) {
  const [q, setQ] = useState('');
  const [answer, setAnswer] = useState<{ q: string; hits: Hit[] }>({ q: '', hits: [] });
  // AFS-170: an older question's hits are not shown, nor opened by Enter, while a newer one is
  // asked (typing "../" after "#12" opened run 12).
  const hits = answer.q === q.trim() ? answer.hits : [];
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  // AFS-102: another page, by the menu or a link: the box is empty again.
  const path = usePath();
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the page changes
  useEffect(() => {
    setQ('');
    setOpen(false);
  }, [path]);
  /** The list closes a moment after the field loses focus; coming back keeps it. */
  const closing = useRef<ReturnType<typeof setTimeout>>(undefined);
  const list = useId();
  const optionId = (i: number) => `${list}-${i}`;

  // `/` or Ctrl+K anywhere but in a field puts the cursor here.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = typingInField(e);
      if ((e.key === 'k' && (e.ctrlKey || e.metaKey)) || (e.key === '/' && !typing)) {
        e.preventDefault();
        input.current?.focus();
        input.current?.select();
      }
    };
    // AFS-142: the designer's frame takes its own keys; it sends these two here (viewer.ts).
    const fromFrame = (e: MessageEvent) => {
      if (e.origin !== window.location.origin || e.data?.type !== SEARCH_KEY) return;
      input.current?.focus();
      input.current?.select();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('message', fromFrame);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('message', fromFrame);
    };
  }, []);

  // Asked a moment after the last key; an older answer never replaces a newer one.
  useEffect(() => {
    const question = q.trim();
    if (question.length < 2) {
      setAnswer({ q: '', hits: [] });
      setBusy(false);
      return;
    }
    let current = true;
    setBusy(true);
    const timer = setTimeout(() => {
      api.search(question).then(
        (found) => {
          if (!current) return;
          setAnswer({
            q: question,
            hits: ranked(question, once([...pagesFor(question, me.admin), ...found])),
          });
          setActive(-1);
          setBusy(false);
        },
        () => {
          if (!current) return;
          setAnswer({ q: question, hits: ranked(question, pagesFor(question, me.admin)) });
          setBusy(false);
        },
      );
    }, 200);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [q, me.admin]);

  const go = (hit: Hit) => {
    setOpen(false);
    setQ('');
    input.current?.blur();
    navigate(hit.to);
  };
  const shown = open && q.trim().length >= 2;

  return (
    <div className="search">
      <input
        ref={input}
        type="search"
        role="combobox"
        aria-label="Search"
        aria-expanded={shown}
        aria-controls={list}
        aria-autocomplete="list"
        {...(active >= 0 && shown ? { 'aria-activedescendant': optionId(active) } : {})}
        placeholder="Search  /"
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setOpen(true);
        }}
        onFocus={() => {
          clearTimeout(closing.current);
          setOpen(true);
        }}
        // A click on a result lands before the list goes.
        onBlur={() => {
          closing.current = setTimeout(() => setOpen(false), 150);
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setOpen(true);
            setActive((a) => Math.min(a + 1, hits.length - 1));
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActive((a) => Math.max(a - 1, 0));
          } else if (e.key === 'Enter') {
            const hit = hits[Math.max(active, 0)];
            if (hit) {
              e.preventDefault();
              go(hit);
            }
          } else if (e.key === 'Escape') {
            // AFS-142: the list closes and the words go; the cursor stays in the field.
            e.preventDefault();
            setOpen(false);
            setQ('');
            setActive(-1);
          }
        }}
      />
      {shown && (
        <div id={list} role="listbox" aria-label="Search results" className="search-results">
          {hits.map((h, i) => (
            <div
              key={`${h.kind}:${h.to}`}
              id={optionId(i)}
              role="option"
              tabIndex={-1}
              aria-selected={i === active}
              className={i === active ? 'search-hit active' : 'search-hit'}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => go(h)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') go(h);
              }}
            >
              <span className="search-kind">{KIND_LABEL[h.kind] ?? h.kind}</span>
              <span className="search-title">{h.title}</span>
              {h.kind !== 'page' && (
                <span className="search-detail muted">
                  {h.detail}
                  {'at' in h && h.at && <> · {formatTime(h.at)}</>}
                </span>
              )}
            </div>
          ))}
          {!hits.length && (
            <div className="search-hit muted">{busy ? 'Looking…' : 'Nothing found'}</div>
          )}
        </div>
      )}
      {/* AFS-140: one character finds nothing on purpose: it says so. */}
      {open && q.trim().length === 1 && (
        <div className="search-results" role="status">
          <div className="search-hit muted">Type at least 2 characters to search.</div>
        </div>
      )}
    </div>
  );
}
