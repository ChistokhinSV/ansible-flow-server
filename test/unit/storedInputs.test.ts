// AFS-400: an operation stores a secret input: written by rw, never read back, used by
// a launch that gives none of its own (as a schedule's or an action's does), masked in what is
// shown, forgotten on request and gone with the configuration.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/server/app';
import { listAudit } from '../../src/server/audit/store';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { LaunchConfigs } from '../../src/server/launch/configs';
import { prepareLaunch } from '../../src/server/launch/prepare';
import { openStoredInputs } from '../../src/server/launch/storedInputs';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { ProjectSync } from '../../src/server/projects/sync';
import { RunQueue } from '../../src/server/runs/queue';
import { rotate } from '../../src/server/secrets/credentials';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { grant } from './helpers/grant';

const root = mkdtempSync(join(tmpdir(), 'afs-stored-inputs-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const PASSWORD = 'correct horse battery staple';
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
// The smallest flow with a required input whose name says it is secret, and one that is not.
const FLOW = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8')
  .replace('  key: hello', '  key: token')
  .replace(
    '    devices:',
    '    api_token:\n      type: string\n      required: true\n    site:\n      type: string\n    devices:',
  );
const FILE = 'flows/token/token.flow.yaml';
const VALUE = 'tok-Zq7-not-shown-anywhere';

let database: Database;
let app: FastifyInstance;
let queue: RunQueue;
let git: Git;
let sync: ProjectSync;
let dana: string;
let omar: string;
let lina: string;
let project: { id: string };
let config: string;

function call(
  cookie: string,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  body?: unknown,
) {
  return app.inject({
    method,
    url,
    headers: { cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
}

beforeAll(async () => {
  database = openDatabase({ kind: 'sqlite', file: ':memory:' });
  await migrate(database.db as never);
  const log = createLogger({ level: 'error', format: 'json', write: () => undefined });
  git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
  sync = new ProjectSync(database.db, git, log);
  queue = new RunQueue(database.db, database.kind, key, { maxRuns: 5, perProject: 5 });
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
  omar = await signIn('omar', false);
  lina = await signIn('lina', false);
  await call(dana, 'POST', '/api/v2/workspaces', { key: 'net', name: 'Network' });
  await grant(database.db, 'net', 'omar', 'rw');
  await grant(database.db, 'net', 'lina', 'operator');
  project = (
    await call(dana, 'POST', '/api/v2/workspaces/net/projects', {
      key: 'edge',
      name: 'Edge',
      sample: 'hello',
    })
  ).json();
  const saved = await call(omar, 'POST', `/api/v2/projects/${project.id}/files`, {
    changes: [{ op: 'write', path: FILE, text: FLOW }],
  });
  expect(saved.statusCode, saved.body).toBe(201);
  const made = await call(omar, 'POST', `/api/v2/projects/${project.id}/operations`, {
    name: 'Token',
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

const at = () => `/api/v2/operations/${config}`;
const field = async (name: string) =>
  ((await call(omar, 'GET', `${at()}/form`)).json().fields as { name: string }[]).find(
    (f) => f.name === name,
  ) as Record<string, unknown>;

describe('stored secret inputs of an operation (AFS-400)', () => {
  it('without one, the secret input is asked at every launch', async () => {
    const check = await call(lina, 'POST', `${at()}/check`, {});
    expect(check.statusCode).toBe(422);
    expect(check.json().problems).toEqual([
      { field: 'api_token', message: 'api_token is required' },
    ]);
    expect((await field('api_token')).stored).toBeUndefined();
  });

  it('stores only a secret input of the flow, for who may change the configuration', async () => {
    const patch = (who: string, storedInputs: unknown) =>
      call(who, 'PATCH', at(), { storedInputs });
    const plain = await patch(omar, { site: 'berlin' });
    expect(plain.statusCode).toBe(400);
    expect(plain.json()).toMatchObject({ field: 'site', message: /not a secret input/ });
    expect((await patch(omar, { nothing: 'x' })).json().message).toMatch(/has no input nothing/);
    expect((await patch(lina, { api_token: VALUE })).statusCode).toBe(403);

    const kept = await patch(omar, { api_token: VALUE });
    expect(kept.statusCode, kept.body).toBe(200);
    // Never read back: not in the answer, the configuration, its form or its list.
    for (const text of [
      kept.body,
      (await call(omar, 'GET', at())).body,
      (await call(omar, 'GET', `${at()}/form`)).body,
      (await call(omar, 'GET', `/api/v2/projects/${project.id}/operations`)).body,
    ])
      expect(text).not.toContain(VALUE);
    expect(await field('api_token')).toMatchObject({ secret: true, stored: true, text: '' });
    // Sealed where it is kept, and the audit log has the name only.
    const rows = await database.db.selectFrom('launch_config_input').selectAll().execute();
    expect(rows.map((r) => [r.config_id, r.name])).toEqual([[config, 'api_token']]);
    expect(JSON.stringify(rows)).not.toContain(VALUE);
    const audit = await listAudit(database.db, { action: 'operation.change' });
    expect(audit.entries[0]?.detail).toMatchObject({ stored: ['api_token'], forgotten: [] });
    expect(JSON.stringify(audit.entries)).not.toContain(VALUE);
  });

  it('a launch that gives none runs with the stored one, shown as ***', async () => {
    const check = await call(lina, 'POST', `${at()}/check`, {});
    expect(check.statusCode, check.body).toBe(200);
    expect(check.json().launch.inputs).toMatchObject({ api_token: '***' });
    expect(check.body).not.toContain(VALUE);
    // As a schedule or an action prepares it: no request at all.
    const settled = (await new LaunchConfigs(database.db, git).get(config)) as never;
    const prepared = await prepareLaunch({ db: database.db, git, sync, queue }, settled, {}, false);
    expect(prepared.ok && prepared.launch.inputs.api_token).toBe(VALUE);

    const run = await call(lina, 'POST', `${at()}/launch`, {});
    expect(run.statusCode, run.body).toBe(201);
    expect(run.body).not.toContain(VALUE);
    expect((await queue.inputsOf(run.json().id))?.api_token).toBe(VALUE);
    expect((await call(lina, 'GET', `/api/v2/runs/${run.json().id}`)).body).not.toContain(VALUE);

    // One typed at launch wins for that run.
    const own = await call(lina, 'POST', `${at()}/launch`, { inputs: { api_token: 'typed-once' } });
    expect((await queue.inputsOf(own.json().id))?.api_token).toBe('typed-once');
  });

  it('is sealed again when the master key is rotated', async () => {
    const next = newKey();
    const to: MasterKey = { key: next, id: keyId(next), source: 'env' };
    await rotate(database.db, key, to);
    expect(await openStoredInputs(database.db, to, config)).toEqual({ api_token: VALUE });
    // Back to the key the server of this test holds.
    await rotate(database.db, to, key);
    expect((await queue.storedInputs(config)).api_token).toBe(VALUE);
  });

  it('forgets it on request, and with the configuration', async () => {
    const gone = await call(omar, 'PATCH', at(), { storedInputs: { api_token: null } });
    expect(gone.statusCode, gone.body).toBe(200);
    expect((await field('api_token')).stored).toBeUndefined();
    // AFS-533: noted as a start value is, so omar does not approve what schedules run with it.
    const noted = () =>
      database.db
        .selectFrom('setting_change')
        .select(['login', 'setting'])
        .where('object_id', '=', config)
        .where('setting', 'like', 'inputs.%')
        .execute();
    expect(await noted()).toEqual([{ login: 'omar', setting: 'inputs.api_token' }]);
    // Forgetting what was not stored changes nothing.
    await call(omar, 'PATCH', at(), { storedInputs: { other: null } });
    expect(await noted()).toHaveLength(1);
    expect((await call(lina, 'POST', `${at()}/check`, {})).statusCode).toBe(422);

    await call(omar, 'PATCH', at(), { storedInputs: { api_token: VALUE } });
    expect((await call(omar, 'DELETE', at())).statusCode).toBeLessThan(300);
    expect(await database.db.selectFrom('launch_config_input').selectAll().execute()).toEqual([]);
  });
});
