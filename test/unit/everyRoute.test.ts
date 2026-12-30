// AFS-570: every route of the server, with every method Fastify registers for it (it adds HEAD to a
// GET by itself), has somebody's decision on who may call it, and HEAD is told what GET is told.
// The routes are taken from Fastify itself, not from the catalog that is tested.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance, RouteOptions } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ROUTES } from '../../src/server/api/catalog';
import { buildApp } from '../../src/server/app';
import { createToken } from '../../src/server/auth/tokens';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { createLogger } from '../../src/server/log';
import { Metrics } from '../../src/server/ops/metrics';
import { Git } from '../../src/server/projects/git';
import { createProject, createWorkspace } from '../../src/server/projects/store';
import { ProjectSync } from '../../src/server/projects/sync';
import { RunHub } from '../../src/server/runs/hub';
import { RunQueue } from '../../src/server/runs/queue';
import { createCredential } from '../../src/server/secrets/credentials';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';

const routes: { method: string; url: string; open?: string }[] = [];
vi.mock('fastify', async (real) => {
  const actual = await real<typeof import('fastify')>();
  return {
    ...actual,
    default: (options: object) => {
      const app = actual.default(options) as unknown as FastifyInstance;
      app.addHook('onRoute', (route: RouteOptions) => {
        const { method: methods } = route as { method: string | string[] };
        for (const method of Array.isArray(methods) ? methods : [methods])
          routes.push({
            method,
            url: route.url,
            ...(route.config?.open ? { open: route.config.open } : {}),
          });
      });
      return app;
    },
  };
});

/** The routes of the whole server, once it is built. */
let walk: typeof routes;

const bytes = newKey();
const key: MasterKey = { key: bytes, id: keyId(bytes), source: 'env' };
const root = mkdtempSync(join(tmpdir(), 'afs-every-route-'));
let database: Database;
let app: FastifyInstance;
let sync: ProjectSync;
let hub: RunHub;
/** What stands in an address for each thing a route reaches. */
let there: Record<string, string>;
const as: Record<string, Record<string, string>> = { nobody: {} };

beforeAll(async () => {
  database = openDatabase({ kind: 'sqlite', file: ':memory:' });
  await migrate(database.db as never);
  const db = database.db;
  const log = createLogger({ level: 'fatal', format: 'json', write: () => undefined });
  const git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
  sync = new ProjectSync(db, git, log);
  const queue = new RunQueue(db, 'sqlite', key);
  hub = new RunHub();
  app = buildApp({
    log,
    database,
    instance: 'test',
    masterKey: key,
    runs: queue,
    hub,
    projects: { git, sync, allowLocal: true },
    metrics: new Metrics({ db, version: '2.0.0', designer: '2.0.0' }),
    metricsToken: 'made-up-metrics-token',
    // Registered for their routes' sake: what they do is not asked here.
    environments: { configuredImage: 'example.net/ee:1' } as never,
    schedules: {} as never,
    notifier: {} as never,
    certificate: { store: {} } as never,
    workerJobs: {} as never,
    settings: {} as never,
    inventory: {} as never,
  });
  await app.ready();
  walk = [...routes];
  const net = await createWorkspace(db, { key: 'net', name: 'Network' });
  const lab = await createWorkspace(db, { key: 'lab', name: 'Lab' });
  const project = await createProject(db, net.id, { key: 'edge', name: 'Edge' }, true);
  await sync.sync(project.id);
  const run = await queue.enqueue(
    {
      operation: 'c-1',
      project: project.id,
      commit: 'a'.repeat(40),
      flow: { file: 'flows/a.flow.yaml', key: 'a', name: 'A', version: 1 },
      mode: 'check',
      inputs: {},
      targets: ['fw-01'],
      credentials: [],
    },
    {},
    { id: 'u', login: 'dana' },
  );
  const credential = await createCredential(db, key, net.id, {
    name: 'Source',
    kind: 'git_token',
    secret: { token: 'made-up' },
  });
  there = {
    workspace: net.id,
    gitWorkspace: 'net',
    project: project.id,
    run: run.id,
    credential: credential.id,
  };
  const dana = await createUser(db, { login: 'dana', name: 'Dana Whitfield', admin: true });
  const nina = await createUser(db, { login: 'nina', name: 'Nina Voss' });
  const bearer = async (id: string, workspace?: string) => ({
    authorization: `Bearer ${(await createToken(db, id, { name: 't', ...(workspace ? { workspace } : {}) })).token}`,
  });
  as.dana = await bearer(dana.id);
  // No grant anywhere; and an administrator's token that is for the other workspace only.
  as.nina = await bearer(nina.id);
  as.scoped = await bearer(dana.id, lab.id);
});
afterAll(async () => {
  await sync.stop();
  await app.close();
  await database.close();
  rmSync(root, { recursive: true, force: true });
});

/** A route's address with the ids of things that are there. */
function address(url: string): string {
  const reach = ROUTES[`GET ${url}`]?.reach;
  const [kind, param] = typeof reach === 'object' ? (Object.entries(reach)[0] ?? []) : [];
  return url
    .replace(/^\/api\/v1\/(?!meta$)/, '/api/v2/')
    .replace(/:(\w+)/g, (_all, name) =>
      name === param && there[kind as string]
        ? (there[kind as string] as string)
        : name === 'repo'
          ? 'edge.git'
          : 'x',
    );
}
const ask = async (method: 'GET' | 'HEAD', url: string, who: string) => {
  const stream = 'events' in (ROUTES[`GET ${url}`]?.returns ?? {});
  // `inject` waits for the end, and a stream has none.
  if (method === 'GET' && stream) return undefined;
  return app.inject({ method, url: address(url), headers: as[who] ?? {} });
};

describe('every route and method', () => {
  it('has a decision on who may call it', () => {
    expect(walk.length).toBeGreaterThan(300);
    expect(walk.some((r) => r.method === 'HEAD')).toBe(true);
    const without = walk.filter(
      ({ method, url, open }) =>
        !open && !ROUTES[`${method === 'HEAD' ? 'GET' : method} ${url}`]?.who,
    );
    expect(without).toEqual([]);
    // The app above has every route the catalog knows, so none goes unasked.
    const registered = new Set(walk.map((r) => `${r.method} ${r.url}`));
    expect(Object.keys(ROUTES).filter((route) => !registered.has(route))).toEqual([]);
    // Outside the catalog: each says why itself. A new one is looked at here.
    expect(
      [...new Set(walk.filter((r) => r.open).map((r) => `${r.method} ${r.url}`))].sort(),
    ).toEqual([
      'GET /healthz',
      'GET /mcp',
      'GET /metrics',
      'GET /readyz',
      'HEAD /healthz',
      'HEAD /mcp',
      'HEAD /metrics',
      'HEAD /readyz',
      'POST /mcp',
    ]);
  });

  it('a route nobody decided on is not registered', () => {
    const later = (url: string) => () => {
      const built = buildApp({
        log: createLogger({ level: 'fatal', format: 'json', write: () => undefined }),
        database,
        instance: 'test',
      });
      built.get(url, async () => 'x');
    };
    expect(later('/api/v1/nobody-said')).toThrow(/not described in api\/catalog\.ts/);
    expect(later('/files')).toThrow(/does not say who may call it/);
  });

  it.each(['nobody', 'nina', 'scoped', 'dana'])(
    'HEAD is answered as GET is, for %s',
    async (who) => {
      const wrong: string[] = [];
      let reached = 0;
      for (const { url } of walk.filter((r) => r.method === 'HEAD')) {
        const [head, get] = [await ask('HEAD', url, who), await ask('GET', url, who)];
        if (!get) {
          if (head?.statusCode !== 405 && head?.statusCode !== 401)
            wrong.push(`HEAD ${url}: ${head?.statusCode}, a stream`);
          continue;
        }
        if (head?.statusCode !== get.statusCode)
          wrong.push(`${url}: HEAD ${head?.statusCode}, GET ${get.statusCode}`);
        if (head?.body) wrong.push(`HEAD ${url} has a body`);
        const reach = ROUTES[`GET ${url}`]?.reach;
        if (typeof reach !== 'object' || get.statusCode >= 300) continue;
        reached++;
        if (who !== 'dana' && !(reach && 'projectQuery' in reach))
          wrong.push(`${url}: ${who} is answered ${get.statusCode}`);
      }
      expect(wrong).toEqual([]);
      if (who === 'dana') expect(reached).toBeGreaterThan(10);
    },
  );

  it('who is not signed in is told so by every route that is for someone', async () => {
    const open = ['anyone', 'push hook token', 'worker', 'worker registration token'];
    const answered: string[] = [];
    for (const { method, url } of walk) {
      const who = ROUTES[`${method === 'HEAD' ? 'GET' : method} ${url}`]?.who;
      if (!who || open.includes(who) || !url.startsWith('/api/')) continue;
      if (method === 'HEAD' && 'events' in (ROUTES[`GET ${url}`]?.returns ?? {})) continue;
      const got = await app.inject({ method: method as 'GET', url: address(url) });
      // A signed link's routes say what they ask for: a link that is good.
      if (
        ![401, ...(who === 'may run the published operation' ? [400, 404, 422] : [])].includes(
          got.statusCode,
        )
      )
        answered.push(`${method} ${url} (${who}): ${got.statusCode}`);
    }
    expect(answered).toEqual([]);
  });

  it('a HEAD of a stream of events ends at once and listens to nothing', async () => {
    const listen = vi.spyOn(hub, 'subscribe');
    for (const id of [there.run, 'no-such-run'])
      for (const who of ['nobody', 'nina', 'dana']) {
        const head = await app.inject({
          method: 'HEAD',
          url: `/api/v2/runs/${id}/events`,
          headers: as[who] ?? {},
        });
        expect(head.statusCode).toBe(who === 'nobody' ? 401 : 405);
      }
    expect(listen).not.toHaveBeenCalled();
  });
});
