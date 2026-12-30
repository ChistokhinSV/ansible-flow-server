// The flow's runs as the canvas's Run panel gets them (AFS-139): a run still going says so, not
// "did not finish"; a run of the server says where it ran, not "Local skeleton run".
import { describe, expect, it } from 'vitest';
import {
  canvasStopQuestion,
  followRunPoints,
  going,
  notDrawnWords,
  pastRunOf,
  type RunRecord,
  runFits,
  runnerOf,
  stepAsk,
  watchedLine,
  watchesOnly,
} from '../../src/web/viewerRuns';

const run = (over: Partial<RunRecord>): RunRecord => ({
  id: 'r5',
  number: 5,
  mode: 'check',
  state: 'succeeded',
  createdAt: '2026-11-18T00:44:00.000Z',
  startedAt: '2026-11-18T00:44:02.000Z',
  commit: 'a'.repeat(40),
  operation: { id: 'c1', name: 'Edge switches' },
  flow: { version: 3 },
  hosts: { total: 4, failed: 0 },
  ...over,
});

describe('AFS-575: a run of another version of the flow', () => {
  const step = (over: object = {}) => ({
    id: '01J00000000000000000000001',
    key: 'banner',
    type: 'action',
    title: 'Set the banner',
    impl: { module: 'cisco.ios.ios_banner', args: { text: 'a' } },
    ...over,
  });
  const flow = (nodes: object[], layout = {}) =>
    ({ format: 2, flow: { name: 'banner', version: 1 }, nodes, edges: [], layout }) as never;
  const here = { commit: 'b'.repeat(40), doc: flow([step()]) };
  const asked: string[] = [];
  const fits = (doc: unknown) =>
    runFits(async (at) => {
      asked.push(at);
      return doc as never;
    });

  it('is drawn only when it ran the very steps shown', async () => {
    const at = { commit: 'a'.repeat(40) };
    // Another step, other arguments, an approval more: the flow's number is 1 in all of them.
    expect(await fits(flow([step({ impl: { module: 'cisco.ios.ios_facts' } })]))(at, here)).toBe(
      false,
    );
    expect(
      await fits(flow([step(), step({ id: '01J00000000000000000000002', key: 'ok' })]))(at, here),
    ).toBe(false);
    // A place or a title moved: the same steps.
    expect(await fits(flow([step({ title: 'Banner' })], { x: { x: 1, y: 2 } }))(at, here)).toBe(
      true,
    );
    // Not readable: not known, and asked again.
    const none = fits(undefined);
    asked.length = 0;
    expect([await none(at, here), await none(at, here)]).toEqual([undefined, undefined]);
    expect(asked).toHaveLength(2);
    // The commit shown needs no reading.
    expect(await none(here, here)).toBe(true);
  });

  it('is said with its branch and commit', () => {
    const lab = run({ number: 23, ref: 'lab', commit: '9'.repeat(40) });
    expect(runnerOf(lab)).toMatchObject({ environment: 'branch lab, commit 999999999999' });
    expect(notDrawnWords(lab, true)).toBe(
      'Run #23 is not drawn here: it ran another version of this flow (branch lab, commit 999999999999), whose steps are not the ones shown.',
    );
    expect(notDrawnWords(lab, false)).toMatch(/could not be read, so it is not known/);
  });
});

describe('the runs of a flow on the canvas', () => {
  it('a finished skeleton run is listed with its hosts, as finished', () => {
    expect(pastRunOf(run({}))).toEqual({
      id: 'r5',
      mode: 'check',
      startedAt: '2026-11-18T00:44:02.000Z',
      ok: true,
      hosts: 4,
      failed: 0,
      flowVersion: 3,
      place: 'commit aaaaaaaaaaaa',
    });
    // Hosts failed: the run itself still finished.
    expect(pastRunOf(run({ state: 'failed', hosts: { total: 4, failed: 1 } })).ok).toBe(true);
    expect(pastRunOf(run({ state: 'cancelled' })).ok).toBe(false);
    // AFS-193: a run decided against at its approval reads rejected, not "1 failed".
    expect(
      pastRunOf(
        run({ state: 'failed', hosts: { total: 1, failed: 1 }, decidedAgainst: 'rejected' }),
      ),
    ).toMatchObject({ ok: false, ended: 'rejected' });
  });

  it('a run still going is listed as running', () => {
    for (const state of ['queued', 'running', 'waiting']) {
      expect(going(state)).toBe(true);
      expect(pastRunOf(run({ state, hosts: undefined }))).toMatchObject({ running: true });
    }
    expect(going('succeeded')).toBe(false);
    expect(pastRunOf(run({}))).not.toHaveProperty('running');
  });

  it('a run of the server says so, with its number and configuration', () => {
    expect(runnerOf(run({}))).toEqual({
      source: 'runner',
      environment: 'commit aaaaaaaaaaaa',
      runner: {
        runId: 'r5',
        number: 5,
        url: '/runs/r5',
        state: 'succeeded',
        commit: 'a'.repeat(40),
        config: 'Edge switches',
      },
    });
  });

  it('gives the canvas the inputs the run had, as anyone may see them (AFS-189)', () => {
    expect(runnerOf(run({ inputs: { site: 'lab', api_token: '***' } }))).toMatchObject({
      flowInputs: { site: 'lab', api_token: '***' },
    });
    expect(runnerOf(run({}))).not.toHaveProperty('flowInputs');
  });
});

// AFS-293: a debug run had a pause point at Backup config added on its page; the flow's page that
// showed the same run said "No pause point". Both now show the run's points while it goes.
describe('what a page sends to a step-by-step run (AFD-559)', () => {
  it('names the pause on screen for Step, Continue and Retry, and sends none without it', () => {
    for (const command of ['step', 'continue', 'retry'] as const) {
      expect(stepAsk(command, 'p-1')).toEqual({ command, pause: 'p-1' });
      expect(stepAsk(command, undefined)).toEqual({ error: expect.stringContaining('not read') });
    }
    expect(stepAsk('stop', 'p-1')).toEqual({ command: 'stop' });
    expect(stepAsk('pause', undefined)).toEqual({ command: 'pause' });
  });
});

describe('the pause points of a run a page watches (AFS-293)', () => {
  const backup = '01JBACKUPCONFIG0000000000';
  const verify = '01JVERIFYCONFIG0000000000';
  const goes = { state: 'running' };

  it("are the run's points as it has them now, with their settings", () => {
    const follow = followRunPoints();
    expect(
      follow.next(
        goes,
        { points: [backup, verify], settings: [{ node: verify, condition: 'vlan_id == 210' }] },
        true,
      ),
    ).toEqual([backup, { node: verify, condition: 'vlan_id == 210' }]);
  });

  it('come again only when the run changed them, so a change on the page is not undone', () => {
    const follow = followRunPoints();
    expect(follow.next(goes, { points: [] }, true)).toEqual([]);
    // The page added a point; views from before the run took it still say none.
    expect(follow.next(goes, { points: [] }, true)).toBeUndefined();
    // A point added on the run's page reaches the flow's page with the run's next view.
    expect(follow.next(goes, { points: [backup] }, true)).toEqual([backup]);
    follow.reset();
    expect(follow.next(goes, { points: [backup] }, true)).toEqual([backup]);
  });

  it('are not taken from a run that ended, a run someone else drives, or one not step by step', () => {
    const follow = followRunPoints();
    expect(follow.next({ state: 'succeeded' }, { points: [backup] }, true)).toBeUndefined();
    expect(follow.next(goes, { points: [backup] }, false)).toBeUndefined();
    expect(follow.next(goes, undefined, true)).toBeUndefined();
  });
});

describe("someone else's debug run on the flow's page", () => {
  const debug = run({
    state: 'running',
    requestedBy: { login: 'dana', name: 'Dana Whitfield' },
    step: { every: true, points: [], debug: true },
  });
  it('who did not launch it watches: no Step or Continue on the canvas', () => {
    expect(watchesOnly(debug, { login: 'olga' })).toBe(true);
    // Not knowing who signed in is watching too.
    expect(watchesOnly(debug, undefined)).toBe(true);
  });
  it('its launcher and an administrator drive it; a plain step-by-step run is any operator’s', () => {
    expect(watchesOnly(debug, { login: 'dana' })).toBe(false);
    expect(watchesOnly(debug, { login: 'olga', admin: true })).toBe(false);
    expect(watchesOnly({ ...debug, step: { every: true, points: [] } }, { login: 'olga' })).toBe(
      false,
    );
    expect(watchesOnly({ ...debug, state: 'failed' }, { login: 'olga' })).toBe(false);
  });
});

describe("the canvas's Stop of someone else's debug run (AFS-310)", () => {
  const debug = run({
    number: 37,
    state: 'running',
    requestedBy: { login: 'dana', name: 'Dana Whitfield' },
    step: { every: true, points: [], debug: true },
    pausedAfter: 'Apply motd role',
  });
  const onFlowPage = { runPage: false, drives: false };
  it("asks a watcher on the flow's page what the run's page asks, naming whose and where", () => {
    expect(canvasStopQuestion(debug, { ...onFlowPage, me: { login: 'olga' } })).toBe(
      "Stop Dana Whitfield's debug run #37? It is paused after Apply motd role: its hosts stop there and it cannot go on.",
    );
    expect(
      canvasStopQuestion(
        { ...debug, pausedAfter: undefined, pausedBefore: 'Check the host answers' },
        { ...onFlowPage, me: { login: 'olga' } },
      ),
    ).toContain('paused before Check the host answers');
  });
  it('asks nothing of who drives it in check mode, and a real run asks what stopping cuts off', () => {
    expect(canvasStopQuestion(debug, { ...onFlowPage, me: { login: 'dana' } })).toBeUndefined();
    expect(
      canvasStopQuestion({ ...debug, mode: 'real' }, { ...onFlowPage, me: { login: 'dana' } }),
    ).toMatch(/^Stop real run #37\?/);
    expect(canvasStopQuestion(debug, { runPage: true, drives: false, me: undefined })).toContain(
      "Dana Whitfield's debug run #37",
    );
  });
  it("names who drives it on the flow's page, and where it waits", () => {
    expect(watchedLine(debug)).toBe(
      "Dana Whitfield's debug run #37 is paused after Apply motd role: only Dana Whitfield or an administrator drives it.",
    );
  });
});
