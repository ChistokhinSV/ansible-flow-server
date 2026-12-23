// AFS-436 (test/contract/run-plan.json): the plan a launch would run, its fingerprint, and a
// launch that runs only the plan its caller was shown.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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

function call(
  who: { cookie?: string; token?: string },
  method: 'GET' | 'POST',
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
      url: '/api/v1/session',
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
  await call({ cookie: dana }, 'POST', '/api/v1/workspaces', { key: 'net', name: 'Network' });
  await grant(database.db, 'net', 'lina', 'operator');
  const project = (
    await call({ cookie: dana }, 'POST', '/api/v1/workspaces/net/projects', {
      key: 'edge',
      name: 'Edge',
      sample: 'hello',
    })
  ).json();
  const saved = await call({ cookie: dana }, 'POST', `/api/v1/projects/${project.id}/files`, {
    changes: [{ op: 'write', path: FILE, text: FLOW }],
  });
  expect(saved.statusCode, saved.body).toBe(201);
  const made = await call({ cookie: dana }, 'POST', `/api/v1/projects/${project.id}/operations`, {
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

const at = (version = 'v1') => `/api/${version}/operations/${config}`;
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

  it('a real run by a token at v2 says what it expects; v1 and a person need not', async () => {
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
    expect((await call({ token: linaToken }, 'POST', `${at()}/launch`, real)).statusCode).toBe(201);
    expect((await call({ cookie: lina }, 'POST', `${at('v2')}/launch`, real)).statusCode).toBe(201);
    // A check run by a token at v2 needs no expect either.
    expect((await call({ token: linaToken }, 'POST', `${at('v2')}/launch`, BODY)).statusCode).toBe(
      201,
    );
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
