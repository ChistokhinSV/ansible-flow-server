// Grants over HTTP: administrators give and take levels in a workspace, and see who can do what.
//   /api/v1/workspaces/:id/grants      list, give
//   /api/v1/grants/:id                 change the level, take back
//   /api/v1/workspaces/:id/access      who can do what: every user with access, as it comes out
//   /api/v1/users/:id/access           what one person reaches, workspace by workspace
//   /api/v1/groups/:id/grants          the grants that name a group, in every workspace
//   /api/v1/session/access             one's own access, and who gives it
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import { administrator, signedIn } from '../auth/guards';
import type { Schema } from '../db/schema';
import { getWorkspace } from '../projects/store';
import {
  changeGrant,
  createGrant,
  deleteGrant,
  GrantError,
  groupGrants,
  listGrants,
  type NewGrant,
  reachOf,
  whoCan,
} from './grants';
import { leavingOf } from './leaving';

const STATUS: Record<GrantError['code'], number> = { invalid: 400, not_found: 404, taken: 409 };
const text = (max: number, min = 1) => ({ type: 'string', minLength: min, maxLength: max });
const ID = { params: { type: 'object', properties: { id: text(64) }, required: ['id'] } };
const NO_WORKSPACE = { error: 'not_found', message: 'No such workspace' };

export function registerAccess(app: FastifyInstance, deps: { db: Kysely<Schema> }): void {
  const { db } = deps;
  type WithId = { Params: { id: string } };

  app.get<WithId>('/api/v1/workspaces/:id/grants', { schema: ID }, async (request, reply) => {
    if (!administrator(request, reply)) return reply;
    const workspace = await getWorkspace(db, request.params.id);
    return workspace ? listGrants(db, workspace.id) : reply.code(404).send(NO_WORKSPACE);
  });

  app.post<WithId & { Body: NewGrant }>(
    '/api/v1/workspaces/:id/grants',
    {
      schema: {
        ...ID,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['level'],
          properties: {
            // A user by id or login, or a group by id or name.
            user: text(64),
            group: text(200),
            level: { type: 'string', enum: ['ro', 'operator', 'rw', 'approve', 'manage'] },
            // For a grant on one flow: its project (id) and its file.
            project: text(64),
            flow: text(500),
          },
        },
      },
    },
    async (request, reply) => {
      const me = administrator(request, reply);
      if (!me) return reply;
      const workspace = await getWorkspace(db, request.params.id);
      if (!workspace) return reply.code(404).send(NO_WORKSPACE);
      try {
        const grant = await createGrant(db, workspace.id, request.body, me.login);
        request.log.info(
          {
            by: me.login,
            workspace: workspace.key,
            to: `${grant.principal.type}:${grant.principal.name}`,
            level: grant.level,
            ...(grant.flow ? { flow: `${grant.flow.projectKey}/${grant.flow.file}` } : {}),
          },
          'Access granted',
        );
        return reply.code(201).send(grant);
      } catch (e) {
        if (e instanceof GrantError)
          return reply.code(STATUS[e.code]).send({ error: e.code, message: e.message });
        throw e;
      }
    },
  );

  app.patch<WithId & { Body: { level: string } }>(
    '/api/v1/grants/:id',
    {
      schema: {
        ...ID,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['level'],
          properties: { level: { type: 'string', enum: ['ro', 'operator', 'rw'] } },
        },
      },
    },
    async (request, reply) => {
      const me = administrator(request, reply);
      if (!me) return reply;
      try {
        const grant = await changeGrant(db, request.params.id, request.body.level);
        if (!grant) return reply.code(404).send({ error: 'not_found', message: 'No such grant' });
        request.log.info(
          { by: me.login, grant: grant.id, level: grant.level },
          'Access level changed',
        );
        return grant;
      } catch (e) {
        if (e instanceof GrantError)
          return reply.code(STATUS[e.code]).send({ error: e.code, message: e.message });
        throw e;
      }
    },
  );

  app.delete<WithId>('/api/v1/grants/:id', { schema: ID }, async (request, reply) => {
    const me = administrator(request, reply);
    if (!me) return reply;
    if (!(await deleteGrant(db, request.params.id)))
      return reply.code(404).send({ error: 'not_found', message: 'No such grant' });
    request.log.info({ by: me.login, grant: request.params.id }, 'Access taken back');
    return reply.code(204).send();
  });

  // AFS-97: whom an operation can tell, for the Whom field's suggestions: logins and
  // display names of people (not disabled, not service accounts) and group names. No addresses.
  // rw on the workspace (the catalog), as for changing a configuration.
  app.get<WithId>('/api/v1/workspaces/:id/recipients', { schema: ID }, async (request, reply) => {
    if (!signedIn(request, reply)) return reply;
    const workspace = await getWorkspace(db, request.params.id);
    if (!workspace) return reply.code(404).send(NO_WORKSPACE);
    // AFS-135: an administrator may tell anyone; others only whom the workspace already has (a
    // grant on it or its flows, theirs or their group's), not the whole server's directory.
    const all = request.user?.admin === true;
    const grants = all ? [] : await listGrants(db, workspace.id);
    const groupIds = grants.filter((g) => g.principal.type === 'group').map((g) => g.principal.id);
    const userIds = grants.filter((g) => g.principal.type === 'user').map((g) => g.principal.id);
    const members = groupIds.length
      ? await db
          .selectFrom('group_member')
          .select('user_id')
          .where('group_id', 'in', groupIds)
          .execute()
      : [];
    const known = [...new Set([...userIds, ...members.map((m) => m.user_id)])];
    if (!all && known.length === 0 && groupIds.length === 0) return [];
    let peopleQuery = db
      .selectFrom('user_account')
      .select(['login', 'name'])
      .where('disabled', '=', 0)
      .where('service', '=', 0)
      .orderBy('login');
    if (!all) peopleQuery = peopleQuery.where('id', 'in', known.length ? known : ['']);
    const people = await peopleQuery.execute();
    let groupQuery = db.selectFrom('user_group').select('name').orderBy('name');
    if (!all) groupQuery = groupQuery.where('id', 'in', groupIds.length ? groupIds : ['']);
    const groups = await groupQuery.execute();
    return [
      ...groups.map((g) => ({ name: g.name, kind: 'group' as const })),
      ...people.map((p) => ({ name: p.login, kind: 'user' as const, label: p.name })),
    ];
  });

  app.get<WithId>('/api/v1/workspaces/:id/access', { schema: ID }, async (request, reply) => {
    if (!administrator(request, reply)) return reply;
    const workspace = await getWorkspace(db, request.params.id);
    return workspace ? whoCan(db, workspace.id) : reply.code(404).send(NO_WORKSPACE);
  });

  // The same two questions asked from the other side, for a person's and a group's page: one
  // answer in place of one per workspace. They span workspaces, so they are administrators'.
  app.get<WithId>('/api/v1/users/:id/access', { schema: ID }, async (request, reply) => {
    if (!administrator(request, reply)) return reply;
    const reach = await reachOf(db, request.params.id);
    if (!reach) return reply.code(404).send({ error: 'not_found', message: 'No such user' });
    const leaving = await leavingOf(db, request.params.id);
    return { ...reach, ...(Object.keys(leaving).length ? { leaving } : {}) };
  });

  // AFS-152: one's own row of each workspace, for My account and for what the pages offer; with
  // the administrators' names, who give access.
  app.get('/api/v1/session/access', async (request, reply) => {
    const me = signedIn(request, reply);
    if (!me) return reply;
    const reach = (await reachOf(db, me.id)) ?? { admin: me.admin, workspaces: [] };
    const admins = await db
      .selectFrom('user_account')
      .select('name')
      .where('is_admin', '=', 1)
      .where('disabled', '=', 0)
      .orderBy('name')
      .execute();
    // A token made for one workspace says nothing of the others.
    const scoped = me.token?.workspace;
    const workspaces = reach.workspaces.filter((w) => !scoped || w.workspace.id === scoped);
    return { ...reach, workspaces, administrators: admins.map((a) => a.name) };
  });

  app.get<WithId>('/api/v1/groups/:id/grants', { schema: ID }, async (request, reply) => {
    if (!administrator(request, reply)) return reply;
    const group = await db
      .selectFrom('user_group')
      .select('id')
      .where('id', '=', request.params.id)
      .executeTakeFirst();
    return group
      ? groupGrants(db, group.id)
      : reply.code(404).send({ error: 'not_found', message: 'No such group' });
  });
}
