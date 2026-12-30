// AFS-574: a secret kept for one server is asked again when its address becomes another server.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/server/app';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { createLogger } from '../../src/server/log';
import { setSmtp, smtpSettings } from '../../src/server/notify/settings';
import { Git } from '../../src/server/projects/git';
import { ProjectSync } from '../../src/server/projects/sync';
import { RunQueue } from '../../src/server/runs/queue';
import { Schedules } from '../../src/server/schedules/schedules';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { WorkerRegistry } from '../../src/server/workers/registry';

const root = mkdtempSync(join(tmpdir(), 'afs-elsewhere-'));
const PASSWORD = 'correct horse battery staple';
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };

let database: Database;
let app: FastifyInstance;
let dana: string;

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
});
afterAll(async () => {
  await app.close();
  await database.close();
  rmSync(root, { recursive: true, force: true });
});

/** A place a secret is kept for: how it is made, another server, and the secret given again. */
interface Place {
  add: string;
  at: string;
  made: Record<string, unknown>;
  path: Record<string, unknown>;
  elsewhere: Record<string, unknown>;
  secret: Record<string, unknown>;
  field: string;
}
const credential = (kind: string, field: string, address: string, secret: object): Place => ({
  add: '/workspaces/net/credentials',
  at: '/credentials',
  made: {
    name: kind,
    kind,
    fields: { [field]: address, ...(kind === 'registry' ? USER : {}) },
    secret,
  },
  path: {
    fields: {
      [field]: field === 'host' ? address : `${address}/base`,
      ...(kind === 'registry' ? USER : {}),
    },
  },
  elsewhere: {
    fields: {
      [field]: address.replace('one', 'two'),
      ...(kind === 'registry' ? USER : {}),
    },
  },
  secret: { secret },
  field: Object.keys(secret)[0] as string,
});
const USER = { username: 'puller' };
const CONJUR = { account: 'corp', login: 'host/afs' };
const otlp = (endpoint: string, value?: string) => ({
  otlp: { endpoint, headers: [{ name: 'Authorization', ...(value ? { value } : {}) }] },
});

const PLACES: Record<string, Place> = {
  NetBox: credential('netbox', 'address', 'https://one.example.com', { token: 'fictional-1' }),
  Zabbix: credential('zabbix', 'address', 'https://one.example.com', { token: 'fictional-1' }),
  AWX: credential('awx', 'url', 'https://one.example.com', { token: 'fictional-2' }),
  registry: credential('registry', 'host', 'one.example.com:5000', { password: 'fictional-3' }),
  'secret provider': {
    add: '/admin/secret-providers',
    at: '/admin/secret-providers',
    made: {
      key: 'conjur',
      name: 'Conjur',
      kind: 'conjur',
      settings: { address: 'https://one.example.com', ...CONJUR },
      secret: { apiKey: 'fictional-4' },
      workspaces: [],
    },
    path: { settings: { address: 'https://one.example.com/api', ...CONJUR } },
    elsewhere: { settings: { address: 'https://one.example.com:8443', ...CONJUR } },
    secret: { secret: { apiKey: 'fictional-4' } },
    field: 'apiKey',
  },
  'OIDC provider': {
    add: '/admin/oidc-providers',
    at: '/admin/oidc-providers',
    made: {
      key: 'sso',
      name: 'SSO',
      issuer: 'https://one.example.com/realms/net',
      clientId: 'afs',
      clientSecret: 'fictional-5',
    },
    path: { issuer: 'https://one.example.com/realms/edge' },
    elsewhere: { issuer: 'https://two.example.com/realms/net' },
    secret: { clientSecret: 'fictional-5' },
    field: 'clientSecret',
  },
  directory: {
    add: '/admin/ldap-directories',
    at: '/admin/ldap-directories',
    made: {
      key: 'ad',
      name: 'AD',
      url: 'ldaps://one.example.com',
      userBase: 'dc=example,dc=com',
      bindDn: 'cn=afs,dc=example,dc=com',
      bindPassword: 'fictional-6',
    },
    // The port ldaps means: the same server.
    path: { url: 'ldaps://one.example.com:636' },
    elsewhere: { url: 'ldaps://two.example.com' },
    secret: { bindPassword: 'fictional-6' },
    field: 'bindPassword',
  },
  stream: {
    add: '/admin/streams',
    at: '/admin/streams',
    made: {
      name: 'Collector',
      type: 'otlp',
      enabled: false,
      ...otlp('https://one.example.com:4318', 'Bearer fictional-7'),
    },
    path: otlp('https://one.example.com:4318/otlp'),
    elsewhere: otlp('http://one.example.com:4318'),
    secret: otlp('http://one.example.com:4318', 'Bearer fictional-7'),
    field: 'otlp.headers',
  },
};

describe('a kept secret and an address of another server (AFS-574)', () => {
  it.each(Object.entries(PLACES))('%s: asks for the secret again', async (_name, place) => {
    const { id } = await made(place.add, place.made);
    const at = `${place.at}/${id}`;
    await made(at, place.path, 'PATCH');
    const refused = await call('PATCH', at, place.elsewhere);
    expect(refused.status, JSON.stringify(refused.body)).toBeGreaterThanOrEqual(400);
    expect(refused.body.field).toBe(place.field);
    expect(refused.body.message).toMatch(/another server now.*again$/);
    await made(at, { ...place.elsewhere, ...place.secret }, 'PATCH');
  });

  it('stream: headers left out of the change are kept ones too', async () => {
    const { id } = await made('/admin/streams', { ...PLACES.stream?.made, name: 'Second' });
    const refused = await call('PATCH', `/admin/streams/${id}`, {
      otlp: { endpoint: 'https://two.example.com:4318' },
    });
    expect(refused.body.field).toBe('otlp.headers');
    await made(
      `/admin/streams/${id}`,
      { otlp: { endpoint: 'https://two.example.com:4318', headers: [] } },
      'PATCH',
    );
  });

  it('mail server: with its user the password again; without one the kept password goes', async () => {
    const smtp = { host: 'mail.example.com', user: 'afs', from: 'afs@example.com' };
    const set = (more: object) => setSmtp(database.db, key, { ...smtp, ...more });
    await set({ password: 'fictional-8' });
    // The port STARTTLS means, and another sender: the same server.
    await set({ port: 587, from: 'ops@example.com' });
    await expect(set({ host: 'mail.example.org' })).rejects.toMatchObject({ field: 'password' });
    expect(await smtpSettings(database.db)).toMatchObject({ host: smtp.host, hasPassword: true });
    expect(await set({ host: 'relay.example.org', user: null })).toMatchObject({
      host: 'relay.example.org',
      hasPassword: false,
    });
  });
});
