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
//   status null, answer null     the first request is at work, or the server died before it made a run
//   status null, answer = run id the run is made, its answer was never kept: a resend gets the run
//   status set, answer = body    answered: a resend gets the same answer
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';
import type { Run } from '../runs/queue';
import { versionOf } from './versions';

declare module 'fastify' {
  interface FastifyRequest {
    /** The idempotency row this request holds, answered when the request is. */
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
/**
 * A request that made no run and whose answer never came (the server stopped mid-way) stops holding its key after this.
 * A run start answers in well under it: until then a resend is told to wait, not run twice.
 */
export const ABANDONED_MS = 15 * 60 * 1000;

const PUBLISHED = 'POST /api/v1/operations/published/:id/run';

/**
 * AFS-467: ties a request's key to the run it makes, in the transaction that makes the run: both
 * are kept or neither is. A key this request no longer holds (its row went, or it made a run
 * already) makes no run.
 */
export async function tieKey(trx: Kysely<Schema>, id: string, run: string): Promise<void> {
  const tied = await trx
    .updateTable('idempotency_key')
    .set({ answer: run })
    .where('id', '=', id)
    .where('status', 'is', null)
    .where('answer', 'is', null)
    .executeTakeFirst();
  if (Number(tied.numUpdatedRows) !== 1)
    throw Object.assign(
      new Error(
        'This request no longer holds its Idempotency-Key, so it started no run: send it again with the same key',
      ),
      { statusCode: 409 },
    );
}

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
      .where((eb) =>
        eb.or([
          eb('created_at', '<', new Date(now - KEPT_MS).toISOString()),
          eb.and([
            eb('status', 'is', null),
            // AFS-467: one that made a run is kept its day: it is that run's.
            eb('answer', 'is', null),
            eb('created_at', '<', new Date(now - ABANDONED_MS).toISOString()),
          ]),
        ]),
      )
      .execute();
    const claimed = await db
      .insertInto('idempotency_key')
      .values({ id, body_hash: body, created_at: new Date(now).toISOString() })
      .onConflict((c) => c.column('id').doNothing())
      .executeTakeFirst();
    if (Number(claimed.numInsertedOrUpdatedRows ?? 0) === 1) {
      request.idempotency = id;
      return;
    }

    const first = await db
      .selectFrom('idempotency_key')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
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
    const id = request.idempotency;
    if (!id) return payload;
    request.idempotency = undefined;
    // Only a run that started is kept: a refusal (no rights, a bad host list) may be put right
    // and sent again with the same key.
    if (reply.statusCode >= 200 && reply.statusCode < 300 && typeof payload === 'string')
      await db
        .updateTable('idempotency_key')
        .set({ status: reply.statusCode, answer: payload })
        .where('id', '=', id)
        .execute();
    // AFS-467: unless it made a run before it failed: the key stays that run's.
    else
      await db
        .deleteFrom('idempotency_key')
        .where('id', '=', id)
        .where('answer', 'is', null)
        .execute();
    return payload;
  });
}
