// Dev runs (AFS-26): someone with rw sends their unpushed work (committed or not) as a git bundle;
// the server keeps its commit under refs/afs/dev/<id> of the project's repository for a while and
// runs it in check mode only. Real runs still take a commit of the project's branch. The bundle's
// commit never reaches a branch, the source of an external project, or anyone who clones.
import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';
import type { Git } from '../projects/git';

type Db = Kysely<Schema>;

export interface DevBundle {
  id: string;
  project: string;
  commit: string;
  size: number;
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  /** AFS-404: the flow its check runs run in place of the operation's. */
  flowFile?: string;
}

const bundleOf = (row: Schema['dev_bundle']): DevBundle => ({
  id: row.id,
  project: row.project_id,
  commit: row.commit_id,
  size: row.size,
  createdBy: row.created_login,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
  ...(row.flow_file ? { flowFile: row.flow_file } : {}),
});

/** Takes a bundle into the project's repository; throws GitError with why when it cannot. */
export async function addDevBundle(
  db: Db,
  git: Git,
  input: { project: string; bytes: Buffer; by: { id: string; login: string }; keepHours: number },
  now = new Date(),
): Promise<DevBundle> {
  const id = randomUUID();
  const file = join(tmpdir(), `afs-dev-${id}.bundle`);
  await writeFile(file, input.bytes, { mode: 0o600 });
  try {
    const commit = await git.devBundle(input.project, file, id);
    const row: Schema['dev_bundle'] = {
      id,
      project_id: input.project,
      commit_id: commit,
      size: input.bytes.length,
      created_by: input.by.id,
      created_login: input.by.login,
      created_at: now.toISOString(),
      expires_at: new Date(now.getTime() + input.keepHours * 3_600_000).toISOString(),
    };
    await db.insertInto('dev_bundle').values(row).execute();
    return bundleOf(row);
  } finally {
    await rm(file, { force: true });
  }
}

/** AFS-403: how the id of a draft kept for a check run begins. */
export const DRAFT_PREFIX = 'draft-';

/**
 * AFS-403: a commit the server made (a flow's draft as a commit on top of what it began from),
 * kept for a dev run as a bundle's commit is: under refs/afs/dev/<id>, for a while, check runs only.
 */
export async function addDevCommit(
  db: Db,
  git: Git,
  input: {
    project: string;
    commit: string;
    by: { id: string; login: string };
    keepHours: number;
    flowFile?: string;
  },
  now = new Date(),
): Promise<DevBundle> {
  // The id says what it is: a run keeps only the id, and names a draft's run by it (the row here
  // goes when its time is up).
  const id = `${DRAFT_PREFIX}${randomUUID()}`;
  await git.keepDev(input.project, id, input.commit);
  const row: Schema['dev_bundle'] = {
    id,
    project_id: input.project,
    commit_id: input.commit,
    size: 0,
    created_by: input.by.id,
    created_login: input.by.login,
    created_at: now.toISOString(),
    expires_at: new Date(now.getTime() + input.keepHours * 3_600_000).toISOString(),
    ...(input.flowFile ? { flow_file: input.flowFile } : {}),
  };
  await db.insertInto('dev_bundle').values(row).execute();
  return bundleOf(row);
}

/** A bundle that has not expired. */
export async function getDevBundle(
  db: Db,
  id: string,
  now = new Date(),
): Promise<DevBundle | undefined> {
  const row = await db
    .selectFrom('dev_bundle')
    .selectAll()
    .where('id', '=', id)
    .where('expires_at', '>', now.toISOString())
    .executeTakeFirst();
  return row ? bundleOf(row) : undefined;
}

/** Bundles past their time go, with their refs. Resolves with how many. */
export async function pruneDevBundles(db: Db, git: Git, now = new Date()): Promise<number> {
  const rows = await db
    .selectFrom('dev_bundle')
    .select(['id', 'project_id'])
    .where('expires_at', '<=', now.toISOString())
    .execute();
  for (const row of rows) {
    await git.dropDev(row.project_id, row.id);
    await db.deleteFrom('dev_bundle').where('id', '=', row.id).execute();
  }
  return rows.length;
}
