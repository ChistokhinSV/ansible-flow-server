// AFS-299 (ADR-0040 §8): inbox items a person marked read. Only the items that wait for no one
// may be: a failed or lost run of theirs, a draft of theirs, the certificate notice. An approval
// or a paused run leaves when it is decided or continued, as before.
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';
import type { InboxKind } from './types';

type Db = Kysely<Schema>;
const DAY_MS = 86_400_000;

/** The kinds that may be marked read. */
export const READABLE = ['failed', 'draft', 'certificate', 'twice', 'not-launched'] as const;
export const isReadable = (kind: string): kind is (typeof READABLE)[number] & InboxKind =>
  (READABLE as readonly string[]).includes(kind);

/** When each of a person's items was read, by `<kind> <id>`. */
export type Reads = Map<string, string>;
export const readKey = (kind: string, id: string) => `${kind} ${id}`;

export async function readsOf(db: Db, user: string): Promise<Reads> {
  const rows = await db
    .selectFrom('inbox_read')
    .select(['kind', 'item_id', 'read_at'])
    .where('user_id', '=', user)
    .execute();
  return new Map(rows.map((r) => [readKey(r.kind, r.item_id), r.read_at]));
}

/**
 * The certificate notice comes back when fewer days are left than when it was read: read at 30
 * days, it is back at 7, at 1 and when it has ended. Each of those is a step; a notice read at
 * one step stays read until the next.
 */
const STEPS = [7, 1, 0];
const stepOf = (daysLeft: number) => STEPS.filter((s) => daysLeft <= s).length;

export function certificateRead(
  notAfter: string,
  daysLeft: number,
  readAt: string | undefined,
): boolean {
  if (!readAt) return false;
  // Days left when it was read, counted as the certificate's page counts them.
  const then = Math.floor((Date.parse(notAfter) - Date.parse(readAt)) / DAY_MS);
  return stepOf(daysLeft) <= stepOf(then);
}

/** Marks items read now (again: the time moves on, which the certificate's steps use). */
export async function markRead(
  db: Db,
  user: string,
  items: { kind: string; id: string }[],
  now = new Date(),
): Promise<void> {
  if (!items.length) return;
  const at = now.toISOString();
  await db.transaction().execute(async (trx) => {
    for (const item of items) {
      await trx
        .deleteFrom('inbox_read')
        .where('user_id', '=', user)
        .where('kind', '=', item.kind)
        .where('item_id', '=', item.id)
        .execute();
      await trx
        .insertInto('inbox_read')
        .values({ user_id: user, kind: item.kind, item_id: item.id, read_at: at })
        .execute();
    }
  });
}

/**
 * AFS-305: Undo of a Mark read: the items are the person's unread again. Only their own reading
 * goes: what they may see is not checked again, since a row of theirs says nothing else.
 */
export async function markUnread(
  db: Db,
  user: string,
  items: { kind: string; id: string }[],
): Promise<number> {
  let n = 0;
  for (const item of items) {
    if (!isReadable(item.kind)) continue;
    const gone = await db
      .deleteFrom('inbox_read')
      .where('user_id', '=', user)
      .where('kind', '=', item.kind)
      .where('item_id', '=', item.id)
      .executeTakeFirst();
    n += Number(gone.numDeletedRows);
  }
  return n;
}

/** Failed runs leave the inbox after this many days; a read row is kept this much longer. */
const FAILED_DAYS = 7;
const KEEP_DAYS = 30;

/**
 * The retention job: a row goes 30 days after its item would have left the inbox anyway. A failed
 * run leaves 7 days after it ended (read after it ended); a draft when it is saved or dropped; a
 * certificate's notice when another certificate takes its place (its end is the row's id).
 */
export async function pruneInboxReads(db: Db, now = new Date()): Promise<number> {
  const before = (days: number) => new Date(now.getTime() - days * DAY_MS).toISOString();
  const failed = await db
    .deleteFrom('inbox_read')
    .where('kind', '=', 'failed')
    .where('read_at', '<', before(FAILED_DAYS + KEEP_DAYS))
    .executeTakeFirst();
  const drafts = await db
    .deleteFrom('inbox_read')
    .where('kind', '=', 'draft')
    .where('read_at', '<', before(KEEP_DAYS))
    .where('item_id', 'not in', db.selectFrom('flow_draft').select('flow_draft.id'))
    .executeTakeFirst();
  const certificates = await db
    .deleteFrom('inbox_read')
    .where('kind', '=', 'certificate')
    .where('item_id', '<', before(KEEP_DAYS))
    .executeTakeFirst();
  // AFS-332: hosts changed twice leave the inbox after 30 days (contact.ts).
  const twice = await db
    .deleteFrom('inbox_read')
    .where('kind', '=', 'twice')
    .where('read_at', '<', before(30 + KEEP_DAYS))
    .executeTakeFirst();
  // Still refused for the same reason long after it was read, it is said once more.
  const notLaunched = await db
    .deleteFrom('inbox_read')
    .where('kind', '=', 'not-launched')
    .where('read_at', '<', before(3 * KEEP_DAYS))
    .executeTakeFirst();
  return [failed, drafts, certificates, twice, notLaunched].reduce(
    (n, r) => n + Number(r.numDeletedRows),
    0,
  );
}
