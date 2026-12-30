// `devices` of a launch holds the run to those devices, on every way that starts one, or the
// launch is refused: a run asked for one device must never change the others.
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
import { narrowed } from '../../src/server/launch/narrowed';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { ProjectSync } from '../../src/server/projects/sync';
import { RunQueue } from '../../src/server/runs/queue';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';

const root = mkdtempSync(join(tmpdir(), 'afs-devices-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const PASSWORD = 'correct horse battery staple';
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const FLOW = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8').replace(
  '  key: hello',
  '  key: plain',
);
const FILE = 'flows/plain/plain.flow.yaml';
const HOSTS = `all:
  children:
    edge:
      hosts:
        fw-01:
        fw-02:
        fw-03:
    core:
      hosts:
        sw-core-01:
`;
const SITE = `- name: Say hello
  hosts: "{{ afd_hosts }}"
  gather_facts: false
  tasks:
    - ansible.builtin.debug:
        msg: hello
`;

let database: Database;
let app: FastifyInstance;
let queue: RunQueue;
let dana: string;
let token: string;
let link: string;
let project: string;
let plain: string;
let wrapped: string;

const call = (
  method: 'POST' | 'PUT' | 'GET',
  url: string,
  body?: unknown,
  headers: Record<string, string> = { cookie: dana },
) =>
  app.inject({
    method,
    url,
    headers: {
      ...headers,
      ...(headers.authorization ? { 'idempotency-key': `${url}${JSON.stringify(body)}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });

beforeAll(async () => {
  database = openDatabase({ kind: 'sqlite', file: ':memory:' });
  await migrate(database.db as never);
  const log = createLogger({ level: 'error', format: 'json', write: () => undefined });
  const git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
  const sync = new ProjectSync(database.db, git, log);
  queue = new RunQueue(database.db, database.kind, key, { maxRuns: 50, perProject: 50 });
  app = buildApp({
    log,
    database,
    instance: 'test',
    masterKey: key,
    runs: queue,
    projects: { git, sync, allowLocal: true },
  });
  const user = await createUser(database.db, {
    login: 'dana',
    name: 'Dana Whitfield',
    password: PASSWORD,
    admin: true,
  });
  const reply = await app.inject({
    method: 'POST',
    url: '/api/v2/session',
    payload: { login: 'dana', password: PASSWORD },
  });
  dana = /afs_session=[^;]*/.exec([reply.headers['set-cookie']].flat().join(';'))?.[0] ?? '';
  token = (await createToken(database.db, user.id, { name: 'ci' })).token;
  await call('POST', '/api/v2/workspaces', { key: 'net', name: 'Network' });
  project = (
    await call('POST', '/api/v2/workspaces/net/projects', {
      key: 'edge',
      name: 'Edge',
      sample: 'hello',
    })
  ).json().id;
  const saved = await call('POST', `/api/v2/projects/${project}/files`, {
    changes: [
      { op: 'write', path: FILE, text: FLOW },
      { op: 'write', path: 'hosts.yml', text: HOSTS },
      { op: 'write', path: 'site.yml', text: SITE },
    ],
  });
  expect(saved.statusCode, saved.body).toBe(201);
  const made = await call('POST', `/api/v2/projects/${project}/operations`, {
    name: 'Plain',
    flowFile: FILE,
    mode: 'real',
    inventory: 'hosts.yml',
    inputs: { devices: ['edge'] },
  });
  expect(made.statusCode, made.body).toBe(201);
  plain = made.json().id;
  const wraps = await call('POST', `/api/v2/projects/${project}/make-operation`, {
    playbook: 'site.yml',
    inventory: 'hosts.yml',
  });
  expect(wraps.statusCode, wraps.body).toBe(201);
  wrapped = wraps.json().operation.id;
  const published = await call('PUT', `/api/v2/operations/${plain}/publication`, {
    title: 'Say hello',
    summary: 'Says hello.',
    asked: [],
    mode: 'real',
  });
  expect(published.statusCode, published.body).toBe(200);
  const signed = await call('POST', `/api/v2/operations/${plain}/publication/tokens`, {
    name: 'monitoring',
  });
  expect(signed.statusCode, signed.body).toBe(201);
  link = signed.json().token;
});
afterAll(async () => {
  await app.close();
  await database.close();
});

const limitOf = async (id: string): Promise<string[] | null> =>
  JSON.parse(
    (
      await database.db
        .selectFrom('run')
        .select('limit_hosts_json')
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
    ).limit_hosts_json ?? 'null',
  );

describe('devices of a launch', () => {
  it.each(['v1', 'v2'])('holds an ordinary run to them at /api/%s, as its plan says', async (v) => {
    const op = v === 'v1' ? `/api/v1/launch-configs/${plain}` : `/api/v2/operations/${plain}`;
    // v1 keeps the launch for programs; the check is v2's.
    const who: Record<string, string> =
      v === 'v1' ? { authorization: `Bearer ${token}` } : { cookie: dana };
    const check = await call('POST', `/api/v2/operations/${plain}/check`, {
      mode: 'real',
      devices: ['fw-02'],
    });
    expect(check.statusCode, check.body).toBe(200);
    expect(check.json().plan.devices).toEqual(['fw-02']);
    const wide = await call('POST', `/api/v2/operations/${plain}/check`, { mode: 'real' });
    expect(wide.json().plan).not.toHaveProperty('devices');
    expect(wide.json().expect).not.toBe(check.json().expect);
    const body = { mode: 'real', devices: ['fw-02'], expect: check.json().expect };
    const run = await call('POST', `${op}/launch`, body, who);
    expect(run.statusCode, run.body).toBe(201);
    expect(await limitOf(run.json().id)).toEqual(['fw-02']);
    // Without them, as before.
    const all = await call('POST', `${op}/launch`, { mode: 'check' }, who);
    expect(all.statusCode, all.body).toBe(201);
    expect(await limitOf(all.json().id)).toBeNull();
  });

  it('refuses what is not a device of the launch, and starts nothing', async () => {
    const op = `/api/v2/operations/${plain}`;
    const before = await database.db.selectFrom('run').select('id').execute();
    for (const [devices, words, more] of [
      [[], 'devices names no device'],
      [['nope'], 'nope is not among the devices this launch runs on (fw-01, fw-02, fw-03)'],
      [['fw-01', 'sw-core-01'], 'sw-core-01 is not among the devices'],
      [['edge'], 'devices takes names of devices, one each, not edge'],
      [['fw-01, fw-02'], 'devices takes names of devices, one each'],
      [['localhost'], 'localhost is the controller'],
      [['fw-01'], "fw-01 is outside the launch's limit (fw-02)", { limit: 'fw-02' }],
      [['fw-01'], 'its limit is fw-*, a pattern', { limit: 'fw-*' }],
      [['fw-01'], 'it starts on fw-0[2:3], a pattern', { inputs: { devices: 'fw-0[2:3]' } }],
    ] as const)
      for (const way of ['check', 'launch']) {
        const r = await call('POST', `${op}/${way}`, { mode: 'real', devices, ...more });
        expect(r.statusCode, r.body).toBe(422);
        expect(r.json().message).toContain(words);
        expect(r.json().problems[0].field).toBe('devices');
      }
    expect(await database.db.selectFrom('run').select('id').execute()).toEqual(before);
  });

  it('holds a published run and a signed link to them; another device is another run', async () => {
    const at = `/api/v2/operations/published/${plain}`;
    const who = { authorization: `Bearer ${token}` };
    const signed = { authorization: `Bearer ${link}` };
    for (const device of ['fw-01', 'fw-03']) {
      const check = await call('POST', `${at}/check`, { devices: [device] }, who);
      expect(check.statusCode, check.body).toBe(200);
      expect(check.json().plan.devices).toEqual([device]);
      const { expect: seen } = check.json();
      const run = await call('POST', `${at}/run`, { devices: [device], expect: seen }, who);
      expect(run.statusCode, run.body).toBe(201);
      expect(await limitOf(run.json().id)).toEqual([device]);
    }
    const run = await call('POST', `${at}/run`, { devices: ['fw-02'] }, signed);
    expect(run.statusCode, run.body).toBe(201);
    expect(await limitOf(run.json().id)).toEqual(['fw-02']);
    const refused = await call('POST', `${at}/run`, { devices: ['nope'] }, signed);
    expect(refused.statusCode, refused.body).toBe(422);
  });

  it('holds a wrapped playbook to fewer of its devices, also when none was dropped', async () => {
    const op = `/api/v2/operations/${wrapped}`;
    const inputs = { devices: 'edge' };
    const run = await call('POST', `${op}/launch`, { inputs, devices: ['fw-03'] });
    expect(run.statusCode, run.body).toBe(201);
    expect(await limitOf(run.json().id)).toEqual(['fw-03']);
    const wider = await call('POST', `${op}/check`, { inputs, devices: ['fw-01', 'sw-core-01'] });
    expect(wider.statusCode, wider.body).toBe(422);
    expect(wider.json().message).toContain('sw-core-01 is not among the devices');
  });

  it('runs again on those devices only, and says so before', async () => {
    for (const id of [plain, wrapped]) {
      const run = await call('POST', `/api/v2/operations/${id}/launch`, {
        mode: 'check',
        inputs: { devices: 'edge' },
        devices: ['fw-02'],
      });
      expect(run.statusCode, run.body).toBe(201);
      const at = `/api/v2/runs/${run.json().id}`;
      expect((await call('POST', `${at}/cancel`, {})).statusCode).toBeLessThan(300);
      const check = await call('POST', `${at}/relaunch/check`, {});
      expect(check.statusCode, check.body).toBe(200);
      expect(check.json().plan.devices).toEqual(['fw-02']);
      const again = await call('POST', `${at}/relaunch`, {});
      expect(again.statusCode, again.body).toBe(201);
      expect(await limitOf(again.json().id)).toEqual(['fw-02']);
    }
  });
});

describe('devices and the steps with a target of their own', () => {
  const inventory = {
    hosts: ['fw-01', 'fw-02', 'db-01'],
    groups: { db: { hosts: ['db-01'], children: [] } },
    dynamic: false,
    cut: false,
  } as never;
  const base = {
    targets: ['fw-01', 'fw-02'],
    inventory,
    stepDevices: [{ steps: ['Note it'], by: 'target' as const, to: 'db', hosts: ['db-01'] }],
    onController: false,
  };
  it('takes the devices of a step too, and refuses a run whose step would have none', () => {
    expect(narrowed({ ...base, names: ['fw-01', 'db-01'] })).toEqual({
      devices: ['fw-01', 'db-01'],
      limitHosts: ['fw-01', 'db-01'],
    });
    expect(narrowed({ ...base, names: ['fw-01'] })).toEqual({
      problem: 'Note it runs on db-01: name one of those in devices too, or leave devices out',
    });
  });
  it('takes a device whose name has a blank whole, never a group named by a part of it', () => {
    const blank = {
      hosts: ['core 01', 'core-a'],
      groups: { core: { hosts: ['core-a'], children: [] } },
      dynamic: false,
      cut: false,
    } as never;
    const ask = (names: string[]) =>
      narrowed({
        names,
        targets: ['core 01', 'core-a'],
        inventory: blank,
        stepDevices: [],
        onController: false,
      });
    expect(ask(['core 01'])).toEqual({ devices: ['core 01'], limitHosts: ['core 01'] });
    expect(ask(['core 02'])).toHaveProperty('problem');
    expect(ask(['core'])).toHaveProperty('problem');
  });
  it('lets a step on the controller run', () => {
    expect(narrowed({ ...base, stepDevices: [], onController: true, names: ['fw-01'] })).toEqual({
      devices: ['fw-01'],
      limitHosts: ['fw-01', 'localhost'],
    });
  });
  it('refuses a group whose hosts only the run finds, and takes a device named itself', () => {
    const dynamic = { hosts: [], groups: {}, dynamic: true, cut: false } as never;
    const ask = (targets: string[]) =>
      narrowed({
        names: ['fw-01'],
        targets,
        inventory: dynamic,
        stepDevices: [],
        onController: false,
      });
    expect(ask(['edge'])).toMatchObject({
      problem: expect.stringContaining('edge, whose hosts are known only when it runs'),
    });
    expect(ask(['fw-01', 'fw-02'])).toMatchObject({ limitHosts: ['fw-01'] });
  });
});
