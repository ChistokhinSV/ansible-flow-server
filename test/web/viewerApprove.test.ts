// A decision made on the canvas: the card hears a refusal and a server that does not answer, and the
// decision is of the run and the evidence the card showed.
import { afterEach, expect, it, vi } from 'vitest';
import { type Decision, decideShown } from '../../src/web/viewerApprove';

const asked: Decision = {
  type: 'approve',
  reqId: 7,
  run: 'r42',
  node: 'gate',
  decision: 'approved',
  evidenceVersion: 'ev-7',
};
const decide = async (over: Partial<Decision>, reply: () => Promise<unknown>) => {
  const sent: unknown[] = [];
  const decided = vi.fn();
  const ask = vi.fn((_url: string, _init: RequestInit) => reply());
  vi.stubGlobal('fetch', ask);
  await decideShown({ ...asked, ...over }, 'r42', (m) => sent.push(m), decided);
  return { sent, decided, ask };
};
const refused = async () => ({
  ok: false,
  json: async () => ({ message: 'You launched this run' }),
});
const older = { reqId: undefined, run: undefined };

afterEach(() => {
  vi.unstubAllGlobals();
});

it('answers the card, and decides on the evidence it showed', async () => {
  const { sent, decided, ask } = await decide({}, async () => ({ ok: true }));
  expect(sent).toEqual([{ type: 'ack', reqId: 7, ok: true }]);
  expect(decided).toHaveBeenCalled();
  expect(ask.mock.calls[0]?.[0]).toBe('/api/v2/runs/r42/approvals/gate');
  expect(JSON.parse(String(ask.mock.calls[0]?.[1].body))).toEqual({
    decision: 'approved',
    evidenceVersion: 'ev-7',
  });
});

it('says a refusal and a server that does not answer', async () => {
  const no = await decide({}, refused);
  expect(no.sent).toEqual([{ type: 'ack', reqId: 7, ok: false, error: 'You launched this run' }]);
  expect(no.decided).not.toHaveBeenCalled();
  const gone = await decide({}, () => Promise.reject(new TypeError('Failed to fetch')));
  expect(gone.sent).toMatchObject([
    { type: 'ack', ok: false, error: expect.stringMatching(/does not answer.*may not have been/) },
  ]);
  // The canvas of before takes no answer: a notice.
  const old = await decide(older, () => Promise.reject(new TypeError('Failed to fetch')));
  expect(old.sent).toMatchObject([{ type: 'notify', level: 'error' }]);
});

it('decides nothing on another run than the one the card showed', async () => {
  const { sent, ask } = await decide({ run: 'r41' }, async () => ({ ok: true }));
  expect(ask).not.toHaveBeenCalled();
  expect(sent).toMatchObject([{ type: 'ack', ok: false }]);
});
