// R1T6-2: two people save one form of settings. A save made on settings somebody else has changed
// since is refused with what they are now, and changes nothing; one without `was` works as before;
// two partial changes at the same moment are both kept.
// R1T6-10: "Update to latest" says which fields the form loses.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/server/app';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { ProjectSync } from '../../src/server/projects/sync';
import { RunQueue } from '../../src/server/runs/queue';
import { Schedules } from '../../src/server/schedules/schedules';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { WorkerRegistry } from '../../src/server/workers/registry';

const root = mkdtempSync(join(tmpdir(), 'afs-since-'));
const PASSWORD = 'correct horse battery staple';
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const FILE = 'flows/scoped/scoped.flow.yaml';
const FLOW = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8')
  .replace('  key: hello', '  key: scoped')
  .replace('      targets: true\n', '      targets: true\n    tag:\n      type: string\n');

let database: Database;
let app: FastifyInstance;
let dana: string;
let project: string;
let config: string;

// biome-ignore lint/suspicious/noExplicitAny: answers of many routes, read by the tests
type Answer = { status: number; body: any };
async function call(method: string, url: string, body?: unknown): Promise<Answer> {
  const reply = await app.inject({
    method: method as 'GET',
    url: `/api/v2${url}`,
    headers: {
      cookie: dana ?? '',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
  return { status: reply.statusCode, body: reply.body ? reply.json() : undefined };
}
async function made(url: string, body: unknown, method = 'POST') {
  const answer = await call(method, url, body);
  expect(answer.status, JSON.stringify(answer.body)).toBeLessThan(300);
  return answer.body;
}
/** Refused, with what is another now; what was sent is not saved. */
const refusedWith = (answer: Answer, now: Record<string, unknown>) => {
  expect(answer.status, JSON.stringify(answer.body)).toBe(409);
  expect(answer.body).toMatchObject({ error: 'changed_since' });
  expect(answer.body.now).toEqual(now);
};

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
    schedules: new Schedules({ db: database.db, git, sync, queue, log }),
    workers: new WorkerRegistry(database.db, { version: '0.0.0-test', builtInSlots: 1 }),
  });
  await createUser(database.db, {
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
  await made('/workspaces', { key: 'net', name: 'Network' });
  project = (await made('/workspaces/net/projects', { key: 'edge', name: 'Edge', sample: 'hello' }))
    .id;
  await made(`/projects/${project}/files`, {
    changes: [
      { op: 'write', path: FILE, text: FLOW },
      { op: 'write', path: 'scope.ini', text: '[edge]\nfw-01\nfw-02\n' },
    ],
  });
  config = (
    await made(`/projects/${project}/operations`, {
      name: 'Reload',
      flowFile: FILE,
      mode: 'check',
      inventory: 'scope.ini',
      inputs: { devices: ['fw-01'], tag: 'night' },
    })
  ).id;
});
afterAll(async () => {
  await app.close();
  await database.close();
  rmSync(root, { recursive: true, force: true });
});

const op = (more = '') => `/operations/${config}${more}`;
const FORM = {
  title: 'Reload a firewall',
  summary: 'Reloads one edge firewall.',
  asked: [
    { name: 'devices', label: 'Firewall' },
    { name: 'tag', label: 'Tag' },
  ],
  mode: 'check',
  scope: null as null | { allow: string[]; max: number },
  enabled: true,
};
const publication = async () => (await call('GET', op('/publication'))).body.publication;

describe('a save made on settings changed since (R1T6-2)', () => {
  it("an operation's form keeps the scope and Off somebody else set", async () => {
    const first = await call('PUT', op('/publication'), { ...FORM, was: { title: null } });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    // Published by someone else meanwhile: a second "Publish it" does not go over it.
    refusedWith(await call('PUT', op('/publication'), { ...FORM, was: { title: null } }), {
      title: FORM.title,
    });

    const scope = { allow: ['edge'], max: 1 };
    await made(op('/publication'), { ...FORM, scope, enabled: false, was: FORM }, 'PUT');
    refusedWith(
      await call('PUT', op('/publication'), { ...FORM, summary: 'Reloads a firewall.', was: FORM }),
      { scope, enabled: false },
    );
    expect(await publication()).toMatchObject({ scope, enabled: false, summary: FORM.summary });

    // An older client sends no `was`: it saves, and what it does not name stays as it is.
    const { scope: _scope, enabled: _enabled, ...old } = FORM;
    const kept = await made(op('/publication'), { ...old, summary: 'Reloads it.' }, 'PUT');
    expect(kept).toMatchObject({ scope, enabled: false, summary: 'Reloads it.' });
    await made(op('/publication'), FORM, 'PUT');
  });

  it('an operation keeps the limit and "needs passing scenarios" somebody else set', async () => {
    const was = { name: 'Reload', limit: null, requireScenarios: null };
    await made(op(), { limit: 'fw-01', requireScenarios: true, was }, 'PATCH');
    const stale = { name: 'Reload one', limit: null, requireScenarios: false };
    refusedWith(await call('PATCH', op(), { ...stale, was }), {
      limit: 'fw-01',
      requireScenarios: true,
    });
    expect((await call('GET', op())).body).toMatchObject({
      name: 'Reload',
      limit: 'fw-01',
      requireScenarios: true,
    });
    // Without `was`, and naming one setting: only that one changes.
    expect(await made(op(), { description: 'At night' }, 'PATCH')).toMatchObject({
      description: 'At night',
      limit: 'fw-01',
    });
  });

  it('two partial changes at the same moment are both kept', async () => {
    await Promise.all([
      made(op(), { limit: 'fw-02' }, 'PATCH'),
      made(op(), { description: 'By day' }, 'PATCH'),
      made(op(), { name: 'Reload both' }, 'PATCH'),
    ]);
    expect((await call('GET', op())).body).toMatchObject({
      limit: 'fw-02',
      description: 'By day',
      name: 'Reload both',
    });
  });

  it('a schedule keeps the mode and the inputs somebody else set', async () => {
    const at = op('/schedules');
    const s = await made(at, { name: 'Nightly', kind: 'cron', cron: '0 3 * * *', mode: 'real' });
    const was = { name: 'Nightly', mode: 'real', inputs: {}, onceAt: null };
    const now = { mode: 'check', inputs: { devices: 'fw-01' } };
    await made(`${at}/${s.id}`, { ...now, was }, 'PATCH');
    refusedWith(
      await call('PATCH', `${at}/${s.id}`, { name: 'Each night', mode: 'real', inputs: {}, was }),
      now,
    );
    await Promise.all([
      made(`${at}/${s.id}`, { overlap: 'queue' }, 'PATCH'),
      made(`${at}/${s.id}`, { enabled: false }, 'PATCH'),
    ]);
    expect((await call('GET', at)).body[0]).toMatchObject({
      name: 'Nightly',
      ...now,
      overlap: 'queue',
      enabled: false,
    });
  });

  it('a person, a group and its members keep what somebody else took away', async () => {
    const omar = await made('/users', {
      login: 'omar',
      name: 'Omar',
      password: PASSWORD,
      admin: true,
    });
    await made(`/users/${omar.id}`, { admin: false, was: { admin: true } }, 'PATCH');
    refusedWith(
      await call('PATCH', `/users/${omar.id}`, {
        name: 'Omar Reyes',
        admin: true,
        was: { name: 'Omar', admin: true },
      }),
      { admin: false },
    );
    const group = await made('/groups', { name: 'oncall' });
    const lina = await made('/users', { login: 'lina', name: 'Lina', password: PASSWORD });
    const members = `/groups/${group.id}/members`;
    await made(members, { users: [omar.id], was: { members: [] } }, 'PUT');
    refusedWith(await call('PUT', members, { users: [lina.id], was: { members: [] } }), {
      members: ['omar'],
    });
    expect((await call('GET', `/groups/${group.id}`)).body.members).toEqual(['omar']);
    await made(`/groups/${group.id}`, { name: 'night-shift', was: { name: 'oncall' } }, 'PATCH');
    refusedWith(
      await call('PATCH', `/groups/${group.id}`, {
        name: 'oncall',
        email: 'oncall@example.com',
        was: { name: 'oncall', email: null },
      }),
      { name: 'night-shift' },
    );
  });

  it('a credential, a worker and the sign-in and secret providers do too', async () => {
    const net = (await call('GET', '/workspaces/net')).body.id;
    const cases = [
      {
        make: '/workspaces/net/credentials',
        at: '/credentials',
        input: {
          name: 'Switches',
          kind: 'login',
          fields: { username: 'netops' },
          secret: { password: 'fictional-1' },
        },
        change: { fields: { username: 'readonly' } },
      },
      {
        make: '/admin/workers',
        at: '/admin/workers',
        input: { name: 'edge-1', tags: ['lab'], workspaces: 'all', slots: 2 },
        change: { tags: ['edge', 'lab'] },
      },
      {
        make: '/admin/oidc-providers',
        at: '/admin/oidc-providers',
        input: {
          key: 'sso',
          name: 'Example SSO',
          issuer: 'https://login.example.com/realms/net',
          clientId: 'afs',
          mappings: [{ value: 'flows-admins', admin: true }],
        },
        change: { mappings: [] },
      },
      {
        make: '/admin/ldap-directories',
        at: '/admin/ldap-directories',
        input: {
          key: 'corp',
          name: 'Corp LDAP',
          url: 'ldaps://ldap.example.com:636',
          userBase: 'ou=people,dc=example,dc=com',
          mappings: [{ value: 'flows-admins', admin: true }],
        },
        change: { mappings: [] },
      },
      {
        make: '/admin/secret-providers',
        at: '/admin/secret-providers',
        input: {
          key: 'conjur',
          name: 'Conjur',
          kind: 'conjur',
          settings: { address: 'https://conjur.example.com', account: 'corp', login: 'host/afs' },
          secret: { apiKey: 'fictional-2' },
          workspaces: [net],
        },
        change: { workspaces: [] },
      },
    ];
    for (const { make, at, input, change } of cases) {
      const answer = await made(make, input);
      const id = answer.id ?? answer.worker?.id;
      const [field, value] = Object.entries(change)[0] as [string, unknown];
      const got = (await call('GET', `${at}/${id}`)).body;
      const before = field === 'workspaces' ? got.workspaces : (input as never)[field];
      const was = { name: input.name, [field]: before };
      await made(`${at}/${id}`, { ...change, was }, 'PATCH');
      const stale = await call('PATCH', `${at}/${id}`, { name: 'Renamed', [field]: before, was });
      expect(stale.status, `${at}: ${JSON.stringify(stale.body)}`).toBe(409);
      expect(Object.keys(stale.body.now)).toEqual([field]);
      const now = (await call('GET', `${at}/${id}`)).body;
      expect(now.name, at).toBe(input.name);
      expect(now[field], at).toEqual(value);
      // Without `was`, only what is named changes.
      await made(`${at}/${id}`, { name: 'Renamed' }, 'PATCH');
      const after = (await call('GET', `${at}/${id}`)).body;
      expect([after.name.toLowerCase(), after[field]], at).toEqual(['renamed', value]);
    }
  });
});

describe('an input renamed in the flow (R1T6-10)', () => {
  it('the update says the field the form loses; after it the form says it is not there', async () => {
    const real = await made(op('/publication'), { ...FORM, mode: 'real', follow: false }, 'PUT');
    expect(real.commit).toMatch(/^[0-9a-f]{40}$/);
    const before = (await call('GET', op('/publication/update'))).body;
    expect(before.gone).toBeUndefined();
    await made(`/projects/${project}/files`, {
      changes: [{ op: 'write', path: FILE, text: FLOW.replace('    tag:\n', '    label:\n') }],
    });
    const update = await call('GET', op('/publication/update'));
    expect(update.body).toMatchObject({
      gone: [{ name: 'tag', label: 'Tag' }],
      added: ['label'],
      unused: ['tag'],
    });
    expect((await call('GET', op('/publication'))).body.standing.gone).toBeUndefined();
    await made(op('/publication/update'), { to: update.body.latest });
    expect((await call('GET', op('/publication'))).body.standing.gone).toEqual([
      { name: 'tag', label: 'Tag' },
    ]);
  });
});
