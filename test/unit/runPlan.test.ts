// AFS-436 (test/contract/run-plan.json): the plan a launch would run, its fingerprint, and a
// launch that runs only the plan its caller was shown.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pinChoice } from '../../src/server/actions/routes';
import { buildApp } from '../../src/server/app';
import { createToken } from '../../src/server/auth/tokens';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { canonical, fingerprintOf, type RunPlan } from '../../src/server/launch/plan';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { ProjectSync } from '../../src/server/projects/sync';
import { RunQueue } from '../../src/server/runs/queue';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { grant } from './helpers/grant';

const root = mkdtempSync(join(tmpdir(), 'afs-run-plan-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const PASSWORD = 'correct horse battery staple';
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
// The smallest flow, with a secret input and one that is not.
const FLOW = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8')
  .replace('  key: hello', '  key: planned')
  .replace(
    '    devices:',
    '    api_token:\n      type: string\n    site:\n      type: string\n    devices:',
  );
const FILE = 'flows/planned/planned.flow.yaml';
// Short on purpose: a low-entropy secret must not be hashed into anything shown.
const SECRET = 'pw1';

let database: Database;
let app: FastifyInstance;
let dana: string;
let lina: string;
let linaToken: string;
let config: string;
let projectId: string;

function call(
  who: { cookie?: string; token?: string },
  method: 'GET' | 'POST' | 'PUT' | 'PATCH',
  url: string,
  body?: unknown,
) {
  return app.inject({
    method,
    url,
    headers: {
      ...(who.cookie ? { cookie: who.cookie } : {}),
      ...(who.token ? { authorization: `Bearer ${who.token}` } : {}),
      // A program's run start at v2 carries a key of its own (AFS-435).
      ...(who.token && url.endsWith('/launch') ? { 'idempotency-key': randomUUID() } : {}),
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
  const queue = new RunQueue(database.db, database.kind, key, { maxRuns: 50, perProject: 50 });
  app = buildApp({
    log,
    database,
    instance: 'test',
    masterKey: key,
    runs: queue,
    projects: { git, sync, allowLocal: true },
  });
  const signIn = async (login: string, admin: boolean) => {
    await createUser(database.db, { login, name: `${login} Whitfield`, password: PASSWORD, admin });
    const reply = await app.inject({
      method: 'POST',
      url: '/api/v2/session',
      payload: { login, password: PASSWORD },
    });
    return /afs_session=[^;]*/.exec([reply.headers['set-cookie']].flat().join(';'))?.[0] ?? '';
  };
  dana = await signIn('dana', true);
  lina = await signIn('lina', false);
  const linaId = (
    await database.db
      .selectFrom('user_account')
      .select('id')
      .where('login', '=', 'lina')
      .executeTakeFirstOrThrow()
  ).id;
  linaToken = (await createToken(database.db, linaId, { name: 'ci' })).token;
  await call({ cookie: dana }, 'POST', '/api/v2/workspaces', { key: 'net', name: 'Network' });
  await grant(database.db, 'net', 'lina', 'operator');
  const project = (
    await call({ cookie: dana }, 'POST', '/api/v2/workspaces/net/projects', {
      key: 'edge',
      name: 'Edge',
      sample: 'hello',
    })
  ).json();
  projectId = project.id;
  const saved = await call({ cookie: dana }, 'POST', `/api/v2/projects/${project.id}/files`, {
    changes: [{ op: 'write', path: FILE, text: FLOW }],
  });
  expect(saved.statusCode, saved.body).toBe(201);
  const made = await call({ cookie: dana }, 'POST', `/api/v2/projects/${project.id}/operations`, {
    name: 'Planned',
    flowFile: FILE,
    mode: 'check',
    inventory: 'inventory.ini',
    inputs: { devices: ['localhost'] },
  });
  expect(made.statusCode, made.body).toBe(201);
  config = made.json().id;
});
afterAll(async () => {
  await app.close();
  await database.close();
});

const at = (version = 'v2') => `/api/${version}/operations/${config}`;
const BODY = { inputs: { site: 'berlin', api_token: SECRET } };

describe('the run plan (AFS-436)', () => {
  it('check says the facts it would run with and their fingerprint, the secret as given', async () => {
    const check = await call({ cookie: lina }, 'POST', `${at()}/check`, BODY);
    expect(check.statusCode, check.body).toBe(200);
    const { plan, expect: fingerprint } = check.json() as { plan: RunPlan; expect: string };
    expect(plan).toMatchObject({
      version: 1,
      operation: config,
      mode: 'check',
      targets: ['localhost'],
      inventory: { file: 'inventory.ini' },
      inputs: { site: 'berlin', api_token: 'given' },
    });
    expect(plan.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(fingerprint).toBe(fingerprintOf(plan));
    expect(fingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(check.body).not.toContain(SECRET);
    // The same facts, the same fingerprint; another secret value is still "given".
    const again = await call({ cookie: lina }, 'POST', `${at()}/check`, {
      inputs: { site: 'berlin', api_token: 'another' },
    });
    expect(again.json().expect).toBe(fingerprint);
  });

  it('a launch with the expect it was shown runs, and the run keeps its plan', async () => {
    const shown = (await call({ cookie: lina }, 'POST', `${at()}/check`, BODY)).json();
    const run = await call({ cookie: lina }, 'POST', `${at()}/launch`, {
      ...BODY,
      expect: shown.expect,
    });
    expect(run.statusCode, run.body).toBe(201);
    const row = await database.db
      .selectFrom('run')
      .select('plan_json')
      .where('id', '=', run.json().id)
      .executeTakeFirstOrThrow();
    expect(JSON.parse(row.plan_json ?? 'null')).toEqual(shown.plan);
    expect(row.plan_json).not.toContain(SECRET);
  });

  it('facts that moved since it was shown: 409 with the plan now, and nothing runs', async () => {
    const shown = (await call({ cookie: lina }, 'POST', `${at()}/check`, BODY)).json();
    const runs = async () => (await database.db.selectFrom('run').select('id').execute()).length;
    const before = await runs();
    const moved = await call({ cookie: lina }, 'POST', `${at()}/launch`, {
      inputs: { site: 'paris', api_token: SECRET },
      expect: shown.expect,
    });
    expect(moved.statusCode).toBe(409);
    expect(moved.json()).toMatchObject({
      error: 'plan_changed',
      plan: { inputs: { site: 'paris' } },
    });
    expect(moved.json().expect).not.toBe(shown.expect);
    expect(await runs()).toBe(before);
  });

  it('says where its runs go; a target changed since it was shown is a plan that moved (AFS-449)', async () => {
    const shown = (await call({ cookie: lina }, 'POST', `${at()}/check`, BODY)).json();
    // The server's own route: said by leaving it out.
    expect(shown.plan.workers).toBeUndefined();
    const set = await call({ cookie: dana }, 'PATCH', at(), {
      targets: [{ tags: ['site-a'] }],
    });
    expect(set.statusCode, set.body).toBe(200);
    try {
      const moved = await call({ cookie: lina }, 'POST', `${at()}/launch`, {
        ...BODY,
        expect: shown.expect,
      });
      expect(moved.statusCode).toBe(409);
      expect(moved.json()).toMatchObject({
        error: 'plan_changed',
        plan: { workers: { targets: [{ tags: ['site-a'] }] } },
      });
      expect(moved.json().plan.workers.lastResort).toBeUndefined();
    } finally {
      await call({ cookie: dana }, 'PATCH', at(), { targets: null });
    }
  });

  it('a real run by a token at v2 says what it expects; a person need not; v1 is gone', async () => {
    const real = { ...BODY, mode: 'real' };
    const bare = await call({ token: linaToken }, 'POST', `${at('v2')}/launch`, real);
    expect(bare.statusCode, bare.body).toBe(428);
    expect(bare.json()).toMatchObject({ error: 'plan_expected', plan: { mode: 'real' } });
    const shown = (await call({ token: linaToken }, 'POST', `${at('v2')}/check`, real)).json();
    const ok = await call({ token: linaToken }, 'POST', `${at('v2')}/launch`, {
      ...real,
      expect: shown.expect,
    });
    expect(ok.statusCode, ok.body).toBe(201);
    // AFS-435 part 2b: a launch at v1, which needed no expect, is gone: it never runs.
    expect((await call({ token: linaToken }, 'POST', `${at('v1')}/launch`, real)).statusCode).toBe(
      410,
    );
    expect((await call({ cookie: lina }, 'POST', `${at('v2')}/launch`, real)).statusCode).toBe(201);
    // A check run by a token at v2 needs no expect either.
    expect((await call({ token: linaToken }, 'POST', `${at('v2')}/launch`, BODY)).statusCode).toBe(
      201,
    );
  });
});

describe('a real run asks only what it can wait for (AFS-499)', () => {
  it('an approval inside a subflow: its check and its launch are refused with why; a check run goes', async () => {
    const flat = readFileSync(join(__dirname, '../fixtures/approval.flow.yaml'), 'utf8');
    const [head, rest] = flat.split('  - id: 01JCRBN0000000000000000003\n');
    const [gate, tail] = (rest ?? '').split('  - id: 01JCRBN0000000000000000004\n');
    const inner = (gate ?? '').replace(/^/gm, '      ').trimEnd();
    const nested = [
      head,
      '  - id: 01JCRBN0000000000000000003\n    key: window\n    type: subflow\n    title: Change window\n',
      '    ports: [timeout]\n    subflow:\n      nodes:\n',
      `        - id: 01JCRBN000000000000000000G\n${inner}\n`,
      '      edges: []\n      boundary:\n        in: 01JCRBN000000000000000000G\n        outputs:\n',
      ...Object.entries({ ok_hosts: 'approved', failed_hosts: 'rejected', timeout: 'timeout' }).map(
        ([out, port]) =>
          `          ${out}:\n            - { node: 01JCRBN000000000000000000G, port: ${port} }\n`,
      ),
      `  - id: 01JCRBN0000000000000000004\n${tail}`,
    ]
      .join('')
      .replace('0003, port: approved', '0003, port: ok_hosts')
      .replace('0003, port: rejected', '0003, port: failed_hosts');
    const file = 'flows/nested/nested.flow.yaml';
    const saved = await call({ cookie: dana }, 'POST', `/api/v2/projects/${projectId}/files`, {
      changes: [{ op: 'write', path: file, text: nested }],
    });
    expect(saved.statusCode, saved.body).toBe(201);
    const made = await call({ cookie: dana }, 'POST', `/api/v2/projects/${projectId}/operations`, {
      name: 'Nested',
      flowFile: file,
      mode: 'real',
      inventory: 'inventory.ini',
      inputs: { devices: ['localhost'] },
    });
    expect(made.statusCode, made.body).toBe(201);
    const url = `/api/v2/operations/${made.json().id}`;
    for (const way of ['check', 'launch']) {
      const refused = await call({ cookie: lina }, 'POST', `${url}/${way}`, {});
      expect(refused.statusCode, `${way} ${refused.body}`).toBe(422);
      expect(refused.json().problems).toEqual([
        { message: expect.stringMatching(/cannot wait for a person: .*inside a subflow/) },
      ]);
    }
    const shown = await call({ cookie: lina }, 'POST', `${url}/check`, { mode: 'check' });
    expect(shown.statusCode, shown.body).toBe(200);
    expect(shown.json().plan.approvals).toEqual([
      { title: 'Change window › Approve the change', approvers: ['change-board'] },
    ]);
  });
});

describe('what a run takes from the store is the one shown (AFS-499)', () => {
  it('a credential or a stored secret input replaced since: 409, nothing runs; its runner is not told which', async () => {
    const credential = await call({ cookie: dana }, 'POST', '/api/v2/workspaces/net/credentials', {
      name: 'edge-env',
      kind: 'env',
      secret: { SITE_TOKEN: 'fictional-one' },
    });
    expect(credential.statusCode, credential.body).toBe(201);
    const id = credential.json().id as string;
    const set = await call({ cookie: dana }, 'PATCH', at(), {
      credentials: [id],
      storedInputs: { api_token: 'stored-one' },
    });
    expect(set.statusCode, set.body).toBe(200);
    const body = { inputs: { site: 'berlin' } };
    const look = async () => (await call({ cookie: lina }, 'POST', `${at()}/check`, body)).json();
    try {
      const shown = await look();
      expect(shown.plan).toMatchObject({ credentials: [id], inputs: { api_token: 'stored' } });
      expect((await look()).expect).toBe(shown.expect);
      await new Promise((r) => setTimeout(r, 5));
      const swapped = await call({ cookie: dana }, 'PATCH', `/api/v2/credentials/${id}`, {
        secret: { SITE_TOKEN: 'fictional-two' },
      });
      expect(swapped.statusCode, swapped.body).toBe(200);
      const moved = await call({ cookie: lina }, 'POST', `${at()}/launch`, {
        ...body,
        expect: shown.expect,
      });
      expect(moved.statusCode, moved.body).toBe(409);
      expect(moved.json()).toMatchObject({
        error: 'plan_changed',
        message: expect.stringContaining('credential'),
      });
      const now = await look();
      expect(now.expect).toBe(moved.json().expect);
      await new Promise((r) => setTimeout(r, 5));
      await call({ cookie: dana }, 'PATCH', at(), { storedInputs: { api_token: 'stored-two' } });
      const again = await look();
      expect(again.expect).not.toBe(now.expect);
      expect(JSON.stringify(again)).not.toMatch(/stored-two|fictional-two/);
      const run = await call({ cookie: lina }, 'POST', `${at()}/launch`, {
        ...body,
        expect: again.expect,
      });
      expect(run.statusCode, run.body).toBe(201);
    } finally {
      await call({ cookie: dana }, 'PATCH', at(), {
        credentials: [],
        storedInputs: { api_token: null },
      });
    }
  });
});

describe('the fingerprint', () => {
  it('is of the facts, not of how their keys were ordered; order of devices counts', () => {
    const plan = {
      version: 1,
      operation: 'o1',
      commit: 'c1',
      flow: { file: 'f.flow.yaml', key: 'f', version: 1 },
      mode: 'real',
      targets: ['fw-01', 'sw-edge-01'],
      inputs: { a: 1, b: 2 },
      credentials: [],
      approvals: [],
      realInCheck: [],
    } as RunPlan;
    const shuffled = JSON.parse(
      JSON.stringify({
        ...plan,
        inputs: { b: 2, a: 1 },
        flow: { version: 1, key: 'f', file: 'f.flow.yaml' },
      }),
    ) as RunPlan;
    expect(canonical(shuffled)).toBe(canonical(plan));
    expect(fingerprintOf(shuffled)).toBe(fingerprintOf(plan));
    expect(fingerprintOf({ ...plan, targets: ['sw-edge-01', 'fw-01'] })).not.toBe(
      fingerprintOf(plan),
    );
  });
});

describe('the run plan of Run again and of a published operation (AFS-436)', () => {
  const ended = async () => {
    const run = await call({ cookie: lina }, 'POST', `${at()}/launch`, BODY);
    expect(run.statusCode, run.body).toBe(201);
    await database.db
      .updateTable('run')
      .set({ state: 'succeeded' })
      .where('id', '=', run.json().id)
      .execute();
    return run.json().id as string;
  };

  it('Run again: its check names the run it runs again; it runs only the plan shown', async () => {
    const old = await ended();
    const check = await call({ cookie: lina }, 'POST', `/api/v2/runs/${old}/relaunch/check`, {});
    expect(check.statusCode, check.body).toBe(200);
    const { plan, expect: fingerprint } = check.json();
    expect(plan).toMatchObject({ again: { run: old }, mode: 'check', targets: ['localhost'] });
    expect(check.body).not.toContain(SECRET);
    // Shown a check, sent as a real run: another plan, refused, nothing runs.
    const other = await call({ cookie: lina }, 'POST', `/api/v2/runs/${old}/relaunch`, {
      mode: 'real',
      expect: fingerprint,
    });
    expect(other.statusCode).toBe(409);
    expect(other.json()).toMatchObject({ error: 'plan_changed', plan: { mode: 'real' } });
    const again = await call({ cookie: lina }, 'POST', `/api/v2/runs/${old}/relaunch`, {
      expect: fingerprint,
    });
    expect(again.statusCode, again.body).toBe(201);
    const row = await database.db
      .selectFrom('run')
      .select('plan_json')
      .where('id', '=', again.json().id)
      .executeTakeFirstOrThrow();
    expect(JSON.parse(row.plan_json ?? 'null')).toEqual(plan);
    // AFS-471: one run again of it goes at a time.
    await database.db
      .updateTable('run')
      .set({ state: 'succeeded' })
      .where('id', '=', again.json().id)
      .execute();
    // A real run again by a token at v2 says what it expects.
    const bare = await call({ token: linaToken }, 'POST', `/api/v2/runs/${old}/relaunch`, {
      mode: 'real',
    });
    expect(bare.statusCode, bare.body).toBe(428);
  });

  it('a published operation: its runner sees the plan without credentials, and runs only it', async () => {
    const published = await call({ cookie: dana }, 'PUT', `${at()}/publication`, {
      title: 'Say hello',
      summary: 'Says hello to the lab.',
      asked: [{ name: 'site', label: 'Site' }],
      mode: 'check',
    });
    expect(published.statusCode, published.body).toBe(200);
    await createUser(database.db, {
      login: 'omar',
      name: 'Omar Whitfield',
      password: PASSWORD,
      admin: false,
    });
    const omar = /afs_session=[^;]*/.exec(
      [
        (
          await app.inject({
            method: 'POST',
            url: '/api/v2/session',
            payload: { login: 'omar', password: PASSWORD },
          })
        ).headers['set-cookie'],
      ]
        .flat()
        .join(';'),
    )?.[0] as string;
    const granted = await call({ cookie: dana }, 'POST', `${at()}/publication/grants`, {
      user: 'omar',
    });
    expect(granted.statusCode, granted.body).toBe(201);
    const runAt = `/api/v2/operations/published/${config}`;
    const check = await call({ cookie: omar }, 'POST', `${runAt}/check`, {
      inputs: { site: 'berlin' },
    });
    expect(check.statusCode, check.body).toBe(200);
    expect(check.json().plan).toMatchObject({ inputs: { site: 'berlin' }, mode: 'check' });
    expect(check.json().plan.credentials).toBeUndefined();
    const moved = await call({ cookie: omar }, 'POST', `${runAt}/run`, {
      inputs: { site: 'paris' },
      expect: check.json().expect,
    });
    expect(moved.statusCode).toBe(409);
    expect(moved.json().error).toBe('plan_changed');
    expect(moved.json().plan.credentials).toBeUndefined();
    const run = await call({ cookie: omar }, 'POST', `${runAt}/run`, {
      inputs: { site: 'berlin' },
      expect: check.json().expect,
    });
    expect(run.statusCode, run.body).toBe(201);
    const row = await database.db
      .selectFrom('run')
      .select('plan_json')
      .where('id', '=', run.json().id)
      .executeTakeFirstOrThrow();
    expect(JSON.parse(row.plan_json ?? 'null')).toMatchObject({ inputs: { site: 'berlin' } });
  });
});

// AFS-436: a new publication with real runs runs one commit until "Update to latest".
describe('a pinned publication', () => {
  it('runs the commit it was published at, says what an update brings, and follows only by choice', async () => {
    const made = await call({ cookie: dana }, 'POST', `/api/v2/projects/${projectId}/operations`, {
      name: 'Pinned',
      flowFile: FILE,
      mode: 'check',
      inventory: 'inventory.ini',
      inputs: { devices: ['localhost'] },
    });
    expect(made.statusCode, made.body).toBe(201);
    const op = `/api/v2/operations/${made.json().id}`;
    const settings = {
      title: 'Say hello for real',
      summary: 'Says hello to the lab.',
      asked: [{ name: 'site', label: 'Site' }],
      mode: 'real',
    };
    const published = await call({ cookie: dana }, 'PUT', `${op}/publication`, settings);
    expect(published.statusCode, published.body).toBe(200);
    const first = published.json().commit as string;
    expect(first).toMatch(/^[0-9a-f]{40}$/);
    expect(published.json().follow).toBe(false);

    // The branch moves on; the publication does not.
    const saved = await call({ cookie: dana }, 'POST', `/api/v2/projects/${projectId}/files`, {
      changes: [{ op: 'write', path: 'notes/change.txt', text: 'A later change\n' }],
      message: 'Add a note',
    });
    expect(saved.statusCode, saved.body).toBe(201);
    const runAt = `/api/v2/operations/published/${made.json().id}`;
    const check = await call({ cookie: dana }, 'POST', `${runAt}/check`, {
      inputs: { site: 'berlin' },
    });
    expect(check.statusCode, check.body).toBe(200);
    expect(check.json().plan.commit).toBe(first);

    const update = await call({ cookie: dana }, 'GET', `${op}/publication/update`);
    expect(update.statusCode, update.body).toBe(200);
    const latest = update.json().latest as string;
    expect(latest).not.toBe(first);
    expect(update.json()).toMatchObject({ pinned: first, onBranch: true });
    expect(update.json().commits).toHaveLength(1);
    expect(update.json().files).toEqual([{ file: 'notes/change.txt', change: 'added' }]);
    // Only the commit the person looked at.
    const stale = await call({ cookie: dana }, 'POST', `${op}/publication/update`, {
      to: first,
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ error: 'latest_changed', latest });
    const updated = await call({ cookie: dana }, 'POST', `${op}/publication/update`, {
      to: latest,
    });
    expect(updated.statusCode, updated.body).toBe(200);
    expect(updated.json().commit).toBe(latest);
    // Changing its words keeps its commit.
    const again = await call({ cookie: dana }, 'PUT', `${op}/publication`, {
      ...settings,
      summary: 'Says hello to the lab, again.',
    });
    expect(again.json().commit).toBe(latest);

    // Not in the report while pinned; listed once it follows the branch by choice.
    const before = await call({ cookie: dana }, 'GET', '/api/v2/upgrade-report');
    expect(before.statusCode, before.body).toBe(200);
    expect(before.json().publications).toEqual([]);
    const follows = await call({ cookie: dana }, 'PUT', `${op}/publication`, {
      ...settings,
      follow: true,
    });
    expect(follows.json().commit).toBeUndefined();
    expect(follows.json().follow).toBe(true);
    const report = await call({ cookie: dana }, 'GET', '/api/v2/upgrade-report');
    expect(report.json().publications).toEqual([
      expect.objectContaining({
        operationName: 'Pinned',
        title: 'Say hello for real',
        chosen: true,
        runs: latest,
      }),
    ]);
    // Only administrators read the report.
    expect((await call({ cookie: lina }, 'GET', '/api/v2/upgrade-report')).statusCode).toBe(403);
  });
});

describe('which commit a publication runs once kept', () => {
  const C = 'a'.repeat(40);
  it('one made before pins existed keeps following its branch until someone chooses', () => {
    expect(pinChoice({ mode: 'real' }, { mode: 'real' }, C)).toBeUndefined();
    expect(pinChoice({ mode: 'real' }, { mode: 'real', follow: false }, C)).toEqual({
      commit: C,
      follow: false,
    });
  });
  it('a new one with real runs, or one turned to real runs, is pinned; check runs are not', () => {
    expect(pinChoice(undefined, { mode: 'real' }, C)).toEqual({ commit: C, follow: false });
    expect(pinChoice({ mode: 'check' }, { mode: 'real' }, C)).toEqual({ commit: C, follow: false });
    expect(pinChoice(undefined, { mode: 'check' }, C)).toBeUndefined();
    expect(pinChoice(undefined, { mode: 'real', follow: true }, C)).toEqual({
      commit: null,
      follow: true,
    });
  });
});
