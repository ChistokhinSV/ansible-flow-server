// AFS-435 (ADR-0044 §4, test/contract/idempotency.json): a run start resent with the same
// Idempotency-Key starts no second run. The run start is played by a route that counts its runs;
// the rules run on both databases (PostgreSQL when AFS_TEST_POSTGRES_URL is set).
import fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { registerIdempotency } from '../../src/server/api/idempotency';
import { routedUrl } from '../../src/server/api/versions';
import type { SessionUser } from '../../src/server/auth/sessions';
import type { Config } from '../../src/server/config';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { tieKey } from '../../src/server/runs/tieKey';

const postgres = process.env.AFS_TEST_POSTGRES_URL;
const databases: [string, Config['database'] | undefined][] = [
  ['SQLite', { kind: 'sqlite', file: ':memory:' }],
  ['PostgreSQL', postgres ? { kind: 'postgres', url: postgres } : undefined],
];

const person = (id: string, token?: string): SessionUser => ({
  session: `s-${id}`,
  id,
  login: id,
  name: id,
  admin: false,
  ...(token ? { token: { id: token, name: token, readOnly: false } } : {}),
});

for (const [name, config] of databases) {
  describe.skipIf(!config)(`idempotency keys on ${name}`, () => {
    let database: Database;
    let app: FastifyInstance;
    let runs = 0;
    let refuse = false;
    let hold: Promise<void> | undefined;

    beforeAll(async () => {
      if (!config) return;
      database = openDatabase(config);
      await migrate(database.db as never);
      app = fastify({ rewriteUrl: (r) => routedUrl(r.url ?? '/') });
      // The caller, as the server's sign-in would set it: x-user, and x-token for a token.
      app.addHook('onRequest', async (request) => {
        const user = request.headers['x-user'];
        const token = request.headers['x-token'];
        if (typeof user === 'string')
          request.user = person(user, typeof token === 'string' ? token : undefined);
      });
      registerIdempotency(app, { db: database.db });
      app.post('/api/v1/runs/:id/relaunch', async (_request, reply) => {
        if (refuse) return reply.code(422).send({ error: 'invalid', message: 'No such host' });
        runs += 1;
        const id = `run-${runs}`;
        await hold;
        return reply.code(201).send({ id });
      });
      app.post('/api/v1/runs/:id/cancel', async () => ({ ok: true }));
      await app.ready();
    });
    afterAll(async () => {
      await app?.close();
      await database?.close();
    });
    beforeEach(async () => {
      runs = 0;
      refuse = false;
      hold = undefined;
      await database.db.deleteFrom('idempotency_key').execute();
    });

    const start = (
      opts: { key?: string; body?: object; user?: string; token?: string; url?: string } = {},
    ) =>
      app.inject({
        method: 'POST',
        url: opts.url ?? '/api/v2/runs/r1/relaunch',
        headers: {
          'x-user': opts.user ?? 'dana',
          ...(opts.token ? { 'x-token': opts.token } : {}),
          ...(opts.key ? { 'idempotency-key': opts.key } : {}),
        },
        payload: opts.body ?? { hosts: 'failed' },
      });

    it('a resend with the same key gets the first run, and starts none', async () => {
      const first = await start({ key: 'job-1', token: 't1' });
      const again = await start({ key: 'job-1', token: 't1' });
      expect(first.statusCode).toBe(201);
      expect(again.statusCode).toBe(201);
      expect(again.json()).toEqual(first.json());
      expect(again.headers['idempotent-replayed']).toBe('true');
      expect(runs).toBe(1);
      // At v1 it is the same endpoint: the same run, not a second.
      const v1 = await start({ key: 'job-1', token: 't1', url: '/api/v1/runs/r1/relaunch' });
      expect(v1.json()).toEqual(first.json());
      expect(runs).toBe(1);
    });

    it('the same key with another body is refused, and runs nothing', async () => {
      await start({ key: 'job-1', token: 't1' });
      const other = await start({ key: 'job-1', token: 't1', body: { hosts: 'all' } });
      expect(other.statusCode).toBe(409);
      expect(other.json().error).toBe('idempotency_mismatch');
      expect(runs).toBe(1);
    });

    it('two keys are two runs; a key is the caller’s and the endpoint’s', async () => {
      await start({ key: 'job-1', token: 't1' });
      await start({ key: 'job-2', token: 't1' });
      await start({ key: 'job-1', token: 't2' });
      await start({ key: 'job-1', token: 't1', url: '/api/v2/runs/r2/relaunch' });
      expect(runs).toBe(4);
    });

    it('a resend while the first is unanswered is told to wait', async () => {
      let release = () => {};
      hold = new Promise((resolve) => {
        release = resolve;
      });
      const first = start({ key: 'job-1', token: 't1' });
      // The first holds its key once its handler runs.
      while (runs === 0) await new Promise((resolve) => setTimeout(resolve, 5));
      const again = await start({ key: 'job-1', token: 't1' });
      expect(again.statusCode).toBe(409);
      expect(again.json().error).toBe('idempotency_in_progress');
      release();
      expect((await first).statusCode).toBe(201);
      expect(runs).toBe(1);
    });

    it('a refused start keeps no key: put right, it is sent again with the same one', async () => {
      refuse = true;
      expect((await start({ key: 'job-1', token: 't1' })).statusCode).toBe(422);
      refuse = false;
      expect((await start({ key: 'job-1', token: 't1' })).statusCode).toBe(201);
      expect(runs).toBe(1);
    });

    it('AFS-467: a key is tied to one run as the run is made, or no run is made', async () => {
      await database.db
        .insertInto('idempotency_key')
        .values({ id: 'k', body_hash: 'b', created_at: new Date().toISOString() })
        .execute();
      const tie = (key: string, run: string) =>
        database.db.transaction().execute((trx) => tieKey(trx, key, run));
      await tie('k', 'run-1');
      await expect(tie('k', 'run-2')).rejects.toMatchObject({ statusCode: 409 });
      // Its row went while the request was slow, and a resend may hold it now.
      await expect(tie('gone', 'run-3')).rejects.toMatchObject({ statusCode: 409 });
    });

    it('a program at v2 sends a key; a person in the pages and v1 may not', async () => {
      const bare = await start({ token: 't1' });
      expect(bare.statusCode).toBe(428);
      expect(bare.json().error).toBe('idempotency_key_required');
      expect((await start({})).statusCode).toBe(201);
      expect((await start({ token: 't1', url: '/api/v1/runs/r1/relaunch' })).statusCode).toBe(201);
      expect(runs).toBe(2);
    });

    it('a key that is not one is refused; a route that starts no run ignores it', async () => {
      expect((await start({ key: 'two words', token: 't1' })).statusCode).toBe(400);
      const cancel = await app.inject({
        method: 'POST',
        url: '/api/v2/runs/r1/cancel',
        headers: { 'x-user': 'dana', 'x-token': 't1' },
      });
      expect(cancel.statusCode).toBe(200);
    });
  });
}
