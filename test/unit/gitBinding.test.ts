// A project's git token or login goes to the servers it was given for and to no other, whoever
// changes the project's address. The git hosts are real listeners that write down what they are
// sent; the credentials of an upgraded server go on where they were used.
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/server/app';
import { createToken } from '../../src/server/auth/tokens';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { ProjectSync } from '../../src/server/projects/sync';
import { gitAuthOf, reveal } from '../../src/server/secrets/credentials';
import { bindFirst, bindUsed } from '../../src/server/secrets/gitBinding';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { gitClient } from './helpers/gitClient';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 });
const root = mkdtempSync(join(tmpdir(), 'afs-binding-'));
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const SECRET = 'made-up-token';

let database: Database;
let app: FastifyInstance;
let sync: ProjectSync;
let admin: string;
let count = 0;

/** A git host with one empty-looking branch, for whoever signs in; `sent`: the sign-ins it got. */
interface Host {
  url: string;
  origin: string;
  sent: string[];
  server: Server;
}
const COMMIT = 'a'.repeat(40);
const pkt = (text: string) => (text.length + 4).toString(16).padStart(4, '0') + text;
async function gitHost(): Promise<Host> {
  const sent: string[] = [];
  const server = createServer((request, response) => {
    const auth = request.headers.authorization;
    if (auth) sent.push(Buffer.from(auth.replace('Basic ', ''), 'base64').toString());
    if (!auth) return void response.writeHead(401, { 'www-authenticate': 'Basic' }).end();
    response.writeHead(200, { 'content-type': 'application/x-git-upload-pack-advertisement' });
    response.end(
      `${pkt('# service=git-upload-pack\n')}0000${pkt(`${COMMIT} refs/heads/main\0 agent=x\n`)}0000`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url: `${origin}/net/flows.git`, origin, sent, server };
}

// biome-ignore lint/suspicious/noExplicitAny: answers of many routes, read by the tests
type Answer = { status: number; body: any };
async function call(method: string, url: string, body?: unknown): Promise<Answer> {
  const reply = await app.inject({
    method: method as 'GET',
    url: `/api/v2${url}`,
    headers: { authorization: `Bearer ${admin}` },
    ...(body !== undefined ? { payload: body as object } : {}),
  });
  return { status: reply.statusCode, body: reply.body ? reply.json() : undefined };
}
const credential = async (more: object = {}) =>
  (
    await call('POST', '/workspaces/net/credentials', {
      name: `Git ${++count}`,
      kind: 'git_token',
      secret: { token: SECRET },
      ...more,
    })
  ).body;
const project = (gitUrl: string, gitCredential?: string) =>
  call('POST', '/workspaces/net/projects', {
    key: `p${++count}`,
    name: 'Flows',
    gitUrl,
    pollSeconds: 0,
    ...(gitCredential ? { gitCredential } : {}),
  });
const check = (gitUrl: string, gitCredential: string) =>
  call('POST', '/workspaces/net/projects/check', { gitUrl, gitCredential });

let ours: Host;
let theirs: Host;
beforeEach(async () => {
  ours = await gitHost();
  theirs = await gitHost();
});
afterEach(() => {
  ours.server.close();
  theirs.server.close();
});
beforeAll(async () => {
  database = openDatabase({ kind: 'sqlite', file: ':memory:' });
  await migrate(database.db as never);
  const log = createLogger({ level: 'error', format: 'json', write: () => undefined });
  const git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
  sync = new ProjectSync(database.db, git, log, async (p) => {
    const revealed = await reveal(database.db, key, p.gitCredential as string);
    return revealed && gitAuthOf(revealed);
  });
  app = buildApp({
    log,
    database,
    instance: 'test',
    masterKey: key,
    projects: { git, sync, allowLocal: true, freshMs: 0 },
  });
  const dana = await createUser(database.db, {
    login: 'dana',
    name: 'Dana Whitfield',
    password: 'correct horse battery staple',
    admin: true,
  });
  admin = (await createToken(database.db, dana.id, { name: 'api' })).token;
  await call('POST', '/workspaces', { key: 'net', name: 'Network' });
});
afterAll(async () => {
  await sync.stop();
  await app.close();
  await database.close();
  rmSync(root, { recursive: true, force: true });
});

const setServers = (id: string, servers: string) =>
  database.db
    .updateTable('credential')
    .set({ fields_json: JSON.stringify(servers ? { servers } : {}) })
    .where('id', '=', id)
    .execute();

describe('a git token given for one server', () => {
  it('is not sent to another by the check, a new project or a changed address', async () => {
    const token = await credential({ servers: [ours.url] });
    expect(token.servers).toEqual([ours.origin]);
    const refusal = new RegExp(
      `^The credential "${token.name}" was given for ${ours.origin}, so it is not sent to ${theirs.origin}\\. Choose .* add ${theirs.origin} to its Git servers and give its token again`,
    );

    expect((await check(theirs.url, token.id)).body.message).toMatch(refusal);
    expect(await project(theirs.url, token.id)).toMatchObject({
      status: 400,
      body: { message: expect.stringMatching(refusal) },
    });
    const made = (await project(ours.url, token.id)).body;
    expect(ours.sent).toContain(`git:${SECRET}`);
    for (const change of [
      { gitUrl: theirs.url },
      { gitUrl: theirs.url, gitRef: 'main' },
      { gitUrl: theirs.url, gitCredential: token.id },
    ])
      expect((await call('PATCH', `/projects/${made.id}`, change)).body.message).toMatch(refusal);
    // Another path on the same server is no other server.
    const path = { gitUrl: ours.url.replace('flows', 'edge') };
    expect((await call('PATCH', `/projects/${made.id}`, path)).status).toBe(200);
    expect(theirs.sent).toEqual([]);
  });

  it('takes one more server with the token only, and one less without', async () => {
    const token = await credential({ servers: [ours.origin] });
    const at = `/credentials/${token.id}`;
    const both = { servers: [ours.origin, theirs.origin] };
    for (const servers of [both.servers, [theirs.origin], []])
      expect(await call('PATCH', at, { servers })).toMatchObject({
        status: 400,
        body: { field: 'token', message: expect.stringMatching(/give the token again/) },
      });
    expect((await call('PATCH', at, { fields: { username: 'deploy' } })).body.servers).toEqual([
      ours.origin,
    ]);
    const wider = await call('PATCH', at, { ...both, secret: { token: SECRET } });
    expect(wider.body.servers).toEqual([...both.servers].sort());
    expect((await call('PATCH', at, { servers: [theirs.origin] })).body.servers).toEqual([
      theirs.origin,
    ]);
    expect((await project(theirs.url, token.id)).status).toBe(201);
    expect(theirs.sent).toContain(`deploy:${SECRET}`);
  });

  it('a new token for other servers is not sent where the project still points', async () => {
    const token = await credential({ servers: [ours.origin] });
    const made = (await project(ours.url, token.id)).body;
    ours.sent.length = 0;
    await call('PATCH', `/credentials/${token.id}`, {
      servers: [theirs.origin],
      secret: { token: 'made-up-new' },
    });
    expect((await call('POST', `/projects/${made.id}/sync`)).body.sync).toMatchObject({
      state: 'error',
      error: expect.stringMatching(/was given for .* so it is not sent to/),
    });
    // A push through this server says the same.
    const dir = mkdtempSync(join(root, 'push-'));
    const to = `${await listening()}${made.gitPath}`.replace('//', `//git:${admin}@`);
    await gitClient(root, dir, 'init', '--quiet', '-b', 'main');
    await gitClient(root, dir, 'commit', '--quiet', '--allow-empty', '-m', 'One');
    const pushed = await gitClient(root, dir, 'push', to, 'main');
    expect(pushed.err).toMatch(/afs: The credential .* so it is not sent to/);
    expect(ours.sent).toEqual([]);
  });
});
let base: string | undefined;
const listening = async () => (base ??= await app.listen({ port: 0, host: '127.0.0.1' }));

describe('a git token nobody named a server for', () => {
  it('is bound by the first repository it opens, not by an address that did not answer', async () => {
    const token = await credential();
    expect(token.servers).toBeUndefined();
    const closed = await gitHost();
    await new Promise((resolve) => closed.server.close(resolve));
    const made = (await project(closed.url, token.id)).body;
    expect((await call('GET', `/credentials/${token.id}`)).body.servers).toBeUndefined();
    // The address typed wrong is corrected.
    expect((await call('PATCH', `/projects/${made.id}`, { gitUrl: ours.url })).status).toBe(200);
    // As a fetch that ended well does it (gitCredential.test.ts): this host has no objects to give.
    await bindFirst(database.db, token.id, ours.url);
    expect((await call('GET', `/credentials/${token.id}`)).body.servers).toEqual([ours.origin]);
    expect((await check(theirs.url, token.id)).status).toBe(400);
    expect(theirs.sent).toEqual([]);
  });
});
describe('a login made for devices (AFS-574)', () => {
  const login = (more: object = {}) =>
    credential({
      kind: 'login',
      fields: { username: 'netops' },
      secret: { password: SECRET },
      ...more,
    });
  it('is sent to no Git server until one is named on it with its password', async () => {
    const made = await login();
    const refusal = new RegExp(
      `^The login "${made.name}" names no Git server, so it is not sent to ${ours.origin}\\. Change .* give its password again`,
    );
    for (const answer of [await check(ours.url, made.id), await project(ours.url, made.id)])
      expect(answer).toMatchObject({
        status: 400,
        body: { message: expect.stringMatching(refusal) },
      });
    const at = `/credentials/${made.id}`;
    const servers = [ours.origin];
    expect(await call('PATCH', at, { servers })).toMatchObject({
      status: 400,
      body: { field: 'password', message: expect.stringMatching(/for no Git server yet/) },
    });
    expect(ours.sent).toEqual([]);
    // Everything else of it is changed as before, without the password.
    expect((await call('PATCH', at, { fields: { username: 'net' } })).status).toBe(200);
    expect((await call('PATCH', at, { servers, secret: { password: SECRET } })).status).toBe(200);
    expect((await check(ours.url, made.id)).body.ok).toBe(true);
    expect((await project(ours.url, made.id)).status).toBe(201);
    expect((await check(theirs.url, made.id)).status).toBe(400);
    expect(theirs.sent).toEqual([]);
  });

  it('goes on for the projects of an earlier version, read already or not', async () => {
    const made = await login({ servers: [ours.origin] });
    const one = (await project(ours.url, made.id)).body;
    await database.db
      .updateTable('credential')
      .set({ fields_json: JSON.stringify({ username: 'netops' }) })
      .where('id', '=', made.id)
      .execute();
    expect(await bindUsed(database.db)).toBe(1);
    ours.sent.length = 0;
    await call('POST', `/projects/${one.id}/sync`);
    expect(ours.sent.length).toBeGreaterThan(0);
  });
});

it('a check that opens a repository binds the token as a project does (AFS-574)', async () => {
  const token = await credential();
  expect((await check(ours.url, token.id)).body).toMatchObject({ ok: true });
  expect((await call('GET', `/credentials/${token.id}`)).body.servers).toEqual([ours.origin]);
  expect((await check(theirs.url, token.id)).status).toBe(400);
  expect(theirs.sent).toEqual([]);
});

describe('the credentials of an upgraded server', () => {
  it('go on with every server they were used on, and with no other', async () => {
    const token = await credential();
    const unused = await credential();
    const one = (await project(ours.url, token.id)).body;
    const two = (await project(theirs.url, token.id)).body;
    await setServers(token.id, '');
    await database.db
      .updateTable('project')
      .set({ commit_id: COMMIT })
      .where('id', '=', one.id)
      .execute();
    expect(await bindUsed(database.db)).toBe(1);
    expect(await bindUsed(database.db)).toBe(0);
    expect((await call('GET', `/credentials/${token.id}`)).body.servers).toEqual(
      [ours.origin, theirs.origin].sort(),
    );
    expect((await call('GET', `/credentials/${unused.id}`)).body.servers).toBeUndefined();
    ours.sent.length = 0;
    theirs.sent.length = 0;
    for (const p of [one, two]) await call('POST', `/projects/${p.id}/sync`);
    expect([ours.sent.length > 0, theirs.sent.length > 0]).toEqual([true, true]);
    const third = await gitHost();
    expect((await check(third.url, token.id)).status).toBe(400);
    expect(third.sent).toEqual([]);
    third.server.close();
  });

  it('an SSH key and a server that is none are not bound', async () => {
    const made = await call('POST', '/workspaces/net/credentials', {
      name: 'Env',
      kind: 'env',
      servers: ['https://git.example.net'],
      secret: { SITE: 'edge' },
    });
    expect(made.body).toMatchObject({ field: 'servers' });
    expect(await credential({ servers: ['ssh://git.example.net/x'] })).toMatchObject({
      field: 'servers',
      message: expect.stringMatching(/is not the address of a Git server/),
    });
    expect((await credential({ servers: ['git.example.net'] })).servers).toEqual([
      'https://git.example.net',
    ]);
  });
});
