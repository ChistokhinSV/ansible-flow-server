// AFS-574: a source that redirects. A project's credential goes to the origin of the project's
// address and to no other, whatever the source answers; a redirect on the same origin (a renamed
// repository, an address typed without .git) goes on working. Real git against real servers that
// write down who was sent a sign-in.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { type AddressInfo, connect, createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGunzip } from 'node:zlib';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/server/app';
import { createToken } from '../../src/server/auth/tokens';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { awxReader } from '../../src/server/drafts/startFrom';
import { createLogger } from '../../src/server/log';
import { Git, type GitError, redirectedTo } from '../../src/server/projects/git';
import { createProject, createWorkspace, getProject } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { selfSignedCertificate } from '../../src/server/tls/certificates';
import { gitClient } from './helpers/gitClient';
import { type TestRepo, testRepo } from './helpers/repo';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 });
const root = mkdtempSync(join(tmpdir(), 'afs-redirect-'));
const AUTH = { username: 'deploy', password: 'made-up-secret' };
const SENT = `Basic ${Buffer.from('deploy:made-up-secret').toString('base64')}`;

interface Host {
  origin: string;
  /** Every request: what was asked, and whether it brought the sign-in. */
  seen: { ask: string; signedIn: boolean }[];
  server: Server;
}
/** Answers a request itself (true), or leaves it to the repository. */
type Rule = (request: IncomingMessage, response: ServerResponse) => boolean;

let repo: TestRepo;
let pair: { certificate: string; key: string };
const hosts: Host[] = [];

/** A git host: `rule` first, then every address is the one repository there is. */
async function host(rule: Rule = () => false, tls = false): Promise<Host> {
  const seen: Host['seen'] = [];
  const answer = (request: IncomingMessage, response: ServerResponse) => {
    seen.push({
      ask: `${request.method} ${request.url?.split('?')[0]}`,
      signedIn: request.headers.authorization === SENT,
    });
    if (rule(request, response)) return;
    const url = new URL(request.url ?? '/', 'http://x');
    const get = request.method === 'GET';
    const service = get ? url.searchParams.get('service') : url.pathname.split('/').at(-1);
    if (service !== 'git-upload-pack' && service !== 'git-receive-pack') {
      response.writeHead(404).end();
      return;
    }
    response.setHeader(
      'content-type',
      `application/x-${service}-${get ? 'advertisement' : 'result'}`,
    );
    const child = spawn(
      'git',
      [service.slice(4), '--stateless-rpc', ...(get ? ['--advertise-refs'] : []), repo.dir],
      { windowsHide: true },
    );
    if (get) {
      const line = `# service=${service}\n`;
      response.write(`${(line.length + 4).toString(16).padStart(4, '0')}${line}0000`);
      child.stdin.end();
    } else
      (request.headers['content-encoding'] === 'gzip'
        ? request.pipe(createGunzip())
        : request
      ).pipe(child.stdin);
    child.stdin.on('error', () => undefined);
    child.stdout.pipe(response);
  };
  const server = tls
    ? createTlsServer({ cert: pair.certificate, key: pair.key }, answer)
    : createServer(answer);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const made = {
    origin: `${tls ? 'https' : 'http'}://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    server,
  };
  hosts.push(made);
  return made;
}
/** Sends every request on, to the same path (after `path`) of another address. */
const to =
  (origin: () => string, status = 302, path = (p: string) => p): Rule =>
  (request, response) => {
    const next = path(request.url ?? '');
    if (next === request.url && !origin()) return false;
    response.writeHead(status, { location: `${origin()}${next}` }).end();
    return true;
  };
const signedIn = (h: Host) => h.seen.filter((s) => s.signedIn).map((s) => s.ask);

let git: Git;
const problem = (work: Promise<unknown>) =>
  work.then(
    () => 'no problem',
    (e: GitError) => e.message,
  );

beforeAll(async () => {
  pair = await selfSignedCertificate(['127.0.0.1', 'localhost']);
  git = new Git({
    reposDir: join(root, 'repos'),
    allowLocal: true,
    caBundle: pair.certificate,
  });
  await git.ensure('p1', 'main');
});
beforeEach(() => {
  repo = testRepo();
});
afterEach(async () => {
  for (const h of hosts.splice(0)) {
    h.server.closeAllConnections();
    await new Promise((resolve) => h.server.close(resolve));
  }
  repo.remove();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('a source that redirects to another origin', () => {
  // Another port of the same machine is another origin, as another host is.
  const calls: [string, (url: string) => Promise<unknown>][] = [
    ['a fetch', (url) => git.fetch('p1', url, AUTH)],
    ['a check of the address', (url) => git.remoteBranches(url, AUTH)],
    [
      'a saved draft',
      (url) => git.publish('p1', 'main', 'a'.repeat(40), 'b'.repeat(40), { url, auth: AUTH }),
    ],
    [
      'a new branch',
      async (url) => {
        await git.fetch('p1', repo.dir);
        const commit = await git.resolve('p1', 'main');
        await git.setBranch('p1', 'other', { commit }, { url, auth: AUTH });
      },
    ],
  ];
  it.each(calls)('%s gives it no credential and says where it goes', async (_name, call) => {
    const elsewhere = await host();
    const source = await host(to(() => elsewhere.origin));
    const said = await problem(call(`${source.origin}/net/edge.git`));
    expect(signedIn(elsewhere)).toEqual([]);
    expect(elsewhere.seen).toEqual([]);
    expect(said).toContain(`${elsewhere.origin}/net/edge.git`);
    expect(said).toMatch(/credential is not sent there.*repository address/);
    expect(signedIn(source).length).toBeGreaterThan(0);
  });

  it('nor at the end of a chain that began on its own origin', async () => {
    const elsewhere = await host();
    const source = await host((request, response) => {
      const path = request.url ?? '';
      const next = path.startsWith('/a/')
        ? path.replace('/a/', '/b/')
        : `${elsewhere.origin}${path}`;
      response.writeHead(301, { location: next }).end();
      return true;
    });
    const said = await problem(git.fetch('p1', `${source.origin}/a/edge.git`, AUTH));
    expect(elsewhere.seen).toEqual([]);
    expect(said).toContain(`${elsewhere.origin}/b/edge.git`);
  });

  it('nor when only the later requests are redirected', async () => {
    const elsewhere = await host();
    // Something to fetch: two repositories made within one second have the same first commit.
    repo.commit({ 'later.txt': 'later\n' });
    const source = await host((request, response) =>
      request.method === 'POST' ? to(() => elsewhere.origin, 307)(request, response) : false,
    );
    const said = await problem(git.fetch('p1', `${source.origin}/edge.git`, AUTH));
    expect(source.seen.map((s) => s.ask)).toContain('POST /edge.git/git-upload-pack');
    expect(elsewhere.seen).toEqual([]);
    expect(said).toMatch(/redirect that is not followed with a credential/);
  });

  it('nor when it points to other places for its objects (a host without smart HTTP)', async () => {
    const elsewhere = await host();
    const commit = repo.commit({ 'a.txt': 'a\n' });
    const source = await host((request, response) => {
      const path = request.url ?? '';
      if (path.includes('/info/refs')) response.end(`${commit}\trefs/heads/main\n`);
      else if (path.endsWith('/HEAD')) response.end('ref: refs/heads/main\n');
      else if (path.endsWith('alternates')) response.end(`${elsewhere.origin}/edge.git/objects\n`);
      else response.writeHead(404).end();
      return true;
    });
    await problem(git.fetch('p1', `${source.origin}/edge.git`, AUTH));
    expect(source.seen.length).toBeGreaterThan(1);
    expect(elsewhere.seen).toEqual([]);
  });

  it('nor over plain http from https, on the same host', async () => {
    const plain = await host();
    const source = await host(
      to(() => plain.origin),
      true,
    );
    const said = await problem(git.fetch('p1', `${source.origin}/edge.git`, AUTH));
    expect(signedIn(source).length).toBeGreaterThan(0);
    expect(plain.seen).toEqual([]);
    expect(said).toMatch(/redirects to http:.*not https/);
  });

  it('a source without a credential is followed as before', async () => {
    const elsewhere = await host();
    const source = await host(to(() => elsewhere.origin));
    expect(await git.remoteBranches(`${source.origin}/edge.git`)).toEqual(['main']);
  });
});

describe('a source that redirects on its own origin', () => {
  it('is read and pushed to at its new address, signed in', async () => {
    const source = await host(
      (request, response) =>
        !request.url?.startsWith('/new/') &&
        to(
          () => '',
          301,
          (p) => p.replace(/^\/old\/edge(\.git)?\//, '/new/edge.git/'),
        )(request, response),
      true,
    );
    const url = `${source.origin}/old/edge`;
    const first = repo.commit({ 'a.txt': 'a\n' });
    expect(await git.remoteBranches(url, AUTH)).toEqual(['main']);
    await git.fetch('p1', url, AUTH);
    expect(await git.resolve('p1', 'main')).toBe(first);
    await git.setBranch('p1', 'fix', { commit: first }, { url, auth: AUTH });
    expect(await git.remoteBranches(url, AUTH)).toEqual(['fix', 'main']);
    expect(source.seen.every((s) => s.signedIn)).toBe(true);
  });

  it('in circles ends, and says so', async () => {
    const source = await host(
      to(
        () => '',
        302,
        (p) => p.replace(/^\/(\w)\//, (_all, c) => (c === 'a' ? '/b/' : '/a/')),
      ),
    );
    expect(await problem(git.fetch('p1', `${source.origin}/a/edge.git`, AUTH))).toMatch(
      /again and again/,
    );
  });

  it('to a page and not a repository is named as that', () => {
    const at = (location: string) => () =>
      redirectedTo('https://git.example.net/net/edge', location);
    expect(at('/net/edge.git/info/refs?service=git-upload-pack')()).toBe(
      'https://git.example.net/net/edge.git',
    );
    expect(at('https://GIT.example.net:443/x.git/info/refs')()).toBe(
      'https://git.example.net/x.git',
    );
    expect(at('/sign-in?token=abc')).toThrow(/sign-in, which is not a repository/);
    // On another host too: nobody is told to make a sign-in page the project's address.
    const page = at('https://login.example.org/oauth/authorize?client=git');
    expect(page).toThrow(/https:\/\/login\.example\.org\/oauth\/authorize, which is not a repo/);
    expect(page).not.toThrow(/set the project's repository address to it/);
    expect(at('https://git.example.net:8443/net/edge.git/info/refs')).toThrow(
      /another host or port/,
    );
    expect(at('https://u:p@git.example.org/e.git/info/refs')).toThrow(
      /host or port, https:\/\/git\.example\.org\/e\.git\. /,
    );
    expect(at('http://git.example.net/net/edge/info/refs')).toThrow(/not https/);
    expect(redirectedTo('https://svc@git.example.net/a', '/b.git/info/refs')).toBe(
      'https://svc@git.example.net/b.git',
    );
  });
});

describe('a proxy', () => {
  it('is not shown the credential', async () => {
    const source = await host(undefined, true);
    let asked = '';
    const proxy = createTcpServer((socket) => {
      socket.once('data', (head) => {
        asked += head.toString('latin1');
        const out = connect(Number(new URL(source.origin).port), '127.0.0.1', () => {
          socket.write('HTTP/1.1 200 OK\r\n\r\n');
          socket.pipe(out).pipe(socket);
        });
        out.on('error', () => socket.destroy());
      });
      socket.on('error', () => undefined);
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    vi.stubEnv('HTTPS_PROXY', `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`);
    vi.stubEnv('NO_PROXY', '');
    vi.stubEnv('no_proxy', '');
    try {
      expect(await git.remoteBranches(`${source.origin}/edge.git`, AUTH)).toEqual(['main']);
      expect(asked).toMatch(/^CONNECT /);
      expect(asked).not.toMatch(/^authorization/im);
      expect(signedIn(source).length).toBeGreaterThan(0);
    } finally {
      vi.unstubAllEnvs();
      proxy.close();
    }
  });
});

describe('a project whose source redirects', () => {
  let database: Database;
  let app: FastifyInstance;
  let sync: ProjectSync;
  let token: string;
  let workspace: string;
  let base: string;

  beforeAll(async () => {
    database = openDatabase({ kind: 'sqlite', file: ':memory:' });
    await migrate(database.db as never);
    const log = createLogger({ level: 'debug', format: 'json', write: () => undefined });
    sync = new ProjectSync(database.db, git, log, async () => AUTH);
    app = buildApp({
      log,
      database,
      instance: 'test',
      projects: { git, sync, allowLocal: true, freshMs: 0 },
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    base = `127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const dana = await createUser(database.db, {
      login: 'dana',
      name: 'Dana Whitfield',
      password: 'correct horse battery staple',
      admin: true,
    });
    token = (await createToken(database.db, dana.id, { name: 'git' })).token;
    workspace = (await createWorkspace(database.db, { key: 'net', name: 'Network' })).id;
    await database.db
      .insertInto('credential')
      .values({
        id: 'c1',
        workspace_id: workspace,
        name: 'Source',
        kind: 'git_token',
        description: null,
        fields_json: '{}',
        has_json: '["token"]',
        secret_enc: 'sealed',
        refs_json: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .execute();
  });
  afterAll(async () => {
    await sync.stop();
    await app.close();
    await database.close();
  });

  it('says so as its state, and a push through the server is refused with the same words', async () => {
    const elsewhere = await host();
    let moved = '';
    let pushOnly = '';
    const source = await host((request, response) => {
      const push = request.method === pushOnly && request.url?.includes('git-receive-pack');
      if (push)
        return to(() => elsewhere.origin, pushOnly === 'GET' ? 301 : 307)(request, response);
      return moved ? to(() => moved)(request, response) : false;
    });
    const made = await createProject(
      database.db,
      workspace,
      {
        key: 'edge',
        name: 'Edge',
        gitUrl: `${source.origin}/net/edge.git`,
        gitCredential: 'c1',
        pollSeconds: 0,
      },
      true,
    );
    expect((await sync.sync(made.id))?.sync).toMatchObject({ state: 'ok' });
    const dir = join(root, 'work');
    const client = (cwd: string, ...args: string[]) => gitClient(root, cwd, ...args);
    expect(
      (await client(root, 'clone', '-q', `http://git:${token}@${base}${made.gitPath}`, dir)).ok,
    ).toBe(true);
    await client(dir, 'commit', '--quiet', '--allow-empty', '-m', 'Mine');

    moved = elsewhere.origin;
    const state = (await sync.sync(made.id))?.sync;
    expect(state).toMatchObject({ state: 'error' });
    expect(state?.error).toContain(`another host or port, ${elsewhere.origin}/net/edge.git`);
    const pushed = await client(dir, 'push', 'origin', 'HEAD:refs/heads/mine');
    expect(pushed.ok).toBe(false);
    expect(pushed.err).toMatch(/afs: The source redirects to another host or port/);
    expect(elsewhere.seen).toEqual([]);

    // Redirected for a push only, at its question or at its answer: said in words, not git's.
    moved = '';
    for (const only of ['GET', 'POST']) {
      pushOnly = only;
      const answered = await client(dir, 'push', 'origin', 'HEAD:refs/heads/mine');
      expect(answered.ok, only).toBe(false);
      expect(answered.err, only).toMatch(
        /afs: the project's source answers a push with a redirect/,
      );
      expect(answered.err, only).not.toMatch(/returned error|RPC failed|did not accept/);
    }
    pushOnly = '';
    expect(elsewhere.seen).toEqual([]);

    // The same repository under a new name on the same host: the push goes through.
    moved = '';
    const renamed = await host((request, response) =>
      request.url?.startsWith('/net/')
        ? to(
            () => '',
            301,
            (p) => p.replace('/net/', '/ops/'),
          )(request, response)
        : false,
    );
    await database.db
      .updateTable('project')
      .set({ git_url: `${renamed.origin}/net/edge.git` } as never)
      .where('id', '=', made.id)
      .execute();
    // The credential was bound to the first host as it was read.
    await database.db
      .updateTable('credential')
      .set({ fields_json: JSON.stringify({ servers: renamed.origin }) })
      .execute();
    const again = await client(dir, 'push', 'origin', 'HEAD:refs/heads/mine');
    expect(again.err).not.toMatch(/afs:/);
    expect(again.ok).toBe(true);
    expect((await getProject(database.db, made.id))?.sync.state).toBe('ok');
  });
});

describe("AWX's token", () => {
  it('goes along a redirect of its own address and to no other', async () => {
    const elsewhere = await host((_request, response) => {
      response.end('{"from":"elsewhere"}');
      return true;
    });
    const got: (string | undefined)[] = [];
    const awx = await host((request, response) => {
      got.push(request.headers.authorization);
      if (request.url === '/api/v2/me/') response.end('{"ok":true}');
      else
        response
          .writeHead(302, {
            location: request.url === '/api/v2/me' ? '/api/v2/me/' : `${elsewhere.origin}/x`,
          })
          .end();
      return true;
    });
    const read = awxReader(awx.origin, 'made-up-token');
    expect(await read.get('/api/v2/me')).toEqual({ ok: true });
    expect(got).toEqual(['Bearer made-up-token', 'Bearer made-up-token']);
    expect(await problem(read.get('/api/v2/ping'))).toContain(`redirects to ${elsewhere.origin}`);
    expect(elsewhere.seen).toEqual([]);
  });
});
