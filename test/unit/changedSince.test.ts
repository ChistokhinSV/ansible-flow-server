// AFS-575: two people save one form of settings. A save made on settings somebody else has changed
// since is refused with what they are now, and changes nothing; one without `was` works as before;
// two partial changes at the same moment are both kept.
// AFS-575: "Update to latest" says which fields the form loses.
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

describe('a save made on settings changed since (AFS-575)', () => {
  it("an operation's form keeps the scope and Off somebody else set", async () => {
    const first = await call('PUT', op('/publication'), { ...FORM, was: { title: null } });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    // Published by someone else meanwhile: a second "Publish it" does not go over it.
    const other = { ...FORM, summary: 'Another one.', was: { title: null } };
    refusedWith(await call('PUT', op('/publication'), other), { title: FORM.title });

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

  it('AFS-575: what is stored already is not refused; less than all of it is', async () => {
    const own = await made(`/projects/${project}/operations`, {
      name: 'Lost answer',
      flowFile: FILE,
      mode: 'check',
      inventory: 'scope.ini',
      inputs: { devices: ['fw-01'] },
    });
    const at = `/operations/${own.id}`;
    // As a form sends them: every setting, one of them changed.
    const was = { name: 'Lost answer', limit: null, description: null };
    const mine = { name: 'Lost answer', limit: ' fw-01 ', description: '' };
    await made(at, { ...mine, was }, 'PATCH');
    expect(await made(at, { ...mine, was }, 'PATCH')).toMatchObject({ limit: 'fw-01' });
    refusedWith(await call('PATCH', at, { ...mine, description: 'By day', was }), {
      limit: 'fw-01',
    });
    refusedWith(await call('PATCH', at, { name: 'Lost answer', was }), { limit: 'fw-01' });

    const s = await made(`${at}/schedules`, { name: 'Once', kind: 'cron', cron: '0 3 * * *' });
    const once = { name: 'Once', kind: 'once', onceAt: '2099-01-01T03:00:00Z', mode: null };
    const read = { name: 'Once', kind: 'cron', cron: '0 3 * * *', onceAt: null, mode: null };
    await made(`${at}/schedules/${s.id}`, { ...once, was: read }, 'PATCH');
    await made(`${at}/schedules/${s.id}`, { ...once, was: read }, 'PATCH');

    const form = { ...FORM, was: { title: null } };
    await made(`${at}/publication`, form, 'PUT');
    await made(`${at}/publication`, form, 'PUT');

    const group = await made('/groups', { name: 'lost-answer' });
    const rosa = await made('/users', { login: 'rosa', name: 'Rosa', password: PASSWORD });
    const members = `/groups/${group.id}/members`;
    const join = { users: [rosa.id], was: { members: [] } };
    await made(members, join, 'PUT');
    await made(members, join, 'PUT');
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

describe('an object sent back as it was read (AFS-566)', () => {
  /** Read as a list and alone, sent back whole; then changed by another, which still refuses. */
  const roundTrip = async (
    read: { list?: string; one?: string; in?: string },
    at: { url: string; method?: string },
    mine: Record<string, unknown>,
    theirs: Record<string, unknown>,
  ) => {
    const id = at.url.split('/').pop();
    const readings: (() => Promise<Record<string, unknown>>)[] = [];
    if (read.list) {
      const url = read.list;
      readings.push(async () => {
        const { body } = await call('GET', url);
        return (Array.isArray(body) ? body : Object.values(body).flat()).find(
          (x: { id?: string }) => x?.id === id,
        );
      });
    }
    if (read.one) {
      const url = read.one;
      readings.push(async () => {
        const { body } = await call('GET', url);
        return read.in ? body[read.in] : body;
      });
    }
    for (const reading of readings) {
      const was = await reading();
      expect(was, at.url).toBeTruthy();
      const saved = await call(at.method ?? 'PATCH', at.url, { ...mine, was });
      expect(saved.status, `${at.url} ${JSON.stringify(saved.body)}`).toBeLessThan(300);
      // AFS-575: its answer was lost, and Save is pressed again: it is saved, not refused.
      const again = await call(at.method ?? 'PATCH', at.url, { ...mine, was });
      expect(again.status, `${at.url} ${JSON.stringify(again.body)}`).toBeLessThan(300);
      const seen = await reading();
      await made(at.url, { ...mine, ...theirs }, at.method ?? 'PATCH');
      const stale = await call(at.method ?? 'PATCH', at.url, { ...mine, was: seen });
      expect(stale.status, at.url).toBe(409);
      expect(Object.keys(stale.body.now), at.url).toEqual(Object.keys(theirs));
      // Back, for the next reading.
      const back = Object.fromEntries(Object.keys(theirs).map((k) => [k, seen[k] ?? null]));
      await made(at.url, { ...mine, ...back }, at.method ?? 'PATCH');
    }
  };

  it('is no change by someone else, for every object that takes `was`', async () => {
    const net = (await call('GET', '/workspaces/net')).body.id;
    const credential = await made('/workspaces/net/credentials', {
      name: 'Used key',
      kind: 'login',
      fields: { username: 'netops' },
      secret: { password: 'fictional-3' },
    });
    const { worker } = await made('/admin/workers', {
      name: 'round-1',
      tags: ['b', 'a'],
      workspaces: [net],
      slots: 2,
    });
    const oper = await made(`/projects/${project}/operations`, {
      name: 'Round trip',
      flowFile: FILE,
      mode: 'check',
      inventory: 'scope.ini',
      credentials: [credential.id],
      notify: { when: 'failed', to: ['dana'] },
      targets: [{ worker: worker.id }, { tags: ['lab'], when: ['offline'], waitMinutes: 3 }],
      inputs: { devices: ['fw-01'], tag: '' },
    });
    const own = `/operations/${oper.id}`;
    await roundTrip(
      { one: own, list: `/projects/${project}/operations` },
      { url: own },
      { description: 'By night' },
      { limit: 'fw-01' },
    );
    const s = await made(`${own}/schedules`, { name: 'N', kind: 'cron', cron: '0 3 * * *' });
    await roundTrip(
      { list: `${own}/schedules` },
      { url: `${own}/schedules/${s.id}` },
      { name: 'Nightly' },
      { enabled: false },
    );
    await made(`${own}/publication`, FORM, 'PUT');
    await roundTrip(
      { one: `${own}/publication`, in: 'publication' },
      { url: `${own}/publication`, method: 'PUT' },
      { title: FORM.title, summary: FORM.summary, asked: FORM.asked, mode: 'check' },
      { enabled: false },
    );

    await roundTrip(
      { list: '/workspaces/net/credentials', one: `/credentials/${credential.id}` },
      { url: `/credentials/${credential.id}` },
      { description: 'Read only' },
      { name: 'Renamed key' },
    );
    await roundTrip(
      { list: '/admin/workers', one: `/admin/workers/${worker.id}` },
      { url: `/admin/workers/${worker.id}` },
      { slots: 3 },
      { tags: ['c'] },
    );
    const mappings = [
      { value: 'flows', admin: true },
      { value: 'edge', admin: true },
    ];
    const sso = await made('/admin/oidc-providers', {
      key: 'round',
      name: 'Round SSO',
      issuer: 'https://login.example.com/realms/round',
      clientId: 'afs',
      clientSecret: 'fictional-4',
      mappings,
    });
    await roundTrip(
      { list: '/admin/oidc-providers', one: `/admin/oidc-providers/${sso.id}` },
      { url: `/admin/oidc-providers/${sso.id}` },
      { name: 'Round' },
      { enabled: !sso.enabled },
    );
    const ldap = await made('/admin/ldap-directories', {
      key: 'round',
      name: 'Round LDAP',
      url: 'ldaps://ldap.example.com:636',
      userBase: 'ou=people,dc=example,dc=com',
      bindDn: 'cn=afs,dc=example,dc=com',
      bindPassword: 'fictional-5',
      mappings,
    });
    await roundTrip(
      { list: '/admin/ldap-directories', one: `/admin/ldap-directories/${ldap.id}` },
      { url: `/admin/ldap-directories/${ldap.id}` },
      { name: 'Round' },
      { syncMinutes: 45 },
    );
    const vault = await made('/admin/secret-providers', {
      key: 'round',
      name: 'Round vault',
      kind: 'conjur',
      settings: { address: 'https://conjur.example.com', account: 'corp', login: 'host/afs' },
      secret: { apiKey: 'fictional-6' },
      workspaces: [net],
    });
    await roundTrip(
      { list: '/admin/secret-providers', one: `/admin/secret-providers/${vault.id}` },
      { url: `/admin/secret-providers/${vault.id}` },
      { name: 'Round' },
      { workspaces: [] },
    );

    const nina = await made('/users', { login: 'nina', name: 'Nina', password: PASSWORD });
    await roundTrip(
      { list: '/users' },
      { url: `/users/${nina.id}` },
      { name: 'Nina Berg' },
      { email: 'nina@example.com' },
    );
    const olga = await made('/users', { login: 'olga', name: 'Olga', password: PASSWORD });
    const group = await made('/groups', { name: 'round' });
    await roundTrip(
      { list: '/groups', one: `/groups/${group.id}` },
      { url: `/groups/${group.id}` },
      { email: 'round@example.com' },
      { name: 'round-2' },
    );
    const members = `/groups/${group.id}/members`;
    await made(members, { users: [nina.id, olga.id] }, 'PUT');
    const read = (await call('GET', `/groups/${group.id}`)).body;
    await made(
      members,
      { users: [nina.id], was: { ...read, members: [...read.members].reverse() } },
      'PUT',
    );
    refusedWith(await call('PUT', members, { users: [], was: read }), { members: ['nina'] });
  });

  it('a provider renamed since does not change a credential that reads from it', async () => {
    const net = (await call('GET', '/workspaces/net')).body.id;
    const vault = await made('/admin/secret-providers', {
      key: 'renamed',
      name: 'Corp vault',
      kind: 'conjur',
      settings: { address: 'https://conjur.example.com', account: 'corp', login: 'host/afs' },
      secret: { apiKey: 'fictional-7' },
      workspaces: [net],
    });
    const refs = { password: { provider: 'renamed', variable: 'net/edge' } };
    const c = await made('/workspaces/net/credentials', {
      name: 'From the vault',
      kind: 'login',
      fields: { username: 'netops' },
      secret: {},
      refs,
    });
    const was = (await call('GET', `/credentials/${c.id}`)).body;
    expect(was.refs.password.providerName).toBe('Corp vault');
    await made(`/admin/secret-providers/${vault.id}`, { name: 'New vault' }, 'PATCH');
    await made(`/credentials/${c.id}`, { description: 'Edge', was }, 'PATCH');
    const other = { password: { provider: 'renamed', variable: 'net/core' } };
    await made(`/credentials/${c.id}`, { refs: other }, 'PATCH');
    const stale = await call('PATCH', `/credentials/${c.id}`, { description: 'x', was });
    expect(Object.keys(stale.body.now).sort()).toEqual(['description', 'refs']);
  });
});

describe('an input renamed in the flow (AFS-575)', () => {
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
