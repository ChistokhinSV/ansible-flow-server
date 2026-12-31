// AFS-437 (test/contract/scope.json): a publication's hard scope holds every path that starts a
// run of its operation; an empty or unclear selection is refused, never read as "all"; someone
// who may change the operation runs outside it only on purpose, and the audit says so.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { scopeProblem } from '../../src/server/actions/scope';
import type { InventoryNames } from '../../src/server/actions/store';
import { readScope } from '../../src/server/actions/types';
import { buildApp } from '../../src/server/app';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { createLogger } from '../../src/server/log';
import { setSmtp } from '../../src/server/notify/settings';
import { Git } from '../../src/server/projects/git';
import { ProjectSync } from '../../src/server/projects/sync';
import { RunQueue } from '../../src/server/runs/queue';
import { Schedules } from '../../src/server/schedules/schedules';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { grant } from './helpers/grant';

const INVENTORY: InventoryNames = {
  hosts: ['fw-01', 'fw-02', 'sw-core-01', 'sw-edge-01'],
  groups: {
    all: { parents: [], hosts: [] },
    edge: { parents: [], hosts: ['fw-01', 'fw-02'] },
    core: { parents: [], hosts: ['sw-core-01'] },
    access: { parents: [], hosts: ['sw-edge-01'] },
  },
};
const SCOPE = { allow: ['edge'], max: 2 };
const FIELDS = [{ name: 'devices', type: 'host_list' }];
const launch = (devices: string[], more: { limit?: string; typed?: string[] } = {}) => ({
  targets: devices,
  inputs: { devices },
  ...(more.limit ? { limit: more.limit } : {}),
  ...(more.typed ? { typedHosts: { hosts: more.typed } } : {}),
});
const problem = (
  l: ReturnType<typeof launch>,
  scope = SCOPE,
  inv: InventoryNames | undefined = INVENTORY,
) => scopeProblem(scope, l, FIELDS, inv)?.body;

describe('a scope held against what a launch resolves to', () => {
  it('lets a launch inside it through, and names the devices outside it', () => {
    expect(problem(launch(['fw-01']))).toBeUndefined();
    expect(problem(launch(['edge']))).toBeUndefined();
    expect(problem(launch(['fw-01', 'sw-edge-01']))).toMatchObject({
      error: 'outside_scope',
      hosts: ['sw-edge-01'],
    });
    // A group reaching outside is refused by its hosts, not taken on trust by its name.
    expect(problem(launch(['all']))?.hosts).toEqual(['sw-core-01', 'sw-edge-01']);
  });

  it('never reads an empty or unclear selection as allowed', () => {
    expect(problem(launch([]))?.message).toMatch(/names no devices/);
    // The controller is never a device: a run on it alone reaches none.
    expect(problem(launch(['localhost']))?.message).toMatch(/names no devices/);
    expect(problem(launch(['fw-*']))?.message).toMatch(/cannot be checked/);
    expect(problem(launch(['fw-09']))?.message).toMatch(/cannot be checked/);
    expect(scopeProblem(SCOPE, launch(['fw-01']), FIELDS, undefined)?.body.message).toMatch(
      /cannot be read/,
    );
  });

  it('counts the devices; a limit only narrows; typed hosts are held by name', () => {
    expect(problem(launch(['fw-01']), { allow: ['edge'], max: 1 })).toBeUndefined();
    expect(problem(launch(['edge']), { allow: ['edge'], max: 1 })?.message).toMatch(/at most 1/);
    // The limit keeps fw-01 only: sw-edge-01 never runs.
    expect(problem(launch(['fw-01', 'sw-edge-01'], { limit: 'fw-01' }))).toBeUndefined();
    expect(problem(launch(['fw-01'], { typed: ['fw-09'] }))?.hosts).toEqual(['fw-09']);
    expect(
      problem(launch(['fw-01'], { typed: ['fw-09'] }), { allow: ['fw-0?'], max: 5 }),
    ).toBeUndefined();
  });

  it('a limit with a part nobody can read here narrows nothing (AFS-573)', () => {
    const more = (limit: string) => problem(launch(['all'], { limit }))?.hosts;
    expect(more('fw-01')).toBeUndefined();
    expect(problem(launch(['all'], { limit: 'fw-01,' }))).toBeUndefined();
    expect(problem(launch(['fw-01'], { limit: 'all', typed: ['fw-02'] }))).toBeUndefined();
    // Ansible adds what the file names, and who is ungrouped; the last text is a class of letters.
    for (const limit of [
      'fw-01,@hosts.ini',
      'fw-01:@hosts.ini',
      'fw-01 @hosts.ini',
      '@hosts.ini',
      'fw-01,ungrouped',
      'fw-01,fw-*',
      '["fw-01"]',
    ])
      expect(more(limit), limit).toEqual(['sw-core-01', 'sw-edge-01']);
    expect(more('edge:fw-02')).toBeUndefined();
  });

  it('holds names with blanks, slashes and any letters, and IPv6 hosts (AFS-573)', () => {
    const groups = ['Zabbix servers', 'Lab/F5 BIG-IP', 'Köln (alt)'];
    const inventory: InventoryNames = {
      hosts: ['fw-01', 'fw-02', 'sw-01', '2001:db8::7'],
      groups: {
        'Zabbix servers': { parents: [], hosts: ['fw-01'] },
        'Lab/F5 BIG-IP': { parents: [], hosts: ['fw-02'] },
        'Köln (alt)': { parents: [], hosts: ['sw-01'] },
      },
    };
    const allow = [...groups, '2001:db8::7'];
    expect(readScope({ allow, max: 4 })).toEqual({ scope: { allow, max: 4 } });
    const held = (targets: string[], given: string[]) =>
      scopeProblem({ allow: given, max: 4 }, launch(targets), FIELDS, inventory);
    expect(held(allow, allow)).toBeUndefined();
    expect(held(['sw-01'], ['Zabbix servers'])?.body.hosts).toEqual(['sw-01']);
    expect(held(['Zabbix servers'], ['Lab/*'])?.body.hosts).toEqual(['fw-01']);
    expect(held(['fw-01'], ['fw-0?'])).toBeUndefined();
  });

  it('a scope is stored only when it bounds something', () => {
    expect(readScope({ allow: ['edge', ' edge '], max: 2 })).toEqual({
      scope: { allow: ['edge'], max: 2 },
    });
    expect(readScope(null)).toEqual({ scope: null });
    for (const allow of [
      [],
      ['all'],
      ['*'],
      ['fw['],
      ['!edge'],
      ['&edge'],
      ['~fw'],
      ['edge:core'],
      ['a;b'],
      ['a\'b"'],
    ])
      expect(readScope({ allow, max: 2 })).toHaveProperty('error');
    expect(readScope({ allow: ['edge'], max: 0 })).toHaveProperty('error');
  });
});

const root = mkdtempSync(join(tmpdir(), 'afs-scope-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const PASSWORD = 'correct horse battery staple';
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const FLOW = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8').replace(
  '  key: hello',
  '  key: scoped',
);
const FILE = 'flows/scoped/scoped.flow.yaml';
const INI = '[edge]\nfw-01\nfw-02\n\n[core]\nsw-core-01\n\n[access]\nsw-edge-01\n';

let database: Database;
let app: FastifyInstance;
const cookies: Record<string, string> = {};
let config: string;
let schedules: Schedules;
let queue: RunQueue;

function call(who: string, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown) {
  return app.inject({
    method,
    url,
    headers: {
      cookie: cookies[who] ?? '',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
}

beforeAll(async () => {
  database = openDatabase({ kind: 'sqlite', file: ':memory:' });
  await migrate(database.db as never);
  const log = createLogger({ level: 'error', format: 'json', write: () => undefined });
  const git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
  const sync = new ProjectSync(database.db, git, log);
  queue = new RunQueue(database.db, database.kind, key, { maxRuns: 50, perProject: 50 });
  schedules = new Schedules({ db: database.db, git, sync, queue, log });
  app = buildApp({
    log,
    database,
    instance: 'test',
    masterKey: key,
    runs: queue,
    projects: { git, sync, allowLocal: true },
    schedules,
  });
  for (const [login, admin] of [
    ['dana', true],
    ['lina', false],
    ['omar', false],
  ] as const) {
    await createUser(database.db, { login, name: `${login} Whitfield`, password: PASSWORD, admin });
    const reply = await app.inject({
      method: 'POST',
      url: '/api/v2/session',
      payload: { login, password: PASSWORD },
    });
    cookies[login] =
      /afs_session=[^;]*/.exec([reply.headers['set-cookie']].flat().join(';'))?.[0] ?? '';
  }
  await call('dana', 'POST', '/api/v2/workspaces', { key: 'net', name: 'Network' });
  await grant(database.db, 'net', 'lina', 'operator');
  const project = (
    await call('dana', 'POST', '/api/v2/workspaces/net/projects', {
      key: 'edge',
      name: 'Edge',
      sample: 'hello',
    })
  ).json();
  const saved = await call('dana', 'POST', `/api/v2/projects/${project.id}/files`, {
    changes: [
      { op: 'write', path: FILE, text: FLOW },
      { op: 'write', path: 'scope.ini', text: INI },
      { op: 'write', path: 'grown/hosts.ini', text: INI },
      {
        op: 'write',
        path: 'grown/more.yml',
        text: 'plugin: ansible.builtin.constructed\ngroups: {found: "true"}\n',
      },
    ],
  });
  expect(saved.statusCode, saved.body).toBe(201);
  const made = await call('dana', 'POST', `/api/v2/projects/${project.id}/operations`, {
    name: 'Scoped',
    flowFile: FILE,
    mode: 'check',
    inventory: 'scope.ini',
    inputs: { devices: ['fw-01'] },
  });
  expect(made.statusCode, made.body).toBe(201);
  config = made.json().id;
  const published = await call('dana', 'PUT', `/api/v2/operations/${config}/publication`, {
    title: 'Reload a firewall',
    summary: 'Reloads one edge firewall.',
    asked: [{ name: 'devices', label: 'Firewall' }],
    mode: 'check',
    // Retired: taken from older pages, and ignored.
    runOnOpen: true,
    scope: SCOPE,
  });
  expect(published.statusCode, published.body).toBe(200);
  const granted = await call('dana', 'POST', `/api/v2/operations/${config}/publication/grants`, {
    user: 'omar',
  });
  expect(granted.statusCode, granted.body).toBe(201);
});
afterAll(async () => {
  await app.close();
  await database.close();
});

const published = () => `/api/v2/operations/published/${config}`;
const op = () => `/api/v2/operations/${config}`;

describe('a publication with a scope (AFS-437)', () => {
  it('keeps its scope and never runs a link on opening', async () => {
    const got = (await call('dana', 'GET', `${op()}/publication`)).json();
    expect(got.publication).toMatchObject({ scope: SCOPE, runOnOpen: false });
    // A page that does not know scopes never clears one.
    const kept = await call('dana', 'PUT', `${op()}/publication`, {
      title: 'Reload a firewall',
      summary: 'Reloads one edge firewall.',
      asked: [{ name: 'devices', label: 'Firewall' }],
      mode: 'check',
    });
    expect(kept.json().scope).toEqual(SCOPE);
  });

  it('offers only names inside it to who is held to it; an editor sees all, and the scope (AFS-447)', async () => {
    const offered = (await call('omar', 'GET', `${published()}/hosts`)).json();
    expect(offered.hosts).toEqual(['fw-01', 'fw-02']);
    expect(offered.groups).toEqual(['edge']);
    expect(offered.scope).toEqual(SCOPE);
    const lina = (await call('lina', 'GET', `${op()}/hosts`)).json();
    expect(lina.hosts).toEqual(['fw-01', 'fw-02']);
    const dana = (await call('dana', 'GET', `${op()}/hosts`)).json();
    expect(dana.hosts).toEqual(['fw-01', 'fw-02', 'sw-core-01', 'sw-edge-01']);
    expect(dana.scope).toEqual(SCOPE);
  });

  it('is not saved when only the controller is in it; an old one still holds (AFS-573)', async () => {
    const put = (allow: string[]) =>
      call('dana', 'PUT', `${op()}/publication`, {
        title: 'Reload a firewall',
        summary: 'Reloads one edge firewall.',
        asked: [{ name: 'devices', label: 'Firewall' }],
        mode: 'check',
        scope: { allow, max: 2 },
      });
    for (const allow of [['localhost'], ['127.0.0.1', '::1']]) {
      const reply = await put(allow);
      expect(reply.statusCode, reply.body).toBe(400);
      expect(reply.json()).toMatchObject({
        field: 'scope',
        message: expect.stringMatching(/is the controller, not a device/),
      });
    }
    expect((await put(['edge', 'localhost'])).statusCode).toBe(200);
    expect((await put(SCOPE.allow)).json().scope).toEqual(SCOPE);
    const scope = (allow: string[]) =>
      database.db
        .updateTable('launch_config')
        .set({ form_scope: JSON.stringify({ allow, max: 2 }) })
        .where('id', '=', config)
        .execute();
    await scope(['localhost']);
    const run = await call('omar', 'POST', `${published()}/run`, { inputs: { devices: 'fw-01' } });
    expect(run.json(), run.body).toMatchObject({ error: 'outside_scope' });
    await scope(SCOPE.allow);
  });

  it('refuses a published run outside it before anything is queued, and runs one inside', async () => {
    const before = await database.db.selectFrom('run').select('id').execute();
    for (const devices of ['sw-edge-01', 'all', 'fw-*']) {
      const run = await call('omar', 'POST', `${published()}/run`, { inputs: { devices } });
      expect(run.statusCode, run.body).toBe(409);
      expect(run.json().error).toBe('outside_scope');
      const check = await call('omar', 'POST', `${published()}/check`, { inputs: { devices } });
      expect(check.json().error).toBe('outside_scope');
    }
    expect(await database.db.selectFrom('run').select('id').execute()).toEqual(before);
    const run = await call('omar', 'POST', `${published()}/run`, {
      inputs: { devices: 'fw-01,fw-02' },
    });
    expect(run.statusCode, run.body).toBe(201);
  });

  it('holds a direct launch too; only someone who may change the operation goes outside, audited', async () => {
    const outside = { inputs: { devices: 'sw-core-01' } };
    const refused = await call('lina', 'POST', `${op()}/launch`, outside);
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json()).toMatchObject({ error: 'outside_scope', hosts: ['sw-core-01'] });
    const confirmed = await call('lina', 'POST', `${op()}/launch`, {
      ...outside,
      engineering: true,
    });
    expect(confirmed.statusCode, confirmed.body).toBe(403);
    // Dana may change it, but even she is held without saying so.
    expect((await call('dana', 'POST', `${op()}/launch`, outside)).statusCode).toBe(409);
    const engineering = await call('dana', 'POST', `${op()}/launch`, {
      ...outside,
      engineering: true,
    });
    expect(engineering.statusCode, engineering.body).toBe(201);
    const entry = await database.db
      .selectFrom('audit_entry')
      .select('detail_json')
      .where('action', '=', 'run.launch')
      .where('result', '=', 'ok')
      .orderBy('at', 'desc')
      .executeTakeFirstOrThrow();
    expect(JSON.parse(entry.detail_json ?? '{}')).toMatchObject({ engineering: true });
    // AFS-591: a run inside the scope is held to it, and one meant not to be is not.
    const inside = { inputs: { devices: 'fw-01' } };
    const scopes = async (more: object) => {
      const made = await call('dana', 'POST', `${op()}/launch`, { ...inside, ...more });
      expect(made.statusCode, made.body).toBe(201);
      const rows = await database.db.selectFrom('run').select(['id', 'plan_json']).execute();
      return JSON.parse(rows.find((r) => made.body.includes(r.id))?.plan_json ?? '{}').scope;
    };
    expect(await scopes({})).toBeInstanceOf(Array);
    expect(await scopes({ engineering: true })).toBeUndefined();
  });

  it('a limit does not hide the devices of a launch that starts nothing (AFS-573)', async () => {
    const runs = async () => (await database.db.selectFrom('run').select('id').execute()).length;
    const before = await runs();
    for (const limit of ['fw-01,@scope.ini', 'fw-01:@scope.ini', '@scope.ini', 'fw-01,ungrouped'])
      for (const way of ['launch', 'check']) {
        const got = await call('lina', 'POST', `${op()}/${way}`, {
          inputs: { devices: 'all' },
          limit,
        });
        expect(await runs(), `${way} ${limit}`).toBe(before);
        expect(got.statusCode, got.body).toBe(/@/.test(limit) ? 422 : 409);
      }
    const held = { inputs: { devices: 'all' }, limit: 'fw-01' };
    const run = await call('lina', 'POST', `${op()}/launch`, held);
    expect(run.statusCode, run.body).toBe(201);
  });

  it('runs a run again only inside the scope it has now', async () => {
    const first = await call('lina', 'POST', `${op()}/launch`, { inputs: { devices: 'fw-01' } });
    expect(first.statusCode, first.body).toBe(201);
    const stopped = await call('lina', 'POST', `/api/v2/runs/${first.json().id}/cancel`, {});
    expect(stopped.statusCode, stopped.body).toBeLessThan(300);
    await database.db
      .updateTable('launch_config')
      .set({ form_scope: JSON.stringify({ allow: ['core'], max: 1 }) })
      .where('id', '=', config)
      .execute();
    const again = await call('lina', 'POST', `/api/v2/runs/${first.json().id}/relaunch`, {});
    expect(again.statusCode, again.body).toBe(409);
    expect(again.json()).toMatchObject({ error: 'outside_scope', hosts: ['fw-01'] });
    await database.db
      .updateTable('launch_config')
      .set({ form_scope: JSON.stringify(SCOPE) })
      .where('id', '=', config)
      .execute();
  });

  it('refuses a schedule set outside the scope, and a fire once the scope moved', async () => {
    const at = `${op()}/schedules`;
    const outside = await call('dana', 'POST', at, {
      name: 'Nightly',
      kind: 'cron',
      cron: '0 3 * * *',
      inputs: { devices: 'sw-core-01' },
    });
    expect(outside.statusCode, outside.body).toBe(400);
    expect(outside.json().message).toMatch(/outside this operation's scope/);
    const inside = await call('dana', 'POST', at, {
      name: 'Nightly',
      kind: 'cron',
      cron: '0 3 * * *',
      inputs: { devices: 'fw-01' },
    });
    expect(inside.statusCode, inside.body).toBe(201);
    const id = inside.json().id as string;
    await database.db
      .updateTable('launch_config')
      .set({ form_scope: JSON.stringify({ allow: ['core'], max: 1 }) })
      .where('id', '=', config)
      .execute();
    await database.db
      .updateTable('schedule')
      .set({ next_at: new Date(Date.now() - 1000).toISOString() })
      .where('id', '=', id)
      .execute();
    await schedules.tick();
    const fired = (await call('dana', 'GET', at)).json()[0];
    expect(fired.last).toMatchObject({
      result: 'refused',
      detail: expect.stringMatching(/outside this operation's scope/),
    });
    expect(
      await database.db.selectFrom('run').select('id').where('schedule_id', '=', id).execute(),
    ).toEqual([]);
    await database.db
      .updateTable('launch_config')
      .set({ form_scope: JSON.stringify(SCOPE) })
      .where('id', '=', config)
      .execute();
  });

  it('a start on all hosts says which input to fill in, in a schedule too (AFS-572)', async () => {
    const reply = await call('dana', 'POST', `${op()}/schedules`, {
      name: 'All of them',
      kind: 'cron',
      cron: '0 3 * * *',
      inputs: { devices: 'all' },
    });
    expect(reply.statusCode, reply.body).toBe(400);
    expect(reply.json().message).toMatch(
      /scope \(.*\)\. Fill in devices with devices of the scope/,
    );
  });

  it('says that no mail server is set, to who reads whom its runs tell (AFS-572)', async () => {
    expect((await call('dana', 'GET', op())).json().noMail).toBe(true);
    await setSmtp(database.db, key, {
      host: 'mail.example.com',
      port: 25,
      security: 'none',
      from: 'afs@example.com',
    } as never);
    expect((await call('dana', 'GET', op())).json().noMail).toBeUndefined();
  });

  it('a saved flow names the published operation that still runs the old commit (AFS-575)', async () => {
    const row = () =>
      database.db
        .selectFrom('launch_config')
        .select(['project_id', 'name'])
        .where('id', '=', config)
        .executeTakeFirstOrThrow();
    const { project_id: project, name } = await row();
    const save = async (title: string) => {
      const drafts = `/api/v2/projects/${project}/drafts?path=${FILE}`;
      const id = (await call('dana', 'POST', drafts)).json().id as string;
      const node = /- id: (\S+)[\s\S]*?type: task/.exec(FLOW)?.[1];
      const changed = await call('dana', 'POST', `/api/v2/drafts/${id}/commands`, {
        command: { kind: 'updateNode', id: node, patch: { title } },
      });
      expect(changed.statusCode, changed.body).toBe(200);
      const saved = await call('dana', 'POST', `/api/v2/drafts/${id}/save`, {});
      expect(saved.statusCode, saved.body).toBe(200);
      return saved.json() as { commit: string; stillOn?: unknown };
    };
    // It follows the branch: the save reaches it, and nothing is said.
    const first = await save('Say hello');
    expect(first.stillOn).toBeUndefined();
    await database.db
      .updateTable('launch_config')
      .set({ form_commit: first.commit })
      .where('id', '=', config)
      .execute();
    expect((await save('Say hello again')).stillOn).toEqual([{ name, commit: first.commit }]);
    await database.db
      .updateTable('launch_config')
      .set({ form_commit: null })
      .where('id', '=', config)
      .execute();
  });

  it('lists the publications with no scope for an administrator', async () => {
    const report = (await call('dana', 'GET', '/api/v2/upgrade-report')).json();
    expect(report.unscoped).toEqual([]);
    await call('dana', 'PUT', `${op()}/publication`, {
      title: 'Reload a firewall',
      summary: 'Reloads one edge firewall.',
      asked: [{ name: 'devices', label: 'Firewall' }],
      mode: 'check',
      scope: null,
    });
    const after = (await call('dana', 'GET', '/api/v2/upgrade-report')).json();
    expect(after.unscoped).toEqual([
      expect.objectContaining({ operation: config, title: 'Reload a firewall', owner: 'dana' }),
    ]);
  });

  it('a count the server cannot check goes with the run, however it starts (AFS-573)', async () => {
    const project = (await call('dana', 'GET', op())).json().project;
    const made = await call('dana', 'POST', `/api/v2/projects/${project}/operations`, {
      name: 'Counted',
      flowFile: FILE,
      mode: 'check',
      inventory: 'grown',
      inputs: { devices: ['fw-01'] },
    });
    expect(made.statusCode, made.body).toBe(201);
    const at = made.json().id;
    const put = await call('dana', 'PUT', `/api/v2/operations/${at}/publication`, {
      title: 'Reload one firewall',
      summary: 'Reloads one firewall.',
      asked: [{ name: 'devices', label: 'Firewall', max: 1 }],
      mode: 'check',
    });
    expect(put.statusCode, put.body).toBe(200);
    await call('dana', 'POST', `/api/v2/operations/${at}/publication/grants`, { user: 'omar' });
    /** What a worker gets: every other queued run is taken first. */
    const jobOf = async (id: string) => {
      for (;;) {
        const job = await queue.claim('w');
        if (!job || job.run.id === id) return job;
      }
    };
    const ways: [string, string, string][] = [
      ['omar', `/api/v2/operations/published/${at}`, 'run'],
      ['lina', `/api/v2/operations/${at}`, 'launch'],
    ];
    const counted = [{ label: 'Firewall', names: ['found'], max: 1 }];
    let last = '';
    for (const [who, url, way] of ways) {
      const check = await call(who, 'POST', `${url}/check`, { inputs: { devices: 'found' } });
      expect(check.json().plan.atMost, way).toEqual(counted);
      const run = await call(who, 'POST', `${url}/${way}`, {
        inputs: { devices: 'found' },
        expect: check.json().expect,
      });
      expect(run.statusCode, run.body).toBe(201);
      last = run.json().id;
      const job = await jobOf(last);
      expect(job?.atMost, way).toEqual(counted);
      await queue.finish(last, job?.token as string, 'failed', 'Stopped');
    }
    const again = await call('dana', 'POST', `/api/v2/runs/${last}/relaunch`, {});
    expect(again.statusCode, again.body).toBe(201);
    expect((await jobOf(again.json().id))?.atMost).toEqual(counted);
  });
});
