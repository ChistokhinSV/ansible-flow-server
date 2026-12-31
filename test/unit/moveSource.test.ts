// AFS-526: a project the server hosts is moved to an external repository in place. The repository it
// moves to is another project of this same server, which only answers to an access token, so the
// credential, the push and its refusals are the real ones over HTTP.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/server/app';
import { listAudit } from '../../src/server/audit/store';
import { createToken } from '../../src/server/auth/tokens';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { createLogger } from '../../src/server/log';
import { Git } from '../../src/server/projects/git';
import { isOwnAddress } from '../../src/server/projects/moveSource';
import {
  createProject,
  createWorkspace,
  getProject,
  type Project,
} from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import {
  createCredential,
  getCredential,
  gitAuthOf,
  reveal,
} from '../../src/server/secrets/credentials';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { gitClient } from './helpers/gitClient';
import { grant } from './helpers/grant';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 });
const PASSWORD = 'correct horse battery staple';
const root = mkdtempSync(join(tmpdir(), 'afs-move-'));
const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };

let database: Database;
let app: FastifyInstance;
let git: Git;
let sync: ProjectSync;
let base: string;
let lines: string[];
let workspace: string;
let token: string;
let credential: string;
const cookies: Record<string, string> = {};

const must = async (cwd: string, ...args: string[]) => {
  const done = await gitClient(root, cwd, ...args);
  if (!done.ok) throw new Error(`git ${args[0]}: ${done.err}`);
  return done.out;
};
const bare = (project: Project) => join(root, 'repos', `${project.id}.git`);
const url = (project: Project) => `http://${base}${project.gitPath}`;
const signedUrl = (project: Project) => `http://git:${token}@${base}${project.gitPath}`;
const now = async (project: Project) => (await getProject(database.db, project.id)) as Project;
const branches = async (project: Project) => Object.fromEntries(await git.refs(project.id));

const hosted = async (name: string) => {
  const made = await createProject(database.db, workspace, { key: name, name }, true);
  return (await sync.sync(made.id)) as Project;
};
/** Commits a file on a branch of a project through the server, as a person's git does. */
const push = async (project: Project, branch: string, file: string) => {
  const dir = mkdtempSync(join(root, 'work-'));
  await must(root, 'clone', '--quiet', signedUrl(project), dir);
  await must(dir, 'checkout', '--quiet', '-B', branch);
  writeFileSync(join(dir, file), `${file}\n`);
  await must(dir, 'add', '--all');
  await must(dir, 'commit', '--quiet', '-m', `Add ${file}`);
  await must(dir, 'push', '--quiet', 'origin', branch);
};
const move = (project: Project, body: object, who = 'dana') =>
  app.inject({
    method: 'POST',
    url: `/api/v2/projects/${project.id}/move-to-source`,
    headers: { cookie: cookies[who] ?? '', host: base },
    payload: body,
  });

beforeAll(async () => {
  lines = [];
  database = openDatabase({ kind: 'sqlite', file: ':memory:' });
  await migrate(database.db as never);
  const db = database.db;
  const log = createLogger({ level: 'debug', format: 'json', write: (l) => lines.push(l) });
  git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
  sync = new ProjectSync(db, git, log, async (project) => {
    const revealed = project.gitCredential
      ? await reveal(db, key, project.gitCredential)
      : undefined;
    return revealed ? gitAuthOf(revealed) : undefined;
  });
  app = buildApp({
    log,
    database,
    instance: 'test',
    masterKey: key,
    projects: { git, sync, allowLocal: true, freshMs: 0 },
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  workspace = (await createWorkspace(db, { key: 'net', name: 'Network' })).id;
  for (const login of ['dana', 'omar']) {
    const user = await createUser(db, {
      login,
      name: login,
      password: PASSWORD,
      admin: login === 'dana',
    });
    if (login === 'dana') token = (await createToken(db, user.id, { name: 'git' })).token;
    const reply = await app.inject({
      method: 'POST',
      url: '/api/v2/session',
      payload: { login, password: PASSWORD },
    });
    cookies[login] =
      /afs_session=[^;]*/.exec([reply.headers['set-cookie']].flat().join(';'))?.[0] ?? '';
  }
  await grant(db, 'net', 'omar');
  credential = (
    await createCredential(db, key, workspace, {
      name: 'Git host token',
      kind: 'git_token',
      secret: { token },
    })
  ).id;
});
afterAll(async () => {
  await sync.stop();
  await app.close();
  await database.close();
  rmSync(root, { recursive: true, force: true });
});

describe('a hosted project moved to an external repository', () => {
  it('has every branch there, stays the same project, and later pushes go on to it', async () => {
    const edge = await hosted('edge');
    await push(edge, 'main', 'site.yml');
    await push(edge, 'try/idea', 'idea.yml');
    const before = await branches(edge);
    expect(Object.keys(before).sort()).toEqual(['main', 'try/idea']);
    const target = await hosted('edge-target');

    // Read and write on the workspace is not enough.
    const omar = await move(edge, { gitUrl: url(target), gitCredential: credential }, 'omar');
    expect(omar.statusCode).toBe(403);
    expect(await branches(target)).toEqual({});

    const moved = await move(edge, { gitUrl: url(target), gitCredential: credential });
    expect(moved.statusCode, moved.body).toBe(200);
    expect(moved.json()).toMatchObject({
      id: edge.id,
      key: 'edge',
      gitPath: edge.gitPath,
      hosted: false,
      gitUrl: url(target),
      gitCredential: credential,
      pollSeconds: 300,
      commit: before.main,
      sync: { state: 'ok' },
    });
    expect(await branches(target)).toEqual(before);
    expect(await branches(edge)).toEqual(before);
    // The token is for that server only from now on.
    expect((await getCredential(database.db, credential))?.servers).toEqual([`http://${base}`]);

    // The repository as it was hosted is kept, whole.
    const line = lines.find((l) => l.includes('Project moved to an external repository')) ?? '{}';
    const { kept, by } = JSON.parse(line) as { kept: string; by: string };
    expect(by).toBe('dana');
    expect(existsSync(kept)).toBe(true);
    await must(kept, 'fsck', '--connectivity-only');
    expect(await must(kept, 'rev-parse', 'refs/heads/try/idea')).toBe(before['try/idea']);

    await push(edge, 'main', 'later.yml');
    const later = await branches(edge);
    expect(later.main).not.toBe(before.main);
    expect(await branches(target)).toEqual(later);

    const [entry] = (await listAudit(database.db, { action: 'project.move-to-source' })).entries;
    expect(entry).toBeDefined();
    const said = lines.join('\n');
    expect(said).not.toContain(token);
    expect(said).not.toContain(Buffer.from(`git:${token}`).toString('base64'));

    // Once is enough: it has a source now.
    expect((await move(edge, { gitUrl: url(target) })).statusCode).toBe(400);
  });

  it('takes what waited for its turn while it moved to the new repository (AFS-583)', async () => {
    const edge = await hosted('waits');
    await push(edge, 'main', 'site.yml');
    const target = await hosted('waits-target');
    const dir = mkdtempSync(join(root, 'work-'));
    await must(root, 'clone', '--quiet', signedUrl(edge), dir);
    await must(dir, 'checkout', '--quiet', '-B', 'try/pushed');
    writeFileSync(join(dir, 'pushed.yml'), 'a: 1\n');
    await must(dir, 'add', '--all');
    await must(dir, 'commit', '--quiet', '-m', 'Pushed');

    // The move holds the project from its first look at the target until everybody else has asked.
    let go = () => {};
    const others = new Promise<void>((resolve) => {
      go = resolve;
    });
    let holds = () => {};
    const held = new Promise<void>((resolve) => {
      holds = resolve;
    });
    const looks = vi.spyOn(git, 'remoteHeads');
    looks.mockImplementationOnce(async (...args) => {
      holds();
      await others;
      return git.remoteHeads(...args);
    });
    const asked = vi.spyOn(sync, 'exclusive');
    const waiting = (n: number) =>
      vi.waitFor(() => {
        const mine = asked.mock.calls.filter(([id]) => id === edge.id).length;
        if (mine < n) throw new Error(`${mine} of ${n} wait`);
      }, 60_000);
    const post = (path: string, payload: object) =>
      app.inject({
        method: 'POST',
        url: `/api/v2/projects/${edge.id}/${path}`,
        headers: { cookie: cookies.dana ?? '', host: base },
        payload,
      });
    try {
      const moving = move(edge, { gitUrl: url(target), gitCredential: credential });
      await held;
      const saving = post('files', {
        changes: [{ op: 'write', path: 'saved.yml', text: 'a: 1\n' }],
      });
      await waiting(2);
      const branching = post('branches', { name: 'try/made', from: 'main' });
      await waiting(3);
      // It was told the branches before the move; what waits is its commit.
      asked.mockImplementationOnce((_id, work) => work());
      const pushing = must(dir, 'push', '--quiet', 'origin', 'try/pushed');
      await waiting(5);
      go();
      expect((await moving).statusCode).toBe(200);
      for (const done of [await saving, await branching])
        expect([200, 201], done.body).toContain(done.statusCode);
      await pushing;
    } finally {
      go();
      looks.mockRestore();
      asked.mockRestore();
    }
    const there = await branches(target);
    expect(Object.keys(there).sort()).toEqual(['main', 'try/made', 'try/pushed']);
    expect(await must(bare(target), 'show', 'main:saved.yml')).toContain('a: 1');
    // The next look at the source takes nothing away.
    await sync.sync(edge.id);
    expect(await branches(edge)).toEqual(there);
  });

  it('gets another address only when a save on its way is through (AFS-592)', async () => {
    const edge = await hosted('readdressed');
    await push(edge, 'main', 'site.yml');
    await push(edge, 'side', 'side.yml');
    const [first, second] = [await hosted('address-one'), await hosted('address-two')];
    for (const to of [first, second])
      for (const branch of ['main', 'side'])
        await must(bare(edge), 'push', '--quiet', bare(to), `${branch}:${branch}`);
    const body = { gitUrl: url(first), gitCredential: credential };
    expect((await move(edge, body)).statusCode).toBe(200);

    // The save has pushed, and waits before that is written down.
    let go = () => {};
    const others = new Promise<void>((resolve) => {
      go = resolve;
    });
    let pushed = () => {};
    const there = new Promise<void>((resolve) => {
      pushed = resolve;
    });
    const real = sync.landed.bind(sync);
    const landing = vi.spyOn(sync, 'landed').mockImplementationOnce(async (...args) => {
      pushed();
      await others;
      return real(...args);
    });
    const change = (payload: object) =>
      app.inject({
        method: 'PATCH',
        url: `/api/v2/projects/${edge.id}`,
        headers: { cookie: cookies.dana ?? '', host: base },
        payload,
      });
    try {
      const saving = app.inject({
        method: 'POST',
        url: `/api/v2/projects/${edge.id}/files`,
        headers: { cookie: cookies.dana ?? '', host: base },
        payload: { branch: 'side', changes: [{ op: 'write', path: 'saved.yml', text: 'a: 1\n' }] },
      });
      await there;
      const changing = change({ gitUrl: url(second) });
      await Promise.race([changing, new Promise((resolve) => setTimeout(resolve, 1500))]);
      go();
      const saved = await saving;
      expect([200, 201], saved.body).toContain(saved.statusCode);
      const asked = await changing;
      expect(asked.statusCode, asked.body).toBe(409);
      expect(asked.json()).toMatchObject({ error: 'commits_lost', lost: [{ branch: 'side' }] });
    } finally {
      go();
      landing.mockRestore();
    }
    expect((await now(edge)).gitUrl).toBe(url(first));
    await sync.sync(edge.id);
    expect(await must(bare(edge), 'show', 'side:saved.yml')).toContain('a: 1');
  });

  it('is refused by a repository with other content, and nothing changes on either side', async () => {
    const core = await hosted('core');
    await push(core, 'main', 'core.yml');
    const target = await hosted('core-target');
    await push(target, 'main', 'other.yml');
    await push(target, 'theirs', 'theirs.yml');
    const [here, there] = [await branches(core), await branches(target)];

    const refused = await move(core, { gitUrl: url(target), gitCredential: credential });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ field: 'gitUrl' });
    expect(refused.json().message).toContain('main, theirs are not the same in this project');
    expect(await now(core)).toMatchObject({ hosted: true, pollSeconds: 0 });
    expect(await branches(core)).toEqual(here);
    expect(await branches(target)).toEqual(there);
  });

  it('stays hosted when the push is refused, and goes through when tried again', async () => {
    const lab = await hosted('lab');
    await push(lab, 'main', 'lab.yml');
    await push(lab, 'next', 'next.yml');
    const here = await branches(lab);
    // A folder: its own hook refuses one branch, as a host's rule for branches does.
    const target = join(root, 'lab-target.git');
    await must(root, 'init', '--quiet', '--bare', '--initial-branch=main', target);
    const hook = join(target, 'hooks', 'update');
    mkdirSync(join(target, 'hooks'), { recursive: true });
    writeFileSync(
      hook,
      '#!/bin/sh\n[ "$1" = refs/heads/next ] && echo "rule: no next" && exit 1\nexit 0\n',
    );
    chmodSync(hook, 0o755);
    const heads = async () =>
      (await must(target, 'for-each-ref', '--format=%(refname:short) %(objectname)'))
        .split('\n')
        .filter(Boolean);

    const refused = await move(lab, { gitUrl: target });
    expect(refused.statusCode, refused.body).toBe(400);
    expect(refused.json()).toMatchObject({ field: 'gitUrl' });
    expect(refused.json().message).toMatch(
      /^The repository did not take the branches: .*stays on this server$/s,
    );
    expect(await now(lab)).toMatchObject({ hosted: true, commit: here.main });
    // All or none: the branch nobody refused is not there either.
    expect(await heads()).toEqual([]);
    // It is still a repository of its own.
    await push(lab, 'main', 'after.yml');
    const after = await branches(lab);

    // As after a push that went through and was not recorded: one branch is there already.
    rmSync(hook);
    await must(bare(lab), 'push', '--quiet', target, 'main:main');
    const moved = await move(lab, { gitUrl: target, pollSeconds: 0 });
    expect(moved.statusCode, moved.body).toBe(200);
    expect(moved.json()).toMatchObject({ hosted: false, gitUrl: target, pollSeconds: 0 });
    expect(await heads()).toEqual([`main ${after.main}`, `next ${after.next}`]);
  });

  it('may be empty, and takes neither its own address nor one that does not answer', async () => {
    const fresh = await hosted('fresh');
    const own = await move(fresh, { gitUrl: url(fresh), gitCredential: credential });
    expect(own.statusCode).toBe(400);
    expect(own.json().message).toMatch(/the project's own address/);
    const nowhere = await move(fresh, { gitUrl: join(root, 'nowhere.git') });
    expect(nowhere.statusCode).toBe(400);
    expect(nowhere.json().message).toMatch(/^The repository cannot be read: (?!fatal)/);
    expect((await now(fresh)).hosted).toBe(true);

    const target = await hosted('fresh-target');
    const moved = await move(fresh, { gitUrl: url(target), gitCredential: credential });
    expect(moved.statusCode, moved.body).toBe(200);
    expect(moved.json()).toMatchObject({ hosted: false, gitUrl: url(target) });
    expect(moved.json().commit).toBeUndefined();
  });

  it('knows its own address by any name the server has', () => {
    const project = { gitPath: '/git/net/edge.git' };
    const hosts = ['192.0.2.10:8443', 'flows.example.com'];
    const is = (address: string) => isOwnAddress(address, project, hosts);
    expect(is('https://flows.example.com/git/net/edge.git')).toBe(true);
    expect(is('https://FLOWS.example.com:443/git/net/edge/')).toBe(true);
    expect(is('https://192.0.2.10:8443/git/net/edge')).toBe(true);
    expect(is('https://flows.example.com/git/net/core.git')).toBe(false);
    expect(is('https://git.example.net/git/net/edge.git')).toBe(false);
    expect(is('git@flows.example.com:git/net/edge.git')).toBe(false);
  });
});
