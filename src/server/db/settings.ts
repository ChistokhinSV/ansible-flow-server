// What the server remembers about itself between starts.
import { randomUUID } from 'node:crypto';
import type { Kysely } from 'kysely';
import type { Schema } from './schema';

/** Where the installation's id is kept. */
export const INSTANCE = 'instance.id';

/**
 * AFS-571: the highest run number a project has had, kept when the runs that had it are cleaned up
 * (runs/retention.ts): a number names one run for good, in the audit log too.
 */
export const topNumberKey = (project: string) => `run.number.${project}`;

/** AFS-568: the commits a project's source lost (projects/lost.ts), by project. */
export const LOST_COMMITS = 'project.lost-commits.';
export const lostCommitsKey = (project: string) => `${LOST_COMMITS}${project}`;

export async function getSetting(db: Kysely<Schema>, name: string): Promise<string | undefined> {
  const row = await db
    .selectFrom('setting')
    .select('value')
    .where('name', '=', name)
    .executeTakeFirst();
  return row?.value;
}

export async function setSetting(db: Kysely<Schema>, name: string, value: string): Promise<void> {
  const updated_at = new Date().toISOString();
  await db
    .insertInto('setting')
    .values({ name, value, updated_at })
    .onConflict((conflict) => conflict.column('name').doUpdateSet({ value, updated_at }))
    .execute();
}

/**
 * This installation's id: made at the first start and the same from then on. A restore keeps the
 * server's own, or makes one (AFS-477): the server the backup is of may still run beside it. Two
 * servers pointed at one database, or a database copied by other means, have the same.
 */
export async function instanceId(db: Kysely<Schema>): Promise<string> {
  // Two servers starting at once on a new database: the first insert stays, both read it.
  await db
    .insertInto('setting')
    .values({ name: INSTANCE, value: randomUUID(), updated_at: new Date().toISOString() })
    .onConflict((conflict) => conflict.column('name').doNothing())
    .execute();
  const id = await getSetting(db, INSTANCE);
  if (!id) throw new Error('The database did not keep the installation id');
  return id;
}
