// The image a launch in an environment gets (AFS-32): a registered image as it is, or the newest
// good build whose image is still on the engine (AFS-71: by its pushed name when it was pushed, so
// a worker or AWX pulls the same image). Only database reads, so the launch code can ask
// without the builder.
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';

export async function environmentImage(
  db: Kysely<Schema>,
  id: string,
): Promise<{ image?: string; why?: string; name?: string; workspace?: string }> {
  const env = await db
    .selectFrom('environment')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirst();
  if (!env) return { why: 'The environment is gone' };
  const known = { name: env.name, workspace: env.workspace_id };
  if (env.kind === 'image') {
    // AFS-132: an image whose pulls all failed is not one a run can start in: refused at the
    // operation and the launch, rather than a run that fails at once.
    const pulls = await db
      .selectFrom('environment_build')
      .select('state')
      .where('environment_id', '=', id)
      .where('state', 'in', ['done', 'failed'])
      .execute();
    if (pulls.length && !pulls.some((p) => p.state === 'done'))
      return {
        ...known,
        why: `The image of the environment ${env.name} could not be pulled: pull it again, or change the image`,
      };
    return { ...known, ...(env.image ? { image: env.image } : {}) };
  }
  const good = await db
    .selectFrom('environment_build')
    .select(['image', 'pushed_image'])
    .where('environment_id', '=', id)
    .where('state', '=', 'done')
    .where('pruned', '=', 0)
    .orderBy('number', 'desc')
    .executeTakeFirst();
  return good?.image
    ? { ...known, image: good.pushed_image ?? good.image }
    : { ...known, why: `The environment ${env.name} has no successful build yet: build it first` };
}

/**
 * The image a flow is edited and checked against: the one its newest operation runs in, so none
 * (the server's default) when that names none (AFS-604); of a flow without an operation, the
 * workspace's only environment, which its first check run takes too. One rule for the editor's
 * module catalog and the scenario checks (AFS-600).
 */
export async function flowImage(
  db: Kysely<Schema>,
  project: string,
  flow: string,
): Promise<string | undefined> {
  const config = await db
    .selectFrom('launch_config')
    .select(['ee_image', 'environment_id'])
    .where('project_id', '=', project)
    .where('flow_file', '=', flow)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .executeTakeFirst();
  if (config?.environment_id) {
    const env = await environmentImage(db, config.environment_id);
    if (env.image) return env.image;
  }
  if (config) return config.ee_image ?? undefined;
  const space = await db
    .selectFrom('project')
    .select('workspace_id')
    .where('id', '=', project)
    .executeTakeFirst();
  if (!space) return undefined;
  const [only, second] = await db
    .selectFrom('environment')
    .select('id')
    .where('workspace_id', '=', space.workspace_id)
    .limit(2)
    .execute();
  return only && !second ? (await environmentImage(db, only.id)).image : undefined;
}
