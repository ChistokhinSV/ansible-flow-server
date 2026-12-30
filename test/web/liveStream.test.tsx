// AFS-483: the event streams of all tabs share the connections a browser has for one server. The
// other tabs are played by what they write in the browser's storage. AFS-484: a run's stream that
// breaks goes on where the output heard so far ends.
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { behindSince } from '../../src/web/behind';
import { BehindNotice } from '../../src/web/behindNotice';
import { BREAK_MS, HELD, heldOf, LiveStream, SILENT_MS } from '../../src/web/liveStream';
import { clearRefused, refusedNow } from '../../src/web/refused';
import { Feed } from '../../src/web/runFeed';
import { useLoad } from '../../src/web/ui';

class FakeSource {
  static all: FakeSource[] = [];
  static get open() {
    return FakeSource.all.filter((s) => s.readyState !== 2);
  }
  static get last() {
    return FakeSource.all.at(-1) as FakeSource;
  }
  readyState = 0;
  private readonly listeners = new Map<string, ((e: MessageEvent) => void)[]>();
  constructor(readonly url: string) {
    FakeSource.all.push(this);
  }
  addEventListener(kind: string, listener: (e: MessageEvent) => void) {
    this.listeners.set(kind, [...(this.listeners.get(kind) ?? []), listener]);
  }
  emit(kind: string, data: unknown = null) {
    if (kind === 'open') this.readyState = 1;
    for (const l of this.listeners.get(kind) ?? [])
      l(new MessageEvent(kind, { data: JSON.stringify(data) }));
  }
  /** The connection breaks; `refused`: answered, but not with a stream. */
  fail(refused = false) {
    this.readyState = refused ? 2 : 0;
    this.emit('error');
  }
  close() {
    this.readyState = 2;
  }
}

let state: 'visible' | 'hidden';
const show = (now: typeof state) => {
  state = now;
  document.dispatchEvent(new Event('visibilitychange'));
};
/** Another tab wants a stream, or (undefined) no longer does. */
const otherTab = (id: string, w?: { hidden?: boolean; first?: boolean; since?: number }) => {
  const key = `afs.stream.${id}`;
  if (w)
    window.localStorage.setItem(
      key,
      JSON.stringify({ at: Date.now(), since: Date.now(), hidden: false, first: false, ...w }),
    );
  else window.localStorage.removeItem(key);
  window.dispatchEvent(new StorageEvent('storage', { key }));
};
let streams: { close(): void }[];
const stream = (o: Partial<ConstructorParameters<typeof LiveStream>[0]> = {}) => {
  const one = new LiveStream({ url: () => '/events', on: {}, ...o });
  streams.push(one);
  return one;
};

beforeEach(() => {
  vi.useFakeTimers();
  window.localStorage.clear();
  FakeSource.all = [];
  streams = [];
  state = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => state);
  vi.stubGlobal('EventSource', FakeSource);
});
afterEach(() => {
  for (const s of streams) s.close();
  clearRefused();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the streams of all tabs', () => {
  it('are held three at a time, tabs in sight and drafts first', () => {
    const at = 1;
    const all = new Map([
      ['old hidden', { at, since: 1, hidden: true, first: false }],
      ['new hidden', { at, since: 5, hidden: true, first: false }],
      ['hidden draft', { at, since: 1, hidden: true, first: true }],
      ['seen', { at, since: 2, hidden: false, first: false }],
      ['seen draft', { at, since: 1, hidden: false, first: true }],
    ]);
    expect(HELD).toBe(3);
    expect([...heldOf(all)]).toEqual(['seen draft', 'seen', 'hidden draft']);
  });

  it('a hidden tab lets go for a newer one, looks now and then, and catches up once shown', () => {
    const heard: unknown[] = [];
    const yields = vi.fn();
    stream({ on: { run: (d) => heard.push(d) }, yields });
    FakeSource.last.emit('open');
    show('hidden');
    // Few tabs: it stays, so a hidden tab still says at once that its run waits.
    expect(FakeSource.open).toHaveLength(1);
    vi.advanceTimersByTime(10);
    for (const id of ['a', 'b', 'c']) otherTab(id, {});
    expect(FakeSource.open).toHaveLength(0);
    expect(yields).toHaveBeenCalledTimes(1);
    // Now and then: opened, told how things are, closed again.
    vi.advanceTimersByTime(31_000);
    expect(FakeSource.open).toHaveLength(1);
    FakeSource.last.emit('open');
    FakeSource.last.emit('run', { state: 'waiting' });
    expect(heard).toEqual([{ state: 'waiting' }]);
    vi.advanceTimersByTime(600);
    expect(FakeSource.open).toHaveLength(0);
    // Shown again: open at once, and it stays.
    show('visible');
    expect(FakeSource.open).toHaveLength(1);
    FakeSource.last.emit('open');
    vi.advanceTimersByTime(60_000);
    expect(FakeSource.open).toHaveLength(1);
  });

  it('a stream comes back to stay when another tab closes', () => {
    show('hidden');
    for (const id of ['a', 'b', 'c']) otherTab(id, {});
    stream();
    expect(FakeSource.open).toHaveLength(0);
    otherTab('a');
    expect(FakeSource.open).toHaveLength(1);
    vi.advanceTimersByTime(60_000);
    expect(FakeSource.open).toHaveLength(1);
  });

  it('without storage only a tab in sight holds its stream', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'key').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'length', 'get').mockImplementation(() => {
      throw new Error('blocked');
    });
    stream();
    expect(FakeSource.open).toHaveLength(1);
    show('hidden');
    expect(FakeSource.open).toHaveLength(0);
    show('visible');
    expect(FakeSource.open).toHaveLength(1);
  });

  it('only one stream over all tabs is opened for a moment at a time', () => {
    for (const id of ['a', 'b', 'c']) otherTab(id, { since: Date.now() + 1000 });
    const turn = (until: number) =>
      window.localStorage.setItem('afs.turn', JSON.stringify({ id: 'a', until }));
    turn(Date.now() + 2_000);
    stream();
    expect(FakeSource.open).toHaveLength(0);
    // The other tab went without giving its turn back: it runs out.
    vi.advanceTimersByTime(3_000);
    expect(FakeSource.open).toHaveLength(1);
    expect(window.localStorage.getItem('afs.turn')).not.toContain('"a"');
    FakeSource.last.emit('open');
    vi.advanceTimersByTime(400);
    expect(FakeSource.open).toHaveLength(0);
    expect(window.localStorage.getItem('afs.turn')).toBeNull();
  });

  it('is opened again after a proxy’s 502, and not once the server says it is not there', async () => {
    let status = 502;
    vi.stubGlobal('fetch', async () => ({ status }));
    const gone = vi.fn();
    stream({ gone });
    FakeSource.last.fail(true);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(FakeSource.all).toHaveLength(2);
    expect(gone).not.toHaveBeenCalled();
    status = 404;
    FakeSource.last.fail(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(gone).toHaveBeenCalledWith(404);
    expect(FakeSource.all).toHaveLength(2);
  });
});

describe('a stream the server took away (AFS-461)', () => {
  const words = { error: 'forbidden', message: 'Your access was taken away' };
  /** How the server answers: the session, and any stream asked for again. */
  const answers = (session: number, stream = 200) => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      asked.push(url);
      return { status: url.endsWith('/session') ? session : stream };
    });
    return asked;
  };

  it('is over, said in the words of the server, and the other streams go on', async () => {
    const asked = answers(200);
    const refused = vi.fn();
    stream({ url: () => '/a', refused });
    stream({ url: () => '/b' });
    const [a, b] = FakeSource.all as [FakeSource, FakeSource];
    a.emit('open');
    a.emit('refused', words);
    // The server then ends it, which the browser would answer by connecting again.
    a.fail();
    for (let i = 0; i < 8; i++) {
      await vi.advanceTimersByTimeAsync(15_000);
      b.emit('alive');
    }
    expect(FakeSource.all).toHaveLength(2);
    expect(b.readyState).not.toBe(2);
    expect(refused).toHaveBeenCalledTimes(1);
    expect(refusedNow()).toEqual({ ...words, message: 'Your access was taken away.' });
    expect(document.documentElement.classList.contains('not-live')).toBe(true);
    expect(asked).toEqual([]);
  });

  it('a sign-in that ended ends the other streams here and tells the other tabs', async () => {
    const asked = answers(204);
    stream({ url: () => '/a' });
    stream({ url: () => '/b' });
    FakeSource.all[0]?.emit('refused', { error: 'unauthorized', message: 'Signed out.' });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(FakeSource.open).toHaveLength(0);
    expect(FakeSource.all).toHaveLength(2);
    expect(asked).toEqual(['/api/v2/session']);
    expect(window.localStorage.getItem('afs.signed-out')).toBeTruthy();
    expect(refusedNow()?.message).toBe('Signed out.');
  });

  it.each([
    ['is signed out too', 204, 0],
    ['is signed in (only rights changed)', 200, 1],
  ])('a tab told by another one looks for itself: it %s', async (_, session, left) => {
    answers(session);
    stream();
    window.dispatchEvent(new StorageEvent('storage', { key: 'afs.signed-out', newValue: '1' }));
    await vi.advanceTimersByTimeAsync(100);
    expect(FakeSource.open).toHaveLength(left);
    expect(refusedNow()?.error).toBe(left ? undefined : 'unauthorized');
  });

  it.each([401, 403, 404, 410])('is over at a %i of a server without the event', async (status) => {
    answers(200, status);
    stream();
    FakeSource.last.fail(true);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(FakeSource.all).toHaveLength(1);
    expect(refusedNow()?.message).toMatch(/no longer follow .* Reload the page/);
  });
});

describe("a run's output over a broken connection (AFS-484)", () => {
  it('goes on where it was: nothing twice, nothing missing', () => {
    const feed = new Feed('r1');
    streams.push(feed);
    let output = '';
    feed.listen((kind, data) => {
      if (kind === 'output') output += (data as { text: string }).text;
    });
    expect(FakeSource.last.url).toBe('/api/v2/runs/r1/events');
    FakeSource.last.emit('open');
    FakeSource.last.emit('output', { text: 'TASK [one]\n', next: 11 });
    const before = FakeSource.last;
    before.fail();
    vi.advanceTimersByTime(1_100);
    expect(FakeSource.last.url).toBe('/api/v2/runs/r1/events?from=11');
    // What the old connection still had to say is not heard as well.
    before.emit('output', { text: 'TASK [two]\n', next: 22 });
    FakeSource.last.emit('output', { text: 'TASK [two]\n', next: 22 });
    expect(output).toBe('TASK [one]\nTASK [two]\n');
    // Ended: not opened again.
    FakeSource.last.emit('end', { state: 'succeeded' });
    vi.advanceTimersByTime(60_000);
    expect(FakeSource.open).toHaveLength(0);
  });
});

let answer: (v: string) => void = () => undefined;
let polls: { poll(): void } | undefined;
function List() {
  const list = useLoad(
    () =>
      new Promise<string>((done) => {
        answer = done;
      }),
    [],
  );
  polls = list;
  return <p>{list.data}</p>;
}

describe('a page that is not up to date says so (AFS-575)', () => {
  it('when the line is refused, but not for a short break, and until it is back', () => {
    render(<BehindNotice />);
    stream();
    act(() => FakeSource.last.emit('open'));
    const then = Date.now();
    act(() => FakeSource.last.fail());
    act(() => void vi.advanceTimersByTime(BREAK_MS - 1000));
    expect(screen.queryByRole('alert')).toBeNull();
    act(() => FakeSource.last.fail());
    act(() => void vi.advanceTimersByTime(2000));
    expect(behindSince()).toBe(then);
    expect(screen.getByRole('alert').textContent).toMatch(/^Not up to date/);
    act(() => void vi.advanceTimersByTime(5000));
    act(() => FakeSource.last.emit('open'));
    expect(screen.queryByRole('alert')).toBeNull();
    cleanup();
  });

  it('when the line goes silent without an error, and opens it again by itself', () => {
    stream();
    FakeSource.last.emit('open');
    for (let i = 0; i < 6; i++) {
      vi.advanceTimersByTime(15_000);
      FakeSource.last.emit('alive');
    }
    expect(FakeSource.all).toHaveLength(1);
    vi.advanceTimersByTime(SILENT_MS + 10);
    expect(behindSince()).toBeDefined();
    expect(FakeSource.all).toHaveLength(2);
    // The new one hangs too: tried again.
    vi.advanceTimersByTime(21_000);
    expect(FakeSource.all).toHaveLength(3);
    FakeSource.last.emit('open');
    expect(behindSince()).toBeUndefined();
  });

  it('nothing is said of a stream that is closed', () => {
    const one = stream();
    FakeSource.last.emit('open');
    FakeSource.last.fail();
    one.close();
    vi.advanceTimersByTime(60_000);
    expect(behindSince()).toBeUndefined();
  });

  it('a list read again on a timer that gets no answer', async () => {
    render(<List />);
    await act(async () => answer('one'));
    for (let i = 0; i < 4; i++) {
      act(() => polls?.poll());
      act(() => void vi.advanceTimersByTime(5000));
    }
    expect(behindSince()).toBeDefined();
    await act(async () => answer('two'));
    expect(behindSince()).toBeUndefined();
    cleanup();
  });
});
