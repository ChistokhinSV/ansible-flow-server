// AFS-429: a launch form whose operation runs with a workspace inventory offers and checks the
// hosts of that inventory, not of the repository's file: both host suggestion routes, the
// link, the launch check and the launch itself read one source. B1 found the repository's
// branch group (sw-01..sw-08) offered while the workspace inventory's held sw-09 and sw-10.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGrant } from '../../src/server/access/grants';
import { buildApp } from '../../src/server/app';
import { createToken } from '../../src/server/auth/tokens';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { LaunchConfigs } from '../../src/server/launch/configs';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { createProject, createWorkspace, type Project } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { RunQueue } from '../../src/server/runs/queue';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { emptyPeople, emptyWorkspaces } from './helpers/clean';
import { type TestRepo, testRepo } from './helpers/repo';

const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const FLOW = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8');
const IN_GIT = `[branch]\n${[1, 2, 3, 4, 5, 6, 7, 8].map((n) => `sw-0${n}`).join('\n')}\n`;
const WORKSPACE =
  'all:\n  children:\n    branch:\n      hosts:\n        sw-09: {}\n        sw-10: {}\n';
type Loose = ReturnType<typeof JSON.parse>;

describe('a launch form reads the operation’s workspace inventory (AFS-429)', () => {
  const root = mkdtempSync(join(tmpdir(), 'afs-form-inv-'));
  let database: Database;
  let app: FastifyInstance;
  let source: TestRepo;
  let sync: ProjectSync;
  let operation = '';
  let inventory = '';
  const tokens: Record<string, string> = {};
  const db = () => database.db;

  const call = async (who: string, method: string, url: string, payload?: object) => {
    const reply = await app.inject({
      method: method as 'GET',
      url: `/api/v2${url}`,
      headers: { authorization: `Bearer ${tokens[who]}` },
      ...(payload ? { payload } : {}),
    });
    return { status: reply.statusCode, body: (reply.body ? JSON.parse(reply.body) : {}) as Loose };
  };
  const runs = async () =>
    (await db().selectFrom('run').select('id').where('config_id', '=', operation).execute()).length;

  beforeAll(async () => {
    database = openDatabase({ kind: 'sqlite', file: ':memory:' });
    await migrate(database.db as never);
    await emptyWorkspaces(db());
    await emptyPeople(db());
    const log = createLogger({ level: 'silent', format: 'json', write: () => undefined });
    const git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
    sync = new ProjectSync(db(), git, log);
    const queue = new RunQueue(db(), database.kind, key, { maxRuns: 50, perProject: 50 });
    source = testRepo({ 'hello.flow.yaml': FLOW, 'inventory/hosts.ini': IN_GIT });
    source.branch('try/idea');
    source.commit({ 'inventory/hosts.ini': '[core]\ncore-sw-01\n' });
    source.checkout('main');
    const workspace = (await createWorkspace(db(), { key: 'net', name: 'Network' })).id;
    const project = (await sync.sync(
      (
        await createProject(
          db(),
          workspace,
          { key: 'branch', name: 'Branch', gitUrl: source.dir, pollSeconds: 0 },
          true,
        )
      ).id,
    )) as Project;
    for (const [login, admin] of [
      ['dana', true],
      ['otto', false],
    ] as const) {
      const u = await createUser(db(), { login, name: login, password: 'x'.repeat(12), admin });
      tokens[login] = (await createToken(db(), u.id, { name: 't' })).token;
    }
    await createGrant(db(), workspace, { user: 'otto', level: 'operator' }, 'dana');
    app = buildApp({
      log,
      database,
      instance: 'test',
      masterKey: key,
      runs: queue,
      projects: { git, sync, allowLocal: true },
    });
    await app.ready();
    inventory = (
      await call('dana', 'POST', '/workspaces/net/inventories', {
        name: 'Branch lab',
        text: WORKSPACE,
      })
    ).body.id;
    operation = (
      await new LaunchConfigs(db(), git).create(project.id, {
        name: 'Branch review',
        flowFile: 'hello.flow.yaml',
        inventoryId: inventory,
        mode: 'check',
        inputs: { devices: ['sw-09'] },
      })
    ).id;
    const published = await call('dana', 'PUT', `/operations/${operation}/publication`, {
      title: 'Review a branch',
      summary: 'Reads two branch switches.',
      asked: [{ name: 'devices', label: 'Switches', group: 'branch', max: 2 }],
      mode: 'check',
      confirm: true,
    });
    expect(published.status).toBe(200);
  });
  afterAll(async () => {
    await app?.close();
    await sync?.stop();
    await database?.close();
    source?.remove();
    rmSync(root, { recursive: true, force: true });
  });

  it('both host routes offer the workspace inventory’s group, not the repository’s', async () => {
    for (const url of [
      `/operations/published/${operation}/hosts`,
      `/operations/${operation}/hosts`,
    ]) {
      const hosts = await call('otto', 'GET', url);
      expect(hosts.status).toBe(200);
      expect(hosts.body.inGroup).toEqual({ branch: ['sw-09', 'sw-10'] });
      expect(JSON.stringify(hosts.body)).not.toContain('sw-01');
    }
  });

  it('names the hosts of the branch asked, for who may launch there', async () => {
    const other = (
      await new LaunchConfigs(
        db(),
        new Git({ reposDir: join(root, 'repos'), allowLocal: true }),
      ).create((await db().selectFrom('project').select('id').executeTakeFirstOrThrow()).id, {
        name: 'From the repository',
        flowFile: 'hello.flow.yaml',
        inventory: 'inventory/hosts.ini',
        mode: 'check',
        inputs: { devices: ['sw-01'] },
      })
    ).id;
    const own = await call('dana', 'GET', `/operations/${other}/hosts`);
    expect(own.body.hosts).toContain('sw-01');
    const there = await call('dana', 'GET', `/operations/${other}/hosts?ref=try%2Fidea`);
    expect(there.status).toBe(200);
    expect(there.body.hosts).toEqual(['core-sw-01']);
    const none = await call('dana', 'GET', `/operations/${other}/hosts?dev=nosuch`);
    expect(none.status).toBe(404);
    const refused = await call('otto', 'GET', `/operations/${other}/hosts?ref=try%2Fidea`);
    expect(refused.status).toBe(403);
  });

  it('a link, the launch check and the launch refuse a host of the repository’s group', async () => {
    const link = await call('otto', 'GET', `/operations/published/${operation}/link?devices=sw-01`);
    expect(link.body.ready).toBe(false);
    expect(link.body.problems[0]).toMatchObject({ field: 'devices' });
    const good = await call('otto', 'GET', `/operations/published/${operation}/link?devices=sw-09`);
    expect(good.body.problems).toEqual([]);

    const check = await call('otto', 'POST', `/operations/${operation}/check`, {
      inputs: { devices: 'sw-01' },
    });
    expect(check.status).toBe(400);
    expect(check.body.problems[0]).toMatchObject({ field: 'devices' });
    const checked = await call('otto', 'POST', `/operations/${operation}/check`, {
      inputs: { devices: 'sw-09, sw-10' },
    });
    expect(checked.status).toBe(200);

    const before = await runs();
    for (const url of [
      `/operations/published/${operation}/run`,
      `/operations/${operation}/launch`,
    ]) {
      const refused = await call('otto', 'POST', url, { inputs: { devices: 'sw-01' } });
      expect(refused.status).toBe(400);
      expect(refused.body.field).toBe('devices');
    }
    expect(await runs()).toBe(before);
  });

  it('follows a new version of the inventory: what it now holds is offered and allowed', async () => {
    const saved = await call('dana', 'POST', `/inventories/${inventory}/changes`, {
      base: 1,
      ops: [{ op: 'add_host', host: 'sw-01', group: 'branch' }],
    });
    expect(saved.status).toBe(201);
    const hosts = await call('otto', 'GET', `/operations/published/${operation}/hosts`);
    expect(hosts.body.inGroup).toEqual({ branch: ['sw-01', 'sw-09', 'sw-10'] });
    const check = await call('otto', 'POST', `/operations/${operation}/check`, {
      inputs: { devices: 'sw-01' },
    });
    expect(check.status).toBe(200);
  });
  it('offers and takes a device by the name Ansible gives it, never by its word in the file', async () => {
    const text =
      'all:\n  children:\n    branch:\n      hosts:\n        sw-09:2222:\n        "[2001:db8::2]:22":\n    core:\n      hosts:\n        fw-01:22:\n';
    const saved = await call('dana', 'POST', `/inventories/${inventory}/changes`, {
      base: 2,
      text,
    });
    expect(saved.status).toBe(201);
    const hosts = await call('otto', 'GET', `/operations/published/${operation}/hosts`);
    expect(hosts.body.inGroup).toEqual({ branch: ['2001:db8::2', 'sw-09'] });
    const check = (devices: string) =>
      call('otto', 'POST', `/operations/${operation}/check`, { inputs: { devices } });
    expect((await check('sw-09, 2001:db8::2')).status).toBe(200);
    for (const other of ['fw-01', 'fw-01:22', 'sw-09:2222', '[2001:db8::2]:22']) {
      const refused = await check(other);
      expect([other, refused.status]).toEqual([other, 400]);
      expect(refused.body.problems[0]).toMatchObject({ field: 'devices' });
    }
  });

  it('a name YAML reads as a number is refused when saved, and by a launch when it is there', async () => {
    const text = 'branch:\n  hosts:\n    sw-09:\n    10:\n';
    const url = `/inventories/${inventory}/changes`;
    const refused = await call('dana', 'POST', url, { base: 3, text });
    expect(refused.status).toBe(422);
    expect(refused.body.message).toMatch(/line 4: The host 10: .*Write it in quotes: "10"/);
    // One saved by an older server.
    await db()
      .updateTable('workspace_inventory')
      .set({ text })
      .where('id', '=', inventory)
      .execute();
    const check = await call('otto', 'POST', `/operations/${operation}/check`, {
      inputs: { devices: 'sw-09' },
    });
    expect(check.status).toBe(422);
    expect(JSON.stringify(check.body)).toMatch(
      /Ansible refuses the inventory: .*line 4: The host 10/,
    );
  });
});
