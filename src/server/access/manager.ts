// AFS-397: who may add, change and delete a workspace's projects and credentials: an
// administrator, or someone with the Manage grant on that workspace. The routes' handlers ask
// here themselves, beside the access table's check (api/catalog.ts): these routes were the
// administrators' alone, so they must stay closed wherever they are registered.
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { signedIn } from '../auth/guards';
import type { SessionUser } from '../auth/sessions';
import type { Schema } from '../db/schema';
import { accessOf } from './grants';

/** What the route is about: a workspace (id or key), or a project or credential of one (id). */
export type Managed = { workspace: string } | { project: string } | { credential: string };

async function workspaceOf(db: Kysely<Schema>, of: Managed): Promise<string | undefined> {
  if ('workspace' in of)
    return (
      await db
        .selectFrom('workspace')
        .select('id')
        .where((eb) => eb.or([eb('id', '=', of.workspace), eb('key', '=', of.workspace)]))
        .executeTakeFirst()
    )?.id;
  if ('project' in of)
    return (
      await db
        .selectFrom('project')
        .select('workspace_id')
        .where('id', '=', of.project)
        .executeTakeFirst()
    )?.workspace_id;
  return (
    await db
      .selectFrom('credential')
      .select('workspace_id')
      .where('id', '=', of.credential)
      .executeTakeFirst()
  )?.workspace_id;
}

/**
 * The person signed in, when they may manage what the route is about; else answers 401, 403 or
 * (for what is not there, or what they may not see at all) 404, and gives undefined.
 */
export async function manager(
  db: Kysely<Schema>,
  request: FastifyRequest,
  reply: FastifyReply,
  of: Managed,
): Promise<SessionUser | undefined> {
  const user = signedIn(request, reply);
  if (!user) return undefined;
  // An administrator is told what is not there by the route itself.
  if (user.admin) return user;
  const access = await accessOf(db, request);
  const workspace = await workspaceOf(db, of);
  if (access && workspace && access.manages(workspace)) return user;
  if (!access || !workspace || !access.sees(workspace)) {
    reply.code(404).send({ error: 'not_found', message: 'No such thing' });
    return undefined;
  }
  reply.code(403).send({
    error: 'forbidden',
    message: 'This needs Manage on the workspace, or an administrator',
  });
  return undefined;
}
