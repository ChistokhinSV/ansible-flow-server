// Hosts typed at launch (AFS-427): someone with rw on the workspace may add hosts no inventory has
// to a check run, in a group of its inventory. They are kept on the run, named in the audit log,
// and go again with Run again (still check only, still rw's).
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGrant } from '../../src/server/access/grants';
import { buildApp } from '../../src/server/app';
import { listAudit } from '../../src/server/audit/store';
import { createToken } from '../../src/server/auth/tokens';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { LaunchConfigs } from '../../src/server/launch/configs';
import { typedHostsOf } from '../../src/server/launch/typedHosts';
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
const FILE = 'flows/hello.flow.yaml';
const FLOW = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8');
type Loose = ReturnType<typeof JSON.parse>;

describe('typed hosts as the run takes them', () => {
  it('trims and keeps each once, in check mode only, names and addresses only', () => {
    expect(typedHostsOf({ hosts: [' 192.0.2.50 ', '192.0.2.50', 'sw-new-01'] }, 'check')).toEqual({
      hosts: ['192.0.2.50', 'sw-new-01'],
    });
    expect(typedHostsOf({ hosts: ['fw-09'] }, 'real')).toMatchObject({
      error: expect.stringMatching(/check mode only/),
    });
    expect(typedHostsOf({ hosts: ['fw-09; rm -rf'] }, 'check')).toMatchObject({
      error: expect.stringMatching(/not a host name/),
    });
    expect(typedHostsOf({ hosts: ['fw-09'], group: 'edge' }, 'check', ['fw'])).toMatchObject({
      error: 'The inventory has no group edge',
    });
    // `all` is where they go without a group.
    expect(typedHostsOf({ hosts: ['fw-09'], group: 'all' }, 'check', ['fw'])).toEqual({
      hosts: ['fw-09'],
    });
  });
});

describe('hosts typed at launch', () => {
  const root = mkdtempSync(join(tmpdir(), 'afs-typed-hosts-'));
  let database: Database;
  let app: FastifyInstance;
  let url: string;
  let source: TestRepo;
  let project: Project;
  let sync: ProjectSync;
  let queue: RunQueue;
  let workspace: string;
  let operation = '';
  const tokens: Record<string, string> = {};
  const db = () => database.db;

  const call = async (method: string, path: string, body?: unknown, who = 'dana') => {
    const reply = await fetch(`${url}/api/v2${path}`, {
      method,
      headers: {
        authorization: `Bearer ${tokens[who]}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: reply.status, json: (await reply.json().catch(() => undefined)) as Loose };
  };

  beforeAll(async () => {
    database = openDatabase({ kind: 'sqlite', file: ':memory:' });
    await migrate(database.db as never);
    await emptyWorkspaces(db());
    await emptyPeople(db());
    const log = createLogger({ level: 'silent', format: 'json', write: () => undefined });
    const git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
    sync = new ProjectSync(db(), git, log);
    queue = new RunQueue(db(), database.kind, key, { maxRuns: 50, perProject: 50 });
    source = testRepo({ [FILE]: FLOW });
    workspace = (await createWorkspace(db(), { key: 'net', name: 'Network' })).id;
    project = (await sync.sync(
      (
        await createProject(
          db(),
          workspace,
          { key: 'edge', name: 'Edge', gitUrl: source.dir, pollSeconds: 0 },
          true,
        )
      ).id,
    )) as Project;
    for (const [login, admin] of [
      ['dana', true],
      ['omar', false],
    ] as const) {
      const u = await createUser(db(), { login, name: login, password: 'x'.repeat(12), admin });
      tokens[login] = (await createToken(db(), u.id, { name: 't' })).token;
    }
    await createGrant(db(), workspace, { user: 'omar', level: 'operator' }, 'dana');
    app = buildApp({
      log,
      database,
      instance: 'test',
      masterKey: key,
      runs: queue,
      projects: { git, sync, allowLocal: true },
    });
    url = await app.listen({ host: '127.0.0.1', port: 0 });
    const inventory = await call('POST', `/workspaces/${workspace}/inventories`, {
      name: 'Branch offices',
      text: 'all:\n  children:\n    edge:\n      hosts:\n        sw-edge-01: {}\n',
    });
    operation = (
      await new LaunchConfigs(db(), git).create(project.id, {
        name: 'Hello',
        flowFile: FILE,
        inventoryId: inventory.json.id,
        inputs: { devices: ['sw-edge-01'] },
      })
    ).id;
  });
  afterAll(async () => {
    await app?.close();
    await sync?.stop();
    await database?.close();
    source?.remove();
    rmSync(root, { recursive: true, force: true });
  });

  const typed = { hosts: ['192.0.2.50'], group: 'edge' };

  it('are rw on the workspace and check runs only, in a group the inventory has', async () => {
    const operator = await call(
      'POST',
      `/operations/${operation}/launch`,
      { mode: 'check', typedHosts: typed },
      'omar',
    );
    expect(operator.status).toBe(403);
    expect(operator.json.field).toBe('typedHosts');
    const real = await call('POST', `/operations/${operation}/launch`, {
      mode: 'real',
      typedHosts: typed,
    });
    expect(real.status).toBe(422);
    expect(real.json.problems[0]).toMatchObject({
      field: 'typedHosts',
      message: expect.stringMatching(/check mode only/),
    });
    const group = await call('POST', `/operations/${operation}/launch`, {
      mode: 'check',
      typedHosts: { hosts: ['192.0.2.50'], group: 'core' },
    });
    expect(group.json.problems[0].message).toBe('The inventory has no group core');
  });

  it('are kept on the run, its job and the audit log, and go again with Run again', async () => {
    const launched = await call('POST', `/operations/${operation}/launch`, {
      mode: 'check',
      inputs: { devices: '["sw-edge-01", "192.0.2.50"]' },
      typedHosts: typed,
    });
    expect(launched.status).toBe(201);
    expect(launched.json.typedHosts).toEqual(typed);
    const job = await queue.claim('w');
    expect(job?.run.typedHosts).toEqual(typed);
    await queue.finish(job?.run.id as string, job?.token as string, 'succeeded');

    const audit = await listAudit(db(), { action: 'run.launch' });
    const entry = audit.entries.find((e) => e.result === 'ok');
    expect(entry?.detail).toMatchObject({ typedHosts: ['192.0.2.50'], group: 'edge' });

    // Again as a real run: refused, the typed hosts are check runs' only.
    const realAgain = await call('POST', `/runs/${launched.json.id}/relaunch`, { mode: 'real' });
    expect(realAgain.status).toBe(422);
    expect(realAgain.json.message).toMatch(/check mode only/);
    // Who may only launch cannot run them again.
    expect((await call('POST', `/runs/${launched.json.id}/relaunch`, {}, 'omar')).status).toBe(403);
    const again = await call('POST', `/runs/${launched.json.id}/relaunch`, {});
    expect(again.status).toBe(201);
    expect(again.json.typedHosts).toEqual(typed);
  });
});
