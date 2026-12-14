// AFS-397: the Manage grant. Who has it on a workspace adds, changes and deletes that workspace's
// projects and credentials without being an administrator of the server, and edits there too.
// Nobody else does (Edit is not enough), not in another workspace, and never a workspace, a
// grant or a secret taken from a secret provider.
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
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { grant } from './helpers/grant';

const root = mkdtempSync(join(tmpdir(), 'afs-manage-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const PASSWORD = 'correct horse battery staple';
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };

let database: Database;
let app: FastifyInstance;
let dana: string;
let omar: string;
let maya: string;
let manageGrant: string;

function call(
  cookie: string,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  body?: unknown,
) {
  return app.inject({
    method,
    url,
    headers: { cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
}
const LOGIN = { name: 'edge-login', kind: 'login', fields: { username: 'netops' } };
const secret = { password: 'not-a-real-password' };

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
  maya = await signIn('maya', false);
  await call(dana, 'POST', '/api/v1/workspaces', { key: 'net', name: 'Network' });
  await call(dana, 'POST', '/api/v1/workspaces', { key: 'core', name: 'Core' });
  await grant(database.db, 'net', 'omar', 'rw');
  // Given over the API, as the Access page gives it.
  const given = await call(dana, 'POST', '/api/v1/workspaces/net/grants', {
    user: 'maya',
    level: 'manage',
  });
  expect(given.statusCode, given.body).toBe(201);
  manageGrant = given.json().id;
});
afterAll(async () => {
  await app.close();
  await database.close();
});

describe('the Manage grant (AFS-397)', () => {
  it('Edit is not enough: projects and credentials stay closed to it', async () => {
    const project = await call(omar, 'POST', '/api/v1/workspaces/net/projects', {
      key: 'edge',
      name: 'Edge',
    });
    expect(project.statusCode).toBe(403);
    expect(project.json().message).toBe('This needs Manage on the workspace, or an administrator');
    const credential = await call(omar, 'POST', '/api/v1/workspaces/net/credentials', {
      ...LOGIN,
      secret,
    });
    expect(credential.statusCode).toBe(403);
    expect((await call(omar, 'GET', '/api/v1/workspaces/net')).json().manage).toBeUndefined();
  });

  it('a manager adds, changes and deletes projects and credentials of the workspace, and edits in it', async () => {
    expect((await call(maya, 'GET', '/api/v1/workspaces/net')).json()).toMatchObject({
      level: 'rw',
      manage: true,
    });
    const made = await call(maya, 'POST', '/api/v1/workspaces/net/projects', {
      key: 'edge',
      name: 'Edge',
      sample: 'hello',
    });
    expect(made.statusCode, made.body).toBe(201);
    const id = made.json().id;
    expect((await call(maya, 'GET', `/api/v1/projects/${id}/access`)).json()).toMatchObject({
      admin: false,
      workspace: 'rw',
      manage: true,
    });
    const renamed = await call(maya, 'PATCH', `/api/v1/projects/${id}`, { name: 'Edge sites' });
    expect(renamed.statusCode, renamed.body).toBe(200);
    // The flow library is the server's: not a manager's to offer a project in.
    const library = await call(maya, 'PATCH', `/api/v1/projects/${id}`, { library: true });
    expect(library.statusCode).toBe(403);
    expect(library.json().message).toBe('Only an administrator makes a project a library');
    // Manage edits too: a file saved through the server.
    const saved = await call(maya, 'POST', `/api/v1/projects/${id}/files`, {
      changes: [{ op: 'write', path: 'notes.md', text: 'Edge sites\n' }],
    });
    expect(saved.statusCode, saved.body).toBe(201);

    const kept = await call(maya, 'POST', '/api/v1/workspaces/net/credentials', {
      ...LOGIN,
      secret,
    });
    expect(kept.statusCode, kept.body).toBe(201);
    expect(kept.body).not.toContain(secret.password);
    const credential = kept.json().id;
    const changed = await call(maya, 'PATCH', `/api/v1/credentials/${credential}`, {
      description: 'For the edge switches',
    });
    expect(changed.statusCode, changed.body).toBe(200);
    expect((await call(maya, 'DELETE', `/api/v1/credentials/${credential}`)).statusCode).toBe(204);
    expect((await call(maya, 'DELETE', `/api/v1/projects/${id}`)).statusCode).toBe(204);
  });

  it('only in that workspace, and never what is the administrators own', async () => {
    // Another workspace is not there for them at all.
    const other = await call(maya, 'POST', '/api/v1/workspaces/core/projects', {
      key: 'lab',
      name: 'Lab',
    });
    expect(other.statusCode).toBe(404);
    expect(
      (await call(maya, 'POST', '/api/v1/workspaces/core/credentials', { ...LOGIN, secret }))
        .statusCode,
    ).toBe(404);
    // Workspaces and grants stay the administrators'.
    expect(
      (await call(maya, 'POST', '/api/v1/workspaces', { key: 'mine', name: 'Mine' })).statusCode,
    ).toBe(403);
    expect(
      (await call(maya, 'POST', '/api/v1/workspaces/net/grants', { user: 'omar', level: 'manage' }))
        .statusCode,
    ).toBe(403);
    expect((await call(maya, 'DELETE', '/api/v1/workspaces/net')).statusCode).toBe(403);
    // A secret taken from a secret provider is an administrator's to set.
    const ref = await call(maya, 'POST', '/api/v1/workspaces/net/credentials', {
      ...LOGIN,
      name: 'from-vault',
      secret: {},
      refs: { password: { provider: 'vault', path: 'secret/data/edge', key: 'password' } },
    });
    expect(ref.statusCode).toBe(403);
    expect(ref.json().message).toMatch(
      /Only an administrator takes a secret from a secret provider/,
    );
  });

  it('is a grant of its own, on a workspace only, and gone when taken back', async () => {
    const give = (body: unknown) => call(dana, 'POST', '/api/v1/workspaces/net/grants', body);
    expect((await give({ user: 'maya', level: 'manage' })).statusCode).toBe(409);
    const made = await call(dana, 'POST', '/api/v1/workspaces/net/projects', {
      key: 'core',
      name: 'Core',
      sample: 'hello',
    });
    const onFlow = await give({
      user: 'omar',
      level: 'manage',
      project: made.json().id,
      flow: 'flows/hello/hello.flow.yaml',
    });
    expect(onFlow.statusCode).toBe(400);
    expect(onFlow.json().message).toBe('Manage is given on a workspace, not on one flow');
    const level = await call(dana, 'PATCH', `/api/v1/grants/${manageGrant}`, { level: 'ro' });
    expect(level.statusCode).toBe(400);
    // The matrix's row says it.
    const who = (await call(dana, 'GET', '/api/v1/workspaces/net/access')).json() as {
      user: { login: string };
      manage?: boolean;
      workspace: string;
    }[];
    expect(who.find((w) => w.user.login === 'maya')).toMatchObject({
      manage: true,
      workspace: 'rw',
    });
    expect(who.find((w) => w.user.login === 'omar')?.manage).toBeUndefined();

    expect((await call(dana, 'DELETE', `/api/v1/grants/${manageGrant}`)).statusCode).toBe(204);
    // Nothing is left: the workspace is not there for them any more.
    expect(
      (await call(maya, 'POST', '/api/v1/workspaces/net/projects', { key: 'x', name: 'X' }))
        .statusCode,
    ).toBe(404);
    expect(
      (await call(maya, 'PATCH', `/api/v1/projects/${made.json().id}`, { name: 'Y' })).statusCode,
    ).toBe(404);
  });
});
