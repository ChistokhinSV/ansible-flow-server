// AFS-483: the pages' event streams. A browser opens at most six connections to an HTTP/1.1
// server, over all its tabs, and a stream holds one: six open run pages left none for Approve,
// Stop or another page. The tabs share the streams they may hold: each stream wanted is written in
// the browser's storage, and the first HELD of them (tabs in sight before hidden ones, drafts
// before the rest, then the tab shown last) stay open. The others are only opened for a moment,
// again and again, one at a time over all tabs: each stream says first how things are now, so
// nothing is missed.
//
// A stream is opened again here, not by the browser: at an address that may have changed
// (AFS-484: a run's output from where it was), and also after an answer such as a proxy's 502
// while the server restarts, which the browser takes as final.
//
// AFS-461: not after the server took it away (its last event is `refused`, or it answers 401, 403,
// 404 or 410): the stream is over then, and the page says so. Each stream is refused by itself; a
// sign-in that ended concerns all of them, so the others, in every tab, ask whether theirs did.
//
// AFS-575: a line can also go silent without an error. The server says `alive` every 15 s; a stream
// that is held and hears nothing for longer is opened again, and the page says that it is not up to
// date (behind.ts) until it is.
import { sayBehind, sayUpToDate } from './behind';
import { personFetch } from './person';
import { isRefusal, type Refusal, refusalOf, sayRefused } from './refused';

/** Streams held open by all tabs together: with one opened for a moment, two connections are free. */
export const HELD = 3;
const PREFIX = 'afs.stream.';
/** Whose turn it is to be opened for a moment: `{id, until}`. */
const TURN = 'afs.turn';
/** A tab says again that it wants its streams; a hidden tab's timers may run once a minute. */
const TICK_MS = 20_000;
/** A tab that went without a word (a crash) counts no longer. */
const FORGET_MS = 150_000;
/** A stream opened for a moment is closed once it is quiet for this long, or after LONGEST_MS. */
const QUIET_MS = 300;
const LONGEST_MS = 1_500;
/** How soon a stream asks again for its turn. */
const TURN_MS = 400;
/** How long such an opening may wait for its answer. */
const ANSWER_MS = 20_000;
/** How soon it is opened again: in a window in sight, and in a hidden tab. */
const AGAIN_MS = 3_000;
const AGAIN_HIDDEN_MS = 20_000;
/** After a break: soon, then less often while nothing answers. */
const RETRY_MS = 1_000;
const RETRY_MAX_MS = 30_000;
/** Two words of the server missed, and some room. */
export const SILENT_MS = 40_000;
/** A break shorter than this (a restart, a proxy) is not worth a word on the page. */
export const BREAK_MS = 5_000;

export interface LiveOptions {
  /** Where the stream is, asked each time it is opened. */
  url(): string;
  on: Record<string, (data: unknown) => void>;
  /** The stream is over once this event is heard. */
  end?: string;
  /** A flow's draft: held before the others, as its tab answers when someone saves. */
  first?: boolean;
  /** It is opened (again). */
  opened?(): void;
  /** It is about to be closed for other tabs' streams, and opened now and then from here on. */
  yields?(): void;
  /** It was closed after a moment, until the next one. */
  left?(): void;
  /**
   * The server has nothing there any more (404, 410) and the page has its own words for it: it is
   * not opened again. Without this, such an answer is a refusal like the others.
   */
  gone?(status: number): void;
  /** Taken away from this person: not opened again, and said on the page (refused.ts). */
  refused?(refusal: Refusal): void;
}

interface Wanted {
  /** When its tab said so last. */
  at: number;
  /** When its tab was shown or hidden last. */
  since: number;
  hidden: boolean;
  first: boolean;
}

const hidden = () => document.visibilityState === 'hidden';

/** Every stream wanted now, over all tabs; undefined when storage is blocked. */
function wanted(): Map<string, Wanted> | undefined {
  try {
    const found = new Map<string, Wanted>();
    const store = window.localStorage;
    for (const key of Array.from({ length: store.length }, (_, i) => store.key(i))) {
      if (!key?.startsWith(PREFIX)) continue;
      try {
        const w = JSON.parse(store.getItem(key) ?? '') as Wanted;
        if (Math.abs(Date.now() - w.at) < FORGET_MS) found.set(key.slice(PREFIX.length), w);
        else store.removeItem(key);
      } catch {
        store.removeItem(key);
      }
    }
    return found;
  } catch {
    return undefined;
  }
}

/** The streams that may stay open, of those wanted. */
export function heldOf(all: ReadonlyMap<string, Wanted>): Set<string> {
  return new Set(
    [...all]
      .sort(
        ([a, x], [b, y]) =>
          Number(x.hidden) - Number(y.hidden) ||
          Number(y.first) - Number(x.first) ||
          y.since - x.since ||
          // Of one tab: the stream it opened last.
          (a > b ? -1 : 1),
      )
      .slice(0, HELD)
      .map(([id]) => id),
  );
}

/** Takes the turn to be opened for a moment for `ms`, unless another stream has it. */
function takeTurn(id: string, ms: number): boolean {
  try {
    const now = JSON.parse(window.localStorage.getItem(TURN) ?? 'null') as {
      id: string;
      until: number;
    } | null;
    const left = now ? now.until - Date.now() : 0;
    if (now && now.id !== id && left > 0 && left <= ANSWER_MS) return false;
    window.localStorage.setItem(TURN, JSON.stringify({ id, until: Date.now() + ms }));
  } catch {
    // Blocked: a hidden tab opens nothing then, and one in sight holds its streams.
  }
  return true;
}
function giveTurn(id: string): void {
  try {
    if (window.localStorage.getItem(TURN)?.includes(`"${id}"`))
      window.localStorage.removeItem(TURN);
  } catch {
    // Blocked: nobody has a turn.
  }
}

/** When a tab was last told that its sign-in ended: the others look whether theirs did. */
const SIGNED_OUT = 'afs.signed-out';
const SAID_MS = 5_000;

const open = new Set<LiveStream>();
let since = 0;
/** The tab is going or put to sleep: nothing is opened until it is there again. */
let asleep = false;
let ticking: ReturnType<typeof setInterval> | undefined;

/**
 * Asks whether anyone is signed in here still; if nobody is, every stream of this tab is over.
 * Asked, not taken from the stream that was refused: it says the same when only this person's
 * rights changed, and the other pages may go on then.
 */
let asking = false;
async function stillSignedIn(): Promise<void> {
  if (asking || !open.size) return;
  asking = true;
  try {
    const { status } = await personFetch('/api/v2/session', {
      credentials: 'same-origin',
      headers: { 'x-afs-session': 'optional' },
    });
    if (status === 204 || status === 401)
      for (const stream of [...open]) stream.refuse(refusalOf(401), false);
  } catch {
    // Not reached: each stream learns it when it is opened next.
  } finally {
    asking = false;
  }
}
/** Tells this tab's other streams and the other tabs. */
function signedOut(): void {
  void stillSignedIn();
  try {
    // Several tabs hear it at the same moment: one of them tells the rest.
    const last = Number(window.localStorage.getItem(SIGNED_OUT));
    if (Math.abs(Date.now() - last) > SAID_MS)
      window.localStorage.setItem(SIGNED_OUT, String(Date.now()));
  } catch {
    // Blocked: the other tabs hear it from their own streams.
  }
}

/** Looks again at which of this tab's streams may stay open. */
function share(): void {
  if (asleep) return;
  const all = wanted();
  const held = all && heldOf(all);
  for (const stream of [...open]) stream.settle(held ? held.has(stream.id) : !hidden());
}
const say = (stream: LiveStream) => {
  const w: Wanted = {
    at: Date.now(),
    since,
    hidden: hidden(),
    first: stream.first,
  };
  try {
    window.localStorage.setItem(PREFIX + stream.id, JSON.stringify(w));
  } catch {
    // Blocked: this tab holds its streams while it is in sight.
  }
};
const unsay = (stream: LiveStream) => {
  try {
    window.localStorage.removeItem(PREFIX + stream.id);
  } catch {
    // Blocked: nothing was said.
  }
};
const sayAll = () => {
  if (asleep) return;
  for (const stream of open) say(stream);
  share();
};
const onVisible = () => {
  since = Date.now();
  sayAll();
  // Shown again: what is on the page is brought up to date now.
  if (!hidden()) for (const stream of [...open]) stream.now();
};
const onStorage = (event: StorageEvent) => {
  if (event.key === null || event.key.startsWith(PREFIX)) share();
  if (event.key === SIGNED_OUT && event.newValue) void stillSignedIn();
};
/** The tab goes, or is put to sleep: its connections must not stay with it. */
const onAsleep = () => {
  asleep = true;
  for (const stream of open) {
    unsay(stream);
    stream.sleep();
  }
};
/** The computer is on a network again. */
const onOnline = () => {
  for (const stream of [...open]) stream.now();
};
const onAwake = () => {
  asleep = false;
  sayAll();
  for (const stream of [...open]) stream.now();
};

function join(stream: LiveStream): void {
  asleep = false;
  if (!open.size) {
    since = Date.now();
    document.addEventListener('visibilitychange', onVisible);
    document.addEventListener('freeze', onAsleep);
    document.addEventListener('resume', onAwake);
    window.addEventListener('storage', onStorage);
    window.addEventListener('pagehide', onAsleep);
    window.addEventListener('pageshow', onAwake);
    window.addEventListener('online', onOnline);
    ticking = setInterval(sayAll, TICK_MS);
  }
  open.add(stream);
  say(stream);
  share();
}
function part(stream: LiveStream): void {
  if (!open.delete(stream)) return;
  unsay(stream);
  // Another stream of this tab may take its place.
  if (open.size) {
    share();
    return;
  }
  document.removeEventListener('visibilitychange', onVisible);
  document.removeEventListener('freeze', onAsleep);
  document.removeEventListener('resume', onAwake);
  window.removeEventListener('storage', onStorage);
  window.removeEventListener('pagehide', onAsleep);
  window.removeEventListener('pageshow', onAwake);
  window.removeEventListener('online', onOnline);
  clearInterval(ticking);
}

export class LiveStream {
  readonly id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  readonly first: boolean;
  private source: EventSource | undefined;
  /** It may stay open; undefined until the tabs' streams were looked at. */
  private held: boolean | undefined;
  private over = false;
  private retry = RETRY_MS;
  /** The next opening. */
  private next: ReturnType<typeof setTimeout> | undefined;
  /** The end of an opening for a moment: when quiet, and at the latest. */
  private quiet: ReturnType<typeof setTimeout> | undefined;
  private longest: ReturnType<typeof setTimeout> | undefined;
  /** When the server was heard last. */
  private heard = Date.now();
  private silent: ReturnType<typeof setTimeout> | undefined;
  /** Until the page says that it is not up to date. */
  private losing: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly o: LiveOptions) {
    this.first = !!o.first;
    join(this);
  }

  /** Whether it is held open (else it is opened now and then). */
  get steady(): boolean {
    return !!this.held;
  }

  /** The tabs' streams were looked at: this one may stay open, or not. */
  settle(held: boolean): void {
    const was = this.held;
    if (this.over || held === was) return;
    this.held = held;
    if (held) {
      clearTimeout(this.quiet);
      clearTimeout(this.longest);
      giveTurn(this.id);
      if (this.source) this.listen(SILENT_MS);
      else this.connect();
      return;
    }
    if (was) this.o.yields?.();
    if (was === undefined && !hidden()) this.connect();
    else if (this.source) this.leave();
    else this.later(hidden() ? AGAIN_HIDDEN_MS : AGAIN_MS);
  }

  /** Opens it now, when it is not open. */
  now(): void {
    if (!this.over && !this.source) this.connect();
  }

  close(): void {
    this.over = true;
    this.stop();
    this.found();
    part(this);
  }

  /** It is over, as this person may not follow it any more; `tell`: the other streams look too. */
  refuse(refusal: Refusal, tell = true): void {
    if (this.over) return;
    this.close();
    this.o.refused?.(refusal);
    sayRefused(refusal);
    if (tell && refusal.error === 'unauthorized') signedOut();
  }

  /** Closed until the tab is there again. */
  sleep(): void {
    this.stop();
    clearTimeout(this.losing);
    this.losing = undefined;
    this.held = undefined;
  }

  /** A held stream has `ms` to be heard; then it is taken for broken, whatever the browser says. */
  private listen(ms: number): void {
    clearTimeout(this.silent);
    if (!this.held || !this.source) return;
    this.silent = setTimeout(() => {
      this.lost();
      this.stop();
      this.later(0);
    }, ms);
  }

  private lost(): void {
    const left = BREAK_MS - (Date.now() - this.heard);
    this.losing ??= setTimeout(() => sayBehind(this.id, this.heard), Math.max(0, left));
  }

  private found(): void {
    this.heard = Date.now();
    clearTimeout(this.losing);
    this.losing = undefined;
    sayUpToDate(this.id);
  }

  private stop(): void {
    clearTimeout(this.next);
    clearTimeout(this.silent);
    clearTimeout(this.quiet);
    clearTimeout(this.longest);
    const source = this.source;
    this.source = undefined;
    source?.close();
    if (source && !this.held) giveTurn(this.id);
  }

  private leave(): void {
    this.stop();
    this.o.left?.();
    // Not all hidden tabs at the same moment.
    this.later(hidden() ? AGAIN_HIDDEN_MS * (1 + Math.random() / 2) : AGAIN_MS);
  }

  private later(ms: number): void {
    clearTimeout(this.next);
    this.next = setTimeout(() => this.now(), ms);
  }

  private connect(): void {
    this.stop();
    if (!this.held && !takeTurn(this.id, ANSWER_MS)) {
      this.later(TURN_MS * (1 + Math.random()));
      return;
    }
    const url = this.o.url();
    const source = new EventSource(url);
    this.source = source;
    const mine = () => this.source === source && !this.over;
    const leave = () => {
      if (mine() && !this.held) this.leave();
    };
    const moment = () => {
      if (this.held) return;
      clearTimeout(this.quiet);
      this.quiet = setTimeout(leave, QUIET_MS);
    };
    if (this.held) this.listen(ANSWER_MS);
    else
      this.longest = setTimeout(() => {
        if (mine() && !this.held) this.lost();
        leave();
      }, ANSWER_MS);
    const heard = () => {
      this.found();
      this.listen(SILENT_MS);
    };
    source.addEventListener('alive', () => {
      if (mine()) heard();
    });
    source.addEventListener('open', () => {
      if (!mine()) return;
      heard();
      this.retry = RETRY_MS;
      moment();
      if (!this.held) {
        clearTimeout(this.longest);
        this.longest = setTimeout(leave, LONGEST_MS);
        takeTurn(this.id, LONGEST_MS * 2);
      }
      this.o.opened?.();
    });
    source.addEventListener('error', () => {
      if (!mine()) return;
      const refused = source.readyState === 2;
      this.lost();
      this.stop();
      const wait = this.retry;
      this.retry = Math.min(this.retry * 2, RETRY_MAX_MS);
      this.later(wait);
      if (refused) void this.whyRefused(url);
    });
    source.addEventListener('refused', (event) => {
      if (!mine()) return;
      let said: Partial<Refusal> | null = null;
      try {
        said = JSON.parse((event as MessageEvent).data) as Partial<Refusal>;
      } catch {
        // Refused without words: ours are said.
      }
      const error = said?.error ?? 'forbidden';
      const message = said?.message?.replace(/([^.!?])$/, '$1.');
      this.refuse({
        ...refusalOf(error === 'unauthorized' ? 401 : 403),
        ...(message ? { message } : {}),
      });
    });
    for (const [kind, hear] of Object.entries(this.o.on))
      source.addEventListener(kind, (event) => {
        if (!mine()) return;
        heard();
        moment();
        const data = JSON.parse((event as MessageEvent).data || 'null') as unknown;
        if (kind === this.o.end) this.close();
        hear(data);
      });
  }

  /** A stream says nothing of why it was refused: asked once more, for the answer's status. */
  private async whyRefused(url: string): Promise<void> {
    const asked = new AbortController();
    try {
      const { status } = await personFetch(url, {
        credentials: 'same-origin',
        signal: asked.signal,
      });
      if (this.over || !isRefusal(status)) return;
      if (this.o.gone && (status === 404 || status === 410)) {
        this.close();
        this.o.gone(status);
      } else this.refuse(refusalOf(status));
    } catch {
      // Not reached: it is opened again later.
    } finally {
      asked.abort();
    }
  }
}
