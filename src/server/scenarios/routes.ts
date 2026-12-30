// AFS-45 (ADR-0041 §5): scenario checks over the API. Reading a flow's check needs ro on the
// flow (api/catalog.ts checks it, the flow in ?path=); checking now needs operator on the flow,
// which the handler checks (the flow is in the body).
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import { accessOf, atLeast } from '../access/grants';
import { signedIn } from '../auth/guards';
import type { Schema } from '../db/schema';
import { fullCommit } from '../launch/configs';
import { FLOW_FILE } from '../projects/flows';
import { type Git, GitError, unlessClosed } from '../projects/git';
import { scenariosOf } from '../projects/historyRoutes';
import { getProject, type Project } from '../projects/store';
import { CHECKED_BEFORE, type ScenarioChecks, ScenarioError, verdictWords } from './checks';

export interface ScenarioRouteDeps {
  db: Kysely<Schema>;
  git: Git;
  scenarios: ScenarioChecks;
}

const text = (max: number, min = 0) => ({ type: 'string', minLength: min, maxLength: max });
const ID = { type: 'object', properties: { id: text(64, 1) }, required: ['id'] };
const NO_PROJECT = { error: 'not_found', message: 'No such project' };

const ERRORS = {
  404: 'not_found',
  409: 'conflict',
  422: 'invalid',
  503: 'unavailable',
} as const;

export function registerScenarios(app: FastifyInstance, deps: ScenarioRouteDeps): void {
  const { db, git, scenarios } = deps;
  type WithId = { Params: { id: string } };

  /** The commit asked for (full or its start), else the branch's newest; or why not. */
  const commitOf = async (
    project: Project,
    commit?: string,
    branch?: string,
  ): Promise<{ commit: string; ref?: string } | { status: 404 | 422; message: string }> => {
    if (commit) {
      const found = await fullCommit(git, project.id, commit);
      return 'problem' in found ? { status: 404, message: found.problem } : found;
    }
    const ref = branch ?? project.gitRef;
    if (!branch && project.commit) return { commit: project.commit, ref };
    const tip = await git.resolve(project.id, ref).catch(unlessClosed(undefined));
    return tip
      ? { commit: tip, ref }
      : { status: 404, message: `The project has no branch ${ref}` };
  };

  /** One flow's check at a commit: per scenario its verdict, engine and hosts. */
  app.get<
    WithId & { Querystring: { path: string; commit?: string; branch?: string; text?: boolean } }
  >(
    '/api/v1/projects/:id/scenarios',
    {
      schema: {
        params: ID,
        querystring: {
          type: 'object',
          additionalProperties: false,
          required: ['path'],
          properties: {
            path: text(1000, 1),
            commit: text(40, 7),
            branch: text(200, 1),
            // AFS-45: with the scenarios file as written (the canvas's Scenarios panel).
            text: { type: 'boolean' },
          },
        },
      },
    },
    async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      const project = await getProject(db, request.params.id);
      if (!project) return reply.code(404).send(NO_PROJECT);
      const { path } = request.query;
      if (!FLOW_FILE.test(path))
        return reply.code(404).send({ error: 'not_found', message: 'Not a flow file' });
      const at = await commitOf(project, request.query.commit, request.query.branch);
      if ('status' in at)
        return reply.code(at.status).send({ error: 'not_found', message: at.message });
      const check = await scenarios.at(project.id, path, at.commit);
      const names = check ? undefined : await scenarios.names(project.id, path, at.commit);
      const written = request.query.text
        ? await scenarios.text(project.id, path, at.commit)
        : undefined;
      // AFD-504: the page says what a launch would: an ended check that does not count any more is
      // no verdict.
      const before =
        !!check &&
        check.state !== 'queued' &&
        check.state !== 'running' &&
        !(await scenarios.counts(project.id, path, at.commit, check.key));
      return {
        flow: path,
        commit: at.commit,
        ...(at.ref ? { branch: at.ref } : {}),
        hasScenarios: !!check || !!names,
        verdict: before ? 'not-checked' : (check?.verdict ?? 'not-checked'),
        words: before ? CHECKED_BEFORE : check ? verdictWords(check) : 'not checked yet',
        ...(check ? { check } : {}),
        ...(names ? { names } : {}),
        ...(written !== undefined ? { text: written } : {}),
      };
    },
  );

  /** The commits that changed the flow or its scenarios, newest first, with each verdict. */
  app.get<WithId & { Querystring: { path: string; branch?: string; skip?: number } }>(
    '/api/v1/projects/:id/scenarios/history',
    {
      schema: {
        params: ID,
        querystring: {
          type: 'object',
          additionalProperties: false,
          required: ['path'],
          properties: {
            path: text(1000, 1),
            branch: text(200, 1),
            skip: { type: 'integer', minimum: 0, maximum: 10_000_000 },
          },
        },
      },
    },
    async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      const project = await getProject(db, request.params.id);
      if (!project) return reply.code(404).send(NO_PROJECT);
      const { path } = request.query;
      if (!FLOW_FILE.test(path))
        return reply.code(404).send({ error: 'not_found', message: 'Not a flow file' });
      const at = await commitOf(project, undefined, request.query.branch);
      if ('status' in at) return { branch: request.query.branch ?? project.gitRef, commits: [] };
      try {
        const page = await git.log(project.id, at.commit, {
          skip: request.query.skip ?? 0,
          limit: 30,
          paths: [path, scenariosOf(path)],
        });
        // The branch's newest commit leads, when a check was made there and it changed neither
        // file (a push of other files is checked at its newest commit).
        const head = page.commits.some((c) => c.hash === at.commit) ? [] : [at.commit];
        const hashes = [
          ...((request.query.skip ?? 0) === 0 ? head : []),
          ...page.commits.map((c) => c.hash),
        ];
        const checks = await scenarios.atCommits(project.id, path, hashes);
        const commits = [
          ...(head.length && (request.query.skip ?? 0) === 0 && checks.has(at.commit)
            ? [{ commit: at.commit, head: true as const }]
            : []),
          ...page.commits.map((c) => ({
            commit: c.hash,
            author: c.author,
            at: c.date,
            subject: c.subject,
            files: c.files
              .filter((f) => f.path === path || f.path === scenariosOf(path))
              .map((f) => f.path),
          })),
        ].map((c) => {
          const check = checks.get(c.commit);
          return {
            ...c,
            verdict: check?.verdict ?? 'not-checked',
            ...(check
              ? {
                  state: check.state,
                  passed: check.passed,
                  total: check.total,
                  ...(check.sameAs ? { sameAs: check.sameAs } : {}),
                  ...(check.failed ? { failed: check.failed } : {}),
                }
              : {}),
          };
        });
        return {
          branch: at.ref ?? project.gitRef,
          commits,
          ...(page.next !== undefined ? { next: page.next } : {}),
        };
      } catch (e) {
        if (e instanceof GitError)
          return reply
            .code(404)
            .send({ error: 'not_found', message: 'The history cannot be read now' });
        throw e;
      }
    },
  );

  /**
   * The verdicts of the flows with scenarios at these commits (the History page's marks): the
   * flows the person may see only.
   */
  app.get<WithId & { Querystring: { commits: string } }>(
    '/api/v1/projects/:id/scenarios/verdicts',
    {
      schema: {
        params: ID,
        querystring: {
          type: 'object',
          additionalProperties: false,
          required: ['commits'],
          properties: { commits: text(41 * 100, 40) },
        },
      },
    },
    async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      const project = await getProject(db, request.params.id);
      if (!project) return reply.code(404).send(NO_PROJECT);
      const commits = [...new Set(request.query.commits.split(','))].filter((c) =>
        /^[0-9a-f]{40}$/.test(c),
      );
      const access = await accessOf(db, request);
      const rows = commits.length
        ? await db
            .selectFrom('scenario_check')
            .select(['commit_id', 'flow_file', 'state', 'created_at', 'id'])
            .where('project_id', '=', project.id)
            .where('commit_id', 'in', commits)
            .orderBy('created_at', 'desc')
            .orderBy('id', 'desc')
            .execute()
        : [];
      const seen = new Set<string>();
      const flows: { commit: string; flow: string }[] = [];
      for (const r of rows) {
        const k = `${r.commit_id} ${r.flow_file}`;
        if (seen.has(k) || !access?.onFlow(project.workspace, project.id, r.flow_file)) continue;
        seen.add(k);
        flows.push({ commit: r.commit_id, flow: r.flow_file });
      }
      const out: Record<string, unknown[]> = {};
      for (const f of flows) {
        const check = (await scenarios.atCommits(project.id, f.flow, [f.commit])).get(f.commit);
        if (!check) continue;
        const list = out[f.commit] ?? [];
        list.push({
          flow: f.flow,
          verdict: check.verdict,
          state: check.state,
          passed: check.passed,
          total: check.total,
          ...(check.sameAs ? { sameAs: check.sameAs } : {}),
        });
        out[f.commit] = list;
      }
      return { commits: out };
    },
  );

  /** Checks a flow's scenarios now: the simulation in the answer, the Ansible job queued. */
  app.post<WithId & { Body: { path: string; commit?: string; branch?: string } }>(
    '/api/v1/projects/:id/scenarios/checks',
    {
      schema: {
        params: ID,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['path'],
          properties: { path: text(1000, 1), commit: text(40, 7), branch: text(200, 1) },
        },
      },
    },
    async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const project = await getProject(db, request.params.id);
      if (!project) return reply.code(404).send(NO_PROJECT);
      const { path } = request.body;
      // ADR-0041 §5: operator on the flow (or rw): who may launch it may check it.
      const access = await accessOf(db, request);
      if (!atLeast(access?.onFlow(project.workspace, project.id, path), 'operator'))
        return reply.code(403).send({
          error: 'forbidden',
          message: 'Checking scenarios needs operator on the flow',
        });
      if (!FLOW_FILE.test(path))
        return reply.code(404).send({ error: 'not_found', message: 'Not a flow file' });
      const at = await commitOf(project, request.body.commit, request.body.branch);
      if ('status' in at)
        return reply
          .code(at.status)
          .send({ error: 'not_found', message: at.message, field: 'commit' });
      request.auditName = path;
      request.auditDetail = { flow: path, commit: at.commit };
      try {
        const done = await scenarios.check({
          project: project.id,
          flow: path,
          commit: at.commit,
          ...(request.body.commit ? {} : at.ref ? { ref: at.ref } : {}),
          reason: 'demand',
          by: { id: me.id, login: me.login },
        });
        if (done.reused) request.auditDetail = { ...request.auditDetail, reused: true };
        return reply.code(201).send({
          check: done.check,
          simulated: done.check.scenarios.map((s) => ({
            name: s.name,
            passed: s.simulated,
            ...(s.needsAnsible ? { needsAnsible: s.needsAnsible } : {}),
          })),
          ...(done.job ? { job: done.job } : {}),
          words: verdictWords(done.check),
        });
      } catch (e) {
        if (e instanceof ScenarioError)
          return reply.code(e.status).send({ error: ERRORS[e.status], message: e.message });
        throw e;
      }
    },
  );
}
