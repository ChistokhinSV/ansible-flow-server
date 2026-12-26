// AFS-481: an open page of a published operation starts only what it shows. The page sends back
// the fingerprint of its form; when the mode, the commit, the inventory or the form moved since,
// nothing runs and the answer holds the form as it is now. A real run from a page that says
// nothing (opened before the server knew this) is told to reload.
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
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { ProjectSync } from '../../src/server/projects/sync';
import { RunQueue } from '../../src/server/runs/queue';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { movedWords, screenFacts } from '../../src/web/planWords';

const FLOW = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8');
const FILE = 'flows/hello/seen.flow.yaml';
const root = mkdtempSync(join(tmpdir(), 'afs-seen-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const PASSWORD = 'correct horse battery staple';
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };

let database: Database;
let app: FastifyInstance;
let project: string;
let config: string;
let token: string;
let signed: string;
const cookies: Record<string, string> = {};

async function call(who: string, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown) {
  const bearer = who === 'token' ? token : who === 'signed' ? signed : undefined;
  const reply = await app.inject({
    method,
    url: `/api/v2${url}`,
    headers: {
      ...(bearer ? { authorization: `Bearer ${bearer}` } : { cookie: cookies[who] ?? '' }),
      ...(bearer ? { 'idempotency-key': crypto.randomUUID() } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
  return { status: reply.statusCode, body: reply.body ? reply.json() : undefined };
}
const save = async (path: string, text: string) => {
  const saved = await call('dana', 'POST', `/projects/${project}/files`, {
    changes: [{ op: 'write', path, text }],
  });
  expect(saved.status, JSON.stringify(saved.body)).toBe(201);
};
const publish = async (mode: 'check' | 'real', more: object = {}) => {
  const reply = await call('dana', 'PUT', `/operations/${config}/publication`, {
    title: 'Say hello',
    summary: 'Says hello to a device.',
    asked: [{ name: 'devices', label: 'Device' }],
    mode,
    follow: true,
    ...more,
  });
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
};
const at = () => `/operations/published/${config}`;
const seen = async (who = 'omar') => (await call(who, 'GET', at())).body.seen as string;
const run = (who: string, body: object = {}) =>
  call(who, 'POST', `${at()}/run`, { inputs: { devices: 'fw-01' }, again: true, ...body });
const runs = async () => (await database.db.selectFrom('run').select('id').execute()).length;

beforeAll(async () => {
  database = openDatabase({ kind: 'sqlite', file: ':memory:' });
  await migrate(database.db as never);
  const log = createLogger({ level: 'error', format: 'json', write: () => undefined });
  const git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
  const sync = new ProjectSync(database.db, git, log);
  app = buildApp({
    log,
    database,
    instance: 'test',
    masterKey: key,
    runs: new RunQueue(database.db, database.kind, key, { maxRuns: 90, perProject: 90 }),
    projects: { git, sync, allowLocal: true },
  });
  for (const login of ['dana', 'omar']) {
    const user = await createUser(database.db, {
      login,
      name: `${login} Whitfield`,
      password: PASSWORD,
      admin: login === 'dana',
    });
    if (login === 'dana') token = (await createToken(database.db, user.id, { name: 'ci' })).token;
    const reply = await app.inject({
      method: 'POST',
      url: '/api/v2/session',
      payload: { login, password: PASSWORD },
    });
    cookies[login] =
      /afs_session=[^;]*/.exec([reply.headers['set-cookie']].flat().join(';'))?.[0] ?? '';
  }
  await call('dana', 'POST', '/workspaces', { key: 'net', name: 'Network' });
  project = (
    await call('dana', 'POST', '/workspaces/net/projects', {
      key: 'edge',
      name: 'Edge',
      sample: 'hello',
    })
  ).body.id;
  await save(FILE, FLOW);
  await save('seen.ini', '[edge]\nfw-01\nfw-02\n');
  config = (
    await call('dana', 'POST', `/projects/${project}/operations`, {
      name: 'Hello',
      flowFile: FILE,
      mode: 'check',
      inventory: 'seen.ini',
      inputs: { devices: ['fw-01'] },
    })
  ).body.id;
  await publish('check');
  await call('dana', 'POST', `/operations/${config}/publication/grants`, { user: 'omar' });
  const made = await call('dana', 'POST', `/operations/${config}/publication/tokens`, {
    name: 'monitoring',
  });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  signed = made.body.token;
});
afterAll(async () => {
  await app.close();
  await database.close();
});

describe('what the launch page compares (AFS-482)', () => {
  it('an operation nobody changed is the same on the form as in the plan', async () => {
    const own = await call('dana', 'POST', `/projects/${project}/operations`, {
      name: 'Placed',
      flowFile: FILE,
      mode: 'check',
      inventory: 'seen.ini',
      limit: 'fw-01',
      inputs: { devices: ['fw-01'] },
    });
    const url = `/operations/${own.body.id}`;
    const placed = await app.inject({
      method: 'PATCH',
      url: `/api/v2${url}`,
      headers: { cookie: cookies.dana ?? '' },
      payload: { targets: [{ tags: ['site-b'], when: ['offline'], waitMinutes: 10 }] },
    });
    expect(placed.statusCode, placed.body).toBe(200);
    for (const [mode, limit] of [
      ['check', undefined],
      ['real', 'fw-02'],
    ] as const) {
      const form = (await call('dana', 'GET', `${url}/form?mode=${mode}`)).body;
      const config = (await call('dana', 'GET', url)).body;
      const { plan } = (
        await call('dana', 'POST', `${url}/check`, { mode, ...(limit ? { limit } : {}) })
      ).body;
      const shown = screenFacts(form, config, { mode, limitTyped: !!limit });
      expect(movedWords(shown, plan)).toBeUndefined();
      expect(movedWords({ ...shown, commit: 'a'.repeat(40) }, plan)).toMatch(/the commit changed/);
    }
  });
});

describe('an open page of an operation starts only what it shows (AFS-481)', () => {
  it('a page opened on a check starts no real run, and gets the form as it is now', async () => {
    const opened = await seen();
    expect((await run('omar', { seen: opened })).status).toBe(201);
    await publish('real');
    const before = await runs();
    const refused = await run('omar', { seen: opened });
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body).toMatchObject({
      error: 'operation_changed',
      message: expect.stringMatching(/nothing ran.*for real/),
      form: { mode: 'real', seen: await seen() },
    });
    // The page of before this version says nothing: told to reload.
    const old = await run('omar');
    expect(old.status).toBe(428);
    expect(old.body).toMatchObject({
      error: 'page_outdated',
      message: expect.stringMatching(/reload/),
    });
    expect(await runs()).toBe(before);
    expect((await run('omar', { seen: refused.body.form.seen })).status).toBe(201);
  });

  it('a new commit, another inventory, another question or fixed value: each is noticed', async () => {
    const moves: [string, () => Promise<unknown>][] = [
      ['commit', () => save(FILE, FLOW.replace(/^# .*$/m, '# changed'))],
      ['inventory', () => save('seen.ini', '[edge]\nfw-01\nfw-02\nfw-03\n')],
      ['question', () => publish('real', { asked: [{ name: 'devices', label: 'Firewall' }] })],
    ];
    for (const [what, move] of moves) {
      const opened = await seen();
      await move();
      const before = await runs();
      expect((await run('omar', { seen: opened })).body.error, what).toBe('operation_changed');
      expect(await runs()).toBe(before);
      expect((await run('omar', { seen: await seen() })).status, what).toBe(201);
    }
  });

  it('a check says it too; the link page gets the same fingerprint; signed links and v2 tokens keep their rules', async () => {
    const link = await call('omar', 'GET', `${at()}/link?devices=fw-01`);
    expect(link.body.form.seen).toBe(await seen());
    const stale = `sha256:${'0'.repeat(64)}`;
    expect(
      (await call('omar', 'POST', `${at()}/check`, { inputs: { devices: 'fw-01' }, seen: stale }))
        .status,
    ).toBe(409);
    // No page to reload: a person's program is asked for the plan it checked, and runs with that.
    const values = { inputs: { devices: 'fw-01' } };
    expect((await run('token')).body.error).toBe('plan_expected');
    for (const who of ['signed', 'token']) {
      const { expect: plan } = (await call(who, 'POST', `${at()}/check`, values)).body;
      expect((await run(who, { expect: plan })).status, who).toBe(201);
    }
    // AFS-468: a signed link needs none; one it sends is held to.
    expect((await run('signed', { expect: stale })).body.error).toBe('plan_changed');
    // Who may not read the flow is not told its commit or inventory.
    const own = (await call('omar', 'GET', at())).body;
    expect([own.commit, own.inventory]).toEqual([undefined, undefined]);
    expect((await call('dana', 'GET', at())).body.inventory).toBe('seen.ini');
  });
});
