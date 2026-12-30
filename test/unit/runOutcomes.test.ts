// AFS-213 (ADR-0040 §5): one plain line per host of a run that ended, from the designer's
// hostOutcomes: changed, not changed, failed at a step, unreachable, not reached; the first error
// masked; an action's run says no Ansible exit code. AFS-407: the hosts counted once each by where
// they ended (an end by its result label), a host a rollback ran for as rolled back whatever end it
// reached and never "put back as it was"; the counts kept with the run; a run again of the hosts
// that did not go well takes a rolled-back host also when the rollback led to a good end.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import { hostOutcomes } from '@ansible-flow/core/run/outcome';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { withoutCodes } from '../../src/server/actions/progress';
import { buildApp } from '../../src/server/app';
import { createToken } from '../../src/server/auth/tokens';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { LaunchConfigs } from '../../src/server/launch/configs';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { createProject, createWorkspace, type Project } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { hostSets, outcomeLine } from '../../src/server/runs/hostSets';
import {
  countEnded,
  failStranded,
  outcomeWords,
  recountLost,
} from '../../src/server/runs/outcomes';
import { RunQueue } from '../../src/server/runs/queue';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { emptyPeople, emptyWorkspaces } from './helpers/clean';
import { type TestRepo, testRepo } from './helpers/repo';

const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const PING = '01M6GPM979RJPCDJ0XFF22GBSV';
const FACTS = '01M6GPM99KC9TX091MCH61REQV';
const HELLO = '01M6GPM9B1D563X8PKD5041JHV';
const DONE = '01M6GPM95RHBYFR7H44Z8GD2HC';
const STOPPED = '01M6GPM9CA039FX7GVNYTH6JEP';
const ROLLBACK = '01M6GPM9RBACK0000000000000';
// Hello, with a Rollback step (purpose rollback) after a failed Read a few facts, which goes on to
// the Failed end, as the standard Rollback pattern does.
const FLOW = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8')
  // A step that can change a device: a debug message can not, however the run was cut off.
  .replace(
    'ref: ansible.builtin.debug\n    params:\n      msg: Hello',
    'ref: ansible.builtin.copy\n    params:\n      dest: /etc/motd\n      content: Hello',
  )
  .replace(
    '      targets: true',
    '      targets: true\n    api_password:\n      type: string\n      secret: true',
  )
  .replace(
    '- id: 01M6GPM9CA039FX7GVNYTH6JEP\n  key: stopped',
    `- id: ${ROLLBACK}\n  key: rollback\n  type: task\n  title: Put the config back\n  status: implemented\n  purpose: rollback\n  impl:\n    kind: module\n    ref: ansible.builtin.debug\n- id: 01M6GPM9CA039FX7GVNYTH6JEP\n  key: stopped`,
  )
  .replace(
    `- id: 01M6GPM9CXF8DC6THEBZE6R4XM
  from:
    node: ${FACTS}
    port: failed_hosts
  to:
    node: ${STOPPED}`,
    `- id: 01M6GPM9CXF8DC6THEBZE6R4XM
  from:
    node: ${FACTS}
    port: failed_hosts
  to:
    node: ${ROLLBACK}
    port: in
- id: 01M6GPM9RBACKEDGE000000000
  from:
    node: ${ROLLBACK}
    port: ok_hosts
  to:
    node: ${STOPPED}`,
  );
// AFS-407: the Done end says what a host there went through (its result label).
const LABELLED = FLOW.replace(
  '  title: Done\n  outcome: success',
  '  title: Done\n  outcome: success\n  result: upgraded',
);
// The same flow whose rollback goes on to Done: the flow handled the failure, the run went well.
const BACK_TO_DONE = LABELLED.replace(
  `    node: ${ROLLBACK}\n    port: ok_hosts\n  to:\n    node: ${STOPPED}`,
  `    node: ${ROLLBACK}\n    port: ok_hosts\n  to:\n    node: ${DONE}`,
);
const FILE = 'flows/hello.flow.yaml';
const BACK_FILE = 'flows/back.flow.yaml';
const GATED = 'flows/approval.flow.yaml';
/** Its first step may change a device. */
const GATED_REAL = 'flows/approval-real.flow.yaml';
/** AFS-507: its last step a script, or a playbook the flow only wraps. */
const step = (kind: string, more = '') =>
  LABELLED.replace(
    /kind: module\n {4}ref: ansible\.builtin\.copy\n {4}params:\n {6}dest: .*\n {6}content: .*/,
    `kind: ${kind}\n    ref: tools/site${more}`,
  );
const OPAQUE = {
  script: step('script'),
  told: step('script', '\n    keywords:\n      changed_when: "false"'),
  playbook: step('playbook'),
};
const root = mkdtempSync(join(tmpdir(), 'afs-outcomes-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/**
 * sw-edge-01 changed, sw-edge-02 did not, sw-edge-04 failed at Read a few facts and the rollback
 * put it back (then the Failed end), fw-01 unreachable at the ping, sw-edge-05 failed at the ping.
 */
const VIEW = {
  id: 'r',
  mode: 'real',
  state: 'done',
  rc: 2,
  startedAt: '2026-11-29T10:00:00Z',
  summary: {
    hosts: ['sw-edge-01', 'sw-edge-02', 'sw-edge-04', 'sw-edge-05', 'fw-01'],
    nodes: {
      [PING]: {
        ok_hosts: ['sw-edge-01', 'sw-edge-02', 'sw-edge-04'],
        failed_hosts: ['sw-edge-05'],
      },
      [FACTS]: { ok_hosts: ['sw-edge-01', 'sw-edge-02'], failed_hosts: ['sw-edge-04'] },
      [ROLLBACK]: { ok_hosts: ['sw-edge-04'] },
      [HELLO]: { ok_hosts: ['sw-edge-01', 'sw-edge-02'] },
      [DONE]: { in: ['sw-edge-01', 'sw-edge-02'] },
      [STOPPED]: { in: ['sw-edge-04', 'sw-edge-05'] },
    },
    outcome: { 'sw-edge-04': 'Ended at Stopped', 'sw-edge-05': 'Ended at Stopped' },
    failures: [],
    unreachable: ['fw-01'],
    stoppedEarly: false,
    changed: { [HELLO]: ['sw-edge-01'] },
    timings: {
      [PING]: { start: 1, end: 2 },
      [FACTS]: { start: 3, end: 4 },
      [ROLLBACK]: { start: 5, end: 6 },
    },
    problems: {
      [PING]: {
        'sw-edge-05': {
          task: '[ping] Ping',
          status: 'failed',
          msg: 'Timeout waiting for the prompt',
        },
        'fw-01': {
          task: '[ping] Ping',
          status: 'unreachable',
          msg: 'Connection refused on 192.0.2.30:22',
        },
      },
      [FACTS]: {
        'sw-edge-04': {
          task: '[facts] Setup',
          status: 'failed',
          msg: 'VLAN 120 is used by port-channel 4, said with S3CR3T-VALUE',
        },
      },
    },
  },
};

describe('one line per host (AFS-213)', () => {
  let database: Database;
  let app: FastifyInstance;
  let url: string;
  let source: TestRepo;
  let project: Project;
  let sync: ProjectSync;
  let queue: RunQueue;
  let configId: string;
  let token: string;
  let userId: string;
  const db = () => database.db;
  const get = (path: string) =>
    fetch(`${url}${path}`, { headers: { authorization: `Bearer ${token}` } });

  const ended = async (
    view: unknown,
    outcome: 'failed' | 'succeeded' | 'cancelled' = 'failed',
    flow = { file: FILE, key: 'hello', name: 'Hello, Ansible', version: 1 },
    error = 'x',
    plan?: { controllerSteps: true },
  ) => {
    const run = await queue.enqueue(
      {
        operation: configId,
        project: project.id,
        commit: project.commit as string,
        ref: 'main',
        flow,
        mode: 'real',
        inputs: { devices: ['sw-edge-01'], api_password: 'S3CR3T-VALUE' },
        targets: ['edge'],
        credentials: [],
      },
      { devices: ['sw-edge-01'], api_password: '***' },
      { id: userId, login: 'dana' },
      'Hello',
    );
    if (plan)
      await db()
        .updateTable('run')
        .set({ plan_json: JSON.stringify(plan) })
        .where('id', '=', run.id)
        .execute();
    let job = await queue.claim('w');
    while (job && job.run.id !== run.id) {
      await queue.finish(job.run.id, job.token, 'failed');
      job = await queue.claim('w');
    }
    await queue.finish(run.id, job?.token as string, outcome, error, new Date(), view);
    return run;
  };

  beforeAll(async () => {
    database = openDatabase({ kind: 'sqlite', file: ':memory:' });
    await migrate(database.db as never);
    await emptyWorkspaces(db());
    await emptyPeople(db());
    const log = createLogger({ level: 'silent', format: 'json', write: () => undefined });
    const git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
    sync = new ProjectSync(db(), git, log);
    queue = new RunQueue(db(), database.kind, key, { maxRuns: 50, perProject: 50 });
    source = testRepo({
      [FILE]: LABELLED,
      [BACK_FILE]: BACK_TO_DONE,
      'flows/script.flow.yaml': OPAQUE.script,
      'flows/told.flow.yaml': OPAQUE.told,
      'flows/playbook.flow.yaml': OPAQUE.playbook,
      [GATED]: readFileSync(join(__dirname, '../fixtures/approval.flow.yaml'), 'utf8'),
      [GATED_REAL]: readFileSync(join(__dirname, '../fixtures/approval.flow.yaml'), 'utf8').replace(
        'title: Check the change window\n    status: draft',
        'title: Check the change window\n    status: implemented\n    impl:\n      kind: module\n      ref: ansible.builtin.lineinfile',
      ),
      'inventory/hosts.yaml': 'all:\n  hosts:\n    fw-01: {}\n',
    });
    const workspace = (await createWorkspace(db(), { key: 'net', name: 'Network' })).id;
    project = (await sync.sync(
      (
        await createProject(
          db(),
          workspace,
          { key: 'edge', name: 'Edge', gitUrl: source.dir, pollSeconds: 0 },
          true,
        )
      ).id,
    )) as Project;
    configId = (
      await new LaunchConfigs(db(), git).create(project.id, {
        name: 'Hello',
        flowFile: FILE,
        mode: 'real',
        inputs: { devices: ['sw-edge-01'] },
      })
    ).id;
    userId = (
      await createUser(db(), { login: 'dana', name: 'Dana', password: 'x'.repeat(12), admin: true })
    ).id;
    token = (await createToken(db(), userId, { name: 't' })).token;
    app = buildApp({
      log,
      database,
      instance: 'test',
      masterKey: key,
      runs: queue,
      projects: { git, sync, allowLocal: true },
    });
    url = await app.listen({ host: '127.0.0.1', port: 0 });
  });
  afterAll(async () => {
    await app?.close();
    await sync?.stop();
    await database?.close();
    source?.remove();
  });

  it('says each host in plain words and counts each once by where it ended (AFS-407)', async () => {
    const run = await ended(VIEW);
    const r = await get(`/api/v2/runs/${run.id}/hosts`);
    expect(r.status).toBe(200);
    const body = (await r.json()) as {
      hosts: {
        name: string;
        outcome: string;
        ok: boolean;
        error?: string;
        end?: { key: string; label: string; failed: boolean };
        rolledBack?: true;
        recovery?: string;
      }[];
      counts: { key: string; label: string; count: number; failed?: true }[];
      total: number;
    };
    expect(body.total).toBe(5);
    // AFS-485: the hosts of one count, for a run of more than a page: as many as it says.
    for (const c of body.counts) {
      const of = (await (
        await get(`/api/v2/runs/${run.id}/hosts?count=${encodeURIComponent(c.key)}`)
      ).json()) as { hosts: unknown[]; total: number; counts: unknown[] };
      expect([c.key, of.hosts.length, of.total]).toEqual([c.key, c.count, c.count]);
      expect(of.counts).toEqual(body.counts);
    }
    // Five hosts, five counted: the rolled-back host once, not also at the Failed end it reached.
    expect(body.counts).toEqual([
      { key: 'end:done', label: 'upgraded', count: 2 },
      { key: 'end:stopped', label: 'Stopped', count: 1, failed: true },
      { key: 'rolled back', label: 'rolled back', count: 1 },
      { key: 'unreachable', label: 'unreachable', count: 1 },
    ]);
    const by = new Map(body.hosts.map((h) => [h.name, h]));
    expect(by.get('sw-edge-01')?.outcome).toBe('changed');
    expect(by.get('sw-edge-02')?.outcome).toBe('not changed');
    // AFS-439: the API keeps its values; the words say what the steps reported, not a fact about
    // the device (Ansible's PLAY RECAP counts the flow's own tasks too).
    expect(outcomeWords(by.get('sw-edge-01') as never)).toBe('sw-edge-01: change reported');
    expect(outcomeWords(by.get('sw-edge-02') as never)).toBe('sw-edge-02: no change reported');
    expect(by.get('fw-01')?.outcome).toBe('unreachable');
    expect(by.get('fw-01')?.error).toBe('Connection refused on 192.0.2.30:22');
    expect(by.get('sw-edge-01')?.end).toMatchObject({ key: 'done', label: 'upgraded' });
    const back = by.get('sw-edge-04');
    // Nothing checked the device after the rollback: not verified, and the failure stays.
    expect(back).toMatchObject({
      outcome: 'failed',
      ok: false,
      rolledBack: true,
      recovery: 'not verified',
      end: { key: 'stopped', failed: true },
    });
    expect(back?.error).not.toContain('S3CR3T-VALUE');
    expect(outcomeWords(back as never)).toBe(
      'sw-edge-04: failed at Read a few facts, rollback ran · recovery not verified',
    );
    expect(JSON.stringify(body)).not.toMatch(/put ?back/i);
    expect(by.get('sw-edge-05')).toMatchObject({ outcome: 'failed', end: { key: 'stopped' } });
    expect(by.get('sw-edge-05')?.rolledBack).toBeUndefined();

    // The run page's header says the same counts, adding up to the total.
    const offer = (await (await get(`/api/v2/runs/${run.id}/relaunch`)).json()) as {
      line: string;
    };
    expect(offer.line).toBe('5 hosts: 2 upgraded · 1 Stopped · 1 rolled back · 1 unreachable');
    // They are kept with the run, for the lists and notifications.
    const kept = (await (await get(`/api/v2/runs/${run.id}`)).json()) as {
      counts?: { label: string; count: number }[];
    };
    expect(kept.counts?.map((c) => `${c.count} ${c.label}`)).toEqual([
      '2 upgraded',
      '1 Stopped',
      '1 rolled back',
      '1 unreachable',
    ]);
  });

  it('AFS-507: never says "not changed" of a script or an unread playbook', async () => {
    const said = async (kind: string, more: Record<string, unknown> = {}) => {
      const run = await ended(
        {
          ...VIEW,
          rc: 0,
          summary: {
            ...VIEW.summary,
            hosts: ['sw-edge-01'],
            nodes: { [HELLO]: { ok_hosts: ['sw-edge-01'] }, [DONE]: { in: ['sw-edge-01'] } },
            outcome: {},
            unreachable: [],
            problems: {},
            changed: {},
            ...more,
          },
        },
        'succeeded',
        { file: `flows/${kind}.flow.yaml`, key: 'hello', name: 'Hello, Ansible', version: 1 },
      );
      const r = await get(`/api/v2/runs/${run.id}/hosts`);
      return ((await r.json()) as { hosts: { outcome: string; effect: string }[] }).hosts[0];
    };
    // The generated task of a script always reports no change: nobody knows what it did.
    expect(await said('script')).toMatchObject({ outcome: 'went well', effect: 'unknown' });
    // A script its `when` left out did nothing.
    expect(await said('script', { skipped: { [HELLO]: ['sw-edge-01'] } })).toMatchObject({
      outcome: 'not changed',
    });
    // Its author said when it changes something: that is a report.
    expect(await said('told')).toMatchObject({ outcome: 'not changed' });
    // A run recorded before the playbook's changes were read, then one where they were.
    expect(await said('playbook')).toMatchObject({ outcome: 'went well', effect: 'unknown' });
    expect(await said('playbook', { changed: { [HELLO]: [] } })).toMatchObject({
      outcome: 'not changed',
    });
    expect(await said('playbook', { changed: { [HELLO]: ['sw-edge-01'] } })).toMatchObject({
      outcome: 'changed',
    });
  });

  it('AFS-509: a device a check learned nothing about is never counted at the good end', async () => {
    const hosts = ['sw-edge-01', 'sw-edge-02'];
    const run = await ended(
      {
        ...VIEW,
        rc: 0,
        notChecked: ['sw-edge-02'],
        summary: {
          ...VIEW.summary,
          hosts,
          nodes: { [HELLO]: { ok_hosts: hosts }, [DONE]: { in: hosts } },
          outcome: {},
          unreachable: [],
          problems: {},
          changed: { [HELLO]: [] },
        },
      },
      'succeeded',
      { file: 'flows/playbook.flow.yaml', key: 'hello', name: 'Hello, Ansible', version: 1 },
    );
    const body = (await (await get(`/api/v2/runs/${run.id}/hosts`)).json()) as {
      hosts: { name: string }[];
      counts: unknown[];
    };
    expect(body.counts).toEqual([
      { key: 'end:done', label: 'upgraded', count: 1 },
      { key: 'not checked', label: 'not checked', count: 1 },
    ]);
    const line = body.hosts.find((h) => h.name === 'sw-edge-02');
    expect(line).toMatchObject({ outcome: 'went well', notChecked: true, effect: 'unknown' });
    expect(outcomeWords(line as never)).toBe(
      'sw-edge-02: not checked: a check run skips its tasks',
    );
  });

  it('a device a check looked at only in part is not said to be unchanged (AFD-559)', async () => {
    const hosts = ['sw-edge-01', 'sw-edge-02'];
    const run = await ended(
      {
        ...VIEW,
        rc: 0,
        mode: 'check',
        partlyChecked: ['sw-edge-02'],
        summary: {
          ...VIEW.summary,
          hosts,
          nodes: { [HELLO]: { ok_hosts: hosts }, [DONE]: { in: hosts } },
          outcome: {},
          unreachable: [],
          problems: {},
          changed: {},
        },
      },
      'succeeded',
    );
    const body = (await (await get(`/api/v2/runs/${run.id}/hosts`)).json()) as {
      hosts: { name: string }[];
    };
    const line = (name: string) => body.hosts.find((h) => h.name === name);
    expect(line('sw-edge-01')).toMatchObject({ outcome: 'not changed' });
    expect(line('sw-edge-02')).toMatchObject({ outcome: 'went well', effect: 'unknown' });
    expect(line('sw-edge-02')).not.toHaveProperty('notChecked');
  });

  it('says why a step on the controller failed, by the devices it failed for (AFS-571)', async () => {
    const devices = ['sw-edge-01', 'sw-edge-02'];
    const msg = 'ticket system says: change window is closed (S3CR3T-VALUE)';
    const summary = {
      ...VIEW.summary,
      hosts: [...devices, 'localhost'],
      nodes: { [PING]: { failed_hosts: devices }, [STOPPED]: { in: devices } },
      outcome: Object.fromEntries(devices.map((d) => [d, 'Ended at Stopped'])),
      unreachable: [],
      changed: {},
      timings: { [PING]: { start: 1, end: 2 } },
      targetFailed: { [PING]: ['localhost'] },
      problems: { [PING]: { localhost: { task: '[ping] Ping', status: 'failed', msg } } },
    };
    const run = await ended({ ...VIEW, summary }, 'failed', undefined, undefined, {
      controllerSteps: true,
    });
    const body = (await (await get(`/api/v2/runs/${run.id}/hosts`)).json()) as {
      hosts: { name: string; error?: string }[];
      counts: { count: number }[];
      total: number;
    };
    // The designer's own words, which its 2.0.0-rc.10 did not have yet.
    const said = hostOutcomes(parse(LABELLED) as FlowDocument, summary as never, {
      secrets: ['S3CR3T-VALUE'],
    });
    expect(body.hosts.map((h) => [h.name, h.error])).toEqual(
      said.filter((o) => o.name !== 'localhost').map((o) => [o.name, o.error]),
    );
    expect(JSON.stringify(body)).not.toMatch(/"It failed on *"|S3CR3T-VALUE/);
    // The controller is still no device of the run.
    expect(body.total).toBe(2);
    expect(body.counts.reduce((sum, c) => sum + c.count, 0)).toBe(2);
  });

  it.each([1, 19, 20, 21])(
    'counts every device of a limit of %i, never localhost, alike in API, CSV and counts (AFS-432)',
    async (n) => {
      const devices = Array.from(
        { length: n },
        (_, i) => `sw-edge-${String(i + 1).padStart(2, '0')}`,
      );
      // The last device was never reached; the others went to Done.
      const reached = devices.slice(0, -1);
      const run = await queue.enqueue(
        {
          operation: configId,
          project: project.id,
          commit: project.commit as string,
          ref: 'main',
          flow: { file: FILE, key: 'hello', name: 'Hello, Ansible', version: 1 },
          mode: 'real',
          inputs: { devices },
          targets: devices,
          credentials: [],
          limitHosts: [...devices, 'localhost'],
        },
        { devices },
        { id: userId, login: 'dana' },
        'Hello',
      );
      let job = await queue.claim('w');
      while (job && job.run.id !== run.id) {
        await queue.finish(job.run.id, job.token, 'failed');
        job = await queue.claim('w');
      }
      await queue.finish(run.id, job?.token as string, 'failed', 'x', new Date(), {
        id: run.id,
        mode: 'real',
        state: 'done',
        rc: 2,
        summary: {
          hosts: reached,
          nodes: {
            [PING]: { ok_hosts: reached },
            [FACTS]: { ok_hosts: reached },
            [HELLO]: { ok_hosts: reached },
            [DONE]: { in: reached },
          },
          outcome: {},
          failures: [],
          unreachable: [],
          stoppedEarly: false,
          changed: {},
          timings: {},
          problems: {},
        },
      });
      const body = (await (await get(`/api/v2/runs/${run.id}/hosts`)).json()) as {
        hosts: { name: string; outcome: string }[];
        counts: { count: number }[];
        total: number;
      };
      expect(body.total).toBe(n);
      expect(body.hosts.map((h) => h.name).sort()).toEqual(devices);
      expect(body.hosts.find((h) => h.name === devices.at(-1))?.outcome).toBe('not reached');
      expect(body.counts.reduce((sum, c) => sum + c.count, 0)).toBe(n);
      const rows = (await (await get(`/api/v2/runs/${run.id}/hosts.csv`)).text())
        .trim()
        .split('\n')
        .slice(1);
      expect(rows).toHaveLength(n);
      expect(rows.some((r) => r.startsWith('localhost'))).toBe(false);
      const page = (await (await get(`/api/v2/runs/${run.id}`)).json()) as {
        hostLimit: { count: number };
        counts: { count: number }[];
      };
      expect(page.hostLimit.count).toBe(n);
      expect(page.counts.reduce((sum, c) => sum + c.count, 0)).toBe(n);
    },
  );

  it('lists the ends reached and exports one row per device, outputs masked (AFS-411)', async () => {
    const base = VIEW as { summary: Record<string, unknown> };
    const run = await ended({
      ...base,
      summary: {
        ...base.summary,
        outputs: {
          'sw-edge-01': { version: '17.9.4', note: 'token S3CR3T-VALUE' },
          'sw-edge-02': { version: '=1+1' },
        },
      },
    });
    const body = (await (await get(`/api/v2/runs/${run.id}/hosts`)).json()) as {
      ends: { key: string; title: string; label: string; count: number; failed?: boolean }[];
      outputs: Record<string, Record<string, unknown>>;
    };
    // One block per end its devices reached, with how many: the rolled-back host is counted as
    // rolled back, not at its end.
    expect(body.ends.map((e) => [e.key, e.count, !!e.failed])).toEqual([
      ['done', 2, false],
      ['stopped', 1, true],
    ]);
    expect(JSON.stringify(body.outputs)).not.toContain('S3CR3T-VALUE');

    const csv = await get(`/api/v2/runs/${run.id}/hosts.csv`);
    expect(csv.status).toBe(200);
    expect(csv.headers.get('content-type')).toMatch(/^text\/csv/);
    const text = await csv.text();
    expect(text).not.toContain('S3CR3T-VALUE');
    const rows = text.trimEnd().split('\r\n');
    expect(rows[0]).toBe('device,outcome,effect,end,recovery,step,first error,note,version');
    // A row per device, as many as the page counts.
    expect(rows).toHaveLength(1 + 5);
    const back = rows.find((r) => r.startsWith('sw-edge-04,'));
    expect(back).toMatch(
      /^sw-edge-04,failed at Read a few facts,unknown,Stopped,rollback ran · recovery not verified,Read a few facts,/,
    );
    // A value a spreadsheet would run is written as text.
    expect(rows.find((r) => r.startsWith('sw-edge-02,'))).toMatch(/,'=1\+1$/);
  });

  it('AFS-438: one masked reason line a host; a bare non-zero return code says to see the output, never stderr', async () => {
    const base = VIEW as { summary: { problems: Record<string, Record<string, object>> } };
    const run = await ended({
      ...base,
      summary: {
        ...base.summary,
        problems: {
          ...base.summary.problems,
          [PING]: {
            ...base.summary.problems[PING],
            'sw-edge-05': {
              task: '[cli] Show version',
              status: 'failed',
              msg: 'non-zero return code',
              stderr: 'sw-edge-05 does not answer; key S3CR3T-VALUE',
            },
          },
        },
      },
    });
    const body = (await (await get(`/api/v2/runs/${run.id}/hosts`)).json()) as {
      hosts: { name: string; reason?: { kind: string; text: string } }[];
    };
    const by = new Map(body.hosts.map((h) => [h.name, h.reason]));
    expect(by.get('sw-edge-05')).toEqual({
      kind: 'generic',
      text: 'The step failed; see its output',
    });
    expect(by.get('fw-01')).toEqual({
      kind: 'reported',
      text: 'Connection refused on 192.0.2.30:22',
    });
    expect(by.get('sw-edge-04')?.text).toMatch(/^VLAN 120 is used by port-channel 4/);
    expect(by.get('sw-edge-01')).toBeUndefined();
    const csv = await (await get(`/api/v2/runs/${run.id}/hosts.csv`)).text();
    for (const text of [JSON.stringify(body), csv]) {
      expect(text).not.toContain('S3CR3T-VALUE');
      expect(text).not.toContain('does not answer');
    }
    expect(csv.split('\r\n').find((r) => r.startsWith('sw-edge-05,'))).toContain(
      'The step failed; see its output',
    );
  });

  it('counts a run when it ends, and keeps no count for a run it cannot count (AFS-407)', async () => {
    const run = await ended(VIEW);
    expect((await queue.get(run.id))?.counts).toBeUndefined();
    await countEnded(
      { git: new Git({ reposDir: join(root, 'repos'), allowLocal: true }), queue },
      run.id,
    );
    expect((await queue.get(run.id))?.counts?.map((c) => c.count)).toEqual([2, 1, 1, 1]);
    // No view: nothing to count, and the run says no counts rather than made-up ones.
    const blind = await ended(undefined);
    await countEnded(
      { git: new Git({ reposDir: join(root, 'repos'), allowLocal: true }), queue },
      blind.id,
    );
    expect((await queue.get(blind.id))?.counts).toBeUndefined();
  });

  it('takes a host a rollback ran for into a run again of those that did not go well, also when the rollback led to a good end (AFS-407)', async () => {
    const view = {
      ...VIEW,
      state: 'done',
      rc: 0,
      summary: {
        ...VIEW.summary,
        hosts: ['sw-edge-01', 'sw-edge-04'],
        nodes: {
          [PING]: { ok_hosts: ['sw-edge-01', 'sw-edge-04'] },
          [FACTS]: { ok_hosts: ['sw-edge-01'], failed_hosts: ['sw-edge-04'] },
          [ROLLBACK]: { ok_hosts: ['sw-edge-04'] },
          [HELLO]: { ok_hosts: ['sw-edge-01'] },
          [DONE]: { in: ['sw-edge-01', 'sw-edge-04'] },
        },
        outcome: {},
        unreachable: [],
        changed: { [HELLO]: ['sw-edge-01'] },
        problems: { [FACTS]: VIEW.summary.problems[FACTS] },
      },
    };
    const run = await ended(view, 'succeeded', {
      file: BACK_FILE,
      key: 'hello',
      name: 'Hello, Ansible',
      version: 1,
    });
    const offer = (await (await get(`/api/v2/runs/${run.id}/relaunch`)).json()) as {
      line: string;
      sets: { notOk: string[]; handled: { host: string }[] };
    };
    // It reached Done, but the change did not land: rolled back, not upgraded, and retried.
    expect(offer.line).toBe('2 hosts: 1 upgraded · 1 rolled back');
    expect(offer.sets.notOk).toEqual(['sw-edge-04']);
    expect(offer.sets.handled).toEqual([]);
  });

  it('says a host its approval did not let on was not approved, as the header does (AFS-305)', async () => {
    const gate = '01JCRBN0000000000000000003';
    const run = await ended(
      {
        ...VIEW,
        summary: {
          hosts: ['sw-edge-01'],
          nodes: {
            '01JCRBN0000000000000000002': { ok_hosts: ['sw-edge-01'] },
            [gate]: { rejected: ['sw-edge-01'] },
            '01JCRBN0000000000000000006': { ok_hosts: ['sw-edge-01'] },
          },
          outcome: { 'sw-edge-01': 'Ended at Failed' },
          failures: [],
          unreachable: [],
          stoppedEarly: false,
        },
      },
      'failed',
      { file: GATED, key: 'approval-segments', name: 'Gated', version: 1 },
    );
    const body = (await (await get(`/api/v2/runs/${run.id}/hosts`)).json()) as {
      hosts: { name: string; outcome: string; notApproved?: string; step?: { key: string } }[];
    };
    const line = body.hosts.find((h) => h.name === 'sw-edge-01');
    expect(line).toMatchObject({
      outcome: 'failed',
      notApproved: 'rejected',
      step: { key: 'gate' },
    });
    expect(outcomeWords(line as never)).toMatch(/^sw-edge-01: not approved at /);
  });

  it('says where a host stopped that waited at an approval when the run was stopped (AFS-312)', async () => {
    const run = await ended(
      {
        ...VIEW,
        summary: {
          hosts: ['sw-edge-01'],
          nodes: { '01JCRBN0000000000000000002': { ok_hosts: ['sw-edge-01'] } },
          outcome: {},
          failures: [],
          unreachable: [],
          stoppedEarly: false,
        },
      },
      'cancelled',
      { file: GATED, key: 'approval-segments', name: 'Gated', version: 1 },
    );
    const body = (await (await get(`/api/v2/runs/${run.id}/hosts`)).json()) as {
      hosts: { name: string; outcome: string; step?: { key: string; title: string } }[];
    };
    const line = body.hosts.find((h) => h.name === 'sw-edge-01');
    expect(line).toMatchObject({
      outcome: 'stopped',
      step: { key: 'gate', title: 'Approve the change' },
    });
    expect(outcomeWords(line as never)).toBe('sw-edge-01: stopped at Approve the change');
  });

  it('says a host stopped at the approval its segment never reached, not that it went well (AFS-444)', async () => {
    const view = (stoppedAt?: string) => ({
      ...VIEW,
      ...(stoppedAt ? { stoppedAt } : {}),
      summary: {
        hosts: ['sw-edge-01'],
        nodes: { '01JCRBN0000000000000000002': { ok_hosts: ['sw-edge-01'] } },
        outcome: {},
        failures: [],
        unreachable: [],
        stoppedEarly: false,
      },
    });
    const gated = { file: GATED, key: 'approval-segments', name: 'Gated', version: 1 };
    const hostOf = async (id: string) =>
      (
        (await (await get(`/api/v2/runs/${id}/hosts`)).json()) as {
          hosts: { name: string; outcome: string; ok: boolean; step?: { key: string } }[];
        }
      ).hosts.find((h) => h.name === 'sw-edge-01');
    const missed = await ended(view('01JCRBN0000000000000000003'), 'failed', gated);
    expect(await hostOf(missed.id)).toMatchObject({
      outcome: 'stopped',
      ok: false,
      step: { key: 'gate' },
    });
    // A failed run that names no such step reads as before.
    const plain = await ended(view(), 'failed', gated);
    expect((await hostOf(plain.id))?.ok).toBe(true);
  });

  it('reads a run of an earlier release that ended before its approval as stopped there (AFS-458)', async () => {
    const view = {
      ...VIEW,
      summary: {
        hosts: ['sw-edge-01'],
        nodes: { '01JCRBN0000000000000000002': { ok_hosts: ['sw-edge-01'] } },
        outcome: {},
        failures: [],
        unreachable: [],
        stoppedEarly: false,
      },
    };
    const gated = { file: GATED, key: 'approval-segments', name: 'Gated', version: 1 };
    // Such a run kept no stoppedAt: only its error says where it ended.
    const old = await ended(
      view,
      'failed',
      gated,
      'The segment start ended before its hosts reached the approval',
    );
    const hosts = (
      (await (await get(`/api/v2/runs/${old.id}/hosts`)).json()) as {
        hosts: { name: string; outcome: string; ok: boolean; step?: { key: string } }[];
      }
    ).hosts;
    expect(hosts.find((h) => h.name === 'sw-edge-01')).toMatchObject({
      outcome: 'stopped',
      ok: false,
      step: { key: 'gate' },
    });
    const v1 = (
      (await (await get(`/api/v1/runs/${old.id}/hosts`)).json()) as {
        hosts: { name: string; ok: boolean }[];
      }
    ).hosts;
    expect(v1.find((h) => h.name === 'sw-edge-01')?.ok).toBe(false);
    // Run again says the same: the host is offered as stopped, with its reason (rc.3 retest).
    const offer = (await (await get(`/api/v2/runs/${old.id}/relaunch`)).json()) as {
      sets: { stopped: { host: string }[]; notOk: string[] };
      reasons: { code: string; hosts: { host: string }[] }[];
    };
    expect(offer.sets.stopped.map((h) => h.host)).toEqual(['sw-edge-01']);
    expect(offer.sets.notOk).toContain('sw-edge-01');
    expect(offer.reasons.flatMap((r) => r.hosts.map((h) => h.host))).toContain('sw-edge-01');
  });

  // AFS-462, AFS-465: Ansible killed, or the run stopped, inside a step: the summary names no
  // failure, and the hosts did not go well.
  const midway = (extra: Record<string, unknown> = {}, summary: Record<string, unknown> = {}) => ({
    id: 'r',
    mode: 'real',
    state: 'done',
    rc: 137,
    startedAt: '2026-11-29T10:00:00Z',
    summary: {
      hosts: ['sw-edge-01', 'sw-edge-02'],
      nodes: {
        [PING]: { ok_hosts: ['sw-edge-01', 'sw-edge-02'] },
        [FACTS]: { ok_hosts: ['sw-edge-01', 'sw-edge-02'] },
        // sw-edge-02 had finished the step and is at Done.
        [HELLO]: { ok_hosts: ['sw-edge-02'] },
      },
      outcome: {},
      failures: [],
      unreachable: [],
      stoppedEarly: false,
      changed: {},
      timings: {
        [PING]: { start: 1, end: 2 },
        [FACTS]: { start: 3, end: 4 },
        [HELLO]: { start: 5, end: 6 },
      },
      ...summary,
    },
    ...extra,
  });
  type Line = {
    name: string;
    outcome: string;
    ok: boolean;
    effect?: string;
    recovery?: string;
    step?: { key: string };
  };
  const linesOf = async (id: string) =>
    ((await (await get(`/api/v2/runs/${id}/hosts`)).json()) as { hosts: Line[] }).hosts;

  it.each([
    ['killed', 'failed', midway()],
    ['killed, its events cut', 'failed', midway({ rc: 1, cutOff: true, stoppedAt: HELLO })],
    ['connection to the engine lost', 'failed', midway({ rc: 125 })],
    [
      'no exit code',
      'failed',
      midway({ state: 'error', rc: undefined, error: 'The run could not be started' }),
    ],
    [
      'server stopped',
      'failed',
      midway({
        state: 'error',
        rc: undefined,
        error: 'Stopped by the user',
        errorCode: 'cancelled',
      }),
    ],
    [
      'worker restarted, its last view going',
      'failed',
      midway({ state: 'running', rc: undefined }),
    ],
    [
      'stopped on request',
      'cancelled',
      midway({
        stoppedAt: HELLO,
        state: 'error',
        rc: undefined,
        error: 'Stopped by the user',
        errorCode: 'cancelled',
      }),
    ],
  ] as const)(
    'a host inside the step a run was cut off in did not go well, its effect unknown: %s (AFS-462, AFS-465)',
    async (_name, outcome, view) => {
      const run = await ended(view, outcome);
      const [inside, done] = await linesOf(run.id);
      expect(inside).toMatchObject({
        name: 'sw-edge-01',
        outcome: 'stopped',
        ok: false,
        effect: 'unknown',
        step: { key: 'say-hello' },
      });
      // The one that had reached its end went well, and still says so.
      expect(done).toMatchObject({ name: 'sw-edge-02', ok: true, effect: 'none expected' });
      expect((await queue.get(run.id))?.counts?.map((c) => [c.label, c.count])).toEqual([
        ['upgraded', 1],
        ['stopped', 1],
      ]);
      const offer = (await (await get(`/api/v2/runs/${run.id}/relaunch`)).json()) as {
        sets: { notOk: string[] };
      };
      expect(offer.sets.notOk).toEqual(['sw-edge-01']);
    },
  );

  it.each(['cancelled', 'failed'] as const)(
    'the devices of batches that never started read not reached, and Run again offers them: %s (AFS-516)',
    async (outcome) => {
      const run = await ended(midway({ neverReached: ['sw-edge-03'] }), outcome);
      const lines = await linesOf(run.id);
      expect(lines.map((l) => [l.name, l.outcome, l.ok])).toContainEqual([
        'sw-edge-03',
        'not reached',
        false,
      ]);
      expect((await queue.get(run.id))?.counts).toContainEqual(
        expect.objectContaining({ label: 'not reached', count: 1 }),
      );
      const offer = (await (await get(`/api/v2/runs/${run.id}/relaunch`)).json()) as {
        sets: { total: number; notOk: string[]; notReached: { host: string }[] };
        reasons: { code: string; hosts: { host: string }[]; preselected: boolean }[];
      };
      expect(offer.sets.total).toBe(3);
      expect(offer.sets.notOk).toEqual(['sw-edge-01', 'sw-edge-03']);
      expect(offer.sets.notReached).toEqual([{ host: 'sw-edge-03' }]);
      expect(offer.reasons.find((r) => r.code === 'not-reached')).toEqual({
        code: 'not-reached',
        hosts: [{ host: 'sw-edge-03' }],
        preselected: false,
      });
    },
  );

  it('a run that went well names no device its playbook did not serve (AFS-516)', async () => {
    const run = await ended(midway({ rc: 0, neverReached: ['sw-edge-03'] }), 'succeeded');
    expect((await linesOf(run.id)).map((l) => l.name)).toEqual(['sw-edge-01', 'sw-edge-02']);
  });

  it('a run that failed by itself, or was stopped between two steps, reads as before (AFS-465)', async () => {
    const plain = await ended(midway({ rc: 2 }));
    expect((await linesOf(plain.id))[0]).toMatchObject({ ok: true, effect: 'none expected' });
    const paused = await ended(
      midway(
        {
          state: 'error',
          rc: undefined,
          error: 'Stopped',
          errorCode: 'cancelled',
          step: { stopped: { node: HELLO, hosts: ['sw-edge-01'] } },
        },
        {},
      ),
      'cancelled',
    );
    expect((await linesOf(paused.id))[0]).toMatchObject({
      outcome: 'stopped',
      ok: false,
      effect: 'none expected',
    });
  });

  it('a run killed before its approval stopped in its step, not at the approval (AFS-462)', async () => {
    const run = await ended(
      {
        ...VIEW,
        rc: 137,
        // As a release before this one recorded it.
        stoppedAt: '01JCRBN0000000000000000003',
        summary: {
          hosts: ['sw-edge-01'],
          nodes: {},
          outcome: {},
          failures: [],
          unreachable: [],
          stoppedEarly: false,
          changed: {},
        },
      },
      'failed',
      { file: GATED_REAL, key: 'approval-segments', name: 'Gated', version: 1 },
      'The segment start ended before its hosts reached the approval',
    );
    expect((await linesOf(run.id))[0]).toMatchObject({
      outcome: 'stopped',
      ok: false,
      effect: 'unknown',
    });
  });

  it('says a host of a lost run stopped where it was, not that it went well (AFS-349)', async () => {
    const run = await ended(
      {
        ...VIEW,
        summary: {
          hosts: ['sw-edge-01'],
          nodes: { '01JCRBN0000000000000000002': { ok_hosts: ['sw-edge-01'] } },
          outcome: {},
          failures: [],
          unreachable: [],
          stoppedEarly: false,
        },
      },
      'failed',
      { file: GATED, key: 'approval-segments', name: 'Gated', version: 1 },
    );
    // Lost with its worker: the view is what the server heard last.
    await db().updateTable('run').set({ state: 'lost' }).where('id', '=', run.id).execute();
    const body = (await (await get(`/api/v2/runs/${run.id}/hosts`)).json()) as {
      hosts: { name: string; outcome: string; ok: boolean }[];
    };
    expect(body.hosts.find((h) => h.name === 'sw-edge-01')).toMatchObject({
      outcome: 'stopped',
      ok: false,
    });
  });

  /** Its events, where the steps' titles are, in a folder of its own. */
  const withEvents = async (id: string, events: object[]) => {
    const dir = mkdtempSync(join(root, 'run-'));
    writeFileSync(join(dir, 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n'));
    await db().updateTable('run').set({ run_dir: dir }).where('id', '=', id).execute();
  };
  const PLAYS = [
    { event: 'play', node: PING, name: '[ping] Check the host answers' },
    { event: 'play', node: FACTS, name: '[facts] Read a few facts' },
  ];
  /** sw-edge-05 failed at the ping and is at the Stopped end; sw-edge-01 is in the next step. */
  const oneFailed = (extra: object = {}) => ({
    ...VIEW,
    state: 'running',
    rc: undefined,
    ...extra,
    summary: {
      hosts: ['sw-edge-01', 'sw-edge-05'],
      nodes: { [PING]: { ok_hosts: ['sw-edge-01'], failed_hosts: ['sw-edge-05'] } },
      outcome: {},
      failures: [],
      unreachable: [],
      stoppedEarly: false,
      changed: {},
      running: FACTS,
      timings: { [PING]: { start: 1, end: 2 }, [FACTS]: { start: 3, end: 0 } },
      problems: { [PING]: { 'sw-edge-05': VIEW.summary.problems[PING]['sw-edge-05'] } },
    },
  });

  it('a host that failed before the others went on failed at its step, not in theirs and not at the end (AFS-517)', async () => {
    const run = await ended(oneFailed());
    await withEvents(run.id, PLAYS);
    await db().updateTable('run').set({ state: 'lost' }).where('id', '=', run.id).execute();
    const lost = (await (await get(`/api/v2/runs/${run.id}`)).json()) as {
      lostReport: { step?: string; hosts: object[] };
    };
    expect(lost.lostReport).toEqual({
      step: 'Read a few facts',
      hosts: [
        { host: 'sw-edge-01', place: 'in', step: 'Read a few facts', finished: false },
        { host: 'sw-edge-05', place: 'failed', step: 'Check the host answers', finished: true },
      ],
    });
    expect((await linesOf(run.id)).find((l) => l.name === 'sw-edge-05')).toMatchObject({
      outcome: 'failed',
      ok: false,
      step: { key: 'ping' },
      error: 'Timeout waiting for the prompt',
    });
    const offer = (await (await get(`/api/v2/runs/${run.id}/relaunch`)).json()) as {
      sets: { failed: { host: string }[]; handled: unknown[]; notOk: string[] };
    };
    expect(offer.sets.failed.map((h) => h.host)).toEqual(['sw-edge-05']);
    expect(offer.sets.handled).toEqual([]);
    expect([...offer.sets.notOk].sort()).toEqual(['sw-edge-01', 'sw-edge-05']);
  });

  it('counts a lost run again after an upgrade, as its hosts are listed (AFS-517)', async () => {
    const run = await ended(oneFailed());
    await withEvents(run.id, PLAYS);
    // As a release before kept it: one of its two hosts.
    await db()
      .updateTable('run')
      .set({
        state: 'lost',
        outcome_counts_json: JSON.stringify([{ key: 'stopped', label: 'stopped', count: 1 }]),
      })
      .where('id', '=', run.id)
      .execute();
    const git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
    await recountLost({ db: db(), git, queue });
    const counts = (await queue.get(run.id))?.counts ?? [];
    expect(counts.reduce((n, c) => n + c.count, 0)).toBe(2);
  });

  it('a paused run its server left names the batches that never started (AFS-505)', async () => {
    const run = await ended(midway({ errorCode: 'cancelled', state: 'error' }), 'cancelled');
    await withEvents(run.id, [
      ...PLAYS,
      { event: 'play_hosts', hosts: ['sw-edge-01', 'sw-edge-02', 'sw-edge-03', 'localhost'] },
    ]);
    expect((await linesOf(run.id)).map((l) => [l.name, l.outcome])).toContainEqual([
      'sw-edge-03',
      'not reached',
    ]);
  });

  it('says unreachable for a host Ansible could not reach at the step a debug run was stopped after (AFS-322)', async () => {
    const run = await ended(
      {
        ...VIEW,
        state: 'error',
        summary: {
          hosts: ['sw-edge-01', 'sw-edge-05', 'fw-01'],
          nodes: {
            [PING]: {
              ok_hosts: ['sw-edge-01'],
              failed_hosts: ['sw-edge-05'],
              unreachable: ['fw-01'],
            },
          },
          outcome: {},
          failures: [],
          unreachable: [],
          stoppedEarly: false,
          timings: { [PING]: { start: 1, end: 2 } },
          problems: { [PING]: VIEW.summary.problems[PING] },
        },
        stoppedAt: PING,
        step: {
          pauses: 1,
          every: false,
          points: [],
          debug: true,
          stopped: {
            node: PING,
            hosts: ['sw-edge-01', 'fw-01'],
            reason: 'driver',
            after: true,
            failed: ['sw-edge-05'],
          },
        },
      },
      'cancelled',
    );
    const body = (await (await get(`/api/v2/runs/${run.id}/hosts`)).json()) as {
      hosts: { name: string; outcome: string; step?: { key: string }; error?: string }[];
    };
    const by = new Map(body.hosts.map((h) => [h.name, h]));
    expect(by.get('fw-01')).toMatchObject({
      outcome: 'unreachable',
      step: { key: 'ping' },
      error: 'Connection refused on 192.0.2.30:22',
    });
    expect(by.get('sw-edge-05')?.outcome).toBe('failed');
    // AFS-362: in the header's words, "stopped after" the step the pause was stopped at, not "at".
    const stopped = by.get('sw-edge-01');
    expect(stopped).toMatchObject({ outcome: 'stopped', stoppedWhere: 'after' });
    expect(outcomeWords(stopped as never)).toBe('sw-edge-01: stopped after Check the host answers');
  });

  it('a host stopped inside a step reads so in its line and in the header alike (AFD-494)', async () => {
    const view = {
      ...VIEW,
      state: 'error',
      summary: {
        hosts: ['sw-edge-01'],
        nodes: {},
        outcome: {},
        failures: [],
        unreachable: [],
        stoppedEarly: true,
        work: {
          told: true,
          steps: { [PING]: [{ hosts: ['sw-edge-01'], first: 1, last: 2, cut: true }] },
        },
      },
      stoppedAt: PING,
    };
    const run = await ended(view, 'cancelled');
    const body = (await (await get(`/api/v2/runs/${run.id}/hosts`)).json()) as {
      hosts: { name: string }[];
    };
    expect(body.hosts[0]).toMatchObject({ stoppedWhere: 'in', step: { key: 'ping' } });
    expect(outcomeWords(body.hosts[0] as never)).toBe(
      'sw-edge-01: stopped in Check the host answers',
    );
    const flow = [{ id: PING, key: 'ping', title: 'Check the host answers', type: 'task' }];
    expect(outcomeLine(hostSets(view as never, flow, true))).toBe(
      'The host did not go well: 1 stopped before the end (in Check the host answers)',
    );
  });

  it('is empty while the run goes, and 404 for no run', async () => {
    const r = await get('/api/v2/runs/nope/hosts');
    expect(r.status).toBe(404);
  });

  it('takes exit codes out of an action reason', () => {
    expect(
      withoutCodes(
        '1 of 4 hosts failed at Pre-checks (Ansible ended with code 2: one or more hosts failed)',
      ),
    ).toBe('1 of 4 hosts failed at Pre-checks');
    expect(withoutCodes('One or more hosts failed: fatal (Ansible ended with code 2)')).toBe(
      'One or more hosts failed: fatal',
    );
    expect(withoutCodes('Ansible ended with code 7')).toBe('It stopped on an error');
  });
});

describe('a run Ansible gave up on (AFS-309)', () => {
  it('counts no host on a wire into a step that never ran', () => {
    const node = (id: string, type: string, subflow?: object) =>
      ({ id, key: id, type, ...(subflow ? { subflow } : {}) }) as never;
    const edge = (from: string, port: string, to: string) =>
      ({ from: { node: from, port }, to: { node: to, port: 'in' } }) as never;
    const doc = {
      nodes: [
        node('start', 'start'),
        node('upgrade', 'subflow', {
          nodes: [node('push', 'task')],
          edges: [],
        }),
        node('rollback', 'task'),
        node('done', 'end'),
      ],
      edges: [
        edge('start', 'ok_hosts', 'upgrade'),
        edge('upgrade', 'failed_hosts', 'rollback'),
        edge('rollback', 'ok_hosts', 'done'),
      ],
    };
    const hosts = ['fw-01', 'fw-02'];
    const summary = {
      nodes: { start: { ok_hosts: hosts }, upgrade: { failed_hosts: hosts } },
      exits: { push: { failed_hosts: hosts } },
      outcome: {},
      failures: [],
      unreachable: [],
      hosts,
      stoppedEarly: false,
      problems: { push: { 'fw-01': { task: 'x', status: 'failed' as const, msg: 'm' } } },
    };
    const marked = failStranded(summary as never, hosts, doc);
    expect(marked.nodes.upgrade).toEqual({});
    expect(marked.exits?.push).toEqual({});
    expect(marked.nodes.start).toEqual({ ok_hosts: hosts });
    expect(Object.keys(marked.outcome)).toEqual(hosts);
    // A rollback that ran keeps its count.
    const ranOn = failStranded(
      { ...summary, nodes: { ...summary.nodes, rollback: { ok_hosts: [] } } } as never,
      hosts,
      doc,
    );
    expect(ranOn.nodes.upgrade).toEqual({ failed_hosts: hosts });
  });
});
