// AFS-499: when what a run takes from the server's store was last saved: its operation's
// credentials, those its workspace inventory names, and the operation's stored secret inputs. The
// plan names them by id and name only, so one whose contents were replaced looked like the one
// that was shown. A time says it without saying anything about the value.
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';
import { boundCredentialIds } from '../inventories/store';

export interface SavedAt {
  /** By credential id. */
  credentials?: Record<string, string>;
  /** By input name: only those the run takes the stored value of. */
  inputs?: Record<string, string>;
}

/** The times of these credentials, by id; one that is gone is left out. */
async function credentialTimes(
  db: Kysely<Schema>,
  ids: readonly string[],
): Promise<Record<string, string>> {
  if (!ids.length) return {};
  const rows = await db
    .selectFrom('credential')
    .select(['id', 'updated_at'])
    .where('id', 'in', [...new Set(ids)])
    .execute();
  return Object.fromEntries(rows.map((r) => [r.id, r.updated_at]));
}

export async function savedAt(
  db: Kysely<Schema>,
  of: {
    operation: string;
    workspace: string;
    credentials: readonly string[];
    /** The text of its workspace inventory, which may name credentials. */
    inventory?: string;
    /** The inputs it takes the stored value of. */
    inputs: readonly string[];
  },
): Promise<SavedAt | undefined> {
  const credentials = await credentialTimes(db, [
    ...of.credentials,
    // An inventory that names one that is not there: the run says so itself.
    ...(await boundCredentialIds(db, of.workspace, of.inventory).catch(() => [])),
  ]);
  const rows = of.inputs.length
    ? await db
        .selectFrom('launch_config_input')
        .select(['name', 'updated_at'])
        .where('config_id', '=', of.operation)
        .where('name', 'in', [...of.inputs])
        .execute()
    : [];
  const inputs = Object.fromEntries(rows.map((r) => [r.name, r.updated_at]));
  const some = (o: object) => Object.keys(o).length > 0;
  if (!some(credentials) && !some(inputs)) return undefined;
  return { ...(some(credentials) ? { credentials } : {}), ...(some(inputs) ? { inputs } : {}) };
}

/**
 * Why a run may not start with the credentials as they are now: one was saved again (or is gone)
 * after its launch settled what it runs with. Undefined: they are the ones it was launched with, or
 * the run keeps no plan (an earlier version's), or it has begun already: a run that goes on after
 * an approval or a move to another server is part-way, and is not cut off for a password renewed
 * meanwhile.
 */
export async function credentialsMoved(
  db: Kysely<Schema>,
  run: string,
): Promise<string | undefined> {
  const row = await db
    .selectFrom('run')
    .select(['plan_json', 'started_at'])
    .where('id', '=', run)
    .executeTakeFirst();
  if (!row?.plan_json || row.started_at) return undefined;
  const saved = (JSON.parse(row.plan_json) as { saved?: SavedAt }).saved?.credentials;
  if (!saved) return undefined;
  const now = await credentialTimes(db, Object.keys(saved));
  const moved = Object.keys(saved).filter((id) => now[id] !== saved[id]);
  if (!moved.length) return undefined;
  const names = await db.selectFrom('credential').select('name').where('id', 'in', moved).execute();
  const named = names.length
    ? `The credential ${names.map((n) => n.name).join(', ')} was changed`
    : 'A credential of the run was deleted';
  return `Not started: ${named.charAt(0).toLowerCase()}${named.slice(1)} after this run was launched, so it is not what the launch showed. Nothing ran on any device. Launch it again to run with it as it is now`;
}
