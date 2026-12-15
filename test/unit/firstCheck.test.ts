// AFS-217 (ADR-0040 §7): from a playbook to the first check run in one press: the offer (the
// branch's playbooks, its inventories, the workspace's machine credentials), then one commit of
// flows/<key>/<key>.flow.yaml by the person, "<name> (check)" in Check mode and a queued check
// run; a taken key gets -2, no credential is allowed and said, what fails after the commit is in
// `left`, ro may not, and the audit log has project.first-check with the configuration and run.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/server/app';
import { listAudit } from '../../src/server/audit/store';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { cfgInventory, freeFlow, nameOfPlaybook } from '../../src/server/firstCheck/repo';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { ProjectSync } from '../../src/server/projects/sync';
import { RunQueue } from '../../src/server/runs/queue';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { grant } from './helpers/grant';

const root = mkdtempSync(join(tmpdir(), 'afs-first-check-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const PASSWORD = 'correct horse battery staple';
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const SITE = `- name: Edge baseline
  hosts: edge
  gather_facts: false
  tasks:
    - name: Say hello
      ansible.builtin.debug:
        msg: hello from {{ inventory_hostname }}
`;

let database: Database;
let app: FastifyInstance;
let dana: string;
let omar: string;
let lina: string;
let project: { id: string; commit: string };
let credential: string;

function call(cookie: string, method: 'GET' | 'POST', url: string, body?: unknown) {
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
  const git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
  const sync = new ProjectSync(database.db, git, log);
  const queue = new RunQueue(database.db, database.kind, key, { maxRuns: 5, perProject: 5 });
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
  omar = await signIn('omar', false);
  lina = await signIn('lina', false);
  await call(dana, 'POST', '/api/v1/workspaces', { key: 'net', name: 'Network' });
  await grant(database.db, 'net', 'omar', 'rw');
  await grant(database.db, 'net', 'lina', 'ro');
  project = (
    await call(dana, 'POST', '/api/v1/workspaces/net/projects', {
      key: 'edge',
      name: 'Edge',
      sample: 'hello',
    })
  ).json();
  // A playbook, and a flow whose key the playbook's name would take.
  const saved = await call(omar, 'POST', `/api/v1/projects/${project.id}/files`, {
    changes: [
      { op: 'write', path: 'site.yml', text: SITE },
      { op: 'write', path: 'flows/site/site.flow.yaml', text: 'not a flow yet\n' },
    ],
  });
  expect(saved.statusCode).toBe(201);
  credential = (
    await call(dana, 'POST', '/api/v1/workspaces/net/credentials', {
      name: 'edge-ssh',
      kind: 'ssh_key',
      secret: {
        privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${'QUFB'.repeat(12)}\n-----END OPENSSH PRIVATE KEY-----`,
      },
    })
  ).json().id;
});
afterAll(async () => {
  await app.close();
  await database.close();
});

describe('the first check run of a playbook (AFS-217)', () => {
  it('offers the playbooks, inventories and machine credentials to rw only', async () => {
    expect((await call(lina, 'GET', `/api/v1/projects/${project.id}/first-check`)).statusCode).toBe(
      403,
    );
    const r = await call(omar, 'GET', `/api/v1/projects/${project.id}/first-check`);
    expect(r.statusCode).toBe(200);
    const offer = r.json();
    expect(offer.branch).toBe('main');
    expect(offer.playbooks).toContain('site.yml');
    expect(offer.inventories).toEqual(['inventory.ini']);
    expect(offer.credentials.map((c: { name: string }) => c.name)).toEqual(['edge-ssh']);
    expect(offer.flows).toContain('flows/site/site.flow.yaml');
    expect(offer.defaultImage).toBeTruthy();
  });

  it('commits the flow, makes "<name> (check)" and queues a check run', async () => {
    const r = await call(omar, 'POST', `/api/v1/projects/${project.id}/first-check`, {
      playbook: 'site.yml',
      inventory: 'inventory.ini',
      credentials: [credential],
    });
    expect(r.statusCode, r.body).toBe(201);
    const done = r.json();
    // site is taken by the file there: -2.
    expect(done.flow.file).toBe('flows/site-2/site-2.flow.yaml');
    expect(done.flow.name).toBe('Site');
    expect(done.operation.name).toBe('Site (check)');
    expect(done.left).toBeUndefined();
    expect(done.noCredential).toBeUndefined();
    const run = (await call(omar, 'GET', `/api/v1/runs/${done.run.id}`)).json();
    expect(run.mode).toBe('check');
    expect(run.state).toBe('queued');
    expect(run.operation.id).toBe(done.operation.id);
    const config = (await call(omar, 'GET', `/api/v1/operations/${done.operation.id}`)).json();
    expect(config).toMatchObject({
      flowFile: 'flows/site-2/site-2.flow.yaml',
      mode: 'check',
      inventory: 'inventory.ini',
      credentials: [credential],
    });
    // One commit by the person, holding the flow.
    const file = await call(
      omar,
      'GET',
      `/api/v1/projects/${project.id}/files/content?commit=${done.commit}&path=${encodeURIComponent(done.flow.file)}`,
    );
    expect(file.body).toMatch(/imported_from/);
    const one = (
      await call(omar, 'GET', `/api/v1/projects/${project.id}/commits/${done.commit}`)
    ).json();
    expect(JSON.stringify(one)).toContain('omar Whitfield');
    const audit = await listAudit(database.db, { action: 'project.first-check' });
    expect(audit.entries[0]?.detail).toMatchObject({
      playbook: 'site.yml',
      flow: done.flow.file,
      config: done.operation.id,
      run: done.run.id,
    });
    const made = await listAudit(database.db, { action: 'launch-config.create' });
    expect(made.entries.some((e) => e.detail?.from === 'first check')).toBe(true);
  });

  it('runs without a credential, says so, and names the next configuration apart', async () => {
    const r = await call(omar, 'POST', `/api/v1/projects/${project.id}/first-check`, {
      playbook: 'site.yml',
    });
    expect(r.statusCode, r.body).toBe(201);
    const done = r.json();
    expect(done.noCredential).toBe(true);
    expect(done.flow.file).toBe('flows/site-3/site-3.flow.yaml');
    expect(done.operation.name).toBe('Site (check 2)');
  });

  it('refuses a file that is not a playbook, and ro', async () => {
    const not = await call(omar, 'POST', `/api/v1/projects/${project.id}/first-check`, {
      playbook: 'inventory.ini',
    });
    expect(not.statusCode).toBe(404);
    const ro = await call(lina, 'POST', `/api/v1/projects/${project.id}/first-check`, {
      playbook: 'site.yml',
    });
    expect(ro.statusCode).toBe(403);
  });

  it('AFS-383: checks a flow that is there: no commit, a configuration of its own, a queued check run', async () => {
    const offer = (await call(omar, 'GET', `/api/v1/projects/${project.id}/first-check`)).json();
    const post = (who: string, body: unknown) =>
      call(who, 'POST', `/api/v1/projects/${project.id}/first-check`, body);
    // A flow that asks nothing (the one the first test made of site.yml) starts at once.
    const flow = 'flows/site-2/site-2.flow.yaml';
    expect(offer.flows).toContain(flow);
    const r = await post(omar, { flow, inventory: 'inventory.ini' });
    expect(r.statusCode, r.body).toBe(201);
    const done = r.json();
    // Nothing was committed: the branch is where it was.
    expect(done.commit).toBe(offer.commit);
    expect(done.flow).toMatchObject({ file: flow, name: 'Site' });
    expect(done.operation.name).toBe('Site (check 3)');
    expect(done.left, JSON.stringify(done.left)).toBeUndefined();
    const run = (await call(omar, 'GET', `/api/v1/runs/${done.run.id}`)).json();
    expect(run).toMatchObject({ mode: 'check', state: 'queued', commit: offer.commit });
    const config = (await call(omar, 'GET', `/api/v1/operations/${done.operation.id}`)).json();
    expect(config).toMatchObject({ flowFile: flow, mode: 'check', inventory: 'inventory.ini' });
    const audit = await listAudit(database.db, { action: 'project.first-check' });
    expect(audit.entries[0]?.detail).toMatchObject({ flow, run: done.run.id });
    expect(audit.entries[0]?.detail).not.toHaveProperty('playbook');

    // A flow that needs an input gets its configuration; the run waits for the launch form.
    const hello = (offer.flows as string[]).find((f) => f.includes('hello')) as string;
    const asks = (await post(omar, { flow: hello })).json();
    expect(asks.operation.name).toBe(`${asks.flow.name} (check)`);
    expect(asks.run).toBeUndefined();
    expect(asks.left?.[0]).toMatch(/did not start: devices is required/);

    // A file that is not a flow, both a playbook and a flow, neither, and ro.
    expect((await post(omar, { flow: 'site.yml' })).statusCode).toBe(404);
    expect((await post(omar, { flow: 'flows/none/none.flow.yaml' })).statusCode).toBe(404);
    expect((await post(omar, { flow, playbook: 'site.yml' })).statusCode).toBe(422);
    expect((await post(omar, {})).statusCode).toBe(422);
    expect((await post(lina, { flow })).statusCode).toBe(403);
  });

  it('reads ansible.cfg, keys and names as the pages show them', () => {
    expect(cfgInventory('[defaults]\ninventory = inventories/lab.yml # the lab\n')).toBe(
      'inventories/lab.yml',
    );
    expect(cfgInventory('[ssh]\ninventory = x\n')).toBeUndefined();
    expect(nameOfPlaybook('playbooks/edge-baseline.yaml')).toBe('Edge baseline');
    expect(
      freeFlow('Edge baseline', new Set(['flows/edge-baseline/edge-baseline.flow.yaml'])),
    ).toEqual({
      key: 'edge-baseline-2',
      file: 'flows/edge-baseline-2/edge-baseline-2.flow.yaml',
      taken: 'edge-baseline',
    });
  });
});
