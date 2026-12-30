// AFS-575: a start whose answer is lost. The server here makes one run per Idempotency-Key and
// loses the answers it is told to.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../src/web/api';
import { showPerson } from '../../src/web/person';
import { sayStartLeft, startLeft } from '../../src/web/startOnce';

let runs: { id: string; number: number; mode: string }[];
let keys: Map<string, { body: string; run: (typeof runs)[number] }>;
/** How many of the next answers do not arrive; the run is made all the same. */
let lose: number;
let asked: string[];
let says: boolean;
/** The page the runs are asked for on. */
let page: AbortController;
const on = () => page.signal;

beforeEach(() => {
  runs = [];
  keys = new Map();
  lose = 0;
  asked = [];
  says = false;
  page = new AbortController();
  showPerson('dana');
  window.sessionStorage.clear();
  vi.useFakeTimers();
  vi.stubGlobal('confirm', (text: string) => {
    asked.push(text);
    return says;
  });
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const key = (init.headers as Record<string, string>)['idempotency-key'];
    const body = String(init.body);
    const had = key ? keys.get(key) : undefined;
    const run = had?.run ?? { id: `r${runs.length + 1}`, number: runs.length + 1, mode: 'real' };
    if (had && had.body !== body)
      return new Response(JSON.stringify({ error: 'idempotency_mismatch', message: 'x' }), {
        status: 409,
      });
    if (!had) runs.push(run);
    if (key) keys.set(key, { body, run });
    if (lose-- > 0) throw new TypeError('Failed to fetch');
    return new Response(JSON.stringify(run), {
      status: 201,
      headers: had ? { 'idempotent-replayed': 'true' } : {},
    });
  });
});
afterEach(() => {
  showPerson(undefined);
  sayStartLeft(false);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const ways: [string, () => Promise<{ id: string }>][] = [
  ['a launch', () => api.launch('c1', { mode: 'real' }, on())],
  ['Run again', () => api.relaunchRun('r0', { hosts: 'failed' } as never, on())],
  ['a published operation', () => api.runAction(on(), 'c1', { devices: 'fw-01' })],
];
/** The promise's end, with the waits between the resends gone by. */
const ended = async <T,>(work: Promise<T>) => {
  const end = work.then(
    (v) => ({ v }),
    (e: Error) => ({ e: e.message }),
  );
  await vi.advanceTimersByTimeAsync(20_000);
  return (await end) as { v?: T; e?: string };
};

it.each(ways)('%s: one lost answer is asked for again, and is the same run', async (_n, go) => {
  lose = 1;
  expect((await ended(go())).v?.id).toBe('r1');
  expect(runs).toHaveLength(1);
  expect(asked).toEqual([]);
});

it.each(ways)(
  '%s: with no answer it says it does not know, and asks before another',
  async (_n, go) => {
    lose = 4;
    expect((await ended(go())).e).toMatch(/not known whether the run started/);
    expect(runs).toHaveLength(1);
    // Pressed again: that run did start. No opens it.
    expect((await ended(go())).v?.id).toBe('r1');
    expect(asked).toEqual([
      'The start before this one got no answer here, but it did start a run (run #1). Start another run, for real?',
    ]);
    expect(runs).toHaveLength(1);
    // Heard of now: the next press is a new run, and asks nothing.
    expect((await ended(go())).v?.id).toBe('r2');
    expect(asked).toHaveLength(1);
  },
);

it('yes starts another; other values are asked about too', async () => {
  lose = 4;
  await ended(api.launch('c1', { mode: 'real' }, on()));
  expect((await ended(api.launch('c1', { mode: 'check' }, on()))).e).toMatch(
    /Nothing more was started/,
  );
  expect(asked[0]).toMatch(/did reach the server.*Start another run\?/);
  says = true;
  expect((await ended(api.launch('c1', { mode: 'check' }, on()))).v?.id).toBe('r2');
  expect(runs).toHaveLength(2);
});

it('two starts that were answered are two runs, with no question', async () => {
  await ended(api.launch('c1', { mode: 'real' }, on()));
  await ended(api.launch('c1', { mode: 'real' }, on()));
  expect(runs).toHaveLength(2);
  expect(asked).toEqual([]);
});

describe('AFS-575: a run is asked for only while its person is on the page', () => {
  /** The line is broken: nothing reaches the server; `sends` counts the tries, with who sent. */
  let sends: (string | undefined)[];
  let broken: boolean;
  beforeEach(() => {
    sends = [];
    broken = true;
    const server = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      sends.push((init.headers as Record<string, string>)['x-afs-person']);
      if (broken) throw new TypeError('Failed to fetch');
      return server(url, init);
    });
  });
  const ending = (work: Promise<unknown>) =>
    work.then(
      () => 'started',
      (e: Error) => e.message,
    );

  it.each(ways)('%s: left while it is sent again: nothing more is sent', async (_n, go) => {
    const end = ending(go());
    await vi.advanceTimersByTimeAsync(500);
    page.abort();
    broken = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await end).toMatch(/not known whether the run started/);
    expect(sends).toEqual(['dana']);
    expect(runs).toEqual([]);
    expect(startLeft()).toBe(true);
  });

  it('left while a request hangs: it ends, and none follows', async () => {
    let ended = false;
    vi.stubGlobal(
      'fetch',
      (_url: string, init: RequestInit) =>
        new Promise((_, refuse) => {
          sends.push('x');
          init.signal?.addEventListener('abort', () => {
            ended = true;
            refuse(new DOMException('gone', 'AbortError'));
          });
        }),
    );
    const end = ending(api.launch('c1', { mode: 'real' }, on()));
    await vi.advanceTimersByTimeAsync(5_000);
    page.abort();
    expect(await end).toMatch(/not known/);
    await vi.advanceTimersByTimeAsync(60_000);
    expect([ended, sends.length]).toEqual([true, 1]);
  });

  it('left before it is sent: nothing is sent', async () => {
    broken = false;
    page.abort();
    expect(await ending(api.launch('c1', { mode: 'real' }, on()))).toMatch(/nothing was started/);
    expect(sends).toEqual([]);
    expect(startLeft()).toBe(false);
  });

  it('somebody else signs in: nothing is sent as them, and the key stays the one before', async () => {
    const end = ending(api.launch('c1', { mode: 'real' }, on()));
    await vi.advanceTimersByTimeAsync(500);
    showPerson(undefined);
    showPerson('olga');
    broken = false;
    await vi.advanceTimersByTimeAsync(60_000);
    await end;
    expect(sends).toEqual(['dana']);
    expect(startLeft()).toBe(false);
    await ending(api.launch('c1', { mode: 'real' }, on()));
    showPerson('dana');
    // Dana's own start is still not known of: hers is the key it asks with.
    const kept = Object.keys(JSON.parse(sessionStorage.getItem('afs-unanswered-starts') ?? '{}'));
    expect(kept).toContain('dana /operations/c1/launch');
    expect(kept.filter((k) => k.startsWith('olga'))).toEqual([]);
  });
});
