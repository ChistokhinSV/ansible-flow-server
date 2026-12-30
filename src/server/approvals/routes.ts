// Approvals over HTTP (AFS-28):
//   GET  /api/v1/approvals                    what waits for a decision, that the person may see
//   GET  /api/v1/runs/:id/approvals           a run's approvals, with whether the person may decide
//   POST /api/v1/runs/:id/approvals/:node     decide one: approved or rejected, with a comment
//   GET  /api/v1/projects/:id/approvers?path=  who an approval of a flow with no approvers asks
// The run then goes back to the queue and continues with the segment the decision picks.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { type Access, accessOf } from '../access/grants';
import { signedIn } from '../auth/guards';
import { getUser } from '../auth/users';
import type { Schema } from '../db/schema';
import type { Git } from '../projects/git';
import { getWorkspace } from '../projects/store';
import type { RunHub } from '../runs/hub';
import type { RunQueue } from '../runs/queue';
import {
  approveHolders,
  currentEvidence,
  DECISIONS,
  type Decision,
  decideGate,
  decidersOf,
  type Gate,
  gatesOf,
  nobodyDecides,
  pastDeadline,
  timeOutGate,
  timeOutSaid,
  whyNot,
} from './gates';
import { notHere } from './notHere';
import type { LaunchedThrough } from './shapers';
import { accessPageOf, decidersWords, type RunChanger, type WaitingApproval } from './types';

export type { WaitingApproval };

const text = (max: number, min = 1) => ({ type: 'string', minLength: min, maxLength: max });

export interface ApprovalDeps {
  db: Kysely<Schema>;
  queue: RunQueue;
  /** The flows, to say where the hosts that did not get to an approval ended. */
  git?: Git;
  hub?: RunHub;
  /** AFS-29: told of each decision. */
  decided?: (run: string, gate: string) => void;
}

const LATE = 'Its time to decide ran out: the run goes on as undecided';

/** AFS-212: what the approvals routes offer other routes. */
export interface ApprovalLists {
  /** The approvals that wait and the asker may see, each with whether they may decide it. */
  waiting(request: FastifyRequest): Promise<WaitingApproval[]>;
}

export function registerApprovals(app: FastifyInstance, deps: ApprovalDeps): ApprovalLists {
  const { db, queue } = deps;

  /** What a person may do about a run's gates: its workspace, the rules, their groups. */
  const deciderFor = async (request: FastifyRequest) => {
    const me = request.user;
    const access = await accessOf(db, request);
    if (!me || !access) return undefined;
    const groups = (await getUser(db, me.id))?.groups ?? [];
    return { user: { id: me.id, login: me.login, admin: me.admin, groups }, access };
  };
  const placeOf = async (projectId: string) =>
    db
      .selectFrom('project')
      .innerJoin('workspace', 'workspace.id', 'project.workspace_id')
      .select(['workspace.id as workspace', 'workspace.self_approve'])
      .where('project.id', '=', projectId)
      .executeTakeFirst();
  const judge = (
    who: { user: { id: string; login: string; admin: boolean; groups: string[] }; access: Access },
    gate: Gate,
    run: {
      project: string;
      flow: { file: string };
      requestedBy: { id: string };
      changedBy?: RunChanger[];
    },
    place: { workspace: string; self_approve: number },
  ) =>
    gate.status === 'waiting' && pastDeadline(gate)
      ? LATE
      : gate.status === 'waiting'
        ? whyNot(
            who,
            gate,
            {
              workspace: place.workspace,
              project: run.project,
              flowFile: run.flow.file,
              requestedBy: run.requestedBy.id,
              ...(run.changedBy ? { changedBy: run.changedBy } : {}),
            },
            place.self_approve === 1,
          )
        : 'It is decided';

  /** AFS-470: a decision that came after the deadline: the gate times out, and it is said so. */
  const tooLate = async (gate: Gate, number: number, reply: FastifyReply) => {
    if (await timeOutGate(queue, gate)) {
      await timeOutSaid(db, gate);
      deps.hub?.publish(gate.run, { kind: 'state' });
      deps.decided?.(gate.run, gate.id);
    }
    const at = `${gate.deadline?.slice(0, 16).replace('T', ' ')} UTC`;
    return reply.code(409).send({
      error: 'decided',
      message: `Your decision was not taken: the time to decide ${gate.node.title} ran out at ${at}. Run #${number} goes on by the path for no decision in time, not as approved or rejected`,
    });
  };

  /** AFS-493: people by their names, as the pages show them. */
  const named = async (people: RunChanger[] | undefined): Promise<RunChanger[] | undefined> => {
    if (!people?.length) return undefined;
    const rows = await db
      .selectFrom('user_account')
      .select(['id', 'name'])
      .where(
        'id',
        'in',
        people.map((p) => p.id),
      )
      .execute();
    const names = new Map(rows.map((r) => [r.id, r.name]));
    return people.map((p) => ({ ...p, ...(names.get(p.id) ? { name: names.get(p.id) } : {}) }));
  };

  /**
   * AFS-146: a gate as the pages show it: while it waits, who may decide it (by name). AFS-271:
   * and what the deciders can weigh (`evidence`).
   */
  const dressed = async (
    gate: Gate,
    place: { workspace: string; project: string; flowFile: string },
    /** Who launched it, and who changed what it does. */
    behind: { id: string; login: string }[],
    selfApprove: boolean,
    run: { id: string; config?: string | undefined; commit: string; createdAt: string },
    admin: boolean,
  ): Promise<Gate> => {
    // AFS-431: the evidence kept when the gate opened, decided gates too: history shows what a
    // decision was made on.
    const evidence = await shownEvidence(gate, run);
    const { evidence: _kept, ...rest } = gate;
    const shown = { ...rest, ...(evidence ? { evidence } : {}) };
    if (gate.status !== 'waiting') return shown;
    const deciders = await decidersOf(db, gate, place, selfApprove ? [] : behind);
    const barred = selfApprove ? [] : behind.map((b) => b.id);
    const administrators = (
      await db
        .selectFrom('user_account')
        .select(['id', 'login', 'name'])
        .where('is_admin', '=', 1)
        .where('disabled', '=', 0)
        .execute()
    ).some((a) => !barred.includes(a.id) && !deciders.includes(a.name || a.login));
    // An approval is decided also when this cannot be read: then nothing is said of it.
    const absent = await notHere(deps, gate).catch(() => undefined);
    const nobody =
      !deciders.length || !selfApprove
        ? await nobodyDecides(db, gate.approvers, place, selfApprove ? [] : behind.map((b) => b.id))
        : false;
    const key =
      nobody && admin
        ? (
            await db
              .selectFrom('workspace')
              .select('key')
              .where('id', '=', place.workspace)
              .executeTakeFirst()
          )?.key
        : undefined;
    return {
      ...shown,
      ...(absent ? { notHere: absent } : {}),
      deciders,
      ...(administrators ? { administrators } : {}),
      ...(nobody ? { nobodyDecides: key ? { accessPage: accessPageOf(key) } : {} } : {}),
    };
  };

  /**
   * AFS-431: what a gate's deciders are shown: what was kept, or for a gate that was waiting
   * before evidence was kept, the facts read now. A decided one of then stays "not recorded".
   */
  const shownEvidence = async (
    gate: Gate,
    run: { id: string; config?: string | undefined; commit: string; createdAt: string },
  ) =>
    gate.evidence?.state === 'legacy' && gate.status === 'waiting'
      ? currentEvidence(db, run, (id) => queue.inputsOf(id))
      : gate.evidence;

  /**
   * AFS-224: who an approval of this flow asks when its Approvers is empty: the people and groups
   * holding approve on the flow or its workspace (administrators may always decide). For the
   * Approvers field, so empty does not have to be guessed.
   */
  app.get<{ Params: { id: string }; Querystring: { path: string } }>(
    '/api/v1/projects/:id/approvers',
    {
      schema: {
        params: { type: 'object', properties: { id: text(64) }, required: ['id'] },
        querystring: {
          type: 'object',
          properties: { path: text(500) },
          required: ['path'],
        },
      },
    },
    async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      const place = await db
        .selectFrom('project')
        .innerJoin('workspace', 'workspace.id', 'project.workspace_id')
        .select(['workspace.id as workspace', 'workspace.self_approve'])
        .where('project.id', '=', request.params.id)
        .executeTakeFirst();
      if (!place) return reply.code(404).send({ error: 'not_found', message: 'No such project' });
      return {
        approvers: await approveHolders(db, {
          workspace: place.workspace,
          project: request.params.id,
          flowFile: request.query.path,
        }),
        // Whether who launches a run may decide its approvals too.
        selfApprove: place.self_approve === 1,
      };
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/v1/runs/:id/approvals',
    { schema: { params: { type: 'object', properties: { id: text(64) }, required: ['id'] } } },
    async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      const run = await queue.get(request.params.id);
      if (!run) return reply.code(404).send({ error: 'not_found', message: 'No such run' });
      const who = await deciderFor(request);
      const place = await placeOf(run.project);
      if (!who || !place) return reply;
      const gates = await gatesOf(db, run.id);
      const where = { workspace: place.workspace, project: run.project, flowFile: run.flow.file };
      const changedBy = await named(run.changedBy);
      // AFS-571: by its name, empty when it is deleted since.
      const schedule = run.schedule
        ? ((
            await db
              .selectFrom('schedule')
              .select('name')
              .where('id', '=', run.schedule)
              .executeTakeFirst()
          )?.name ?? '')
        : undefined;
      return Promise.all(
        gates.map(async (gate) => {
          const why = judge(who, gate, run, place);
          return {
            ...(await dressed(
              gate,
              where,
              [run.requestedBy, ...(run.changedBy ?? [])],
              place.self_approve === 1,
              {
                id: run.id,
                config: run.operation?.id,
                commit: run.commit,
                createdAt: run.createdAt,
              },
              who.user.admin,
            )),
            ...(changedBy ? { changedBy } : {}),
            ...(run.signedLink !== undefined ? { signedLink: run.signedLink } : {}),
            ...(schedule !== undefined ? { schedule } : {}),
            mayDecide: !why,
            ...(why && gate.status === 'waiting' ? { why } : {}),
          };
        }),
      );
    },
  );

  app.post<{
    Params: { id: string; node: string };
    Body: { decision: Decision; comment?: string; evidenceVersion?: string };
  }>(
    '/api/v1/runs/:id/approvals/:node',
    {
      schema: {
        params: {
          type: 'object',
          properties: { id: text(64), node: text(64) },
          required: ['id', 'node'],
        },
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['decision'],
          properties: {
            decision: { type: 'string', enum: [...DECISIONS] },
            comment: text(2000, 0),
            // AFS-431: the evidence the decider was shown; optional before API v2.
            evidenceVersion: text(64),
          },
        },
      },
    },
    async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      // AFS-116: approvals stay with people: a run's own token (a flow calling the server) never
      // decides one, its own or another run's.
      if (me.token?.run)
        return reply.code(403).send({
          error: 'forbidden',
          message: "A run's token does not decide approvals: a person does",
        });
      const run = await queue.get(request.params.id);
      if (!run) return reply.code(404).send({ error: 'not_found', message: 'No such run' });
      const gate = (await gatesOf(db, run.id)).find(
        (g) => g.node.id === request.params.node || g.node.key === request.params.node,
      );
      if (!gate)
        return reply
          .code(404)
          .send({ error: 'not_found', message: 'The run did not reach this approval' });
      if (gate.status !== 'waiting' || run.state !== 'waiting')
        return reply.code(409).send({
          error: 'decided',
          message:
            gate.status === 'waiting'
              ? `This approval is not waiting: the run is ${run.state}`
              : `This approval is ${gate.status}`,
        });
      const who = await deciderFor(request);
      const place = await placeOf(run.project);
      if (!who || !place) return reply;
      // AFS-470: the time ran out but the server has not come to it yet: it times out now, and
      // what the person sent is not taken for a decision made in time.
      if (pastDeadline(gate)) return tooLate(gate, run.number, reply);
      const why = judge(who, gate, run, place);
      if (why) {
        // AFS-211: the launcher is told who decides it, as the pages tell them.
        const self = /^You (launched|changed)/.test(why);
        const deciders = self
          ? await decidersOf(
              db,
              gate,
              { workspace: place.workspace, project: run.project, flowFile: run.flow.file },
              [run.requestedBy, ...(run.changedBy ?? [])],
            )
          : undefined;
        return reply.code(403).send({
          error: 'forbidden',
          message: deciders ? `${why}. ${decidersWords(deciders)} decides it` : why,
        });
      }
      const { decision, comment, evidenceVersion } = request.body;
      // AFS-431: a decision is of what the decider saw. A version sent that is not the gate's,
      // or none for a gate whose facts were read now, is refused with the facts as they are.
      const evidence = await shownEvidence(gate, {
        id: run.id,
        config: run.operation?.id,
        commit: run.commit,
        createdAt: run.createdAt,
      });
      const mustName = evidence?.state === 'current';
      if (
        evidence?.version &&
        (evidenceVersion !== undefined || mustName) &&
        evidenceVersion !== evidence.version
      )
        return reply.code(409).send({
          error: 'evidence_changed',
          message: mustName
            ? 'This approval was waiting before its evidence was kept: review the earlier check as it is now, then decide'
            : 'The evidence of this approval is not what you were shown: review it again, then decide',
          evidence,
        });
      // AFS-146: a rejection says why, whatever asks for it (the pages, the canvas, the API, an
      // agent): the comment is what who launched the run reads.
      if (decision === 'rejected' && !comment?.trim())
        return reply.code(400).send({
          error: 'comment_required',
          message: 'Say why you reject it: a rejection needs a comment',
        });
      // AFS-445: a gate of before evidence was kept is decided on the facts read now: those are
      // kept with it, or the decision would read "not recorded" (legacy) once made.
      const shown = gate.evidence?.state === 'legacy' && evidence?.version ? evidence : undefined;
      if (
        !(await queue.resumeWhen(run.id, (trx) =>
          decideGate(trx, gate.id, {
            status: decision,
            by: me.login,
            comment,
            ...(shown ? { evidence: shown } : {}),
          }),
        ))
      ) {
        if (pastDeadline(gate)) return tooLate(gate, run.number, reply);
        return reply.code(409).send({
          error: 'decided',
          message:
            'Someone decided it or stopped the run a moment ago: your decision was not taken',
        });
      }
      deps.hub?.publish(run.id, { kind: 'state' });
      deps.decided?.(run.id, gate.id);
      request.log.info(
        { by: me.login, run: run.id, number: run.number, gate: gate.node.key, decision },
        'Approval decided',
      );
      const after = (await gatesOf(db, run.id)).find((g) => g.id === gate.id) as Gate;
      return { ...after, mayDecide: false };
    },
  );

  /**
   * The approvals someone may see: those that wait, or (`decided`) the newest decided ones; of
   * one workspace (`only`, its id) when asked (AFS-274), before the lists are cut.
   */
  const approvalsFor = async (
    who: NonNullable<Awaited<ReturnType<typeof deciderFor>>>,
    decided: boolean,
    only?: string,
  ): Promise<WaitingApproval[]> => {
    let query = db
      .selectFrom('run_gate')
      .innerJoin('run', 'run.id', 'run_gate.run_id')
      .innerJoin('project', 'project.id', 'run.project_id')
      .innerJoin('workspace', 'workspace.id', 'project.workspace_id')
      .leftJoin('schedule', 'schedule.id', 'run.schedule_id')
      .select([
        'run_gate.id as gate',
        'run.schedule_id',
        'schedule.name as schedule_name',
        'run.id as run',
        'run.number',
        'run.project_id',
        'run.flow_file',
        'run.flow_name',
        'run.requested_by',
        'run.requested_login',
        'run.shaped_by_json',
        'run.mode',
        'run.inputs_shown_json',
        'run.config_id',
        'run.commit_id',
        'run.created_at',
        'project.name as project_name',
        'workspace.id as workspace',
        'workspace.key as workspace_key',
        'workspace.name as workspace_name',
        'workspace.self_approve',
      ])
      .orderBy('run_gate.created_at', decided ? 'desc' : 'asc');
    if (only) query = query.where('workspace.id', '=', only);
    // AFS-275: only what the person may see, in SQL, before the decided list is cut at 200: cut
    // first, someone whose workspaces decided less lately than the server's newest 200 saw none.
    // The same rule as the check per row below, which stays (a flow's own grant may say less).
    const visible = who.access.visible();
    if (visible) {
      if (!visible.workspaces.length && !visible.flows.length) return [];
      query = query.where((eb) =>
        eb.or([
          ...(visible.workspaces.length ? [eb('workspace.id', 'in', visible.workspaces)] : []),
          ...visible.flows.map(([project, file]) =>
            eb.and([eb('run.project_id', '=', project), eb('run.flow_file', '=', file)]),
          ),
        ]),
      );
    }
    query = decided
      ? query.where('run_gate.status', 'in', ['approved', 'rejected', 'timed out']).limit(200)
      : query.where('run_gate.status', '=', 'waiting').where('run.state', '=', 'waiting');
    const rows = await query.execute();
    const out: WaitingApproval[] = [];
    // AFS-146: people by their names, as on the other pages.
    const people = await db
      .selectFrom('user_account')
      .select(['id', 'login', 'name'])
      .where('id', 'in', [...new Set(rows.map((r) => r.requested_by)), ''])
      .execute();
    const launcherName = new Map(people.filter((p) => p.name).map((p) => [p.id, p.name]));
    const inputsOf = (json: string | null) => {
      try {
        return json ? (JSON.parse(json) as Record<string, unknown>) : undefined;
      } catch {
        return undefined;
      }
    };
    for (const row of rows) {
      // Only what the person may see; and of that, whether they may decide.
      const sees =
        who.access.admin ||
        who.access.onFlow(row.workspace, row.project_id, row.flow_file) ||
        who.access.approves(row.workspace, row.project_id, row.flow_file);
      if (!sees) continue;
      if (decided && out.length >= 50) break;
      const found = (await gatesOf(db, row.run)).find((g) => g.id === row.gate);
      if (!found) continue;
      const through: LaunchedThrough = row.shaped_by_json ? JSON.parse(row.shaped_by_json) : {};
      const gate = await dressed(
        found,
        { workspace: row.workspace, project: row.project_id, flowFile: row.flow_file },
        [{ id: row.requested_by, login: row.requested_login }, ...(through.changedBy ?? [])],
        row.self_approve === 1,
        {
          id: row.run,
          config: row.config_id ?? undefined,
          commit: row.commit_id,
          createdAt: row.created_at,
        },
        who.user.admin,
      );
      const requestedByName = launcherName.get(row.requested_by);
      const changedBy = await named(through.changedBy);
      const byName = {
        ...(requestedByName ? { requestedByName } : {}),
        ...(changedBy ? { changedBy } : {}),
        ...(through.signedLink !== undefined ? { signedLink: through.signedLink } : {}),
        ...(row.schedule_id ? { schedule: row.schedule_name ?? '' } : {}),
      };
      // AFS-274: every approval names its workspace, decided ones too.
      const workspace = { key: row.workspace_key, name: row.workspace_name };
      if (decided) {
        out.push({
          run: {
            id: row.run,
            number: row.number,
            project: row.project_id,
            flow: { file: row.flow_file, name: row.flow_name },
            workspace,
          },
          requestedBy: row.requested_login,
          ...byName,
          gate,
          mayDecide: false,
        });
        continue;
      }
      const why = judge(
        who,
        gate,
        {
          project: row.project_id,
          flow: { file: row.flow_file },
          requestedBy: { id: row.requested_by },
          ...(through.changedBy ? { changedBy: through.changedBy } : {}),
        },
        { workspace: row.workspace, self_approve: row.self_approve },
      );
      const inputs = inputsOf(row.inputs_shown_json);
      out.push({
        run: {
          id: row.run,
          number: row.number,
          project: row.project_id,
          flow: { file: row.flow_file, name: row.flow_name },
          projectName: row.project_name,
          workspaceName: row.workspace_name,
          workspace,
          mode: row.mode as 'check' | 'real',
          ...(inputs ? { inputs } : {}),
        },
        requestedBy: row.requested_login,
        ...byName,
        gate,
        mayDecide: !why,
        ...(why ? { why } : {}),
      });
    }
    return out;
  };

  app.get<{ Querystring: { decided?: string; workspace?: string } }>(
    '/api/v1/approvals',
    {
      schema: {
        querystring: {
          type: 'object',
          properties: {
            decided: { type: 'string', maxLength: 10 },
            workspace: { type: 'string', minLength: 1, maxLength: 100 },
          },
        },
      },
    },
    async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const who = await deciderFor(request);
      if (!who) return reply;
      // AFS-133: `?decided=1`: the newest decided approvals the person may see (50), not those
      // that wait.
      const decided = request.query.decided === '1' || request.query.decided === 'true';
      // AFS-274: across workspaces, as the inbox: a token made for one workspace sees that one
      // only; `?workspace=` narrows to one the person may see.
      const scoped = me.token?.workspace;
      let only = scoped;
      const asked = request.query.workspace;
      if (asked) {
        const workspace = await getWorkspace(db, asked);
        if (!workspace || !who.access.sees(workspace.id))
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
      return approvalsFor(who, decided, only);
    },
  );

  // AFS-212: the inbox lists the same approvals as this page, with the same rule for each.
  return {
    waiting: async (request) => {
      const who = await deciderFor(request);
      return who ? approvalsFor(who, false) : [];
    },
  };
}
