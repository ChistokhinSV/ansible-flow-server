// AFS-435 (ADR-0044 §4): a run start with an `Idempotency-Key` happens once. A system that sends
// a launch and loses the answer (a timeout, a dropped connection) sends it again with the same key
// and gets the first answer, the same run, never a second one; the same key with another body is
// a mistake, refused rather than guessed at. Required on v2 run starts made by a program (a token
// or a signed link); a person in the pages has the button, not a retry loop.
//
// A key is the caller's: one caller's key never answers for another. It is kept a day.
//
// AFS-467: the queue ties the key to the run in the transaction that makes the run (`tieKey`), so
// a server that dies before it kept the answer still knows which run the key made. A row reads:
//   status null, answer null     no run was made: the first request is at work, or it ended (the
//                                server or its database stopped), and the next one with the key takes over
//   status null, answer = run id the run is made, its answer was never kept: a resend gets the run
//   status set, answer = body    answered: a resend gets the same answer
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';
import type { Run } from '../runs/queue';
import { heldKey, readHeld } from '../runs/tieKey';
import { versionOf } from './versions';

declare module 'fastify' {
  interface FastifyRequest {
    /** The hold on its idempotency row (`heldKey`), answered when the request is. */
    idempotency?: string;
  }
}

/** The routes that start a run: a resend of one must not start another. */
export const IDEMPOTENT_ROUTES = new Set([
  'POST /api/v1/operations/:id/launch',
  'POST /api/v1/operations/published/:id/run',
  'POST /api/v1/runs/:id/relaunch',
]);

/** How long a key answers for its first request. */
export const KEPT_MS = 24 * 60 * 60 * 1000;
/** A request of this server that still has no answer after this no longer keeps its key from others. */
export const ABANDONED_MS = 15 * 60 * 1000;

const PUBLISHED = 'POST /api/v1/operations/published/:id/run';

const KEY = /^[\x21-\x7e]{1,255}$/;

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** Who sent it: a token, a person's session, or a signed link (by its hash, never its text). */
function callerOf(request: FastifyRequest): string | undefined {
  const user = request.user;
  if (user?.token) return `token:${user.token.id}`;
  if (user) return `user:${user.id}`;
  const bearer = request.headers.authorization?.match(/^Bearer (afsl_\S+)$/)?.[1];
  return bearer ? `link:${sha256(bearer)}` : undefined;
}

/** A program, not a person in the pages: it signs with a token or a signed link. */
const automated = (request: FastifyRequest) =>
  !!request.user?.token || (!request.user && !!request.headers.authorization);

export function registerIdempotency(
  app: FastifyInstance,
  /** `run`: a run by its id, to answer a resend whose first answer was never kept. */
  deps: { db: Kysely<Schema>; run?: (id: string) => Promise<Run | undefined> },
): void {
  const { db } = deps;
  /**
   * AFS-571: the keys a request of this server is at work with, and since when. A key without a run
   * that is not here is nobody's: its request ended with an error, or with the server before. It
   * may be taken over at once. A request at work on another server of the same database is not known
   * here: taking its key over leaves it without one, and it makes no run (`tieKey`).
   */
  const working = new Map<string, number>();
  const log = app.log;

  /** The run a key made, as the route that made it answers it. */
  const madeBy = async (route: string, id: string) => {
    const run = await deps.run?.(id);
    if (!run) return { id };
    return route === PUBLISHED
      ? {
          id: run.id,
          number: run.number,
          state: run.state,
          progress: `/operations/runs/${run.id}`,
        }
      : run;
  };

  /**
   * Takes the key for this request when nobody has it (`free`: no request of this server is at work
   * with it); else gives its row.
   */
  const hold = async (
    request: FastifyRequest,
    id: string,
    body: string,
    now: number,
    free: boolean,
  ) => {
    const row = () =>
      db.selectFrom('idempotency_key').selectAll().where('id', '=', id).executeTakeFirst();
    const at = new Date(now).toISOString();
    const claimed = await db
      .insertInto('idempotency_key')
      .values({ id, body_hash: body, created_at: at })
      .onConflict((c) => c.column('id').doNothing())
      .executeTakeFirst();
    if (Number(claimed.numInsertedOrUpdatedRows ?? 0) === 1) {
      request.idempotency = heldKey(id, at);
      return undefined;
    }
    const first = await row();
    if (!first || !free || first.status !== null || first.answer !== null) return first;
    // AFS-571: later than the hold before, whatever the clock says, so that one is over.
    const later = new Date(Math.max(now, Date.parse(first.created_at) + 1)).toISOString();
    // The database answers this once a run that is being written with the key is there or is not.
    const taken = await db
      .updateTable('idempotency_key')
      .set({ body_hash: body, created_at: later })
      .where('id', '=', id)
      .where('created_at', '=', first.created_at)
      .where('status', 'is', null)
      .where('answer', 'is', null)
      .executeTakeFirst();
    if (Number(taken.numUpdatedRows) !== 1) return row();
    request.idempotency = heldKey(id, later);
    return undefined;
  };

  app.addHook('preHandler', async (request, reply) => {
    const route = `${request.method} ${request.routeOptions.url}`;
    if (!IDEMPOTENT_ROUTES.has(route)) return;
    const sent = request.headers['idempotency-key'];
    if (sent === undefined) {
      if (versionOf(request.originalUrl) === 'v2' && automated(request))
        return reply.code(428).send({
          error: 'idempotency_key_required',
          message:
            'A run started by a program at /api/v2 sends an Idempotency-Key header (a new one per run; the same one when it resends), so a resend never starts a second run',
        });
      return;
    }
    if (typeof sent !== 'string' || !KEY.test(sent))
      return reply.code(400).send({
        error: 'invalid',
        message: 'Idempotency-Key is 1 to 255 visible characters, one header',
      });
    const caller = callerOf(request);
    // Nobody known: the route refuses it on its own.
    if (!caller) return;

    // The endpoint with its ids: the same key on another run is another request.
    const id = sha256(`${caller}\0${request.method} ${request.url.split('?')[0]}\0${sent}`);
    const body = sha256(JSON.stringify(request.body ?? null));
    const now = Date.now();
    await db
      .deleteFrom('idempotency_key')
      .where('created_at', '<', new Date(now - KEPT_MS).toISOString())
      .execute();
    const since = working.get(id);
    const free = since === undefined || now - since > ABANDONED_MS;
    // Before the first wait: two resends at one time must not both take it.
    if (free) working.set(id, now);
    let first: Awaited<ReturnType<typeof hold>>;
    try {
      first = await hold(request, id, body, now, free);
    } finally {
      if (free && !request.idempotency) working.delete(id);
    }
    if (request.idempotency) return;
    if (first && first.body_hash !== body)
      return reply.code(409).send({
        error: 'idempotency_mismatch',
        message:
          'This Idempotency-Key was sent with another request: a new run needs a new key, a resend the same body',
      });
    if (first?.status === null && first.answer !== null) {
      request.auditDetail = { ...request.auditDetail, resent: true, run: first.answer };
      return reply
        .code(201)
        .header('idempotent-replayed', 'true')
        .send(await madeBy(route, first.answer));
    }
    if (!first || first.status === null || first.answer === null)
      return reply.code(409).send({
        error: 'idempotency_in_progress',
        message: 'The first request with this Idempotency-Key is still being answered: ask again',
      });
    // The first answer, as it was; the audit log says it was a resend, not a second start.
    request.auditDetail = { ...request.auditDetail, resent: true };
    return reply
      .code(first.status)
      .header('idempotent-replayed', 'true')
      .type('application/json; charset=utf-8')
      .send(first.answer);
  });

  app.addHook('onSend', async (request, reply, payload) => {
    if (!request.idempotency) return payload;
    const { id, since } = readHeld(request.idempotency);
    request.idempotency = undefined;
    try {
      // Only a run that started is kept: a refusal (no rights, a bad host list) may be put right
      // and sent again with the same key.
      if (reply.statusCode >= 200 && reply.statusCode < 300 && typeof payload === 'string')
        await db
          .updateTable('idempotency_key')
          .set({ status: reply.statusCode, answer: payload })
          .where('id', '=', id)
          .where('created_at', '=', since)
          .execute();
      // AFS-467: unless it made a run before it failed: the key stays that run's.
      else
        await db
          .deleteFrom('idempotency_key')
          .where('id', '=', id)
          .where('created_at', '=', since)
          .where('answer', 'is', null)
          .execute();
    } catch (e) {
      // AFS-571: the answer is as true without it. The row says whether a run was made: a resend
      // gets that run, or takes the key over.
      log.error({ err: e }, 'What a request with an Idempotency-Key was answered was not kept');
    } finally {
      working.delete(id);
    }
    return payload;
  });
}
