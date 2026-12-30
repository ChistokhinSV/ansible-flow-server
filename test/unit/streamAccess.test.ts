// AFS-461: an open stream of events ends when its reader's access does: a grant taken back, a group
// left, a token revoked or past its end, an account disabled, a sign-out. Every route that answers
// with events is asked, and one that nothing was taken from goes on.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGrant, deleteGrant } from '../../src/server/access/grants';
import { KEEP_ALIVE_MS, sayAlive } from '../../src/server/api/streams';
import { buildApp } from '../../src/server/app';
import { SESSION_COOKIE, startSession } from '../../src/server/auth/sessions';
import { createToken, revokeToken } from '../../src/server/auth/tokens';
import { createGroup, createUser, setMembers, updateUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { createProject, createWorkspace } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { RunQueue } from '../../src/server/runs/queue';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { type TestRepo, testRepo } from './helpers/repo';

const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const root = mkdtempSync(join(tmpdir(), 'afs-stream-access-'));
const FILE = 'flows/hello.flow.yaml';

let database: Database;
let app: FastifyInstance;
let sync: ProjectSync;
let queue: RunQueue;
let source: TestRepo;
let base: string;
let workspace: string;
let run: string;
let paths: Record<'run' | 'published' | 'draft' | 'project', string>;
let people = 0;

beforeAll(async () => {
  database = openDatabase({ kind: 'sqlite', file: ':memory:' });
  await migrate(database.db as never);
  const db = database.db;
  const log = createLogger({ level: 'error', format: 'json', write: () => undefined });
  const git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
  sync = new ProjectSync(db, git, log);
  queue = new RunQueue(db, 'sqlite', key);
  source = testRepo({
    [FILE]: readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8'),
  });
  app = buildApp({
    log,
    database,
    instance: 'test',
    masterKey: key,
    runs: queue,
    projects: { git, sync, allowLocal: true },
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/v2`;
  workspace = (await createWorkspace(db, { key: 'net', name: 'Network' })).id;
  const made = await createProject(
    db,
    workspace,
    { key: 'edge', name: 'Edge', gitUrl: source.dir, pollSeconds: 0 },
    true,
  );
  const project = await sync.sync(made.id);
  run = (
    await queue.enqueue(
      {
        operation: 'c-1',
        published: 'Say hello',
        project: made.id,
        commit: project?.commit as string,
        ref: 'main',
        flow: { file: FILE, key: 'hello', name: 'Hello', version: 1 },
        mode: 'check',
        inputs: {},
        targets: ['fw-01'],
        credentials: [],
      },
      {},
      { id: 'u', login: 'dana' },
    )
  ).id;
  const mia = await createUser(db, { login: 'mia', name: 'Mia Ortega' });
  await createGrant(db, workspace, { user: 'mia', level: 'rw' }, 'test');
  const { token } = await createToken(db, mia.id, { name: 't' });
  const draft = await fetch(`${base}/projects/${made.id}/drafts?path=${FILE}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
  });
  const opened = (await draft.json()) as { id: string };
  if (!opened.id) throw new Error(JSON.stringify(opened));
  const { id } = opened;
  paths = {
    run: `/runs/${run}/events`,
    published: `/operations/published/runs/${run}/events`,
    draft: `/drafts/${id}/events`,
    project: `/projects/${made.id}/events`,
  };
});
afterAll(async () => {
  await sync.stop();
  await app.close();
  await database.close();
  source.remove();
  rmSync(root, { recursive: true, force: true });
});

/** Someone new, who may read the workspace by a grant of their own or of a group. */
async function reader(by: 'user' | 'group' = 'user') {
  const db = database.db;
  const login = `reader-${++people}`;
  const user = await createUser(db, { login, name: 'Lena Park' });
  const group = by === 'group' ? await createGroup(db, { name: `Readers ${people}` }) : undefined;
  if (group) await setMembers(db, group.id, [user.id]);
  const granted = await createGrant(
    db,
    workspace,
    { ...(group ? { group: group.name } : { user: login }), level: 'ro' },
    'test',
  );
  const { token, info } = await createToken(db, user.id, { name: 't' });
  return { user, group, granted, token, info };
}

/** Opens a stream; `text` is what came so far, `ended` whether the server ended it. */
async function open(path: string, headers: Record<string, string>) {
  const stop = new AbortController();
  const reply = await fetch(`${base}${path}`, { headers, signal: stop.signal });
  expect(reply.status).toBe(200);
  const seen = { text: '', ended: false, stop: () => stop.abort() };
  void (async () => {
    const decoder = new TextDecoder();
    for await (const part of reply.body as unknown as AsyncIterable<Uint8Array>)
      seen.text += decoder.decode(part, { stream: true });
    seen.ended = true;
  })().catch(() => undefined);
  const until = Date.now() + 10_000;
  while (!seen.text && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  return seen;
}
const end = async (seen: { ended: boolean }) => {
  const until = Date.now() + 15_000;
  while (!seen.ended && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  return seen.ended;
};
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

describe('an open stream ends with its reader’s access (AFS-461)', () => {
  it.each(['run', 'published', 'draft', 'project'] as const)(
    'the %s stream, when the grant is taken back',
    async (kind) => {
      const gone = await reader();
      const stays = await reader();
      const cut = await open(paths[kind], bearer(gone.token));
      const goes = await open(paths[kind], bearer(stays.token));
      await deleteGrant(database.db, gone.granted.id);
      expect(await end(cut)).toBe(true);
      expect(cut.text).toMatch(/event: refused\ndata: .*What runs goes on/);
      // Asked again as the browser does: refused as any request is.
      const again = await fetch(`${base}${paths[kind]}`, { headers: bearer(gone.token) });
      expect(again.status).toBe(404);
      expect(goes.ended).toBe(false);
      goes.stop();
    },
    60_000,
  );

  it.each([
    [
      'the token is revoked',
      (r: Awaited<ReturnType<typeof reader>>) => revokeToken(database.db, r.user.id, r.info.id),
    ],
    [
      'the token is past its end',
      (r: Awaited<ReturnType<typeof reader>>) =>
        database.db
          .updateTable('api_token')
          .set({ expires_at: '2020-01-01T00:00:00.000Z' })
          .where('id', '=', r.info.id)
          .execute(),
    ],
    [
      'the account is disabled',
      (r: Awaited<ReturnType<typeof reader>>) =>
        updateUser(database.db, r.user.id, { disabled: true }),
    ],
    [
      'they leave the group that has the grant',
      (r: Awaited<ReturnType<typeof reader>>) => setMembers(database.db, r.group?.id as string, []),
    ],
  ] as const)(
    'a run’s stream, when %s',
    async (what, take) => {
      const r = await reader(what.includes('group') ? 'group' : 'user');
      const seen = await open(paths.run, bearer(r.token));
      await take(r);
      expect(await end(seen)).toBe(true);
      expect(seen.text).toContain('event: refused');
    },
    60_000,
  );

  it('a run’s stream, when they sign out; an open stream is no use of a session', async () => {
    const r = await reader();
    const token = await startSession(database.db, r.user.id, {});
    const session = () =>
      database.db
        .selectFrom('session')
        .selectAll()
        .where('user_id', '=', r.user.id)
        .executeTakeFirstOrThrow();
    const cookie = { cookie: `${SESSION_COOKIE}=${token}` };
    const seen = await open(paths.run, cookie);
    // Last used two minutes ago: a request would note a new use, the open stream does not.
    const before = new Date(Date.now() - 120_000).toISOString();
    await database.db
      .updateTable('session')
      .set({ last_seen_at: before })
      .where('user_id', '=', r.user.id)
      .execute();
    await new Promise((done) => setTimeout(done, 2500));
    expect((await session()).last_seen_at).toBe(before);
    expect(seen.ended).toBe(false);
    const out = await fetch(`${base}/session`, { method: 'DELETE', headers: cookie });
    expect(out.ok).toBe(true);
    expect(await end(seen)).toBe(true);
    expect(seen.text).toContain('sign in again');
  }, 60_000);
});

it('a stream says it is there only when what it looks at could be read (AFS-575)', () => {
  const written: string[] = [];
  const raw = { write: (t: string) => written.push(t) } as never;
  sayAlive(raw);
  sayAlive(raw, Date.now() - KEEP_ALIVE_MS);
  expect(written).toEqual(['event: alive\ndata: null\n\n', ': still here\n\n']);
});
