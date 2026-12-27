// AFS-395: what an approval or an end of a flow tells the person. The flow's playbook records it
// in its stats; the server reads it from there, masks it like the run's output, keeps the
// approval's with its gate, and gives a text form where no HTML is shown.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { approvalsOf, gatesOf, openGate } from '../../src/server/approvals/gates';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { gateSummary } from '../../src/server/runs/executor';
import { hide } from '../../src/server/runs/hide';
import {
  maskSummaries,
  recordedSummaries,
  SUMMARY_MAX,
  summaryPlain,
} from '../../src/server/runs/summaries';

describe('summaries a flow rendered (AFS-395)', () => {
  it('are read from the stats a segment carried: text only, blank ones left out, long ones cut', () => {
    const carried = {
      afd_hostsets: { flow_gate_waiting: ['fw-01'] },
      afd_summaries: {
        gate: '2 hosts will change: fw-01, sw-edge-01',
        blank: '   ',
        number: 42,
        long: 'x'.repeat(SUMMARY_MAX + 9),
      },
    };
    const said = recordedSummaries(carried);
    expect(said.gate).toBe('2 hosts will change: fw-01, sw-edge-01');
    expect(said).not.toHaveProperty('blank');
    expect(said.number).toBe('42');
    expect(said.long).toHaveLength(SUMMARY_MAX + 1);
    // A flow made by a designer that renders none: nothing, and nothing breaks.
    expect(recordedSummaries({ afd_hostsets: {} })).toEqual({});
    expect(recordedSummaries({ afd_summaries: ['no'] })).toEqual({});
    expect(recordedSummaries(null)).toEqual({});
  });

  it("are masked like the run's output before a view is kept, and only they change", () => {
    const secret = 'not-a-real-token-1234';
    const view = {
      id: 'r1',
      summary: {
        hosts: ['fw-01'],
        summaries: { done: `Signed in with ${secret} on fw-01`, gate: 'nothing to hide' },
      },
    };
    const masked = maskSummaries(view, (t) => hide(t, [secret]));
    expect(JSON.stringify(masked)).not.toContain(secret);
    expect(masked.summary.summaries.gate).toBe('nothing to hide');
    expect(masked.summary.hosts).toEqual(['fw-01']);
    // A view without any is the same object: nothing is copied for nothing.
    const plain = { id: 'r2', summary: { hosts: [] } };
    expect(maskSummaries(plain, (t) => t)).toBe(plain);
    expect(maskSummaries(undefined, (t) => t)).toBeUndefined();
  });

  it('have a text form for mails and agents: tags out, Markdown as written, cut', () => {
    expect(
      summaryPlain(
        '<p><b>2 hosts</b> will change:</p><ul><li>fw-01</li><li>sw-edge-01</li></ul>\n\n\n\n**Window:** 02:00 &amp; on<script>alert(1)</script>',
      ),
    ).toBe('2 hosts will change:\nfw-01\nsw-edge-01\n\n**Window:** 02:00 & onalert(1)');
    expect(summaryPlain('x'.repeat(50), 10)).toBe(`${'x'.repeat(10)}…`);
  });
});

describe("an approval's summary on its gate (AFS-395)", () => {
  let database: Database;
  beforeAll(async () => {
    database = openDatabase({ kind: 'sqlite', file: ':memory:' });
    await migrate(database.db as never);
    await createUser(database.db, {
      login: 'dana',
      name: 'Dana Whitfield',
      password: 'correct horse battery staple',
      admin: true,
    });
  });
  afterAll(() => database.close());

  it('is kept with the gate and given with it; a gate without one says nothing of it', async () => {
    const said = '**2 hosts** will change: fw-01, sw-edge-01';
    const g = await openGate(database.db, {
      run: 'r1',
      node: { id: 'N1', key: 'gate', title: 'Approve the change' },
      segment: 'start',
      carried: { afd_hostsets: { flow_gate_waiting: ['fw-01', 'sw-edge-01'] } },
      summary: `  ${said}  `,
    });
    expect(g.summary).toBe(said);
    const [kept] = await gatesOf(database.db, 'r1');
    expect(kept?.summary).toBe(said);
    expect(approvalsOf(await gatesOf(database.db, 'r1')).N1).toMatchObject({
      status: 'waiting',
      summary: said,
    });
    const none = await openGate(database.db, {
      run: 'r2',
      node: { id: 'N1', key: 'gate', title: 'Approve the change' },
      segment: 'start',
      carried: {},
    });
    expect(none).not.toHaveProperty('summary');
  });
});

describe("an approval's message as the run rendered it (AFS-421)", () => {
  const secret = 'not-a-real-token-1234';
  const approval = { approvers: ['change-board'], message: 'Check {{ afd_hosts | length }} hosts' };

  it('takes the place of the message as written, masked; other approval fields stay', () => {
    const carried = {
      afd_summaries: { gate: '2 hosts will change' },
      afd_messages: { gate: `Check **2** hosts, token ${secret}`, other: 'not this gate' },
    };
    const got = gateSummary(carried, 'gate', [secret], approval);
    expect(got.summary).toBe('2 hosts will change');
    expect(got.approval).toEqual({
      approvers: ['change-board'],
      message: `Check **2** hosts, token ${hide(secret, [secret])}`,
    });
    expect(JSON.stringify(got)).not.toContain(secret);
  });

  it('a designer that renders none leaves the message as written', () => {
    expect(gateSummary({}, 'gate', [secret], approval)).toEqual({ approval });
    expect(gateSummary({}, 'gate', [], undefined)).toEqual({});
  });

  it("is masked in a run's view as the summaries are", () => {
    const view = { id: 'r1', summary: { hosts: [], messages: { gate: `token ${secret}` } } };
    const masked = maskSummaries(view, (t) => hide(t, [secret]));
    expect(JSON.stringify(masked)).not.toContain(secret);
    expect(recordedSummaries({ afd_messages: { gate: ' Check ' } }, 'afd_messages')).toEqual({
      gate: 'Check',
    });
  });
});
