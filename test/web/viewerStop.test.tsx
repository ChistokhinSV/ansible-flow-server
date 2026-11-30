// The canvas's Stop (AFS-314): every click asks or says why not, also while the server is slow to
// answer the read that came before the question (the click looked dead then).
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunRecord } from '../../src/web/viewerRuns';
import { type CanvasStopDeps, canvasStopper } from '../../src/web/viewerStop';

const paused: RunRecord = {
  id: 'r42',
  number: 42,
  mode: 'check',
  state: 'running',
  createdAt: '2026-11-30T10:00:00.000Z',
  flow: { version: 1 },
  requestedBy: { login: 'dana', name: 'Dana Whitfield' },
  step: { every: false, points: [], debug: true },
  pausedAfter: 'Apply motd role',
};

/** A read the server never answers: the race the explorer hit on a slow staging server. */
const never = () => new Promise<never>(() => undefined);

const deps = (over: Partial<CanvasStopDeps> = {}) => {
  const said: string[] = [];
  const asked: string[] = [];
  const d: CanvasStopDeps = {
    record: () => paused,
    read: never,
    me: async () => ({ login: 'olga' }),
    at: () => ({ runPage: false, drives: false }),
    ask: async (q) => {
      asked.push(q);
      return false;
    },
    focusAsked: vi.fn(),
    cancel: vi.fn(async () => ({ ok: true })),
    notify: (_level, text) => said.push(text),
    ...over,
  };
  return { d, said, asked };
};

afterEach(() => {
  vi.useRealTimers();
});

describe('the canvas Stop of a watched debug run', () => {
  it('asks at once from the run as its events said, without waiting for the server', async () => {
    const { d, asked } = deps();
    await canvasStopper(d)('r42');
    expect(asked).toEqual([
      "Stop Dana Whitfield's debug run #42? It is paused after Apply motd role: its hosts stop there and it cannot go on.",
    ]);
    expect(d.cancel).not.toHaveBeenCalled();
  });

  it('says why it does not stop when it knows nothing of the run and the server does not answer', async () => {
    vi.useFakeTimers();
    const { d, said, asked } = deps({ record: () => undefined, wait: 1000 });
    const click = canvasStopper(d)('r42');
    await vi.advanceTimersByTimeAsync(1000);
    await click;
    expect(asked).toEqual([]);
    expect(said).toEqual([
      'The run could not be read, so it was not stopped: the server does not answer. Try again.',
    ]);
    expect(d.cancel).not.toHaveBeenCalled();
  });

  it('a click while the question is open brings it back, and the next click asks again', async () => {
    let answer: (yes: boolean) => void = () => undefined;
    const ask = vi.fn(() => new Promise<boolean>((resolve) => (answer = resolve)));
    const { d } = deps({ ask });
    const stop = canvasStopper(d);
    const first = stop('r42');
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    await stop('r42');
    expect(d.focusAsked).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledTimes(1);
    answer(false);
    await first;
    const again = stop('r42');
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(2));
    answer(true);
    await again;
    expect(d.cancel).toHaveBeenCalledWith('r42');
  });

  it('says the server refused the stop, and when no run is shown', async () => {
    const { d, said } = deps({
      ask: async () => true,
      cancel: async () => ({ ok: false, why: 'Only an operator of this flow stops its runs' }),
    });
    const stop = canvasStopper(d);
    await stop('r42');
    await stop(undefined);
    expect(said).toEqual([
      'Only an operator of this flow stops its runs',
      'No run is shown here to stop.',
    ]);
  });
});
