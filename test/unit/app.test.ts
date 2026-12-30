import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/server/app';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { instanceId } from '../../src/server/db/settings';
import { createLogger } from '../../src/server/log';
import { readiness } from '../../src/server/ops/health';

let database: Database;
let app: FastifyInstance;
let lines: string[];

beforeEach(async () => {
  lines = [];
  database = openDatabase({ kind: 'sqlite', file: ':memory:' });
  await migrate(database.db as never);
  app = buildApp({
    log: createLogger({ level: 'info', format: 'json', write: (line) => lines.push(line) }),
    database,
    instance: await instanceId(database.db),
  });
});
afterEach(async () => {
  await app.close();
  await database.close().catch(() => undefined);
});

describe('the HTTP server', () => {
  it('/healthz says the process is up', async () => {
    const reply = await app.inject({ method: 'GET', url: '/healthz' });
    expect(reply.statusCode).toBe(200);
    expect(reply.json()).toEqual({ status: 'ok' });
  });

  it('/readyz says the database answers, and 503 when it does not', async () => {
    const ready = await app.inject({ method: 'GET', url: '/readyz' });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({
      status: 'ready',
      database: 'sqlite',
      checks: { database: { state: 'ok' } },
    });

    await database.close();
    const down = await app.inject({ method: 'GET', url: '/readyz' });
    expect(down.statusCode).toBe(503);
    // The reason is in the log, not in the answer.
    expect(down.json()).toEqual({
      status: 'unavailable',
      database: 'sqlite',
      checks: { database: { state: 'fail' } },
    });
    expect(lines.some((line) => line.includes('The database does not answer'))).toBe(true);
  });

  it('AFS-499: the checks and the pages answer a browser with a session while the database is away', async () => {
    const get = (url: string) =>
      app.inject({ method: 'GET', url, headers: { cookie: `afs_session=${'x'.repeat(43)}` } });
    await database.close();
    expect((await get('/healthz')).statusCode).toBe(200);
    expect((await get('/readyz')).statusCode).toBe(503);
    // The page's own answer (no pages are built here), not a 500.
    expect((await get('/')).statusCode).toBe(404);
    // Who is asking still matters to the API.
    expect((await get('/api/v2/session')).statusCode).toBe(500);
  });

  it('AFS-499: a database that hangs is unavailable, soon', async () => {
    const hangs = { kind: 'postgres', ping: () => new Promise<void>(() => undefined) };
    expect(await readiness({ database: hangs, waitMs: 20 })).toMatchObject({
      status: 'unavailable',
      checks: { database: { state: 'fail' } },
    });
  });

  it('/api/v1/meta names the server, its versions and this installation', async () => {
    const reply = await app.inject({ method: 'GET', url: '/api/v1/meta' });
    expect(reply.statusCode).toBe(200);
    const meta = reply.json() as Record<string, unknown>;
    expect(meta).toMatchObject({ name: 'Ansible Flow Server', api: 'v1' });
    expect(meta.instance).toMatch(/^[0-9a-f-]{36}$/);
    expect(meta.designer).toMatchObject({ format: 2 });
  });

  it('an address with nothing at it is a 404 in JSON, without the query', async () => {
    const reply = await app.inject({ method: 'GET', url: '/nothing/here?token=abc' });
    expect(reply.statusCode).toBe(404);
    expect(reply.json()).toEqual({ error: 'not_found', message: 'Nothing at /nothing/here' });
  });

  it('AFS-408: an address of before 1.4 is gone, and says where it went', async () => {
    const gone = async (url: string, method: 'GET' | 'POST' = 'GET') => {
      const reply = await app.inject({ method, url });
      expect(reply.statusCode, url).toBe(410);
      expect(reply.json().error).toBe('gone');
      return reply.json().movedTo as string;
    };
    expect(await gone('/api/v1/projects/p1/launch-configs')).toBe('/api/v2/projects/p1/operations');
    expect(await gone('/api/v1/launch-configs/c1/launch?x=1', 'POST')).toBe(
      '/api/v2/operations/c1/launch',
    );
    expect(await gone('/api/v1/launch-configs/c1/action/tokens')).toBe(
      '/api/v2/operations/c1/publication/tokens',
    );
    expect(await gone('/api/v1/actions/c1/run', 'POST')).toBe(
      '/api/v2/operations/published/c1/run',
    );
    expect(await gone('/api/v1/workspaces/w1/actions')).toBe(
      '/api/v2/workspaces/w1/published-operations',
    );
    expect(await gone('/api/v1/groups/g1/action-grants')).toBe(
      '/api/v2/groups/g1/operation-grants',
    );
    const message = (await app.inject({ method: 'GET', url: '/api/v1/actions' })).json().message;
    expect(message).toContain('/api/v1/actions is now /api/v2/operations/published');
    // The old words stay in it: they are what the reader of the message knows.
    expect(message).toMatch(/^Launch configurations and actions are operations since/);
  });

  it('AFS-435: /api/v2 reaches the routes of /api/v1, and /api/meta names both', async () => {
    const meta = (await app.inject({ method: 'GET', url: '/api/meta' })).json();
    expect(Object.keys(meta.apis)).toEqual(['v2', 'v1']);
    expect(meta.apis.v2.features).toContain('idempotency-keys');
    expect(meta).toMatchObject({ name: 'Ansible Flow Server', instance: meta.instance });
    expect(meta.api).toBeUndefined();
    // AFS-454: the pages read it for how much HTML a summary may use.
    expect(meta.summaryHtml).toBe('safe');
    // The document names the v2 addresses, so the reference page and generated clients speak v2
    // (v2 has no meta of its own). v1's document went with the rest of v1 (AFS-435 part 2b).
    const v2 = await app.inject({ method: 'GET', url: '/api/v2/openapi.json' });
    expect(v2.statusCode).toBe(200);
    const v2Paths = Object.keys(v2.json().paths);
    expect(v2Paths).toContain('/api/v2/openapi.json');
    expect(v2Paths.filter((path) => path.startsWith('/api/v1/'))).toEqual([]);
    expect(v2Paths).not.toContain('/api/v2/meta');
    expect(v2Paths).toContain('/api/meta');
    const v1 = await app.inject({ method: 'GET', url: '/api/v1/openapi.json' });
    expect(v1.statusCode).toBe(410);
    expect(v1.json().movedTo).toBe('/api/v2/openapi.json');
    // What a server speaks is read at /api/meta: v1's meta speaks only of v1.
    expect((await app.inject({ method: 'GET', url: '/api/v2/meta' })).statusCode).toBe(404);
  });

  it('AFS-435: an unknown API address is a JSON 404 naming the address as sent', async () => {
    for (const url of ['/api/v2/nothing', '/api/v3/runs', '/api/nothing']) {
      const reply = await app.inject({ method: 'GET', url });
      expect(reply.statusCode, url).toBe(404);
      expect(reply.json(), url).toEqual({ error: 'not_found', message: `Nothing at ${url}` });
    }
    // An address that moved in 1.4 was never one of v2: not "gone", nothing.
    const old = await app.inject({ method: 'GET', url: '/api/v2/actions' });
    expect(old.statusCode).toBe(404);
  });

  it('a failure inside is a 500 that says nothing of what failed', async () => {
    app.get('/boom', { config: { open: 'test' } }, async () => {
      throw new Error('secret detail: /var/lib/flows/afs.db is locked');
    });
    const reply = await app.inject({ method: 'GET', url: '/boom' });
    expect(reply.statusCode).toBe(500);
    const body = reply.json() as Record<string, unknown>;
    expect(body).toMatchObject({ error: 'internal', message: 'The server could not do this' });
    expect(JSON.stringify(body)).not.toContain('afs.db');
    // The log has it, with the request it belongs to.
    expect(lines.some((line) => line.includes('afs.db is locked'))).toBe(true);
    expect(typeof body.request).toBe('string');
  });

  it('AFS-523: says that the database is away or the disk is full, and nothing of where', async () => {
    let away = true;
    const real = database.ping;
    database.ping = async () => {
      if (away) throw new Error('gone');
    };
    const errors: Record<string, Error> = {
      pg: Object.assign(new Error('terminating connection of db.example.net'), { code: '57P01' }),
      net: Object.assign(new Error('getaddrinfo ENOTFOUND db.example.net'), { code: 'ENOTFOUND' }),
      full: Object.assign(new Error('database or disk is full'), { errcode: 13 }),
    };
    app.get<{ Params: { what: string } }>(
      '/fails/:what',
      { config: { open: 'test' } },
      async (request) => {
        throw errors[request.params.what];
      },
    );
    const ask = (what: string) => app.inject({ method: 'GET', url: `/fails/${what}` });
    try {
      for (const what of ['pg', 'net']) {
        const reply = await ask(what);
        expect(reply.statusCode, what).toBe(503);
        expect(reply.json().message).toMatch(/^The server's database does not answer just now/);
        expect(reply.body).not.toContain('example.net');
      }
      expect((await ask('full')).json().message).toMatch(/is full, so this was not done/);
      // The database answers: the connection that failed was to something else.
      away = false;
      expect((await ask('net')).statusCode).toBe(500);
    } finally {
      database.ping = real;
    }
  });

  it('a request that is wrong is a 4xx with its reason', async () => {
    app.post('/echo', { config: { open: 'test' } }, async (request) => request.body);
    const reply = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'application/json' },
      payload: '{not json',
    });
    expect(reply.statusCode).toBe(400);
    expect(reply.json()).toHaveProperty('message');
  });

  it('AFS-140: a request the schema refuses says so in plain words, with the field', async () => {
    app.post(
      '/named',
      {
        config: { open: 'test' },
        schema: {
          body: {
            type: 'object',
            required: ['name'],
            properties: {
              name: { type: 'string', minLength: 1, maxLength: 200 },
              privateKey: { type: 'string', maxLength: 5 },
            },
          },
        },
      },
      async () => ({}),
    );
    const send = async (payload: object) =>
      (await app.inject({ method: 'POST', url: '/named', payload })).json();
    expect(await send({ name: 'x'.repeat(201) })).toEqual({
      error: 'invalid',
      message: 'Name: at most 200 characters.',
      field: 'name',
    });
    expect(await send({ name: '' })).toMatchObject({ message: 'Name is needed.', field: 'name' });
    expect(await send({})).toMatchObject({ message: 'Name is needed.', field: 'name' });
    expect(await send({ name: 'a', privateKey: 'too long' })).toMatchObject({
      message: 'Private key: at most 5 characters.',
      field: 'privateKey',
    });
    expect(JSON.stringify(await send({ name: 'x'.repeat(201) }))).not.toMatch(/body\/|must NOT/);
  });

  it('logs each request with its method, path and status, and no query or headers', async () => {
    await app.inject({
      method: 'GET',
      url: '/healthz?token=abc',
      headers: { authorization: 'Bearer abc' },
    });
    const done = lines.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.res);
    expect(done).toMatchObject({ res: { status: 200 } });
    const all = lines.join('\n');
    expect(all).toContain('"/healthz"');
    expect(all).not.toContain('token=abc');
    expect(all).not.toContain('Bearer abc');
  });

  it('a request in flight finishes before the server closes', async () => {
    let entered: () => void = () => undefined;
    const inHandler = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let finish: () => void = () => undefined;
    app.get('/slow', { config: { open: 'test' } }, async () => {
      entered();
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return { done: true };
    });
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    const pending = fetch(`${url}/slow`);
    await inHandler;
    // The server is asked to close while the request is being answered.
    const closed = app.close();
    let isClosed = false;
    void closed.then(() => {
      isClosed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(isClosed).toBe(false);
    finish();
    const reply = await pending;
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual({ done: true });
    await closed;
    expect(isClosed).toBe(true);
  });
});
