// Workers over HTTP (AFS-328, ADR-0041 §1.3, §6).
// For administrators:
//   GET    /api/v1/admin/workers                     every worker, the built-in one first
//   POST   /api/v1/admin/workers                     register one: {worker, registration}
//   GET    /api/v1/admin/workers/:id                 one, with the images it holds
//   GET    /api/v1/admin/workers/:id/jobs            AFS-338: the runs it holds now, and its last ones
//   PATCH  /api/v1/admin/workers/:id                 name, tags, workspaces, slots
//   DELETE /api/v1/admin/workers/:id                 remove a revoked or drained one
//   POST   /api/v1/admin/workers/:id/registration    a new registration for one waiting to start
//   POST   /api/v1/admin/workers/:id/drain|resume    take no new job / take jobs again
//   POST   /api/v1/admin/workers/:id/revoke          its token stops at once (?preview=true: what it holds)
//   POST   /api/v1/admin/workers/:id/rotate          a new token at its next heartbeat
// For workers, with their own tokens (never a person's):
//   POST   /api/v1/workers/register                  spend a registration token
//   POST   /api/v1/worker/heartbeat                  every 15 s: health, drain, a new token, leases
// AFS-331, the job protocol (each call about a job carries its lease token, `x-afs-lease`):
//   POST   /api/v1/worker/claim                      the oldest job it may take (long poll)
//   GET    /api/v1/worker/commands?wait=25           what the server asks of its jobs (long poll)
//   GET    /api/v1/worker/jobs/:id/snapshot          the commit's files, tar.gz (git archive)
//   POST   /api/v1/worker/jobs/:id/secrets           the job's secrets, once per attempt
//   POST   /api/v1/worker/jobs/:id/start             from here the job is the worker's alone
//   POST   /api/v1/worker/jobs/:id/segments          a segment of a flow with approvals begins
//   POST   /api/v1/worker/jobs/:id/events            what the job says, in order ({seq, items})
//   POST   /api/v1/worker/jobs/:id/wait              the run waits at an approval
//   POST   /api/v1/worker/jobs/:id/finish            how it ended
//   POST   /api/v1/worker/jobs/:id/pieces            AFS-472: one of these reports, in small pieces
// AFS-333, the launch dialog's inventory read on a worker (`probe` command; its id stands for a lease):
//   GET    /api/v1/worker/probes/:id/snapshot        the commit's files, tar.gz
//   POST   /api/v1/worker/probes/:id/secrets         what the inventory needs of the credentials, once
//   POST   /api/v1/worker/probes/:id/answer          the inventory as the probe read it
// Tokens are never logged and never kept: the answer that carries one is the only place it is.

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { recordOwnAudit } from '../audit/own';
import { recordAudit } from '../audit/store';
import { administrator, inSession } from '../auth/guards';
import { FailureLimiter } from '../auth/limiter';
import { refuseChanged, WAS, type Was } from '../changedSince';
import type { Schema } from '../db/schema';
import type { InventoryAnswer } from '../launch/facts';
import type { RunQueue } from '../runs/queue';
import { LEASE_MS } from '../runs/queue';
import {
  type EventItem,
  JobRefused,
  MAX_ITEMS,
  MAX_PIECES,
  MAX_WAIT_SEC,
  REPORT_BYTES,
  type Report,
  type ReportPiece,
  type WorkerJobs,
} from './jobs';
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
import type { WorkerInfo, WorkerInput, WorkerRegistration } from './types';

export interface WorkerDeps {
  db: Kysely<Schema>;
  registry: WorkerRegistry;
  /** AFS-331: the job protocol; without it workers take no job (the routes answer 503). */
  jobs?: WorkerJobs;
  /** Whether this server has its database's work (db/workHold.ts); without it, it has. */
  works?: () => boolean;
  /** AFS-331: a revoke loses the worker's started runs and gives back the others. */
  queue?: RunQueue;
  /** AFS-348: the server's public address and its address for runs, read when asked. */
  address?: () => { publicUrl?: string | undefined; runUrl?: string | undefined };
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
  // AFS-348: the register command names the server's public address, not the page's (an
  // administrator may browse through a tunnel or a second name the worker cannot reach).
  const withServer = (made: WorkerRegistration): WorkerRegistration => {
    const { publicUrl, runUrl } = deps.address?.() ?? {};
    const collection = runUrl ?? publicUrl;
    return publicUrl
      ? { ...made, server: { url: publicUrl, ...(collection ? { runUrl: collection } : {}) } }
      : made;
  };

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

  // AFS-338: what the worker's page lists: its runs now (Stop is the run's own), its last ones.
  app.get<{ Params: { id: string } }>(
    '/api/v1/admin/workers/:id/jobs',
    { schema: ID },
    async (request, reply) => {
      if (!administrator(request, reply)) return reply;
      const jobs = await registry.jobs(request.params.id);
      if (!jobs) return missing(reply);
      const operations = await deps.queue?.configsNaming(request.params.id);
      return { ...jobs, ...(operations ? { operations } : {}) };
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
      return reply.code(201).send(withServer(made));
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
      return reply.code(201).send(withServer({ worker, registration }));
    }),
  );

  app.patch<{ Params: { id: string }; Body: WorkerInput & { was?: Was } }>(
    '/api/v1/admin/workers/:id',
    {
      schema: {
        ...ID,
        body: {
          type: 'object',
          additionalProperties: false,
          properties: { ...FIELDS, was: WAS },
        },
      },
    },
    answering(async (request, reply) => {
      if (!administrator(request, reply)) return reply;
      const { was: seen, ...change } = request.body;
      const is = seen && (await registry.get(request.params.id));
      if (is)
        refuseChanged(
          'The worker',
          seen.allWorkspaces === true ? { ...seen, workspaces: 'all' } : seen,
          { ...is, workspaces: is.allWorkspaces ? 'all' : is.workspaces.map((s) => s.id) },
          Object.keys(FIELDS),
          // As it is read, each workspace with its name.
          (field, value) =>
            field === 'workspaces' && Array.isArray(value)
              ? value.map((w) => (w && typeof w === 'object' ? (w as { id?: unknown }).id : w))
              : value,
          change,
        );
      const { before, after } = await registry.change(request.params.id, change);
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
      // AFS-331: its started runs are lost at once (it can send nothing more); the jobs it had
      // not started go back to the queue for another worker.
      const released = await deps.queue?.releaseWorker(id, worker.name);
      await audit(request, 'worker.revoke', worker, {
        runs: runs.map((r) => r.id),
        ...(released
          ? {
              lost: released.lost,
              requeued: released.requeued,
              ...(released.cancelled.length ? { cancelled: released.cancelled } : {}),
            }
          : {}),
      });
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

  // AFS-473: the token is looked at before the address: several workers may share one (a NAT, a
  // proxy), and one that was revoked but is started again and again must not lock the others out.
  // A token that is right is never refused for its address (it is random and long: the limit is
  // not what keeps it from being guessed); one that is wrong counts.
  const refused = (reply: FastifyReply, address: string, message: string) => {
    if (byAddress.retryAfter(address) <= 0) byAddress.fail(address);
    return reply.code(401).send({ error: 'unauthorized', message });
  };
  /**
   * Refuses a call of no worker. One with a token of the right shape always hears that it is not
   * valid: a revoked worker stops at that, and goes on asking when it hears "try again later".
   */
  const noWorker = (reply: FastifyReply, address: string, token: string | undefined) => {
    if (token || !tooMany(reply, address))
      refused(reply, address, 'The worker token is not valid, or was revoked');
    return reply;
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
      const { registration, version, engine, os } = request.body;
      const spent = await registry.spend(registration, {
        version,
        engine,
        os,
        address: request.ip,
      });
      if (!spent)
        return tooMany(reply, address)
          ? reply
          : refused(
              reply,
              address,
              'The registration token is not valid: spent, past its hour, or never made',
            );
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
            // AFS-338: its spool and snapshot cache, in whole megabytes.
            health: {
              type: 'object',
              additionalProperties: false,
              properties: {
                unsent: { type: 'integer', minimum: 0 },
                spoolMb: { type: 'integer', minimum: 0 },
                spoolMaxMb: { type: 'integer', minimum: 0 },
                cacheMb: { type: 'integer', minimum: 0 },
                cacheMaxMb: { type: 'integer', minimum: 0 },
                notReady: text(200),
                instance: text(64),
              },
            },
            diskFreeMb: { type: 'integer', minimum: 0 },
            restarted: { type: 'boolean' },
            version: text(64),
            engine: text(100),
            os: text(100),
          },
        },
      },
    },
    async (request, reply) => {
      const address = `ip:${request.ip}`;
      const token = workerTokenOf(request.headers.authorization);
      const auth = token ? await registry.authenticate(token) : undefined;
      if (!auth) return noWorker(reply, address, token);
      const { answer, rotated, copied } = await registry.heartbeat(auth, request.body, request.ip);
      // AFS-338: a worker that started again holds none of the paused runs it had: they stop.
      if (request.body.restarted)
        await deps.queue?.stopPausedOf(
          auth.row.id,
          auth.row.name,
          (request.body.jobs ?? []).map((j) => j.id),
        );
      if (copied) {
        request.log.warn({ worker: auth.row.name, why: copied }, 'A worker was copied');
        await recordAudit(db, {
          actor: null,
          source: 'server',
          action: 'worker.copied',
          object: { type: 'worker', id: auth.row.id, name: auth.row.name },
          result: 'ok',
          ip: request.ip,
          request: request.id,
          detail: { why: copied },
        });
      }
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

  // --- AFS-331: the job protocol

  /** The worker a call comes from, by its token; refused (401, 429) otherwise. */
  const workerOf = async (request: FastifyRequest, reply: FastifyReply) => {
    const address = `ip:${request.ip}`;
    const token = workerTokenOf(request.headers.authorization);
    const auth = token ? await registry.authenticate(token) : undefined;
    if (!auth) {
      noWorker(reply, address, token);
      return undefined;
    }
    return {
      id: auth.row.id,
      name: auth.row.name,
      state: auth.row.state,
      version: auth.row.version,
    };
  };
  const leaseOf = (request: FastifyRequest) => {
    const lease = request.headers['x-afs-lease'];
    return typeof lease === 'string' ? lease : '';
  };
  /** A job route: the worker, the job and its lease, and the job's refusals as answers. */
  const job =
    <R extends FastifyRequest<{ Params: { id: string } }>>(
      handler: (
        worker: { id: string; name: string },
        jobs: WorkerJobs,
        request: R,
        reply: FastifyReply,
      ) => Promise<unknown>,
    ) =>
    async (request: R, reply: FastifyReply) => {
      const worker = await workerOf(request, reply);
      if (!worker) return reply;
      if (!deps.jobs)
        return reply
          .code(503)
          .send({ error: 'no_jobs', message: 'This server gives no jobs to workers' });
      // AFS-571: a report kept here would be in this server's folder only, and counted as kept for
      // the server that has the work. The worker keeps it and asks again.
      if (deps.works?.() === false)
        return reply.code(503).header('retry-after', '10').send({
          error: 'other_server',
          message:
            'Another server works on this database, or it does not answer: reports are not taken here now',
        });
      try {
        return await handler(worker, deps.jobs, request, reply);
      } catch (e) {
        if (e instanceof JobRefused)
          return reply.code(e.status).send({ error: e.code, message: e.message });
        throw e;
      }
    };
  const JOB = {
    params: { type: 'object', properties: { id: text(64, 1) }, required: ['id'] },
    headers: {
      type: 'object',
      properties: { 'x-afs-lease': text(200, 1) },
      required: ['x-afs-lease'],
    },
  };
  const OK = { ok: true };

  app.post<{ Body: { free: number; wait?: number } }>(
    '/api/v1/worker/claim',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['free'],
          properties: {
            free: { type: 'integer', minimum: 0, maximum: MAX_SLOTS },
            wait: { type: 'integer', minimum: 0, maximum: MAX_WAIT_SEC },
          },
        },
      },
    },
    async (request, reply) => {
      const worker = await workerOf(request, reply);
      if (!worker) return reply;
      const jobs = deps.jobs;
      // No local queue: a worker claims only with a free slot (ADR-0041 §1.3).
      // Draining, or of another version than the server's (update needed): it takes no job.
      if (
        !jobs ||
        request.body.free < 1 ||
        worker.state !== 'active' ||
        worker.version !== registry.options.version
      )
        return reply.code(204).send();
      const until = Date.now() + (request.body.wait ?? 0) * 1000;
      for (;;) {
        const got = await jobs.claim(worker);
        if (got) return got;
        if (Date.now() >= until || request.raw.socket?.destroyed === true)
          return reply.code(204).send();
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    },
  );

  app.get<{ Querystring: { wait?: number } }>(
    '/api/v1/worker/commands',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: { wait: { type: 'integer', minimum: 0, maximum: MAX_WAIT_SEC } },
        },
      },
    },
    async (request, reply) => {
      const worker = await workerOf(request, reply);
      if (!worker) return reply;
      if (!deps.jobs) return { commands: [] };
      return {
        commands: await deps.jobs.commands(
          worker,
          request.query.wait ?? 0,
          () => request.raw.socket?.destroyed === true,
        ),
      };
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/v1/worker/jobs/:id/snapshot',
    { schema: JOB },
    job(async (worker, jobs, request, reply) => {
      const stream = await jobs.snapshot(worker, request.params.id, leaseOf(request));
      return reply.header('content-type', 'application/gzip').send(stream);
    }),
  );

  app.post<{ Params: { id: string } }>(
    '/api/v1/worker/jobs/:id/secrets',
    { schema: JOB },
    job((worker, jobs, request) => jobs.secrets(worker, request.params.id, leaseOf(request))),
  );

  app.post<{ Params: { id: string }; Body: { dir: string } }>(
    '/api/v1/worker/jobs/:id/start',
    {
      schema: {
        ...JOB,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['dir'],
          properties: { dir: text(200, 1) },
        },
      },
    },
    job(async (worker, jobs, request) => {
      await jobs.start(worker, request.params.id, leaseOf(request), request.body.dir);
      return OK;
    }),
  );

  // What a job reports: each on its own route, and (AFS-472) in pieces where a proxy before the
  // server takes only small requests; the same check and the same handler either way.
  const REPORTS: Record<
    Report,
    {
      schema: object;
      take: (
        jobs: WorkerJobs,
        worker: { id: string; name: string },
        id: string,
        lease: string,
        body: never,
      ) => Promise<unknown>;
    }
  > = {
    segments: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'dir'],
        properties: {
          name: text(200, 1),
          dir: text(200, 1),
          image: { type: 'array', maxItems: 100, items: text(64, 1) },
        },
      },
      take: async (
        jobs,
        worker,
        id,
        lease,
        body: { name: string; dir: string; image?: string[] },
      ) => {
        await jobs.segment(worker, id, lease, body);
        return OK;
      },
    },
    events: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['seq', 'items'],
        properties: {
          seq: { type: 'integer', minimum: 1 },
          late: { type: 'boolean' },
          items: {
            type: 'array',
            maxItems: MAX_ITEMS,
            items: {
              type: 'object',
              required: ['kind'],
              properties: {
                kind: {
                  type: 'string',
                  enum: [
                    'output',
                    'view',
                    'state',
                    'events',
                    'paused',
                    'answer',
                    'scenario',
                    'engine',
                  ],
                },
                text: { type: 'string' },
                view: { type: 'object' },
                dir: text(200, 1),
                at: text(40),
                // AFS-464: since when the worker's container engine has not answered.
                since: { type: ['string', 'null'], maxLength: 40 },
                // AFS-333: a pause (its step's title; null: going on), a command's answer.
                title: { type: ['string', 'null'], maxLength: 300 },
                after: { type: 'boolean' },
                id: text(64, 1),
                body: { type: 'object' },
                // AFS-45: a scenario check's result (a ScenarioResult).
                result: { type: 'object' },
              },
            },
          },
        },
      },
      take: (jobs, worker, id, lease, body: { seq: number; items: EventItem[] }) =>
        jobs.events(worker, id, lease, body.seq, body.items),
    },
    wait: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          gate: { type: 'object' },
          view: { type: 'object' },
          control: { type: 'object' },
          said: text(2000),
        },
      },
      take: async (jobs, worker, id, lease, body: Parameters<WorkerJobs['wait']>[3]) => {
        await jobs.wait(worker, id, lease, body);
        return OK;
      },
    },
    finish: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['outcome'],
        properties: {
          outcome: { type: 'string', enum: ['succeeded', 'failed', 'cancelled'] },
          error: text(4000),
          view: { type: 'object' },
          endedAt: text(40),
          output: { type: 'string', maxLength: 1024 * 1024 },
        },
      },
      take: async (jobs, worker, id, lease, body: Parameters<WorkerJobs['finish']>[3]) => {
        await jobs.finish(worker, id, lease, body);
        return OK;
      },
    },
  };
  for (const [name, report] of Object.entries(REPORTS))
    app.post<{ Params: { id: string } }>(
      `/api/v1/worker/jobs/:id/${name}`,
      {
        // Output and the designer's events files: a large batch is still one batch.
        ...(REPORT_BYTES[name as Report] ? { bodyLimit: REPORT_BYTES[name as Report] } : {}),
        schema: { ...JOB, body: report.schema },
      },
      job((worker, jobs, request) =>
        report.take(jobs, worker, request.params.id, leaseOf(request), request.body as never),
      ),
    );

  app.post<{ Params: { id: string }; Body: ReportPiece }>(
    '/api/v1/worker/jobs/:id/pieces',
    {
      schema: {
        ...JOB,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['entry', 'upload', 'index', 'of', 'data'],
          properties: {
            entry: { type: 'string', enum: Object.keys(REPORTS) },
            upload: { type: 'string', pattern: '^[A-Za-z0-9-]{8,64}$' },
            index: { type: 'integer', minimum: 0, maximum: MAX_PIECES - 1 },
            of: { type: 'integer', minimum: 1, maximum: MAX_PIECES },
            data: { type: 'string', pattern: '^[A-Za-z0-9+/]*={0,2}$' },
          },
        },
      },
    },
    job(async (worker, jobs, request, reply) => {
      const { id } = request.params;
      const lease = leaseOf(request);
      const whole = await jobs.piece(worker, id, lease, request.body);
      if (whole === undefined) return OK;
      const report = REPORTS[request.body.entry];
      let body: unknown;
      try {
        body = JSON.parse(whole);
      } catch {
        body = undefined;
      }
      if (body === undefined || !request.validateInput(body, report.schema))
        return reply.code(400).send({
          error: 'invalid',
          message: 'The report put together from its pieces is not one',
        });
      return report.take(jobs, worker, id, lease, body as never);
    }),
  );

  // AFS-333 (ADR-0041 §3): the launch dialog's inventory, read on a worker of the configuration's
  // targets. The `probe` command's id is what the worker names; only the worker it was given to,
  // and only until it is answered.
  const PROBE = {
    params: { type: 'object', properties: { id: text(64, 1) }, required: ['id'] },
  };
  app.get<{ Params: { id: string } }>(
    '/api/v1/worker/probes/:id/snapshot',
    { schema: PROBE },
    job(async (worker, jobs, request, reply) => {
      const stream = await jobs.remote.probeSnapshot(worker, request.params.id);
      return reply.header('content-type', 'application/gzip').send(stream);
    }),
  );

  app.post<{ Params: { id: string } }>(
    '/api/v1/worker/probes/:id/secrets',
    { schema: PROBE },
    job((worker, jobs, request) => jobs.remote.probeSecrets(worker, request.params.id)),
  );

  app.post<{ Params: { id: string }; Body: { answer: InventoryAnswer } }>(
    '/api/v1/worker/probes/:id/answer',
    {
      bodyLimit: 16 * 1024 * 1024,
      schema: {
        ...PROBE,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['answer'],
          properties: { answer: { type: 'object' } },
        },
      },
    },
    job(async (worker, jobs, request) => {
      await jobs.remote.probeAnswer(worker, request.params.id, request.body.answer);
      return OK;
    }),
  );
}
