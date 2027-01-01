// AFS-435 part 2b (ADR-0044 §2): /api/v1 keeps only the protocols with their own version and the
// facade's routes; the rest answers 410 with its /api/v2 address. Every v1 answer says it is
// deprecated, and the calls are counted by route and caller for the upgrade report.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { servedAtV1 } from '../../src/server/api/v1gate';
import { buildApp } from '../../src/server/app';
import { SESSION_COOKIE, startSession } from '../../src/server/auth/sessions';
import { createToken } from '../../src/server/auth/tokens';
import { createUser } from '../../src/server/auth/users';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { createLogger } from '../../src/server/log';
import { MCP_CALL, MCP_HEADER } from '../../src/server/mcp/mark';
import { Git } from '../../src/server/projects/git';
import { ProjectSync } from '../../src/server/projects/sync';
import { RunQueue } from '../../src/server/runs/queue';
import { keyId, newKey } from '../../src/server/secrets/masterKey';
import { emptyPeople } from './helpers/clean';

describe('the /api/v1 gate', () => {
  let database: Database;
  let app: FastifyInstance;
  let dana: string;
  let page: string;
  let admin: string;
  let sync: ProjectSync;
  const root = mkdtempSync(join(tmpdir(), 'afs-v1gate-'));

  beforeAll(async () => {
    database = openDatabase({ kind: 'sqlite', file: ':memory:' });
    await migrate(database.db as never);
    await emptyPeople(database.db);
    const user = await createUser(database.db, { login: 'dana', name: 'Dana Whitfield' });
    dana = (await createToken(database.db, user.id, { name: 'ci-nightly' })).token;
    page = await startSession(database.db, user.id, {});
    const boss = await createUser(database.db, { login: 'root', name: 'Admin', admin: true });
    admin = (await createToken(database.db, boss.id, { name: 'admin' })).token;
    const log = createLogger({ level: 'silent', format: 'json', write: () => undefined });
    const git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
    sync = new ProjectSync(database.db, git, log);
    const bytes = newKey();
    const key = { key: bytes, id: keyId(bytes), source: 'env' as const };
    app = buildApp({
      log,
      database,
      instance: 'test',
      masterKey: key,
      runs: new RunQueue(database.db, database.kind, key),
      projects: { git, sync, allowLocal: true },
    });
  });
  afterAll(async () => {
    await app?.close();
    await sync?.stop();
    await database?.close();
    rmSync(root, { recursive: true, force: true });
  });

  const get = (url: string, token = dana, headers: Record<string, string> = {}) =>
    app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}`, ...headers } });

  it('a route outside the facade is gone, and says its /api/v2 address', async () => {
    const reply = await get('/api/v1/workspaces?x=1');
    expect(reply.statusCode).toBe(410);
    expect(reply.headers.deprecation).toBe('true');
    expect(reply.json()).toMatchObject({ error: 'gone', movedTo: '/api/v2/workspaces' });
    // A write is refused before its body is read: it never runs.
    const write = await app.inject({
      method: 'POST',
      url: '/api/v1/workspaces',
      headers: { authorization: `Bearer ${dana}` },
      payload: { key: 'lab', name: 'Lab' },
    });
    expect(write.statusCode).toBe(410);
    expect((await get('/api/v2/workspaces')).statusCode).toBe(200);
  });

  it('AFS-499: a page left open over the upgrade is told to reload, a client is not', async () => {
    const asked = async (url: string, headers: Record<string, string>) => {
      const reply = await app.inject({ method: 'POST', url, headers });
      expect(reply.statusCode, url).toBe(410);
      return reply.json();
    };
    const cookie = `${SESSION_COOKIE}=${page}`;
    // Of a route that left v1, and of one renamed in 1.4 (a 1.3.1 page).
    for (const [url, now] of [
      ['/api/v1/workspaces', '/api/v2/workspaces'],
      ['/api/v1/launch-configs/c1', '/api/v2/operations/c1'],
    ] as const)
      for (const headers of [{ cookie }, { 'sec-fetch-site': 'same-origin' }] as Record<
        string,
        string
      >[]) {
        const told = await asked(url, headers);
        expect(told).toMatchObject({ error: 'gone', movedTo: now });
        expect(told.message).toMatch(/was not done\. .*reload this page/);
        expect(told.message).not.toContain('/api/');
      }
    const client = await asked('/api/v1/launch-configs/c1', { authorization: `Bearer ${dana}` });
    expect(client.message).toContain('is now /api/v2/operations/c1');
  });

  it('the facade and the protocols with their own version still answer, deprecated', async () => {
    const runs = await get('/api/v1/runs');
    expect(runs.statusCode).toBe(200);
    expect(runs.headers.deprecation).toBe('true');
    expect((await get('/api/v1/meta')).statusCode).toBe(200);
    expect(servedAtV1('POST', '/api/v1/worker/claim')).toBe(true);
    expect(servedAtV1('POST', '/api/v1/workers/register')).toBe(true);
    expect(servedAtV1('POST', '/api/v1/hooks/projects/:id/push')).toBe(true);
    expect(servedAtV1('GET', '/api/v1/auth/oidc/:key/callback')).toBe(true);
    expect(servedAtV1('GET', '/api/v1/runs/:id/hosts')).toBe(true);
    expect(servedAtV1('POST', '/api/v1/runs/:id/relaunch')).toBe(false);
    // v2 is not deprecated.
    expect((await get('/api/v2/runs')).headers.deprecation).toBeUndefined();
  });

  it("MCP's own calls inside the server pass", async () => {
    const reply = await get('/api/v1/workspaces', dana, { [MCP_HEADER]: MCP_CALL });
    expect(reply.statusCode).toBe(200);
    expect(reply.headers.deprecation).toBeUndefined();
  });

  it('the upgrade report says who still calls /api/v1, a token by its name and owner', async () => {
    await get('/api/v1/runs');
    const report = await get('/api/v2/upgrade-report', admin);
    expect(report.statusCode).toBe(200);
    const use = report.json().v1Use as { route: string; caller: string; count: number }[];
    const runs = use.find((u) => u.route === 'GET /api/v1/runs');
    expect(runs).toMatchObject({ caller: 'token ci-nightly of dana' });
    expect(runs?.count).toBeGreaterThanOrEqual(2);
    expect(use.find((u) => u.route === 'GET /api/v1/workspaces')?.count).toBe(1);
    // AFS-588: what stays at v1 (asked for in a test above) is nothing to move.
    expect(use.some((u) => u.route === 'GET /api/v1/meta')).toBe(false);
    // Calls made at /api/v2 and MCP's own are not counted.
    expect(use.some((u) => u.route.includes('/api/v2/'))).toBe(false);
  });
});
