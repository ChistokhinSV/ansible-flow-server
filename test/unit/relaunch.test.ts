// Run again (AFS-214, AFS-240, AFS-238): the hosts that did not go well, another mode, step by
// step with pause points, the same or the newest commit, through the launch's checks; the offer
// a run's page reads (its host sets, outcome line, risks); and the MCP tool. The project is a real
// repository in a folder of this machine.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGrant } from '../../src/server/access/grants';
import { buildApp } from '../../src/server/app';
import { listAudit } from '../../src/server/audit/store';
import { createToken } from '../../src/server/auth/tokens';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { LaunchConfigs } from '../../src/server/launch/configs';
import type { PreparedLaunch } from '../../src/server/launch/prepare';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { createProject, createWorkspace, type Project } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { NO_EVENTS } from '../../src/server/runs/cut';
import { RunQueue } from '../../src/server/runs/queue';
import { createCredential } from '../../src/server/secrets/credentials';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { emptyPeople, emptyWorkspaces } from './helpers/clean';
import { type TestRepo, testRepo } from './helpers/repo';

const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const FLOW = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8').replace(
  '      targets: true',
  '      targets: true\n    api_password:\n      type: string',
);
const FILE = 'flows/hello.flow.yaml';
const PING = '01M6GPM979RJPCDJ0XFF22GBSV';
const DONE = '01M6GPM95RHBYFR7H44Z8GD2HC';
const STOPPED = '01M6GPM9CA039FX7GVNYTH6JEP';
const SSH = `-----BEGIN OPENSSH PRIVATE KEY-----\n${'QUFB'.repeat(12)}\n-----END OPENSSH PRIVATE KEY-----`;
const root = mkdtempSync(join(tmpdir(), 'afs-relaunch-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** fw-a failed at the ping step, fw-b could not be reached, fw-c and the odd names went well. */
const VIEW = {
  id: 'r',
  mode: 'real',
  state: 'done',
  rc: 2,
  startedAt: '2026-11-23T10:00:00Z',
  summary: {
    hosts: ['fw-a', 'fw-b', 'fw-c', '!odd'],
    nodes: {
      [PING]: { ok_hosts: ['fw-c', '!odd'], failed_hosts: ['fw-a'] },
      [DONE]: { in: ['fw-c', '!odd'] },
      [STOPPED]: { in: ['fw-a'] },
    },
    outcome: { 'fw-a': 'Ended at Stopped' },
    failures: [],
    unreachable: ['fw-b'],
    stoppedEarly: false,
    timings: { [PING]: { start: 1, end: 2 } },
    problems: {
      [PING]: {
        'fw-a': { task: '[ping] Ping', status: 'failed', msg: 'no answer' },
        'fw-b': { task: '[ping] Ping', status: 'unreachable', msg: 'ssh timeout' },
      },
    },
  },
};

describe('run again', () => {
  let database: Database;
  let app: FastifyInstance;
  let url: string;
  let source: TestRepo;
  let project: Project;
  let sync: ProjectSync;
  let queue: RunQueue;
  let configs: LaunchConfigs;
  let configId: string;
  let first: string;
  let workspace: string;
  const cred: Record<string, string> = {};
  const tokens: Record<string, string> = {};
  const ids: Record<string, string> = {};
  const db = () => database.db;

  const launchOf = (extra: Partial<PreparedLaunch> = {}): PreparedLaunch => ({
    operation: configId,
    project: project.id,
    commit: first,
    ref: 'main',
    flow: { file: FILE, key: 'hello', name: 'Hello, Ansible', version: 1 },
    mode: 'real',
    inputs: { devices: ['fw-a', 'fw-b', 'fw-c', '!odd'], api_password: 'S3CR3T' },
    targets: ['fw-a', 'fw-b', 'fw-c', '!odd'],
    credentials: [cred.x as string],
    ...extra,
  });
  /** A run that ended as `view` says, started by omar. */
  const ended = async (
    view: unknown = VIEW,
    extra: Partial<PreparedLaunch> = {},
    outcome: 'failed' | 'succeeded' | 'cancelled' = 'failed',
  ) => {
    const run = await queue.enqueue(
      launchOf(extra),
      { devices: ['fw-a', 'fw-b', 'fw-c', '!odd'], api_password: '***' },
      { id: ids.omar as string, login: 'omar' },
      'Hello',
    );
    let job = await queue.claim('w');
    while (job && job.run.id !== run.id) {
      await queue.finish(job.run.id, job.token, 'failed');
      job = await queue.claim('w');
    }
    await queue.finish(run.id, job?.token as string, outcome, 'x', new Date(), view);
    return run;
  };
  const send = (path: string, body: unknown, token: string | undefined) =>
    fetch(`${url}/api/v2/runs/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  /** Run again as a v2 client does: it asks the plan first and runs only that one (AFS-436). */
  const post = async (id: string, body: unknown, token = tokens.omar) => {
    const check = await send(`${id}/relaunch/check`, body ?? {}, token);
    const expect = check.ok ? ((await check.json()) as { expect?: string }).expect : undefined;
    return send(
      `${id}/relaunch`,
      expect ? { ...((body as object | undefined) ?? {}), expect } : body,
      token,
    );
  };
  /** Claims the next run and gives its job; the others queued before it are ended. */
  const jobOf = async (id: string) => {
    let job = await queue.claim('w');
    while (job && job.run.id !== id) {
      await queue.finish(job.run.id, job.token, 'failed');
      job = await queue.claim('w');
    }
    if (job) await queue.finish(job.run.id, job.token, 'failed');
    return job;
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
    source = testRepo({ [FILE]: FLOW, 'inventory/hosts.yaml': 'all:\n  hosts:\n    fw-a: {}\n' });
    workspace = (await createWorkspace(db(), { key: 'net', name: 'Network' })).id;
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
    first = project.commit as string;
    for (const name of ['x', 'y'])
      cred[name] = (
        await createCredential(db(), key, workspace, {
          name: `key-${name}`,
          kind: 'ssh_key',
          secret: { privateKey: SSH },
        })
      ).id;
    configs = new LaunchConfigs(db(), git);
    configId = (
      await configs.create(project.id, {
        name: 'Hello',
        flowFile: FILE,
        mode: 'real',
        inputs: { devices: ['fw-a'] },
        credentials: [cred.x as string],
      })
    ).id;
    for (const [login, admin] of [
      ['dana', true],
      ['omar', false],
      ['rita', false],
    ] as const)
      ids[login] = (
        await createUser(db(), { login, name: login, password: 'x'.repeat(12), admin })
      ).id;
    const flow = { project: project.id, flow: FILE };
    await createGrant(db(), workspace, { user: 'omar', level: 'operator', ...flow }, 'dana');
    await createGrant(db(), workspace, { user: 'rita', level: 'rw', ...flow }, 'dana');
    for (const login of ['dana', 'omar', 'rita'])
      tokens[login] = (await createToken(db(), ids[login] as string, { name: 't' })).token;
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

  // AFS-467: the server dies after it made the run and before it kept the answer. A trigger that
  // refuses the write of the answer leaves the database as that death does.
  it('AFS-467: a key whose answer was never kept starts no second run, on any route', async () => {
    const op = configId;
    const form = (method: 'PUT' | 'DELETE') =>
      fetch(`${url}/api/v2/operations/${op}/publication`, {
        method,
        headers: {
          authorization: `Bearer ${tokens.dana}`,
          ...(method === 'PUT' ? { 'content-type': 'application/json' } : {}),
        },
        ...(method === 'PUT'
          ? {
              body: JSON.stringify({
                title: 'Hello',
                summary: 'Checks that hosts answer.',
                mode: 'check',
                asked: [],
              }),
            }
          : {}),
      });
    const published = await form('PUT');
    expect([published.status, await published.text()]).toEqual([200, expect.any(String)]);
    const old = await ended();
    const count = async () =>
      Number(
        (
          await db()
            .selectFrom('run')
            .select((eb) => eb.fn.countAll().as('n'))
            .executeTakeFirstOrThrow()
        ).n,
      );
    const call = (path: string, name: string, body: object) =>
      fetch(`${url}${path}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${tokens.dana}`,
          'content-type': 'application/json',
          'idempotency-key': name,
        },
        body: JSON.stringify(body),
      });
    for (const [name, path, body] of [
      ['k-launch', `/api/v2/operations/${op}/launch`, { mode: 'check' }],
      ['k-published', `/api/v2/operations/published/${op}/run`, {}],
      ['k-again', `/api/v2/runs/${old.id}/relaunch`, { mode: 'check' }],
    ] as const) {
      const before = await count();
      await sql`create trigger dies before update of status on idempotency_key
        begin select raise(abort, 'the server died'); end`.execute(db());
      const cut = await call(path, name, body);
      await sql`drop trigger dies`.execute(db());
      // AFS-571: the run is made, and its answer says so though it could not be kept.
      expect([name, cut.status, await count()]).toEqual([name, 201, before + 1]);
      const again = await call(path, name, body);
      const made = (await again.json()) as { id: string; number: number };
      expect([name, again.status, again.headers.get('idempotent-replayed')]).toEqual([
        name,
        201,
        'true',
      ]);
      expect(await count()).toBe(before + 1);
      const newest = await db()
        .selectFrom('run')
        .select('id')
        .orderBy('number', 'desc')
        .executeTakeFirst();
      expect(made.id).toBe(newest?.id);
      const run = await queue.get(made.id);
      if (run) await jobOf(run.id);
    }
    await form('DELETE');
  });

  it('offers the host sets, the outcome line and what a limit changes', async () => {
    const run = await ended();
    const offer = (await (
      await fetch(`${url}/api/v2/runs/${run.id}/relaunch`, {
        headers: { authorization: `Bearer ${tokens.omar}` },
      })
    ).json()) as { line: string; sets: { notOk: string[]; failed: { title: string }[] } };
    // AFS-407: the hosts counted once each by where they ended; the two that went well reached
    // no end this run records, so where they ended is unknown, not guessed.
    expect(offer.line).toBe('4 hosts: 1 Stopped · 1 unreachable · 2 unknown');
    expect(offer.sets.notOk).toEqual(['fw-a', 'fw-b']);
    expect(offer.sets.failed[0]?.title).toBe('Check the host answers');
  });

  it('a run that left no events names its hosts as stopped, and says to look first (AFS-571)', async () => {
    const run = await queue.get((await ended()).id);
    if (!run) throw new Error('gone');
    const none = { id: run.id, mode: 'real', state: 'error', cutOff: true, error: NO_EVENTS };
    queue.devicesOf = async () => ['fw-a', 'fw-b'];
    const seen = await queue.unseen(run, none as never);
    queue.devicesOf = undefined;
    const again = await fetch(`${url}/api/v2/runs/${(await ended(seen)).id}/relaunch`, {
      headers: { authorization: `Bearer ${tokens.omar}` },
    });
    const offer = (await again.json()) as {
      sets: { stopped: { host: string }[] };
      risks: string[];
    };
    expect(offer.sets.stopped.map((h) => h.host)).toEqual(['fw-a', 'fw-b']);
    expect(offer.risks[0]).toMatch(/not recorded: its devices may be changed already/);
  });

  it('AFS-247: a run whose hosts reached Done went well; a stopped run counts its hosts', async () => {
    const offerOf = async (id: string) =>
      (await (
        await fetch(`${url}/api/v2/runs/${id}/relaunch`, {
          headers: { authorization: `Bearer ${tokens.omar}` },
        })
      ).json()) as { line?: string; sets?: { notOk: string[]; stopped: { host: string }[] } };
    // As the designer's summary says it: the ports hosts left by; nothing leaves an end.
    const facts = '01M6GPM99KC9TX091MCH61REQV';
    const hello = '01M6GPM9B1D563X8PKD5041JHV';
    const well = {
      ...VIEW,
      rc: 0,
      summary: {
        hosts: ['fw-a', 'fw-c'],
        nodes: {
          [PING]: { ok_hosts: ['fw-a', 'fw-c'] },
          [facts]: { ok_hosts: ['fw-a', 'fw-c'] },
          [hello]: { ok_hosts: ['fw-a', 'fw-c'] },
        },
        outcome: {},
        failures: [],
        unreachable: [],
        stoppedEarly: false,
      },
    };
    const good = await ended(well, {}, 'succeeded');
    const offer = await offerOf(good.id);
    expect(offer.line).toBe('2 hosts: 2 Done');
    expect(offer.sets?.notOk).toEqual([]);
    expect((await post(good.id, { hosts: 'not-ok' })).status).toBe(422);
    // Stopped at a pause after Read a few facts: fw-c had reached Done, fw-a had not.
    const stopped = {
      ...well,
      summary: {
        ...well.summary,
        nodes: { [PING]: { ok_hosts: ['fw-a', 'fw-c'] }, [facts]: { ok_hosts: ['fw-c'] } },
      },
    };
    const part = {
      ...stopped,
      summary: {
        ...stopped.summary,
        nodes: { ...stopped.summary.nodes, [hello]: { ok_hosts: ['fw-c'] } },
      },
      step: { stopped: { node: facts, hosts: ['fw-a'] } },
    };
    const halfway = await offerOf((await ended(part, {}, 'cancelled')).id);
    expect(halfway.sets?.notOk).toEqual(['fw-a']);
    // AFS-407: counted by where they ended; where the stopped one stopped is said in its line.
    expect(halfway.line).toBe('2 hosts: 1 Done · 1 stopped');
    // Stopped at the pause before the first step: no host in the summary, all waiting there.
    const first = await ended(
      {
        ...VIEW,
        summary: { hosts: [], nodes: {}, outcome: {}, failures: [], unreachable: [] },
        step: { stopped: { node: PING, hosts: ['fw-a', 'fw-b', 'fw-c', '!odd'] } },
      },
      {},
      'cancelled',
    );
    const before = await offerOf(first.id);
    // AFS-407: as their lines say it: no step reached them.
    expect(before.line).toBe('4 hosts: 4 not reached');
    const only = await post(first.id, { hosts: 'not-ok' });
    expect(only.status).toBe(201);
    expect(((await only.json()) as { relaunchOf: unknown }).relaunchOf).toMatchObject({
      hosts: 'not-ok',
      count: 4,
    });
  });

  it('offers the hosts an end that stops the run left behind (AFS-571)', async () => {
    const run = await ended({
      ...VIEW,
      summary: {
        ...VIEW.summary,
        hosts: ['fw-a', 'fw-c'],
        nodes: { [PING]: { ok_hosts: ['fw-c'], failed_hosts: ['fw-a'] } },
        unreachable: [],
        stoppedAll: { node: STOPPED },
        problems: { [PING]: { 'fw-a': VIEW.summary.problems[PING]?.['fw-a'] } },
      },
    });
    const offer = (await (
      await fetch(`${url}/api/v2/runs/${run.id}/relaunch`, {
        headers: { authorization: `Bearer ${tokens.omar}` },
      })
    ).json()) as { sets: Record<string, unknown>; reasons: unknown };
    expect(offer.sets).toMatchObject({
      total: 2,
      notOk: ['fw-a', 'fw-c'],
      stopped: [{ host: 'fw-c', title: 'Read a few facts' }],
    });
    expect(JSON.stringify(offer.reasons)).toContain('fw-c');
    const again = await post(run.id, { hosts: 'not-ok' });
    expect(again.status).toBe(201);
    expect(((await again.json()) as { relaunchOf: unknown }).relaunchOf).toMatchObject({
      count: 2,
    });
  });

  it('runs a run again as before with {}, with the credentials its configuration has now (AFS-238)', async () => {
    const run = await ended();
    await configs.update(configId, { credentials: [cred.y as string] });
    try {
      const reply = await post(run.id, undefined);
      expect(reply.status).toBe(201);
      const again = (await reply.json()) as { id: string; credentials: string[] };
      expect(again).toMatchObject({
        commit: first,
        mode: 'real',
        inputs: { api_password: '***' },
        requestedBy: { login: 'omar' },
        relaunchOf: { id: run.id, number: run.number, hosts: 'all' },
      });
      // Not the credential the old run had, which its configuration no longer gives.
      expect(again.credentials).toEqual([cred.y]);
      const job = await jobOf(again.id);
      expect(job?.inputs).toEqual({
        devices: ['fw-a', 'fw-b', 'fw-c', '!odd'],
        api_password: 'S3CR3T',
      });
      expect(job?.limitHosts).toBeUndefined();
    } finally {
      await configs.update(configId, { credentials: [cred.x as string] });
    }
  });

  it('runs only the hosts that did not go well, through a limit of their own; audited', async () => {
    const run = await ended();
    const reply = await post(run.id, { hosts: 'not-ok', mode: 'check' });
    expect(reply.status).toBe(201);
    const again = (await reply.json()) as { id: string; mode: string; limit?: string };
    expect(again).toMatchObject({
      mode: 'check',
      relaunchOf: { id: run.id, hosts: 'not-ok', count: 2 },
    });
    expect(again.limit).toBeUndefined();
    // AFS-251: its page says the hosts it is limited to, not "Limit none".
    const page = (await (
      await fetch(`${url}/api/v2/runs/${again.id}`, {
        headers: { authorization: `Bearer ${tokens.omar}` },
      })
    ).json()) as { hostLimit?: unknown };
    expect(page.hostLimit).toEqual({ count: 2, hosts: ['fw-a', 'fw-b'] });
    // A run again of that run again keeps to those hosts.
    const job = await jobOf(again.id);
    expect(job?.limitHosts).toEqual(['fw-a', 'fw-b']);
    const entry = (await listAudit(db(), { action: 'run.relaunch' })).entries.find(
      (e) => (e.detail as { run?: string }).run === again.id,
    );
    expect(entry?.detail).toMatchObject({
      hosts: 'not-ok',
      count: '2',
      names: ['fw-a', 'fw-b'],
      commit: 'same',
      mode: 'check',
    });
    // Named hosts, the odd one too; and a host that was not the run's is refused.
    const named = await post(run.id, { hosts: ['!odd', 'fw-c'] });
    expect(named.status).toBe(201);
    const chosen = (await named.json()) as { id: string; relaunchOf: unknown };
    expect(chosen.relaunchOf).toMatchObject({ hosts: 'chosen', count: 2 });
    expect((await jobOf(chosen.id))?.limitHosts).toEqual(['!odd', 'fw-c']);
    const unknown = await post(run.id, { hosts: ['fw-z'] });
    expect(unknown.status).toBe(422);
    expect(((await unknown.json()) as { message: string }).message).toBe(
      `fw-z was not a host of run #${run.number}`,
    );
  });

  it('a step on the controller: localhost is no device, and Run again keeps its step (AFS-571)', async () => {
    const NOTE = '01M6GPM99KC9TX091MCH61REQV';
    source.commit({
      'flows/note.flow.yaml': FLOW.replace(
        '    ref: ansible.builtin.setup\n',
        '    ref: ansible.builtin.setup\n  settings:\n    inventory_target: localhost\n',
      ),
    });
    await sync.sync(project.id);
    const commit = (await sync.sync(project.id))?.commit as string;
    const own = await configs.create(project.id, {
      name: 'With a note',
      flowFile: 'flows/note.flow.yaml',
      mode: 'real',
      inputs: { devices: ['fw-a'] },
    });
    const headers = { authorization: `Bearer ${tokens.dana}`, 'content-type': 'application/json' };
    const launch = async () => {
      const check = await fetch(`${url}/api/v2/operations/${own.id}/check`, {
        method: 'POST',
        headers,
        body: '{}',
      });
      const { expect: seen, plan } = (await check.json()) as { expect: string; plan: object };
      const reply = await fetch(`${url}/api/v2/operations/${own.id}/launch`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ expect: seen }),
      });
      expect(reply.status).toBe(201);
      return { id: ((await reply.json()) as { id: string }).id, plan };
    };
    const { id, plan } = await launch();
    expect(plan).toMatchObject({ controllerSteps: true });
    const view = {
      ...VIEW,
      summary: {
        ...VIEW.summary,
        hosts: ['fw-a', 'localhost'],
        nodes: { [NOTE]: { failed_hosts: ['fw-a'] } },
        outcome: { 'fw-a': 'Ended at Stopped (outcome: failed)' },
        unreachable: [],
        problems: { [NOTE]: { localhost: { task: '[note] Note', status: 'failed' } } },
        targetFailed: { [NOTE]: ['localhost'] },
      },
    };
    let job = await queue.claim('w');
    while (job && job.run.id !== id) {
      await queue.finish(job.run.id, job.token, 'failed');
      job = await queue.claim('w');
    }
    await queue.finish(id, job?.token as string, 'failed', 'x', new Date(), view);
    expect(commit).toBeTruthy();
    expect((await queue.get(id))?.hosts).toEqual({ total: 1, failed: 1 });
    const get = async (path: string) =>
      (await (await fetch(`${url}/api/v2/runs/${id}/${path}`, { headers })).json()) as never;
    expect(
      ((await get('hosts')) as { hosts: { name: string }[] }).hosts.map((h) => h.name),
    ).toEqual(['fw-a']);
    const offer = (await get('relaunch')) as { reasons: { hosts: unknown[] }[]; risks: string[] };
    expect(JSON.stringify(offer.reasons)).not.toContain('localhost');
    expect(offer.risks.join()).toMatch(/runs on the controller \(localhost\): it runs again/);
    // The limit of the run again has localhost, or its step matched no host and failed the devices.
    // A page of before that ticked localhost still works.
    for (const hosts of ['failed', ['fw-a', 'localhost']]) {
      const again = await post(id, { hosts }, tokens.dana);
      const made = (await again.json()) as { id: string };
      expect([again.status, made]).toEqual([201, expect.anything()]);
      expect((await jobOf(made.id))?.limitHosts).toEqual(['fw-a', 'localhost']);
    }
  });

  it('AFS-587: runs on the devices of its own plan, never on those of the old run', async () => {
    const inventory = (edge: string[], core: string[]) =>
      `all:\n  children:\n${[
        ['edge', edge],
        ['core', core],
      ]
        .map(
          ([g, hosts]) =>
            `    ${g}:\n      hosts:\n${(hosts as string[]).map((h) => `        ${h}: {}\n`).join('')}`,
        )
        .join('')}`;
    const wrap = FLOW.replace(/kind: module\n {4}ref: ansible\.builtin\.setup\n/, () =>
      ['kind: playbook', '    ref: playbooks/site.yml', ''].join('\n'),
    );
    expect(wrap).not.toBe(FLOW);
    const commit = async (flow: string, edge: string[], core: string[]) => {
      source.commit({
        'flows/wrap.flow.yaml': flow,
        'playbooks/site.yml': '- hosts: all\n  tasks:\n    - ansible.builtin.ping:\n',
        'inventory/wrap.yaml': inventory(edge, core),
      });
      await sync.sync(project.id);
    };
    const all = ['fw-a', 'fw-b', 'fw-c'];
    await commit(FLOW, all, ['sw-core-01']);
    const op = async (limit?: string) =>
      (
        await configs.create(project.id, {
          name: `Wrapped ${limit ?? 'without a limit'}`,
          flowFile: 'flows/wrap.flow.yaml',
          inventory: 'inventory/wrap.yaml',
          mode: 'real',
          inputs: { devices: ['edge'] },
          ...(limit ? { limit } : {}),
        })
      ).id;
    const headers = { authorization: `Bearer ${tokens.dana}`, 'content-type': 'application/json' };
    const ask = async (path: string, body: object) => {
      const reply = await fetch(`${url}/api/v2/${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
      return { status: reply.status, json: (await reply.json()) as ReturnType<typeof JSON.parse> };
    };
    const end = async (id: string, hosts: string[], failed: string[] = []) => {
      let job = await queue.claim('w');
      while (job && job.run.id !== id) {
        await queue.finish(job.run.id, job.token, 'failed');
        job = await queue.claim('w');
      }
      const view = {
        ...VIEW,
        summary: {
          ...VIEW.summary,
          hosts,
          nodes: {},
          outcome: Object.fromEntries(failed.map((h) => [h, 'Ended at Stopped (outcome: failed)'])),
          unreachable: [],
          problems: {},
        },
      };
      await queue.finish(id, job?.token as string, 'failed', 'x', new Date(), view);
      return job?.limitHosts;
    };
    const start = async (operation: string, body: object = {}) => {
      const check = await ask(`operations/${operation}/check`, body);
      const made = await ask(`operations/${operation}/launch`, {
        ...body,
        expect: check.json.expect,
      });
      expect([made.status, made.json]).toEqual([201, expect.anything()]);
      return made.json.id as string;
    };
    /** Run again: the devices of its plan, and those its limit file gets. */
    const again = async (id: string, body: object, hosts: string[], failed?: string[]) => {
      const check = await ask(`runs/${id}/relaunch/check`, body);
      expect([check.status, check.json]).toEqual([200, expect.anything()]);
      const plan = check.json.plan as { devices?: string[]; again: { hosts?: string[] } };
      const made = await ask(`runs/${id}/relaunch`, { ...body, expect: check.json.expect });
      expect([made.status, made.json]).toEqual([201, expect.anything()]);
      return {
        id: made.json.id as string,
        plan: plan.again.hosts ?? plan.devices,
        limit: await end(made.json.id, hosts, failed),
      };
    };
    const newest = { commit: 'newest' };

    // The flow gets its playbook after the first run, which had no limit file.
    const plain = await op();
    const before = await start(plain);
    expect(await end(before, all)).toBeUndefined();
    await commit(wrap, all, ['sw-core-01']);
    expect(await again(before, newest, all)).toMatchObject({ plan: all, limit: all });

    // A device leaves the group: the old run's file still has it.
    const old = await start(plain);
    expect(await end(old, all, ['fw-c'])).toEqual(all);
    await commit(wrap, ['fw-a', 'fw-b'], ['fw-c', 'sw-core-01']);
    const two = ['fw-a', 'fw-b'];
    const next = await again(old, newest, two, ['fw-b']);
    expect(next).toMatchObject({ plan: two, limit: two });
    // Nor is it run again by its name.
    const failed = await ask(`runs/${old}/relaunch/check`, { ...newest, hosts: 'failed' });
    expect(failed.status).toBe(422);
    expect(failed.json.message).toContain('fw-c is not among the devices this would run on now');

    // The hosts somebody chose stay chosen, however often it runs again.
    let kept = await again(next.id, { ...newest, hosts: 'failed' }, ['fw-b']);
    expect(kept).toMatchObject({ plan: ['fw-b'], limit: ['fw-b'] });
    for (const body of [{}, newest]) {
      kept = await again(kept.id, body, ['fw-b']);
      expect(kept).toMatchObject({ plan: ['fw-b'], limit: ['fw-b'] });
    }

    // AFS-594: also of a run whose launch had named its devices.
    const named = await start(plain, { devices: two });
    expect(await end(named, two)).toEqual(two);
    let one = await again(named, { hosts: ['fw-b'] }, ['fw-b']);
    for (const body of [{}, newest]) {
      one = await again(one.id, body, ['fw-b']);
      expect(one).toMatchObject({ plan: ['fw-b'], limit: ['fw-b'] });
    }

    // AFS-595: a check names the devices of now, and those the run did not have.
    const devices = async (id: string, body: object = newest) => {
      const { json } = await ask(`runs/${id}/relaunch/check`, body);
      return [json.devices, json.added];
    };
    await commit(wrap, all, ['sw-core-01']);
    expect(await devices(next.id)).toEqual([all, ['fw-c']]);
    expect(await devices(next.id, {})).toEqual([two, undefined]);
    expect(await devices(one.id)).toEqual([['fw-b'], undefined]);
    // A flow that wraps no playbook too: its plan names only the group.
    await commit(FLOW, all, ['sw-core-01']);
    expect(await devices(next.id)).toEqual([all, ['fw-c']]);
    // AFS-604: several targets are one pattern, as Ansible reads them.
    const { patternHosts } = await import('../../src/server/actions/store');
    const names = {
      hosts: ['h1', 'h2', 'h3', 'h4'],
      groups: {
        edge: { hosts: ['h1', 'h2'], parents: [] },
        prod: { hosts: ['h2', 'h3'], parents: [] },
      },
    } as unknown as Parameters<typeof patternHosts>[1];
    expect(patternHosts(['edge', '!h1'], names)).toEqual(['h2']);
    expect(patternHosts(['edge', '&prod'], names)).toEqual(['h2']);
    expect(patternHosts(['h4', 'edge'], names)).toEqual(['h1', 'h2', 'h4']);
    await commit(wrap, ['fw-a', 'fw-b'], ['fw-c', 'sw-core-01']);

    // AFS-593: one device that left the inventory does not stop the others, chosen by name.
    await commit(wrap, all, ['sw-core-01']);
    const three = await start(plain, { inputs: { devices: all } });
    expect(await end(three, all, all)).toEqual(all);
    await commit(wrap, ['fw-a', 'fw-b'], ['sw-core-01']);
    const unsure = await ask(`runs/${three}/relaunch/check`, newest);
    expect(unsure.status).toBe(422);
    expect(unsure.json.message).toMatch(/not on fw-c .*Choose the hosts to run again$/);
    expect(await again(three, { ...newest, hosts: ['fw-a'] }, ['fw-a'])).toMatchObject({
      plan: ['fw-a'],
      limit: ['fw-a'],
    });
    const retired = await ask(`runs/${three}/relaunch/check`, { ...newest, hosts: ['fw-c'] });
    expect([retired.status, retired.json.message]).toEqual([
      422,
      expect.stringMatching(/^fw-c is not among the devices.*Choose the hosts to run again$/),
    ]);
    // A run that reached no other host has none to choose.
    await commit(wrap, all, ['sw-core-01']);
    const only = await start(plain);
    await end(only, ['fw-c'], ['fw-c']);
    await commit(wrap, ['fw-a', 'fw-b'], ['sw-core-01']);
    const none = await ask(`runs/${only}/relaunch/check`, { ...newest, hosts: 'failed' });
    expect(none.json.message).toMatch(/Start the operation in place of running this again$/);
    await commit(wrap, ['fw-a', 'fw-b'], ['fw-c', 'sw-core-01']);

    // So does the operation's limit.
    const limited = await start(await op('fw-a'), { devices: ['fw-a'] });
    expect(await end(limited, ['fw-a'])).toEqual(['fw-a']);
    let last = await again(limited, {}, ['fw-a']);
    last = await again(last.id, {}, ['fw-a']);
    expect(last).toMatchObject({ plan: ['fw-a'], limit: ['fw-a'] });
  }, 90_000);

  it('AFS-438: offers the hosts by reason, preselecting only failures, and runs the reasons named', async () => {
    const run = await ended();
    const offer = (await (
      await fetch(`${url}/api/v2/runs/${run.id}/relaunch`, {
        headers: { authorization: `Bearer ${tokens.omar}` },
      })
    ).json()) as { reasons: { code: string; hosts: { host: string }[]; preselected: boolean }[] };
    expect(offer.reasons.map((r) => ({ ...r, hosts: r.hosts.map((h) => h.host) }))).toEqual([
      { code: 'failed', hosts: ['fw-a'], preselected: true },
      { code: 'unreachable', hosts: ['fw-b'], preselected: true },
    ]);
    const failed = await post(run.id, { reasons: ['failed'], mode: 'check' });
    expect(failed.status).toBe(201);
    const again = (await failed.json()) as { id: string };
    expect(again).toMatchObject({
      relaunchOf: { hosts: 'reasons', count: 1, reasons: ['failed'] },
    });
    expect((await jobOf(again.id))?.limitHosts).toEqual(['fw-a']);
    const entry = (await listAudit(db(), { action: 'run.relaunch' })).entries.find(
      (e) => (e.detail as { run?: string }).run === again.id,
    );
    expect(entry?.detail).toMatchObject({ hosts: 'reasons', reasons: ['failed'], names: ['fw-a'] });
    // A reason the run has no host for is refused, never widened to all.
    const none = await post(run.id, { reasons: ['rolled-back'] });
    expect(none.status).toBe(422);
    expect(((await none.json()) as { field: string }).field).toBe('reasons');
    expect((await post(run.id, { reasons: ['failed'], hosts: 'not-ok' })).status).toBe(422);
    expect((await post(run.id, { reasons: [] })).status).toBe(400);
  });

  it('AFS-574: a run whose record has a masked name is not run again by it', async () => {
    const swap = (v: unknown) => JSON.parse(JSON.stringify(v).replaceAll('fw-a', '********-a'));
    const run = await ended(swap(VIEW));
    for (const body of [{ hosts: 'failed' }, { hosts: ['********-a'] }, { reasons: ['failed'] }]) {
      const refused = await post(run.id, body);
      expect(refused.status).toBe(422);
      expect(await refused.text()).toContain('does not have the full name');
    }
    expect((await post(run.id, { hosts: ['fw-c'] })).status).toBeLessThan(300);
  });

  it('refuses an empty set, a run that reached no host, and a run still going', async () => {
    const run = await ended();
    const none = await post(run.id, { hosts: 'stopped' });
    expect(none.status).toBe(422);
    expect(((await none.json()) as { message: string }).message).toBe(
      `No host of run #${run.number} stopped before the end`,
    );
    const empty = await ended({ ...VIEW, summary: { ...VIEW.summary, hosts: [] } });
    expect((await post(empty.id, { hosts: 'not-ok' })).status).toBe(422);
    const going = await queue.enqueue(launchOf(), {}, { id: ids.omar as string, login: 'omar' });
    expect((await post(going.id, {})).status).toBe(409);
    await queue.cancel(going.id, 'omar');
    expect((await post('nothing', {})).status).toBe(404);
  });

  it('steps with pause points that are steps of the flow; a debug run is rw', async () => {
    const run = await ended();
    const step = { every: false, points: [PING], debug: true, pauseOnFailure: true };
    // operator may not start a debug run; rw may.
    expect((await post(run.id, { hosts: 'failed', mode: 'check', step })).status).toBe(403);
    const reply = await post(run.id, { hosts: 'failed', mode: 'check', step }, tokens.rita);
    expect(reply.status).toBe(201);
    const again = (await reply.json()) as { id: string; step: unknown };
    expect(again.step).toEqual({
      every: false,
      points: [PING],
      timeoutS: 3600,
      debug: true,
      pauseOnFailure: true,
      // AFS-179: the failure filters the engine gets.
      failures: { failed: true },
    });
    await jobOf(again.id);
    const missing = await post(run.id, { step: { points: ['01JZNOSUCHSTEP0000000000000'] } });
    expect(missing.status).toBe(422);
    // null: not step by step.
    const plain = await post(run.id, { step: null });
    expect(((await plain.json()) as { step?: unknown }).step).toBeUndefined();
  });

  it('AFS-257: an operator who may not debug is not offered Run again of a debug run, and is told why', async () => {
    const debugRun = await ended(VIEW, {
      step: {
        every: true,
        points: [],
        timeoutS: 600,
        debug: true,
        pauseOnFailure: true,
        failures: { failed: true },
      },
    } as never);
    const may = (await (
      await fetch(`${url}/api/v2/runs/${debugRun.id}/relaunch`, {
        headers: { authorization: `Bearer ${tokens.omar}` },
      })
    ).json()) as { may: { again: boolean; why?: string } };
    expect(may.may).toMatchObject({
      again: false,
      change: true,
      debug: false,
      why: `Run #${debugRun.number} is a debug run: running it again debugs it again, which needs rw on flows/hello.flow.yaml (or operator, where the workspace lets operators debug)`,
    });
    // What the offer says is what the server does.
    expect((await post(debugRun.id, {})).status).toBe(403);
  });

  it('AFS-256: never puts a host with no name in a limit', async () => {
    // As 1.2.0-rc.2's engine says a Stop at a failure pause, with a host no name stands for.
    const run = await ended(
      {
        ...VIEW,
        summary: {
          hosts: ['fw-a', 'fw-b'],
          nodes: { [PING]: { ok_hosts: ['fw-b'] } },
          outcome: {},
          failures: [],
          unreachable: [],
          problems: { [PING]: { 'fw-a': { task: '[ping] Ping', status: 'failed', msg: 'no' } } },
        },
        step: { stopped: { node: PING, after: true, hosts: ['fw-b'], failed: ['fw-a', null] } },
      },
      {},
      'cancelled',
    );
    const reply = await post(run.id, { hosts: 'not-ok' });
    expect(reply.status).toBe(201);
    const again = (await reply.json()) as { id: string; hostLimit: { hosts: string[] } };
    expect(again.hostLimit.hosts).toEqual(['fw-a', 'fw-b']);
    await jobOf(again.id);
  });

  it('asks rw for a run of another branch than its configuration names; newest is the newest', async () => {
    const other = await ended(VIEW, { ref: 'feature' });
    const refused = await post(other.id, {});
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { message: string }).message).toContain('needs rw');
    expect((await post(other.id, {}, tokens.rita)).status).toBe(201);
    // AFS-253: the offer says so first, to whom it applies: the page offers nothing refused.
    const mayOf = async (id: string, token = tokens.omar) =>
      (
        (await (
          await fetch(`${url}/api/v2/runs/${id}/relaunch`, {
            headers: { authorization: `Bearer ${token}` },
          })
        ).json()) as { may: unknown }
      ).may;
    expect(await mayOf(other.id)).toEqual({
      again: false,
      change: true,
      debug: false,
      why: `Run #${other.number} ran another branch or commit than its operation names: people who may change this flow run it again`,
    });
    expect(await mayOf(other.id, tokens.rita)).toEqual({ again: true, change: true, debug: true });
    expect(await mayOf((await ended()).id)).toEqual({ again: true, change: true, debug: false });

    const run = await ended();
    const next = source.commit({ 'README.md': 'Newer\n' });
    const reply = await post(run.id, { commit: 'newest' });
    expect(reply.status).toBe(201);
    expect(await reply.json()).toMatchObject({ commit: next, ref: 'main' });
  });

  it('refuses a run whose configuration is gone, and newest for a dev run', async () => {
    const dev = await ended();
    await db().updateTable('run').set({ dev_bundle: 'b-1' }).where('id', '=', dev.id).execute();
    const newest = await post(dev.id, { commit: 'newest' }, tokens.rita);
    expect(newest.status).toBe(422);
    expect(((await newest.json()) as { field: string }).field).toBe('commit');
    const orphan = await ended();
    await db().updateTable('run').set({ config_id: 'gone' }).where('id', '=', orphan.id).execute();
    expect((await post(orphan.id, {})).status).toBe(422);
  });

  // AFS-471: a script or two people send Run again at once: one run works on the devices.
  it('AFS-471: several sent at once start one; other hosts go beside it', async () => {
    const run = await ended();
    const body = { mode: 'real', hosts: ['fw-a', 'fw-b'] };
    const { expect: plan } = (await (
      await send(`${run.id}/relaunch/check`, body, tokens.dana)
    ).json()) as { expect: string };
    const again = (id: string, more: object, key: string) =>
      fetch(`${url}/api/v2/runs/${id}/relaunch`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${tokens.dana}`,
          'content-type': 'application/json',
          'idempotency-key': key,
        },
        body: JSON.stringify(more),
      });
    const replies = await Promise.all(
      ['k-1', 'k-2', 'k-3'].map((k) => again(run.id, { ...body, expect: plan }, `471-${k}`)),
    );
    const said = await Promise.all(
      replies.map(
        async (r) =>
          [r.status, await r.json()] as [number, { id: string; number: number; message: string }],
      ),
    );
    expect(said.map(([s]) => s).sort()).toEqual([201, 409, 409]);
    const made = said.find(([s]) => s === 201)?.[1] as { id: string; number: number };
    for (const [status, answer] of said)
      if (status === 409)
        expect(answer).toMatchObject({
          error: 'conflict',
          message: expect.stringContaining(`run #${made.number} runs #${run.number} again already`),
        });
    // The key that made it still answers with it, not with a refusal.
    const won = replies.findIndex((r) => r.status === 201);
    const resent = await again(run.id, { ...body, expect: plan }, `471-k-${won + 1}`);
    expect([resent.status, ((await resent.json()) as { id: string }).id]).toEqual([201, made.id]);
    // The check says it before anyone presses; all hosts, and one of the two, overlap.
    expect((await send(`${run.id}/relaunch/check`, {}, tokens.omar)).status).toBe(409);
    expect((await post(run.id, { hosts: ['fw-b'] })).status).toBe(409);
    // Another host of the run is another device.
    const beside = await post(run.id, { hosts: ['fw-c'] });
    expect(beside.status).toBe(201);
    await jobOf(((await beside.json()) as { id: string }).id);
    // It ended: it may go again; and a run again of that one counts as the same run.
    await queue.cancel(made.id, 'dana');
    const next = await post(made.id, {}, tokens.dana);
    expect(next.status).toBe(201);
    expect((await post(run.id, { hosts: ['fw-a'] })).status).toBe(409);
    await queue.cancel(((await next.json()) as { id: string }).id, 'dana');
    const free = await post(run.id, { hosts: ['fw-a'] });
    expect(free.status).toBe(201);
    await jobOf(((await free.json()) as { id: string }).id);
  });

  it('MCP: run_relaunch takes the same options', async () => {
    const run = await ended();
    const client = new Client({ name: 'test-agent', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${tokens.omar}` } },
      }),
    );
    try {
      const r = (await client.callTool({
        name: 'run_relaunch',
        arguments: { run: run.id, hosts: 'unreachable', mode: 'check', step: false },
      })) as { content: { text: string }[]; isError?: boolean };
      expect(r.isError).toBeFalsy();
      expect(JSON.parse(r.content[0]?.text ?? '{}')).toMatchObject({ mode: 'check', hosts: 1 });
      const bad = (await client.callTool({
        name: 'run_relaunch',
        arguments: { run: run.id, hosts: 'stopped' },
      })) as { content: { text: string }[]; isError?: boolean };
      expect(bad.isError).toBe(true);
      expect(bad.content[0]?.text).toContain('stopped before the end');
      // AFS-251: a step argument of the wrong type is refused, not dropped into a plain run.
      const odd = (await client.callTool({
        name: 'run_relaunch',
        arguments: { run: run.id, hosts: 'all', step: { debug: true } },
      })) as { content: { text: string }[]; isError?: boolean };
      expect(odd.isError).toBe(true);
      expect(odd.content[0]?.text).toBe('step must be true or false');
    } finally {
      await client.close();
    }
  });
});
