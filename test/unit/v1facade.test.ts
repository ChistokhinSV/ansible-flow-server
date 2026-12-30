// AFS-435 part 2b (ADR-0044 §2): the /api/v1 facade answers its 14 routes as 1.3.1 did. Each
// route is asked at /api/v1 and its answer checked against the 1.3.1 schema (closed: a field
// 1.3.1 did not have fails), and against what /api/v2 says of the same run: the facade maps onto
// the same services, it only says it in 1.3.1 words.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { contractDir } from '@ansible-flow/assets';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import FROZEN from '../../src/server/api/facade131.json';
import { answer131, FACADE, Unrepresentable } from '../../src/server/api/v1facade';
import { buildApp } from '../../src/server/app';
import { createToken } from '../../src/server/auth/tokens';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { LaunchConfigs } from '../../src/server/launch/configs';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { createProject, createWorkspace } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { RunQueue } from '../../src/server/runs/queue';
import { keyId, newKey } from '../../src/server/secrets/masterKey';
import { closed } from './helpers/answers';
import { emptyPeople, emptyWorkspaces } from './helpers/clean';
import { type TestRepo, testRepo } from './helpers/repo';

/** The hello flow's ping step (the contract repo). */
const PING = '01M6GPM979RJPCDJ0XFF22GBSV';

const fixture = <T>(name: string): T =>
  JSON.parse(readFileSync(join(__dirname, '..', 'contract', name), 'utf8')) as T;

const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
/** Checks an answer against its 1.3.1 shape, closed to the fields 1.3.1 had. */
function as131(shape: string, list = false) {
  const schemas = FROZEN.schemas as Record<string, unknown>;
  const one = closed(schemas[shape]);
  const check = ajv.compile((list ? { type: 'array', items: one } : one) as object);
  return (value: unknown) => {
    const ok = check(value);
    return ok ? [] : (check.errors ?? []).map((e) => `${e.instancePath} ${e.message}`);
  };
}

describe('1.3.1 shapes', () => {
  it('putBack is true only when the host rolled back and its recovery was verified', () => {
    const cases = fixture<{ putBack: { given: object; v1: { putBack: boolean } }[] }>(
      'outcomes.json',
    ).putBack;
    for (const c of cases) {
      const said = answer131('runHosts', {
        hosts: [{ name: 'fw-01', outcome: 'changed', ok: true, effect: 'unknown', ...c.given }],
      }) as { hosts: { putBack: boolean; rolledBack?: unknown; effect?: unknown }[] };
      expect(said.hosts[0]?.putBack, JSON.stringify(c.given)).toBe(c.v1.putBack);
      // The fields of 2.0 are not said at v1.
      expect(said.hosts[0]?.rolledBack).toBeUndefined();
      expect(said.hosts[0]?.effect).toBeUndefined();
    }
  });

  it('AFS-566: a host a rollback took to a good end is failed and ok, as 1.3.1 said it', () => {
    const cases = fixture<{ handled: { given: object; v1: object }[] }>('outcomes.json').handled;
    for (const c of cases)
      for (const shape of ['runHosts', 'ActionProgress'] as const) {
        const said = answer131(shape, {
          hosts: [{ name: 'fw-01', outcome: 'failed', ok: false, ...c.given }],
        }) as { hosts: object[] };
        expect(said.hosts, JSON.stringify(c.given)).toEqual([
          { name: 'fw-01', outcome: 'failed', ...c.v1 },
        ]);
      }
  });

  it('what 1.3.1 cannot say is refused, never answered wrongly', () => {
    const cases = fixture<{ unrepresentable: { given: object }[] }>(
      'outcomes.json',
    ).unrepresentable;
    for (const c of cases)
      expect(() =>
        answer131('runHosts', { hosts: [{ name: 'fw-01', ok: false, ...c.given }] }),
      ).toThrow(Unrepresentable);
    expect(() => answer131('Gate[]', [{ status: 'superseded' }])).toThrow(Unrepresentable);
  });

  it('a run says config and action, and a choice 1.3.1 had no word for is chosen', () => {
    const said = answer131('Run', {
      id: 'r1',
      operation: { id: 'o1', name: 'Hello' },
      published: 'Say hello',
      relaunchOf: { id: 'r0', number: 1, hosts: 'reasons', reasons: ['failed'] },
      waits: { reason: 'No worker', since: '2026-12-23T00:00:00Z' },
    }) as Record<string, unknown>;
    expect(said).toEqual({
      id: 'r1',
      config: { id: 'o1', name: 'Hello' },
      action: 'Say hello',
      relaunchOf: { id: 'r0', number: 1, hosts: 'chosen' },
    });
  });
});

/** The files of a folder, by their path in it. */
function filesOf(dir: string, root = dir): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) Object.assign(out, filesOf(path, root));
    else out[relative(root, path).replaceAll('\\', '/')] = readFileSync(path, 'utf8');
  }
  return out;
}

describe('the facade over HTTP', () => {
  const root = mkdtempSync(join(tmpdir(), 'afs-facade-'));
  let database: Database;
  let app: FastifyInstance;
  let sync: ProjectSync;
  let source: TestRepo;
  let dana: string;
  let workspace: string;
  let project: string;
  let config: string;
  let run: string;
  let published: string;
  let queue: RunQueue;
  /** Ends a queued run as a worker would, with a view of a host that went well. */
  const finish = async (id: string) => {
    let job = await queue.claim('w');
    while (job && job.run.id !== id) {
      await queue.finish(job.run.id, job.token, 'failed');
      job = await queue.claim('w');
    }
    await queue.finish(id, job?.token as string, 'succeeded', 'ok', new Date(), {
      id,
      mode: 'check',
      state: 'done',
      rc: 0,
      startedAt: '2026-12-01T10:00:00Z',
      summary: {
        hosts: ['fw-edge-01'],
        nodes: { [PING]: { ok_hosts: ['fw-edge-01'] } },
        outcome: {},
        failures: [],
        unreachable: [],
        stoppedEarly: false,
        changed: {},
      },
    });
  };

  beforeAll(async () => {
    database = openDatabase({ kind: 'sqlite', file: ':memory:' });
    await migrate(database.db as never);
    await emptyWorkspaces(database.db);
    await emptyPeople(database.db);
    const log = createLogger({ level: 'silent', format: 'json', write: () => undefined });
    const git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
    sync = new ProjectSync(database.db, git, log);
    const user = await createUser(database.db, {
      login: 'dana',
      name: 'Dana Whitfield',
      admin: true,
    });
    dana = (await createToken(database.db, user.id, { name: 'ci' })).token;
    const ws = await createWorkspace(database.db, { key: 'net', name: 'Network' });
    workspace = ws.id;
    source = testRepo(filesOf(join(contractDir, 'repo')));
    const made = await createProject(
      database.db,
      ws.id,
      { key: 'edge', name: 'Edge', gitUrl: source.dir, gitRef: 'main', pollSeconds: 0 },
      true,
    );
    project = made.id;
    await sync.sync(project);
    const configs = new LaunchConfigs(database.db, git);
    config = (
      await configs.create(project, {
        name: 'Hello',
        flowFile: 'flows/hello.flow.yaml',
        inventory: 'inventory/hosts.yaml',
        inputs: { devices: ['fw-edge-01'] },
      } as Parameters<LaunchConfigs['create']>[1])
    ).id;
    const bytes = newKey();
    const key = { key: bytes, id: keyId(bytes), source: 'env' as const };
    queue = new RunQueue(database.db, database.kind, key);
    app = buildApp({
      log,
      database,
      instance: randomUUID(),
      masterKey: key,
      runs: queue,
      projects: { git, sync, allowLocal: true },
    });
  });
  afterAll(async () => {
    await app?.close();
    await sync?.stop();
    await database?.close();
    source?.remove();
    rmSync(root, { recursive: true, force: true });
  });

  const call = (method: 'GET' | 'POST' | 'PUT', url: string, body?: object) =>
    app.inject({
      method,
      url,
      headers: {
        authorization: `Bearer ${dana}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { payload: JSON.stringify(body) } : {}),
    });
  const expectShape = (shape: string, body: unknown, list = false) =>
    expect(as131(shape, list)(body)).toEqual([]);

  it('a launch at /launch-configs/:id/launch runs, needs no key or expect, and says a 1.3.1 run', async () => {
    const reply = await call('POST', `/api/v1/launch-configs/${config}/launch`, { mode: 'check' });
    expect(reply.statusCode, reply.body).toBe(201);
    expect(reply.headers.deprecation).toBe('true');
    const said = reply.json();
    expectShape('Run', said);
    expect(said.config).toEqual({ id: config, name: 'Hello' });
    run = said.id;
    await finish(run);
  });

  it('a configuration and a project’s configurations, as LaunchConfig', async () => {
    const one = await call('GET', `/api/v1/launch-configs/${config}`);
    expect(one.statusCode, one.body).toBe(200);
    expectShape('LaunchConfig', one.json());
    const list = await call('GET', `/api/v1/projects/${project}/launch-configs`);
    expect(list.statusCode, list.body).toBe(200);
    expectShape('LaunchConfig', list.json(), true);
    expect(list.json().map((c: { id: string }) => c.id)).toEqual([config]);
  });

  it("a workspace's projects", async () => {
    const reply = await call('GET', `/api/v1/workspaces/${workspace}/projects`);
    expect(reply.statusCode, reply.body).toBe(200);
    expectShape('Project', reply.json(), true);
  });

  it('runs and one run: the run v2 says, in 1.3.1 words', async () => {
    const one = await call('GET', `/api/v1/runs/${run}`);
    expect(one.statusCode, one.body).toBe(200);
    expectShape('Run', one.json());
    const v2 = (await call('GET', `/api/v2/runs/${run}`)).json();
    expect(one.json().config).toEqual(v2.operation);
    expect(one.json()).toMatchObject({ id: v2.id, number: v2.number, state: v2.state });
    const list = await call('GET', `/api/v1/runs?config=${config}`);
    expect(list.statusCode, list.body).toBe(200);
    expectShape('Run', list.json(), true);
    expect(list.json().map((r: { id: string }) => r.id)).toEqual([run]);
    // An unknown configuration is refused, never widened to every run.
    const unknown = await call('GET', '/api/v1/runs?config=nothing-here');
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json().field).toBe('config');
  });

  it("a run's view, approvals, hosts and output", async () => {
    const view = await call('GET', `/api/v1/runs/${run}/view`);
    expect(view.statusCode, view.body).toBe(200);
    expectShape('runView', view.json());
    const approvals = await call('GET', `/api/v1/runs/${run}/approvals`);
    expect(approvals.statusCode, approvals.body).toBe(200);
    expectShape('Gate', approvals.json(), true);
    const hosts = await call('GET', `/api/v1/runs/${run}/hosts`);
    expect(hosts.statusCode, hosts.body).toBe(200);
    expectShape('runHosts', hosts.json());
    const output = await call('GET', `/api/v1/runs/${run}/output`);
    expect(output.statusCode).toBe(200);
  });

  it("a run's events: its record in 1.3.1 words", async () => {
    const reply = await call('GET', `/api/v1/runs/${run}/events`);
    expect(reply.statusCode).toBe(200);
    expect(reply.headers.deprecation).toBe('true');
    const record = /event: run\ndata: (.*)\n/.exec(reply.body)?.[1];
    expect(record).toBeDefined();
    expectShape('Run', JSON.parse(record ?? 'null'));
    expect(reply.body).toMatch(/event: end\n/);
  });

  it('a published operation started at /actions/:id/run, watched as ActionProgress', async () => {
    const publish = await call('PUT', `/api/v2/operations/${config}/publication`, {
      title: 'Say hello',
      summary: 'Says hello to the edge.',
      asked: [],
      mode: 'check',
    });
    expect(publish.statusCode, publish.body).toBe(200);
    const started = await call('POST', `/api/v1/actions/${config}/run`, { inputs: {} });
    expect(started.statusCode, started.body).toBe(201);
    expectShape('actionRunStarted', started.json());
    published = started.json().id;
    const progress = await call('GET', `/api/v1/actions/runs/${published}`);
    expect(progress.statusCode, progress.body).toBe(200);
    expectShape('ActionProgress', progress.json());
    expect(progress.json().action).toMatchObject({ id: config, title: 'Say hello' });
    await finish(published);
    const events = await call('GET', `/api/v1/actions/runs/${published}/events`);
    expect(events.statusCode).toBe(200);
    const said = /event: progress\ndata: (.*)\n/.exec(events.body)?.[1];
    expectShape('ActionProgress', JSON.parse(said ?? 'null'));
  });

  it('every route of the facade was asked here', () => {
    expect(FACADE.map((r) => r.key).sort()).toEqual(
      fixture<{ routes: { method: string; path: string }[] }>('v1-facade.json')
        .routes.map((r) => `${r.method} ${r.path}`)
        .sort(),
    );
  });
});
