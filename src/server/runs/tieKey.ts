// AFS-467: an Idempotency-Key and the run it makes, tied (api/idempotency.ts reads it). A file of its
// own: the pages take the queue's types, and must not take the server's routes with them.
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';

/**
 * AFS-571: a request's hold on a key: its row and when the hold began. A key that is taken over from
 * a request that ended has a newer beginning, so the one before cannot make a run with it any more.
 */
export const heldKey = (id: string, since: string): string => `${id} ${since}`;
export const readHeld = (held: string): { id: string; since: string } => {
  const [id = '', since = ''] = held.split(' ');
  return { id, since };
};

/**
 * AFS-467: ties a request's key to the run it makes, in the transaction that makes the run: both
 * are kept or neither is. A key this request no longer holds (its row went, or it made a run
 * already) makes no run.
 */
export async function tieKey(trx: Kysely<Schema>, held: string, run: string): Promise<void> {
  const { id, since } = readHeld(held);
  const tied = await trx
    .updateTable('idempotency_key')
    .set({ answer: run })
    .where('id', '=', id)
    .where('created_at', '=', since)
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
