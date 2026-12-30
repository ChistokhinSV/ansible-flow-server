// AFS-212: `GET /api/v1/inbox`, what needs the asker now (inbox.ts). AFS-299:
// `POST /api/v1/inbox/read`, items marked read (read.ts). AFS-305: `POST /api/v1/inbox/unread`,
// Undo of a Mark read.
import type { FastifyInstance } from 'fastify';
import { Access, accessOf } from '../access/grants';
import { grantedActions } from '../actions/store';
import { signedIn } from '../auth/guards';
import { getWorkspace } from '../projects/store';
import { type InboxDeps, inboxFor } from './inbox';
import { isReadable, markRead, markUnread } from './read';

/** The most items one Mark read takes (the list shows at most 20 of each kind). */
const MOST_READ = 200;

const DAY_MS = 86_400_000;
/** How far back `since` may go. */
const SINCE_DAYS = 7;

export function registerInbox(app: FastifyInstance, deps: InboxDeps): void {
  app.get<{ Querystring: { workspace?: string; since?: string; read?: '0' | '1' } }>(
    '/api/v1/inbox',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            workspace: { type: 'string', minLength: 1, maxLength: 100 },
            since: { type: 'string', format: 'date-time' },
            // AFS-299: 1 lists the items marked read too, marked `read`.
            read: { type: 'string', enum: ['0', '1'] },
          },
        },
      },
    },
    async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const access = (await accessOf(deps.db, request)) ?? (await Access.of(deps.db, me));
      // A token made for one workspace sees that workspace only (as every route does: this one
      // spans workspaces, so it narrows itself).
      const scoped = me.token?.workspace;
      let only = scoped;
      const asked = request.query.workspace;
      if (asked) {
        const workspace = await getWorkspace(deps.db, asked);
        // One the asker may not see is not said to be there.
        if (!workspace || !access.sees(workspace.id))
          return reply
            .code(404)
            .send({ error: 'not_found', message: `There is no workspace ${asked}` });
        if (scoped && workspace.id !== scoped)
          return reply.code(403).send({
            error: 'out_of_scope',
            message: 'This token is for one workspace: it cannot reach this',
          });
        only = workspace.id;
      }
      const now = new Date();
      // The start of the asker's day: theirs to say (the page sends its midnight); else the last
      // 24 hours. Never further back than a week: the day's numbers are of a day, and every
      // signed-in person's Home asks every few seconds.
      const since = request.query.since
        ? new Date(request.query.since)
        : new Date(now.getTime() - DAY_MS);
      if (since.getTime() < now.getTime() - SINCE_DAYS * DAY_MS)
        return reply.code(400).send({
          error: 'invalid',
          message: `since is at most ${SINCE_DAYS} days back: the start of your day`,
          field: 'since',
        });
      return inboxFor(deps, request, {
        id: me.id,
        login: me.login,
        admin: me.admin,
        access,
        granted: await grantedActions(deps.db, me.id),
        ...(only ? { only } : {}),
        since,
        now,
        ...(request.query.read === '1' ? { withRead: true } : {}),
      });
    },
  );

  // AFS-299 (ADR-0040 §8): marks the asker's own items read. Only items that wait for no one (a
  // failed or lost run, a draft, the certificate notice) and that are the asker's: anything else
  // is left as it is, and said in `ignored`. A person's own reading is not audited.
  app.post<{ Body: { items: { kind: string; id: string }[] } }>(
    '/api/v1/inbox/read',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['items'],
          properties: {
            items: {
              type: 'array',
              maxItems: MOST_READ,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['kind', 'id'],
                properties: {
                  kind: { type: 'string', minLength: 1, maxLength: 20 },
                  id: { type: 'string', minLength: 1, maxLength: 100 },
                },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const scoped = me.token?.workspace;
      const asked = request.body.items.filter((i) => isReadable(i.kind));
      const ids = (kind: string) => [
        ...new Set(asked.filter((i) => i.kind === kind).map((i) => i.id)),
      ];
      const own: { kind: string; id: string }[] = [];
      // The asker's own failed or lost runs (of the token's workspace, for a token made for one).
      const runs = ids('failed');
      if (runs.length) {
        let query = deps.db
          .selectFrom('run')
          .innerJoin('project', 'project.id', 'run.project_id')
          .select('run.id')
          .where('run.id', 'in', runs)
          .where('run.requested_by', '=', me.id)
          .where('run.state', 'in', ['failed', 'lost']);
        if (scoped) query = query.where('project.workspace_id', '=', scoped);
        for (const r of await query.execute()) own.push({ kind: 'failed', id: r.id });
      }
      // Drafts the asker changed.
      const drafts = ids('draft');
      if (drafts.length) {
        let query = deps.db
          .selectFrom('flow_draft')
          .innerJoin('project', 'project.id', 'flow_draft.project_id')
          .select('flow_draft.id')
          .where('flow_draft.id', 'in', drafts)
          .where(
            'flow_draft.id',
            'in',
            deps.db
              .selectFrom('flow_draft_edit')
              .select('flow_draft_edit.draft_id')
              .where('flow_draft_edit.user_id', '=', me.id),
          );
        if (scoped) query = query.where('project.workspace_id', '=', scoped);
        for (const d of await query.execute()) own.push({ kind: 'draft', id: d.id });
      }
      // AFS-332: hosts changed twice, of a run the asker may see the inbox item of; reading it
      // changes only the asker's own list, so the run's existence and workspace are checked.
      const twice = ids('twice');
      if (twice.length) {
        let query = deps.db
          .selectFrom('run')
          .innerJoin('project', 'project.id', 'run.project_id')
          .select('run.id')
          .where('run.id', 'in', twice)
          .where('run.late_report_json', 'like', '%"changedTwice"%');
        if (scoped) query = query.where('project.workspace_id', '=', scoped);
        for (const r of await query.execute()) own.push({ kind: 'twice', id: r.id });
      }
      // AFS-572: a schedule or a signed link that is there, `<its id>.<why>`: as above, only the
      // asker's own list changes.
      for (const id of ids('not-launched')) {
        const of = id.split('.')[0] as string;
        const there = async (table: 'schedule' | 'launch_token') => {
          let query = deps.db
            .selectFrom(table)
            .innerJoin('launch_config', 'launch_config.id', `${table}.config_id`)
            .innerJoin('project', 'project.id', 'launch_config.project_id')
            .select('project.id')
            .where(`${table}.id`, '=', of);
          if (scoped) query = query.where('project.workspace_id', '=', scoped);
          return !!(await query.executeTakeFirst());
        };
        if ((await there('schedule')) || (await there('launch_token')))
          own.push({ kind: 'not-launched', id });
      }
      // The certificate's notice is its administrators', and of no one workspace.
      const info = me.admin && !scoped ? deps.certificate?.() : undefined;
      if (info && ids('certificate').includes(info.notAfter))
        own.push({ kind: 'certificate', id: info.notAfter });
      await markRead(deps.db, me.id, own);
      const taken = new Set(own.map((i) => `${i.kind} ${i.id}`));
      return {
        read: own.length,
        ignored: request.body.items.filter((i) => !taken.has(`${i.kind} ${i.id}`)).length,
      };
    },
  );

  // AFS-305: Undo of a Mark read (a stray key marked every item read): the asker's own items are
  // unread again. Not audited, as the reading is not.
  app.post<{ Body: { items: { kind: string; id: string }[] } }>(
    '/api/v1/inbox/unread',
    { schema: { body: ITEMS } },
    async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      return { unread: await markUnread(deps.db, me.id, request.body.items) };
    },
  );
}

/** The body of Mark read and its Undo: items by kind and id. */
const ITEMS = {
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  properties: {
    items: {
      type: 'array',
      maxItems: MOST_READ,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'id'],
        properties: {
          kind: { type: 'string', minLength: 1, maxLength: 20 },
          id: { type: 'string', minLength: 1, maxLength: 100 },
        },
      },
    },
  },
} as const;
