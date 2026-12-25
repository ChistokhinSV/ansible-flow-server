// AFS-467: an Idempotency-Key and the run it makes, tied (api/idempotency.ts reads it). A file of its
// own: the pages take the queue's types, and must not take the server's routes with them.
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';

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
