// AFS-568: a project whose git source cannot be read just now runs no branch, whichever way it is
// asked: the newest commit known here is not the newest there is. A commit named by its id runs.
import { mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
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
import { createProject, createWorkspace } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { RunQueue } from '../../src/server/runs/queue';
import { Schedules } from '../../src/server/schedules/schedules';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { grant } from './helpers/grant';
import { type TestRepo, testRepo } from './helpers/repo';

const PASSWORD = 'correct horse battery staple';
const HELLO = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8').replace(
  '      targets: true\n',
  '      targets: true\n    motd:\n      type: string\n      default: hello\n',
);
const FILE = 'flows/hello.flow.yaml';
const root = mkdtempSync(join(tmpdir(), 'afs-unread-'));
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const UNREAD = /^(It cannot run now: )?The project's repository cannot be read/;

let database: Database;
let app: FastifyInstance;
let source: TestRepo;
let sync: ProjectSync;
let schedules: Schedules;
let project: string;
let old: string;
const cookies: Record<string, string> = {};
const ops: Record<string, string> = {};

async function call(
  who: string,
  method: 'GET' | 'POST' | 'PUT',
  url: string,
  body?: unknown,
  bearer?: string,
) {
  const reply = await app.inject({
    method,
    url: `/api/v2${url}`,
    headers: {
      ...(bearer ? { authorization: `Bearer ${bearer}` } : { cookie: cookies[who] ?? '' }),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
  return { status: reply.statusCode, body: reply.json(), text: reply.body };
}
const away = () => renameSync(source.dir, `${source.dir}-away`);
const back = () => renameSync(`${source.dir}-away`, source.dir);
const runs = async () =>
  (await database.db.selectFrom('run').select('commit_id').execute()).map((r) => r.commit_id);

beforeAll(async () => {
  source = testRepo({ [FILE]: HELLO, 'hosts.yaml': 'all:\n  hosts:\n    fw-01: {}\n' });
  source.branch('prod');
  old = source.commit({ 'notes.md': 'as it was\n' }, 'As it was');
  source.checkout('main');
  database = openDatabase({ kind: 'sqlite', file: ':memory:' });
  await migrate(database.db as never);
  const log = createLogger({ level: 'silent', format: 'json', write: () => undefined });
  const git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
  sync = new ProjectSync(database.db, git, log);
  const queue = new RunQueue(database.db, database.kind, key, { maxRuns: 50, perProject: 50 });
  schedules = new Schedules({ db: database.db, git, sync, queue, log });
  app = buildApp({
    log,
    database,
    instance: 'test',
    masterKey: key,
    runs: queue,
    projects: { git, sync, allowLocal: true },
    schedules,
  });
  for (const login of ['dana', 'omar']) {
    await createUser(database.db, {
      login,
      name: `${login} Whitfield`,
      password: PASSWORD,
      admin: login === 'dana',
    });
    const reply = await app.inject({
      method: 'POST',
      url: '/api/v2/session',
      payload: { login, password: PASSWORD },
    });
    cookies[login] =
      /afs_session=[^;]*/.exec([reply.headers['set-cookie']].flat().join(';'))?.[0] ?? '';
  }
  const ws = await createWorkspace(database.db, { key: 'net', name: 'Network' });
  await grant(database.db, 'net', 'omar', 'operator');
  project = (
    await createProject(
      database.db,
      ws.id,
      { key: 'edge', name: 'Edge', gitUrl: source.dir, pollSeconds: 0 },
      true,
    )
  ).id;
  await sync.sync(project);
  for (const [name, more] of [
    ['main', {}],
    ['prod', { gitRef: 'prod' }],
  ] as const) {
    const made = await call('dana', 'POST', `/projects/${project}/operations`, {
      name: `Hello ${name}`,
      flowFile: FILE,
      mode: 'check',
      inventory: 'hosts.yaml',
      inputs: { devices: ['fw-01'] },
      ...more,
    });
    expect(made.status, made.text).toBe(201);
    ops[name] = made.body.id;
  }
});
afterAll(async () => {
  await app.close();
  await database.close();
  source.remove();
  rmSync(root, { recursive: true, force: true });
});

describe('a git source that cannot be read (AFS-568)', () => {
  it('no branch runs, by launch, check, publication, signed link or schedule; a commit does', async () => {
    const { prod, main } = ops;
    const form = { title: 'Say hello', summary: 'Says hello.', mode: 'check', asked: [] };
    const put = await call('dana', 'PUT', `/operations/${prod}/publication`, form);
    expect(put.status, put.text).toBe(200);
    const link = await call('dana', 'POST', `/operations/${prod}/publication/tokens`, {
      name: 'Monitoring',
    });
    expect(link.status, link.text).toBe(201);
    const nightly = await call('dana', 'POST', `/operations/${prod}/schedules`, {
      name: 'Nightly',
      kind: 'cron',
      cron: '0 3 * * *',
    });
    expect(nightly.status, nightly.text).toBe(201);

    // The fix that is pushed, and that this server cannot see.
    source.checkout('prod');
    source.commit({ 'notes.md': 'the fix\n' }, 'The fix');
    source.checkout('main');
    away();
    try {
      for (const what of ['check', 'launch'])
        for (const [op, body] of [
          [main, {}],
          [prod, {}],
          [main, { ref: 'prod' }],
        ] as const) {
          const r = await call('dana', 'POST', `/operations/${op}/${what}`, body);
          expect(r.status, r.text).toBe(422);
          expect(r.body.message).toMatch(UNREAD);
        }
      for (const bearer of [undefined, link.body.token as string]) {
        const url = `/operations/published/${prod}/run`;
        const r = await call('dana', 'POST', url, { inputs: {} }, bearer);
        expect(r.status, r.text).toBe(422);
        expect(r.body.message).toMatch(UNREAD);
      }
      await database.db
        .updateTable('schedule')
        .set({ next_at: new Date(Date.now() - 1000).toISOString() })
        .execute();
      await schedules.tick();
      const [fired] = (await call('dana', 'GET', `/operations/${prod}/schedules`)).body;
      expect(fired.last).toMatchObject({
        result: 'failed',
        detail: expect.stringMatching(UNREAD),
      });
      expect(await runs()).toEqual([]);
      const byId = await call('dana', 'POST', `/operations/${prod}/launch`, {
        commit: old.slice(0, 12),
      });
      expect(byId.status, byId.text).toBe(201);
      expect(await runs()).toEqual([old]);
    } finally {
      back();
    }
  });

  it('back again, it runs at once, and an operator is still held to the launch form', async () => {
    const { prod } = ops;
    // The server last knows that the source could not be read, and looks at it by itself never.
    const asked = { inputs: { motd: 'typed around the form' } };
    const r = await call('omar', 'POST', `/operations/${prod}/launch`, asked);
    expect(r.status, r.text).toBe(403);
    expect(r.body.field).toBe('motd');
    away();
    await sync.sync(project);
    back();
    const ran = await call('dana', 'POST', `/operations/published/${prod}/run`, { inputs: {} });
    expect(ran.status, ran.text).toBe(201);
  });

  it("only the project's own branch is missing: the others run", async () => {
    source.checkout('prod');
    source.deleteBranch('main');
    const own = await call('dana', 'POST', `/operations/${ops.main}/check`, {});
    expect(own.status, own.text).toBe(422);
    const r = await call('dana', 'POST', `/operations/${ops.prod}/check`, {});
    expect(r.status, r.text).toBe(200);
  });
});
