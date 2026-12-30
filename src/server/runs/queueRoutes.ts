// AFS-330 (ADR-0041 §2, §6): the queue view (Runs › Queue) and what an operation's
// targets are chosen from. Reads only: runs move along their targets on the server's ticker.
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import { accessOf, atLeast } from '../access/grants';
import { signedIn } from '../auth/guards';
import type { Schema } from '../db/schema';
import { getWorkspace } from '../projects/store';
import type { RunQueue } from './queue';
import { forReader } from './stepping';

export function registerQueue(
  app: FastifyInstance,
  deps: { db: Kysely<Schema>; queue: RunQueue },
): void {
  const { db, queue } = deps;

  /**
   * The queued runs the person may see, oldest first, with their targets and why each waits;
   * administrators also get the workers with their free slots. A token made for one workspace
   * gets that one's runs, and not the workers, which are the server's.
   */
  app.get('/api/v1/queue', async (request, reply) => {
    const me = signedIn(request, reply);
    if (!me) return reply;
    const access = await accessOf(db, request);
    const visible = access?.visible();
    const scoped = me.token?.workspace;
    const runs = await queue.queueView(visible, new Date(), undefined, scoped);
    const more = Math.max(0, (await queue.queuedCount(visible, scoped)) - runs.length);
    // AFS-337: Stop is offered to who may stop the run: operator on its flow (or administrator).
    const projects = [...new Set(runs.map((r) => r.run.project))];
    const workspaceOf = new Map(
      projects.length
        ? (
            await db
              .selectFrom('project')
              .select(['id', 'workspace_id'])
              .where('id', 'in', projects)
              .execute()
          ).map((p) => [p.id, p.workspace_id] as const)
        : [],
    );
    const mayStop = (run: { project: string; flow: { file: string } }) => {
      if (me.admin) return true;
      const workspace = workspaceOf.get(run.project);
      return (
        !!access &&
        !!workspace &&
        atLeast(access.onFlow(workspace, run.project, run.flow.file), 'operator')
      );
    };
    return {
      runs: runs.map((r) => ({ ...r, run: forReader(r.run, me), mayStop: mayStop(r.run) })),
      // AFS-571: the oldest 500 are listed; the answer says when there are more.
      ...(more ? { more } : {}),
      ...(me.admin && !scoped ? { workers: await queue.workerSlots() } : {}),
    };
  });

  /**
   * The workers that may run a workspace's jobs and the tags in use, with the server's default
   * tags and last resort: for an operation's targets. rw on the workspace.
   */
  app.get<{ Querystring: { workspace: string } }>(
    '/api/v1/worker-targets',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          required: ['workspace'],
          properties: { workspace: { type: 'string', minLength: 1, maxLength: 64 } },
        },
      },
    },
    async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const access = await accessOf(db, request);
      const space = await getWorkspace(db, request.query.workspace);
      // One the person may not see is not said to be there, as one that does not exist.
      if (!space || !access?.sees(space.id))
        return reply.code(404).send({
          error: 'not_found',
          message: `There is no workspace ${request.query.workspace}`,
        });
      if (!atLeast(access.onWorkspace(space.id), 'rw'))
        return reply.code(403).send({
          error: 'forbidden',
          message: 'Choosing where runs go needs rw on the workspace',
        });
      return queue.workerTargets(space.id);
    },
  );
}
