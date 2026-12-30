// AFS-400: an operation's stored secret inputs. A flow input that is secret (an API
// token, a licence key) cannot be a start value: those are shown. It is stored here instead,
// sealed with the server's key and bound to the configuration and the input's name, written but
// never read back by anyone: only a launch opens it, and a run masks it like any secret input. So
// a schedule or an action runs such a flow without asking.
import type { Kysely } from 'kysely';
import { noteChanges } from '../approvals/shapers';
import type { Schema } from '../db/schema';
import { open, seal } from '../secrets/crypto';
import type { MasterKey } from '../secrets/masterKey';

const context = (config: string, name: string) => `launch-config:${config}:input:${name}`;

/** The names of a configuration's stored inputs. */
export async function storedInputNames(db: Kysely<Schema>, config: string): Promise<string[]> {
  const rows = await db
    .selectFrom('launch_config_input')
    .select('name')
    .where('config_id', '=', config)
    .orderBy('name')
    .execute();
  return rows.map((r) => r.name);
}

/** A configuration's stored inputs, opened: for a launch only. Never log or answer with this. */
export async function openStoredInputs(
  db: Kysely<Schema>,
  key: MasterKey,
  config: string,
): Promise<Record<string, string>> {
  const rows = await db
    .selectFrom('launch_config_input')
    .select(['name', 'sealed'])
    .where('config_id', '=', config)
    .execute();
  return Object.fromEntries(
    rows.map((r) => [r.name, open(key, r.sealed, context(config, r.name))]),
  );
}

/** Key rotation: every stored input sealed again (`again` opens with the old key). How many. */
export async function resealStoredInputs(
  db: Kysely<Schema>,
  again: (sealed: string, where: string) => string,
): Promise<number> {
  const rows = await db.selectFrom('launch_config_input').selectAll().execute();
  for (const row of rows)
    await db
      .updateTable('launch_config_input')
      .set({ sealed: again(row.sealed, context(row.config_id, row.name)) })
      .where('config_id', '=', row.config_id)
      .where('name', '=', row.name)
      .execute();
  return rows.length;
}

/**
 * Stores each value given; null or an empty text forgets the one stored. AFS-533: who did it is
 * noted as for a start value: they chose what the operation's schedules and links run with.
 */
export async function keepStoredInputs(
  db: Kysely<Schema>,
  key: MasterKey,
  config: string,
  changes: Record<string, string | null>,
  by: { id: string; login: string },
  now = new Date(),
): Promise<void> {
  for (const [name, value] of Object.entries(changes)) {
    const had = await db
      .deleteFrom('launch_config_input')
      .where('config_id', '=', config)
      .where('name', '=', name)
      .executeTakeFirst();
    const forgets = value === null || value === '';
    if (!forgets || Number(had.numDeletedRows) > 0)
      await noteChanges(
        db,
        { kind: 'operation', id: config },
        [`inputs.${name}`],
        by,
        now.toISOString(),
      );
    if (forgets) continue;
    await db
      .insertInto('launch_config_input')
      .values({
        config_id: config,
        name,
        sealed: seal(key, value, context(config, name)),
        updated_at: now.toISOString(),
      })
      .execute();
  }
}
