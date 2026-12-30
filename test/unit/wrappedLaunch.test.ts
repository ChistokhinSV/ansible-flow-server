// AFS-422: a launch of an operation that wraps a playbook works out its devices at every launch:
// a pick that only partly survives is confirmed with exactly those devices; a play on the
// controller needs the operation's permission; the run is limited to that set.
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
import { Git } from '../../src/server/projects/git';
import { ProjectSync } from '../../src/server/projects/sync';
import { RunQueue } from '../../src/server/runs/queue';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { grant } from './helpers/grant';

const root = mkdtempSync(join(tmpdir(), 'afs-wrapped-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const PASSWORD = 'correct horse battery staple';
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const HOSTS = `all:
  children:
    firewalls:
      hosts:
        fw-01:
        fw-02:
    edge:
      hosts:
        sw-edge-01:
`;
const SITE = `- name: Back up the firewalls
  hosts: "{{ afd_hosts }}"
  gather_facts: false
  tasks:
    - name: Say hello
      ansible.builtin.debug:
        msg: hello
`;
const PROMPTS = SITE.replace(
  '  gather_facts: false\n',
  '  vars_prompt:\n    - {name: snmp_community, prompt: Community}\n  gather_facts: false\n',
);
const CONTROLLER = `${SITE}- name: Write the report
  hosts: localhost
  gather_facts: false
  tasks:
    - ansible.builtin.debug:
        msg: done
`;

let database: Database;
let app: FastifyInstance;
let queue: RunQueue;
let omar: string;
let dana: string;
let project: { id: string };

function call(method: 'GET' | 'POST' | 'PATCH', url: string, body?: unknown, cookie = omar) {
  return app.inject({
    method,
    url,
    headers: {
      cookie,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
}

const operationOf = async (playbook: string): Promise<string> => {
  const r = await call('POST', `/api/v2/projects/${project.id}/make-operation`, {
    playbook,
    inventory: 'hosts.yml',
  });
  expect(r.statusCode, r.body).toBe(201);
  return r.json().operation.id;
};

beforeAll(async () => {
  database = openDatabase({ kind: 'sqlite', file: ':memory:' });
  await migrate(database.db as never);
  const log = createLogger({ level: 'error', format: 'json', write: () => undefined });
  const git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
  const sync = new ProjectSync(database.db, git, log);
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
  await app.inject({
    method: 'POST',
    url: '/api/v2/workspaces',
    headers: { cookie: dana, 'content-type': 'application/json' },
    payload: JSON.stringify({ key: 'net', name: 'Network' }),
  });
  await grant(database.db, 'net', 'omar', 'rw');
  project = (
    await call(
      'POST',
      '/api/v2/workspaces/net/projects',
      {
        key: 'edge',
        name: 'Edge',
        sample: 'hello',
      },
      dana,
    )
  ).json();
  const saved = await call('POST', `/api/v2/projects/${project.id}/files`, {
    changes: [
      { op: 'write', path: 'hosts.yml', text: HOSTS },
      { op: 'write', path: 'site.yml', text: SITE },
      { op: 'write', path: 'report.yml', text: CONTROLLER },
      { op: 'write', path: 'snmp.yml', text: PROMPTS },
    ],
  });
  expect(saved.statusCode, saved.body).toBe(201);
});
afterAll(async () => {
  await app.close();
  await database.close();
});

describe('a wrapped playbook is held to the picked devices (AFS-422)', () => {
  it('a prompt nobody can answer refuses the launch and names it (AFD-560)', async () => {
    const id = await operationOf('snmp.yml');
    const refused = await call('POST', `/api/v2/operations/${id}/check`, {
      inputs: { devices: 'fw-01' },
    });
    expect(refused.statusCode, refused.body).toBe(422);
    expect(refused.json().message).toMatch(/asks for snmp_community .*snmp\.yml:4/);
  });

  it('asks to confirm a partial pick, and takes exactly the devices that remain', async () => {
    const id = await operationOf('site.yml');
    const check = (body: unknown) => call('POST', `/api/v2/operations/${id}/check`, body);
    const partial = await check({ inputs: { devices: 'fw-01, fw-07' } });
    expect(partial.statusCode, partial.body).toBe(422);
    expect(partial.json().error).toBe('confirm_devices');
    expect(partial.json().form.devices).toEqual({
      run: ['fw-01'],
      dropped: [{ name: 'fw-07', why: 'not in hosts.yml' }],
    });
    // Anything but exactly those devices is not a confirmation.
    const wider = await check({ inputs: { devices: 'fw-01, fw-07' }, devices: ['fw-01', 'fw-02'] });
    expect(wider.json().error).toBe('confirm_devices');
    const confirmed = await check({ inputs: { devices: 'fw-01, fw-07' }, devices: ['fw-01'] });
    expect(confirmed.statusCode, confirmed.body).toBe(200);
    expect(confirmed.json().launch.limitHosts).toEqual(['fw-01']);
    // A group needs no confirmation; the limit is its devices, never the playbook's own hosts.
    const group = await check({ inputs: { devices: 'firewalls' } });
    expect(group.statusCode, group.body).toBe(200);
    expect(group.json().launch.limitHosts).toEqual(['fw-01', 'fw-02']);
    const none = await check({ inputs: { devices: 'fw-09' } });
    expect(none.statusCode).toBe(422);
    expect(none.json().error).toBe('not_ready');
  });

  it('words of a file beside the inventory never widen or narrow the limit (AFS-569)', async () => {
    const saved = await call('POST', `/api/v2/projects/${project.id}/files`, {
      changes: [
        { op: 'write', path: 'every.yml', text: '- hosts: all\n  tasks: [{ping: }]\n' },
        { op: 'write', path: 'inv/hosts.yml', text: HOSTS },
        { op: 'write', path: 'inv/Makefile', text: 'all:\n\tansible-inventory -i . --graph\n' },
        { op: 'write', path: 'inv/README', text: '* Ask Dana\n! Edit hosts.yml only\n' },
      ],
    });
    expect(saved.statusCode, saved.body).toBe(201);
    const id = await operationOf('every.yml');
    const inventory = await call('PATCH', `/api/v2/operations/${id}`, { inventory: 'inv' });
    expect(inventory.statusCode, inventory.body).toBe(200);
    const launch = await call('POST', `/api/v2/operations/${id}/launch`, {
      inputs: { devices: 'all' },
    });
    expect(launch.statusCode, launch.body).toBe(201);
    const { limit_hosts_json } = await database.db
      .selectFrom('run')
      .select('limit_hosts_json')
      .where('id', '=', launch.json().id)
      .executeTakeFirstOrThrow();
    const held = JSON.parse(limit_hosts_json ?? '[]') as string[];
    expect(held).toContain('fw-01');
    // Ansible takes each of these for a pattern: every host, or all but some.
    expect(held.filter((h) => /[*!]|^all\b/.test(h))).toEqual([]);
    await call('POST', `/api/v2/runs/${launch.json().id}/cancel`);
  });

  it('refuses a play on the controller until the operation allows it', async () => {
    const id = await operationOf('report.yml');
    const check = () =>
      call('POST', `/api/v2/operations/${id}/check`, { inputs: { devices: 'sw-edge-01' } });
    const refused = await check();
    expect(refused.statusCode).toBe(422);
    expect(refused.json().message).toContain('report.yml:8: a play on localhost');
    const allowed = await call('PATCH', `/api/v2/operations/${id}`, { controllerPlays: true });
    expect(allowed.statusCode, allowed.body).toBe(200);
    expect(allowed.json().controllerPlays).toBe(true);
    const runs = await check();
    expect(runs.statusCode, runs.body).toBe(200);
    expect(runs.json().launch.limitHosts).toEqual(['sw-edge-01', 'localhost']);
  });

  it('runs again on the chosen devices with localhost kept for its controller plays (AFS-432)', async () => {
    const id = await operationOf('report.yml');
    expect(
      (await call('PATCH', `/api/v2/operations/${id}`, { controllerPlays: true })).statusCode,
    ).toBe(200);
    const launched = await call('POST', `/api/v2/operations/${id}/launch`, {
      inputs: { devices: 'firewalls, sw-edge-01' },
    });
    expect(launched.statusCode, launched.body).toBe(201);
    const run = launched.json() as { id: string };
    // The page says the devices it runs on; localhost is there for the controller, not a device.
    const page = await call('GET', `/api/v2/runs/${run.id}`);
    expect(page.json().hostLimit).toEqual({ count: 3, hosts: ['fw-01', 'fw-02', 'sw-edge-01'] });
    const job = await queue.claim('w');
    expect(job?.run.id).toBe(run.id);
    expect(job?.limitHosts).toEqual(['fw-01', 'fw-02', 'sw-edge-01', 'localhost']);
    // It ended with sw-edge-01 never reached: three devices, none of them localhost.
    await queue.finish(run.id, job?.token as string, 'failed', 'x', new Date(), {
      id: run.id,
      mode: 'real',
      state: 'done',
      rc: 2,
      summary: {
        hosts: ['fw-01', 'fw-02'],
        nodes: {},
        outcome: {},
        failures: [],
        unreachable: [],
        stoppedEarly: false,
        changed: {},
        timings: {},
        problems: {},
      },
    });
    const hosts = await call('GET', `/api/v2/runs/${run.id}/hosts`);
    expect(hosts.statusCode, hosts.body).toBe(200);
    expect(hosts.json().total).toBe(3);
    expect(
      hosts
        .json()
        .hosts.map((h: { name: string }) => h.name)
        .sort(),
    ).toEqual(['fw-01', 'fw-02', 'sw-edge-01']);
    // Run again of one device: the limit file holds it and localhost, so the report play runs.
    const again = await call('POST', `/api/v2/runs/${run.id}/relaunch`, { hosts: ['fw-02'] });
    expect(again.statusCode, again.body).toBe(201);
    expect(again.json().relaunchOf).toMatchObject({ hosts: 'chosen', count: 1 });
    expect(again.json().hostLimit).toEqual({ count: 1, hosts: ['fw-02'] });
    const next = await queue.claim('w');
    expect(next?.run.id).toBe(again.json().id);
    expect(next?.limitHosts).toEqual(['fw-02', 'localhost']);
    await queue.finish(next?.run.id as string, next?.token as string, 'failed');
  });
});
