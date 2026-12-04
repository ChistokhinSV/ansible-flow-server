// Workers over HTTP (AFS-328, ADR-0041 §1.3, §6).
// For administrators:
//   GET    /api/v1/admin/workers                     every worker, the built-in one first
//   POST   /api/v1/admin/workers                     register one: {worker, registration}
//   GET    /api/v1/admin/workers/:id                 one, with the images it holds
//   PATCH  /api/v1/admin/workers/:id                 name, tags, workspaces, slots
//   DELETE /api/v1/admin/workers/:id                 remove a revoked or drained one
//   POST   /api/v1/admin/workers/:id/registration    a new registration for one waiting to start
//   POST   /api/v1/admin/workers/:id/drain|resume    take no new job / take jobs again
//   POST   /api/v1/admin/workers/:id/revoke          its token stops at once (?preview=true: what it holds)
//   POST   /api/v1/admin/workers/:id/rotate          a new token at its next heartbeat
// For workers, with their own tokens (never a person's):
//   POST   /api/v1/workers/register                  spend a registration token
//   POST   /api/v1/worker/heartbeat                  every 15 s: health, drain, a new token
// Tokens are never logged and never kept: the answer that carries one is the only place it is.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { recordOwnAudit } from '../audit/own';
import { recordAudit } from '../audit/store';
import { administrator, inSession } from '../auth/guards';
import { FailureLimiter } from '../auth/limiter';
import type { Schema } from '../db/schema';
import { LEASE_MS } from '../runs/queue';
import {
  HEARTBEAT_SEC,
  type HeartbeatReport,
  MAX_IMAGES,
  MAX_SLOTS,
  MAX_TAGS,
  MIN_SLOTS,
  WorkerError,
  type WorkerRegistry,
  workerTokenOf,
} from './registry';
import type { WorkerInfo, WorkerInput } from './types';

export interface WorkerDeps {
  db: Kysely<Schema>;
  registry: WorkerRegistry;
}

const text = (max: number, min = 0) => ({ type: 'string', minLength: min, maxLength: max });
const ID = {
  params: { type: 'object', properties: { id: text(64, 1) }, required: ['id'] },
};
const FIELDS = {
  name: text(63, 1),
  tags: { type: 'array', maxItems: MAX_TAGS, items: text(40, 1) },
  workspaces: {
    anyOf: [
      { type: 'string', enum: ['all'] },
      { type: 'array', minItems: 1, maxItems: 200, items: text(64, 1) },
    ],
  },
  slots: { type: 'integer', minimum: MIN_SLOTS, maximum: MAX_SLOTS },
};

/** Bad worker or registration tokens from one address: as for personal tokens. */
const WINDOW_MS = 15 * 60 * 1000;

/** A worker as the audit log keeps it: what it may run and how many at once. */
const auditOf = (w: WorkerInfo) => ({
  tags: w.tags,
  workspaces: w.allWorkspaces ? 'all' : w.workspaces.map((s) => s.key),
  slots: w.slots,
});

export function registerWorkers(app: FastifyInstance, deps: WorkerDeps): void {
  const { db, registry } = deps;
  const byAddress = new FailureLimiter({ max: 30, windowMs: WINDOW_MS });

  const answering =
    <R extends FastifyRequest>(handler: (request: R, reply: FastifyReply) => Promise<unknown>) =>
    async (request: R, reply: FastifyReply) => {
      try {
        return await handler(request, reply);
      } catch (e) {
        if (e instanceof WorkerError)
          return reply.code(e.status).send({
            error: e.code,
            message: e.message,
            ...(e.field ? { field: e.field } : {}),
          });
        throw e;
      }
    };
  const missing = (reply: FastifyReply) =>
    reply.code(404).send({ error: 'not_found', message: 'No such worker' });
  const audit = (
    request: FastifyRequest,
    action: string,
    worker: Pick<WorkerInfo, 'id' | 'name'>,
    detail: Record<string, unknown> = {},
    status = 200,
  ) =>
    recordOwnAudit(db, request, {
      action,
      object: { type: 'worker', id: worker.id, name: worker.name },
      detail,
      status,
    });

  app.get('/api/v1/admin/workers', async (request, reply) =>
    administrator(request, reply) ? registry.list() : reply,
  );

  app.get<{ Params: { id: string } }>(
    '/api/v1/admin/workers/:id',
    { schema: ID },
    async (request, reply) => {
      if (!administrator(request, reply)) return reply;
      return (await registry.get(request.params.id)) ?? missing(reply);
    },
  );

  // A registration makes a token that may run jobs and receive their secrets: in a session
  // only, as a personal token is made, so a leaked token cannot make workers.
  app.post<{ Body: WorkerInput & { name: string } }>(
    '/api/v1/admin/workers',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['name'],
          properties: FIELDS,
        },
      },
    },
    answering(async (request, reply) => {
      const user = inSession(request, reply, true);
      if (!user) return reply;
      request.auditName = request.body.name;
      const made = await registry.register(request.body, user.id);
      await audit(request, 'worker.register', made.worker, auditOf(made.worker), 201);
      return reply.code(201).send(made);
    }),
  );

  app.post<{ Params: { id: string } }>(
    '/api/v1/admin/workers/:id/registration',
    { schema: ID },
    answering(async (request, reply) => {
      const user = inSession(request, reply, true);
      if (!user) return reply;
      const registration = await registry.newRegistration(request.params.id, user.id);
      const worker = (await registry.get(request.params.id)) as WorkerInfo;
      await audit(request, 'worker.register', worker, { again: true, ...auditOf(worker) }, 201);
      return reply.code(201).send({ worker, registration });
    }),
  );

  app.patch<{ Params: { id: string }; Body: WorkerInput }>(
    '/api/v1/admin/workers/:id',
    {
      schema: { ...ID, body: { type: 'object', additionalProperties: false, properties: FIELDS } },
    },
    answering(async (request, reply) => {
      if (!administrator(request, reply)) return reply;
      const { before, after } = await registry.change(request.params.id, request.body);
      // Old and new, of what really changed (not every field the form sent).
      const was = { name: before.name, ...auditOf(before) };
      const now = { name: after.name, ...auditOf(after) };
      const changed = (Object.keys(now) as (keyof typeof now)[]).filter(
        (k) => JSON.stringify(was[k]) !== JSON.stringify(now[k]),
      );
      if (changed.length)
        await audit(request, 'worker.change', after, {
          changed,
          old: Object.fromEntries(changed.map((k) => [k, was[k]])),
          new: Object.fromEntries(changed.map((k) => [k, now[k]])),
        });
      return after;
    }),
  );

  app.delete<{ Params: { id: string } }>(
    '/api/v1/admin/workers/:id',
    { schema: ID },
    answering(async (request, reply) => {
      if (!administrator(request, reply)) return reply;
      const gone = await registry.remove(request.params.id);
      await audit(request, 'worker.remove', gone, {}, 204);
      return reply.code(204).send();
    }),
  );

  for (const verb of ['drain', 'resume'] as const)
    app.post<{ Params: { id: string } }>(
      `/api/v1/admin/workers/:id/${verb}`,
      { schema: ID },
      answering(async (request, reply) => {
        if (!administrator(request, reply)) return reply;
        const before = await registry.get(request.params.id);
        const worker = await registry[verb](request.params.id);
        // Draining one that drains already changes nothing: no entry.
        if (before?.draining !== worker.draining) await audit(request, `worker.${verb}`, worker);
        return worker;
      }),
    );

  app.post<{ Params: { id: string }; Querystring: { preview?: boolean } }>(
    '/api/v1/admin/workers/:id/revoke',
    {
      schema: {
        ...ID,
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: { preview: { type: 'boolean' } },
        },
      },
    },
    answering(async (request, reply) => {
      if (!administrator(request, reply)) return reply;
      const id = request.params.id;
      const runs = await registry.heldRuns(id);
      if (request.query.preview) {
        const worker = await registry.get(id);
        return worker ? { worker, runs } : missing(reply);
      }
      const worker = await registry.revoke(id);
      await audit(request, 'worker.revoke', worker, { runs: runs.map((r) => r.id) });
      return { worker, runs };
    }),
  );

  app.post<{ Params: { id: string } }>(
    '/api/v1/admin/workers/:id/rotate',
    { schema: ID },
    answering(async (request, reply) => {
      if (!inSession(request, reply, true)) return reply;
      const worker = await registry.rotate(request.params.id);
      await audit(request, 'worker.token-rotate', worker, { by: 'asked' });
      return worker;
    }),
  );

  // --- the worker's own routes

  const refused = (reply: FastifyReply, address: string, message: string) => {
    byAddress.fail(address);
    return reply.code(401).send({ error: 'unauthorized', message });
  };
  const tooMany = (reply: FastifyReply, address: string) => {
    const wait = byAddress.retryAfter(address);
    if (wait <= 0) return false;
    reply
      .code(429)
      .header('retry-after', String(wait))
      .send({ error: 'too_many_attempts', message: 'Too many wrong tokens: try again later' });
    return true;
  };

  app.post<{ Body: { registration: string; version: string; engine: string; os: string } }>(
    '/api/v1/workers/register',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['registration', 'version', 'engine', 'os'],
          properties: {
            registration: text(100, 1),
            version: text(64, 1),
            engine: text(100),
            os: text(100),
          },
        },
      },
    },
    async (request, reply) => {
      const address = `ip:${request.ip}`;
      if (tooMany(reply, address)) return reply;
      const { registration, version, engine, os } = request.body;
      const spent = await registry.spend(registration, {
        version,
        engine,
        os,
        address: request.ip,
      });
      if (!spent)
        return refused(
          reply,
          address,
          'The registration token is not valid: spent, past its hour, or never made',
        );
      byAddress.clear(address);
      await recordAudit(db, {
        actor: null,
        source: 'api',
        action: 'worker.registered',
        object: { type: 'worker', id: spent.id, name: spent.name },
        result: 'ok',
        status: 200,
        ip: request.ip,
        request: request.id,
        detail: { version, engine, os, address: request.ip },
      });
      return {
        id: spent.id,
        name: spent.name,
        token: spent.token,
        heartbeatSec: HEARTBEAT_SEC,
        leaseSec: LEASE_MS / 1000,
      };
    },
  );

  app.post<{ Body: HeartbeatReport }>(
    '/api/v1/worker/heartbeat',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['free'],
          properties: {
            free: { type: 'integer', minimum: 0, maximum: MAX_SLOTS },
            jobs: {
              type: 'array',
              maxItems: MAX_SLOTS,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['id', 'token'],
                properties: { id: text(64, 1), token: text(200, 1) },
              },
            },
            images: {
              type: 'array',
              maxItems: MAX_IMAGES,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['name'],
                properties: { name: text(300, 1), digest: text(100) },
              },
            },
            diskFreeMb: { type: 'integer', minimum: 0 },
            version: text(64),
            engine: text(100),
            os: text(100),
          },
        },
      },
    },
    async (request, reply) => {
      const address = `ip:${request.ip}`;
      if (tooMany(reply, address)) return reply;
      const token = workerTokenOf(request.headers.authorization);
      const auth = token ? await registry.authenticate(token) : undefined;
      if (!auth) return refused(reply, address, 'The worker token is not valid, or was revoked');
      const { answer, rotated } = await registry.heartbeat(auth, request.body, request.ip);
      // The schedule's rotation has no person behind it; one an administrator asked for was
      // recorded when asked.
      if (rotated === 'schedule')
        await recordAudit(db, {
          actor: null,
          source: 'server',
          action: 'worker.token-rotate',
          object: { type: 'worker', id: auth.row.id, name: auth.row.name },
          result: 'ok',
          ip: request.ip,
          request: request.id,
          detail: { by: 'schedule' },
        });
      return answer;
    },
  );
}
