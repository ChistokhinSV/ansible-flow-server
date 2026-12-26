// AFS-45 (ADR-0041 §5): scenario tests on the server. A check of one flow's scenarios at one
// commit is simulated at once, here, in JavaScript (the designer's simulator), and verified in
// Ansible by a job of kind `scenarios` that a worker runs (runs/executor.ts). A check whose
// scenario key (the flow's stub build, the scenarios file and the image) equals an earlier one's
// reuses that verdict: a commit that changed only a README costs nothing.
//
// The verdict of a flow at a commit is Ansible's where it ran, else the simulation's ("simulated
// only"). An operation may refuse real runs unless that verdict is "passed" in Ansible.
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import {
  parseScenarios,
  type ScenarioFile,
  type ScenarioResult,
  scenarioKey,
  scenariosFileName,
} from '@ansible-flow/core/scenario/scenarios';
import { simulateScenario } from '@ansible-flow/core/scenario/simulate';
import type { Kysely, Selectable } from 'kysely';
import type { Schema } from '../db/schema';
import { environmentImage } from '../environments/image';
import { flowAt } from '../launch/configs';
import type { Logger } from '../log';
import type { Git } from '../projects/git';
import { getProject } from '../projects/store';
import type { RunQueue } from '../runs/queue';

type Db = Kysely<Schema>;
type Row = Selectable<Schema['scenario_check']>;

/** Where a check stands: Ansible's verdict, waiting for it, or why it has none. */
export type CheckState = 'queued' | 'running' | 'passed' | 'failed' | 'error' | 'dropped';
/** A flow's verdict at a commit, as the pages say it. */
export type Verdict = 'passed' | 'failed' | 'simulated' | 'not-checked';

/** One scenario of a check, as the pages and the API show it. */
export interface ScenarioRow {
  name: string;
  /** passed, failed, or (no Ansible result yet) queued or running, or not run (error). */
  state: 'passed' | 'failed' | 'queued' | 'running' | 'error';
  /** Where the verdict comes from. */
  engine: 'ansible' | 'simulated';
  /** The simulation's verdict, always there. */
  simulated: boolean;
  /** The simulator cannot judge it alone: only Ansible's verdict counts. */
  needsAnsible?: string[];
  /** Each host: where it had to end and where it ended. */
  hosts: { host: string; expected: string; actual: string }[];
  /** "sw-edge-02: expected Rolled back, ended at Failed (Apply config forced failed)". */
  failedHosts?: string[];
  error?: string;
  /** The result to show on the canvas (Ansible's when it ran, else the simulation's). */
  result: ScenarioResult;
}

export interface ScenarioCheck {
  id: string;
  project: string;
  commit: string;
  ref?: string;
  flow: string;
  key: string;
  state: CheckState;
  verdict: Verdict;
  /** Scenarios that passed, of how many (Ansible's counts, else the simulation's). */
  passed: number;
  total: number;
  /** The verdict is reused from this commit's check (same scenario key). */
  sameAs?: string;
  image?: string;
  reason: 'push' | 'demand';
  by?: string;
  at: string;
  endedAt?: string;
  error?: string;
  /** The job that verifies it in Ansible (a run of kind `scenarios`), while it has one. */
  job?: string;
  scenarios: ScenarioRow[];
}

/** What a refused real launch says, and the check it read. */
export interface ScenariosRefusal {
  message: string;
  verdict: Verdict;
  commit: string;
}

export class ScenarioError extends Error {
  constructor(
    readonly status: 404 | 409 | 422 | 503,
    message: string,
  ) {
    super(message);
  }
}

export interface ScenarioChecksDeps {
  db: Db;
  git: Git;
  queue: Pick<RunQueue, 'enqueueScenarios' | 'dropQueued'>;
  log: Logger;
  /** The server's default image now. */
  defaultImage: () => Promise<string>;
  /** AFS_SCENARIOS_ON_PUSH, read at each push. */
  onPush: () => boolean;
}

/** Where there is no queue (an app built without one): a check is simulated, never verified. */
export const NO_QUEUE: ScenarioChecksDeps['queue'] = {
  enqueueScenarios: async () => {
    throw new ScenarioError(
      503,
      'This server runs no jobs: scenarios cannot be checked in Ansible',
    );
  },
  dropQueued: async () => false,
};

/** The server itself asks for checks on push. */
const SERVER = { id: 'server', login: 'server' };
/** How many of a flow's newest settled checks are looked at for one to reuse. */
const SETTLED_LOOKED_AT = 50;

/** The scenarios file of a flow: `<key>.scenarios.yaml` beside it. */
export const scenariosPathOf = (flowFile: string, key: string) =>
  posix.join(posix.dirname(flowFile), scenariosFileName(key));

const parse = <T>(text: string | null): T | undefined => {
  if (!text) return undefined;
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
};

/** "sw-edge-02: expected Rolled back, ended at Failed (Apply config forced failed)". */
export function failedHostsOf(r: ScenarioResult): string[] {
  return r.hosts
    .filter((h) => h.expected !== h.actual)
    .map((h) => {
      const forced = r.forced?.find((f) => f.host === h.host);
      return `${h.host}: expected ${h.expected}, ended at ${h.actual}${forced ? ` (${forced.step} forced ${forced.outcome})` : ''}`;
    });
}

/** The scenarios of a check row, merged: Ansible's result where there is one. */
function rowsOf(row: Row, running: boolean): ScenarioRow[] {
  const simulated = parse<ScenarioResult[]>(row.simulated_json) ?? [];
  const ansible = parse<ScenarioResult[]>(row.results_json) ?? [];
  const byName = new Map(ansible.map((r) => [r.name, r]));
  const waiting: ScenarioRow['state'] =
    row.state === 'queued' ? (running ? 'running' : 'queued') : 'error';
  const names = [...simulated.map((s) => s.name)];
  for (const r of ansible) if (!names.includes(r.name)) names.push(r.name);
  return names.map((name) => {
    const sim = simulated.find((s) => s.name === name);
    const real = byName.get(name);
    const shown = (real ?? sim) as ScenarioResult;
    const failed = shown ? failedHostsOf(shown) : [];
    return {
      name,
      state: real ? (real.passed ? 'passed' : 'failed') : waiting,
      engine: real ? 'ansible' : 'simulated',
      simulated: !!sim?.passed,
      ...(sim?.needsAnsible?.length
        ? { needsAnsible: sim.needsAnsible.map((n) => n.message) }
        : {}),
      hosts: shown?.hosts ?? [],
      ...(failed.length ? { failedHosts: failed } : {}),
      ...((real ?? sim)?.error ? { error: (real ?? sim)?.error } : {}),
      result: shown,
    };
  });
}

function checkOf(row: Row, running = false): ScenarioCheck {
  const scenarios = rowsOf(row, running);
  const settled = row.state === 'passed' || row.state === 'failed';
  const verdict: Verdict = settled ? (row.state as 'passed' | 'failed') : 'simulated';
  const passed = settled
    ? scenarios.filter((s) => s.state === 'passed').length
    : scenarios.filter((s) => s.simulated).length;
  const state: CheckState =
    row.state === 'queued' && running ? 'running' : (row.state as CheckState);
  return {
    id: row.id,
    project: row.project_id,
    commit: row.commit_id,
    ...(row.git_ref ? { ref: row.git_ref } : {}),
    flow: row.flow_file,
    key: row.scenario_key,
    state,
    verdict,
    passed,
    total: row.total,
    ...(row.same_as ? { sameAs: row.same_as } : {}),
    ...(row.image ? { image: row.image } : {}),
    reason: row.reason as 'push' | 'demand',
    ...(row.requested_login ? { by: row.requested_login } : {}),
    at: row.created_at,
    ...(row.ended_at ? { endedAt: row.ended_at } : {}),
    ...(row.error ? { error: row.error } : {}),
    ...(row.job_id && (row.state === 'queued' || row.state === 'running')
      ? { job: row.job_id }
      : {}),
    scenarios,
  };
}

/** "passed 5 of 5", "1 of 5 failed (Rollback on sw-edge-02)", "simulated only: 4 of 5". */
export function verdictWords(c: Pick<ScenarioCheck, 'verdict' | 'passed' | 'total' | 'scenarios'>) {
  if (c.verdict === 'passed') return `passed ${c.passed} of ${c.total}`;
  if (c.verdict === 'failed') {
    const first = c.scenarios.find((s) => s.state === 'failed');
    const host = first?.failedHosts?.[0]?.split(':')[0];
    return `${c.total - c.passed} of ${c.total} failed${first ? ` (${first.name}${host ? ` on ${host}` : ''})` : ''}`;
  }
  if (c.verdict === 'simulated') return `simulated only: ${c.passed} of ${c.total} passed`;
  return 'not checked yet';
}

export class ScenarioChecks {
  /**
   * Results being written, per job. Each result rewrites the check's results list, so two at
   * once would lose one (PostgreSQL reads both before either writes); they are written in turn.
   */
  private readonly writing = new Map<string, Promise<void>>();

  constructor(private readonly deps: ScenarioChecksDeps) {}

  /** The job's run state, for a check whose job a worker took. */
  private async running(row: Row): Promise<boolean> {
    if (row.state !== 'queued' || !row.job_id) return false;
    const job = await this.deps.db
      .selectFrom('run')
      .select('state')
      .where('id', '=', row.job_id)
      .executeTakeFirst();
    return job?.state === 'running';
  }

  async get(id: string): Promise<ScenarioCheck | undefined> {
    const row = await this.deps.db
      .selectFrom('scenario_check')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    return row ? checkOf(row, await this.running(row)) : undefined;
  }

  /** The newest check of a flow at a commit; undefined: not checked. */
  async at(project: string, flow: string, commit: string): Promise<ScenarioCheck | undefined> {
    const row = await this.deps.db
      .selectFrom('scenario_check')
      .selectAll()
      .where('project_id', '=', project)
      .where('flow_file', '=', flow)
      .where('commit_id', '=', commit)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .executeTakeFirst();
    return row ? checkOf(row, await this.running(row)) : undefined;
  }

  /** The newest check of a flow at each of these commits (no scenarios, a light list). */
  async atCommits(
    project: string,
    flow: string,
    commits: string[],
  ): Promise<Map<string, Omit<ScenarioCheck, 'scenarios'> & { failed?: string }>> {
    const out = new Map<string, Omit<ScenarioCheck, 'scenarios'> & { failed?: string }>();
    if (!commits.length) return out;
    const rows = await this.deps.db
      .selectFrom('scenario_check')
      .selectAll()
      .where('project_id', '=', project)
      .where('flow_file', '=', flow)
      .where('commit_id', 'in', commits)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .execute();
    for (const row of rows) {
      if (out.has(row.commit_id)) continue;
      const { scenarios, ...rest } = checkOf(row, await this.running(row));
      const first = scenarios.find((s) => s.state === 'failed');
      out.set(row.commit_id, {
        ...rest,
        ...(rest.verdict === 'failed' && first ? { failed: first.name } : {}),
      });
    }
    return out;
  }

  /**
   * The image a flow's scenarios run in (ADR-0041 open question 17): the one the flow's newest
   * operation uses, else the workspace's only environment, else the server's default.
   */
  async imageFor(project: string, flow: string): Promise<string> {
    const { db } = this.deps;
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
    if (config?.ee_image) return config.ee_image;
    // AFS-357 (R1E2-3): a configuration that names no image falls through as having none does,
    // so the first check (before any configuration) and later ones run in the same image.
    const space = await db
      .selectFrom('project')
      .select('workspace_id')
      .where('id', '=', project)
      .executeTakeFirst();
    const envs = space
      ? await db
          .selectFrom('environment')
          .select('id')
          .where('workspace_id', '=', space.workspace_id)
          .limit(2)
          .execute()
      : [];
    if (envs.length === 1 && envs[0]) {
      const env = await environmentImage(db, envs[0].id);
      if (env.image) return env.image;
    }
    return this.deps.defaultImage();
  }

  /**
   * AFS-357 (R1E2-2): the verdict a check at `commit` may reuse: the newest settled check of the
   * flow in the commit's own history (not another branch's commit), and only when its key is the
   * same. A newer check there with another key (the file changed, then was put back) means the
   * scenarios changed since: no reuse.
   */
  private async settledBefore(
    project: string,
    flow: string,
    commit: string,
    key: string,
  ): Promise<Row | undefined> {
    const rows = await this.deps.db
      .selectFrom('scenario_check')
      .selectAll()
      // A project's own checks only: another workspace's verdict is not this one's to show.
      .where('project_id', '=', project)
      .where('flow_file', '=', flow)
      .where('state', 'in', ['passed', 'failed'])
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(SETTLED_LOOKED_AT)
      .execute();
    const known = new Map<string, boolean>();
    for (const row of rows) {
      let mine = known.get(row.commit_id);
      if (mine === undefined) {
        mine = await this.deps.git.isAncestor(project, row.commit_id, commit);
        known.set(row.commit_id, mine);
      }
      if (mine) return row.scenario_key === key ? row : undefined;
    }
    return undefined;
  }

  /** The flow and its scenarios file at a commit; undefined file: it has none. */
  private async read(
    project: string,
    commit: string,
    flow: string,
  ): Promise<{ doc: FlowDocument; file?: ScenarioFile; path: string }> {
    const found = await flowAt(this.deps.git, project, commit, flow);
    if (!found.doc) throw new ScenarioError(404, 'problem' in found ? found.problem : 'No flow');
    const path = scenariosPathOf(flow, found.doc.flow.key);
    const bytes = await this.deps.git.read(project, commit, path).catch(() => undefined);
    if (!bytes) return { doc: found.doc, path };
    const parsed = parseScenarios(bytes.toString('utf8'));
    if (!parsed.file)
      throw new ScenarioError(
        422,
        `${path} cannot be read: ${parsed.error ?? 'not a scenarios file'}`,
      );
    return { doc: found.doc, file: parsed.file, path };
  }

  /**
   * AFS-45: the flow's scenarios file as written at a commit, for the canvas's read-only
   * Scenarios panel (it builds its own simulation from it); undefined: there is none.
   */
  async text(project: string, flow: string, commit: string): Promise<string | undefined> {
    const found = await flowAt(this.deps.git, project, commit, flow).catch(() => undefined);
    if (!found?.doc) return undefined;
    const bytes = await this.deps.git
      .read(project, commit, scenariosPathOf(flow, found.doc.flow.key))
      .catch(() => undefined);
    return bytes?.toString('utf8');
  }

  /** The names of a flow's scenarios at a commit; undefined: it has no scenarios file. */
  async names(project: string, flow: string, commit: string): Promise<string[] | undefined> {
    try {
      const { file } = await this.read(project, commit, flow);
      return file?.scenarios.map((s) => s.name);
    } catch {
      return undefined;
    }
  }

  /**
   * Checks a flow's scenarios at a commit now: simulated at once, and verified in Ansible by a
   * job in the queue unless an earlier check with the same key settled it, or this commit's check
   * already waits. An older waiting check of the same flow and branch is dropped: its verdict
   * would be stale at once.
   */
  async check(ask: {
    project: string;
    flow: string;
    commit: string;
    ref?: string;
    reason: 'push' | 'demand';
    by?: { id: string; login: string };
  }): Promise<{ check: ScenarioCheck; job?: string; reused: boolean }> {
    const { db, queue } = this.deps;
    const { doc, file, path } = await this.read(ask.project, ask.commit, ask.flow);
    if (!file?.scenarios.length)
      throw new ScenarioError(
        404,
        `${ask.flow} has no scenarios at ${ask.commit.slice(0, 7)} (${path}): add them in VS Code or ask an agent with flow_scenarios`,
      );
    const image = await this.imageFor(ask.project, ask.flow);
    const key = scenarioKey(doc, file, image, posix.basename(ask.flow));
    const simulated = file.scenarios.map((s) => {
      try {
        return { ...simulateScenario(doc, s), engine: 'simulated' as const };
      } catch (e) {
        return {
          name: s.name,
          passed: false,
          hosts: [],
          engine: 'simulated' as const,
          error: (e as Error).message,
        } satisfies ScenarioResult;
      }
    });
    const at = new Date().toISOString();
    const base = {
      project_id: ask.project,
      commit_id: ask.commit,
      git_ref: ask.ref ?? null,
      flow_file: ask.flow,
      scenario_key: key,
      total: file.scenarios.length,
      simulated_json: JSON.stringify(simulated),
      image,
      reason: ask.reason,
      requested_by: ask.by?.id ?? null,
      requested_login: ask.by?.login ?? null,
      error: null,
      created_at: at,
      updated_at: at,
    };
    // This commit's check waits already, with the same key: that one answers.
    const waiting = await db
      .selectFrom('scenario_check')
      .selectAll()
      .where('project_id', '=', ask.project)
      .where('flow_file', '=', ask.flow)
      .where('commit_id', '=', ask.commit)
      .where('scenario_key', '=', key)
      .where('state', '=', 'queued')
      .executeTakeFirst();
    if (waiting)
      return {
        check: checkOf(waiting, await this.running(waiting)),
        ...(waiting.job_id ? { job: waiting.job_id } : {}),
        reused: false,
      };
    // Nothing the scenarios depend on changed since a settled check: its verdict holds.
    const settled = await this.settledBefore(ask.project, ask.flow, ask.commit, key);
    if (settled) {
      const row: Row = {
        ...base,
        id: randomUUID(),
        state: settled.state,
        results_json: settled.results_json,
        job_id: null,
        // A check reused at its own commit names no other commit: "same as" itself says nothing.
        same_as: sameAsOf(settled, ask.commit),
        ended_at: at,
      };
      await db.insertInto('scenario_check').values(row).execute();
      return { check: checkOf(row), reused: true };
    }
    await this.dropOlder(ask.project, ask.flow, ask.commit, ask.ref);
    const project = await getProject(db, ask.project);
    if (!project) throw new ScenarioError(404, 'No such project');
    const job = await queue.enqueueScenarios({
      project: ask.project,
      commit: ask.commit,
      ...(ask.ref ? { ref: ask.ref } : {}),
      flow: { file: ask.flow, key: doc.flow.key, name: doc.flow.name, version: doc.flow.version },
      image,
      by: ask.by ?? SERVER,
    });
    const row: Row = {
      ...base,
      id: randomUUID(),
      state: 'queued',
      results_json: null,
      job_id: job.id,
      same_as: null,
      ended_at: null,
    };
    await db.insertInto('scenario_check').values(row).execute();
    this.deps.log.info(
      { project: project.key, flow: ask.flow, commit: ask.commit.slice(0, 12), reason: ask.reason },
      'Scenario check queued',
    );
    return { check: checkOf(row), job: job.id, reused: false };
  }

  /** Waiting checks of the flow on the branch at other commits leave the queue. */
  private async dropOlder(project: string, flow: string, commit: string, ref?: string) {
    const { db, queue } = this.deps;
    let older = db
      .selectFrom('scenario_check')
      .select(['id', 'job_id'])
      .where('project_id', '=', project)
      .where('flow_file', '=', flow)
      .where('commit_id', '!=', commit)
      .where('state', '=', 'queued');
    older = ref ? older.where('git_ref', '=', ref) : older.where('git_ref', 'is', null);
    for (const c of await older.execute()) {
      // A job a worker took already finishes: its verdict is still that commit's.
      if (c.job_id && !(await queue.dropQueued(c.job_id))) continue;
      await db
        .updateTable('scenario_check')
        .set({ state: 'dropped', job_id: null, updated_at: new Date().toISOString() })
        .where('id', '=', c.id)
        .where('state', '=', 'queued')
        .execute();
    }
  }

  /** A scenario's result from the job verifying a check, as the scenario ended. */
  result(job: string, result: ScenarioResult): Promise<void> {
    const turn = (this.writing.get(job) ?? Promise.resolve()).then(() => this.write(job, result));
    const kept = turn.catch(() => undefined);
    this.writing.set(job, kept);
    void kept.then(() => {
      if (this.writing.get(job) === kept) this.writing.delete(job);
    });
    return turn;
  }

  private async write(job: string, result: ScenarioResult): Promise<void> {
    const { db } = this.deps;
    await db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom('scenario_check')
        .select(['id', 'results_json'])
        .where('job_id', '=', job)
        .where('state', '=', 'queued')
        .executeTakeFirst();
      if (!row) return;
      const kept = (parse<ScenarioResult[]>(row.results_json) ?? []).filter(
        (r) => r.name !== result.name,
      );
      kept.push({ ...result, engine: 'ansible' });
      await trx
        .updateTable('scenario_check')
        .set({ results_json: JSON.stringify(kept), updated_at: new Date().toISOString() })
        .where('id', '=', row.id)
        .execute();
    });
  }

  /**
   * The job of a check ended: the check's verdict is Ansible's when every scenario has a result,
   * else it ended in error (the simulation's verdict stands, "simulated only"). True when the run
   * was a scenario check's job.
   */
  async jobEnded(job: string): Promise<boolean> {
    const { db } = this.deps;
    await this.writing.get(job);
    const run = await db
      .selectFrom('run')
      .select(['state', 'error', 'kind'])
      .where('id', '=', job)
      .executeTakeFirst();
    if (run?.kind !== 'scenarios') return false;
    const row = await db
      .selectFrom('scenario_check')
      .selectAll()
      .where('job_id', '=', job)
      .executeTakeFirst();
    if (row?.state !== 'queued') return true;
    const results = parse<ScenarioResult[]>(row.results_json) ?? [];
    const whole = results.length >= row.total;
    const state: CheckState =
      run.state === 'cancelled' && !whole
        ? 'dropped'
        : whole && (run.state === 'succeeded' || run.state === 'failed')
          ? results.every((r) => r.passed)
            ? 'passed'
            : 'failed'
          : 'error';
    const at = new Date().toISOString();
    await db
      .updateTable('scenario_check')
      .set({
        state,
        ...(state === 'error'
          ? { error: run.error ?? 'The check ended before every scenario ran' }
          : {}),
        ended_at: at,
        updated_at: at,
      })
      .where('id', '=', row.id)
      .execute();
    this.deps.log.info(
      { flow: row.flow_file, commit: row.commit_id.slice(0, 12), state },
      'Scenario check ended',
    );
    return true;
  }

  /**
   * ADR-0041 §5, on push: a new commit of a project's branch checks every flow that has a
   * scenarios file (a flow's own `<key>.scenarios.yaml` beside it).
   */
  async onNewCommit(projectId: string, commit: string): Promise<number> {
    if (!this.deps.onPush()) return 0;
    const project = await getProject(this.deps.db, projectId);
    if (!project) return 0;
    const files = await this.deps.git.files(project.id, commit).catch(() => [] as string[]);
    const have = new Set(files);
    const flows = files.filter((f) => /\.flow\.ya?ml$/i.test(f));
    let checked = 0;
    for (const flow of flows) {
      // Cheap first: a flow whose folder has no scenarios file at all is not read.
      const dir = posix.dirname(flow);
      if (!files.some((f) => posix.dirname(f) === dir && f.endsWith('.scenarios.yaml'))) continue;
      try {
        const doc = (await flowAt(this.deps.git, project.id, commit, flow)).doc;
        if (!doc || !have.has(scenariosPathOf(flow, doc.flow.key))) continue;
        await this.check({
          project: project.id,
          flow,
          commit,
          ref: project.gitRef,
          reason: 'push',
        });
        checked++;
      } catch (e) {
        this.deps.log.warn(
          { project: project.key, flow, why: (e as Error).message },
          'A scenario check on push could not be made',
        );
      }
    }
    return checked;
  }

  /**
   * AFD-504: whether an ended check still counts: it looked at what one would look at now (the flow,
   * its scenarios, the image, and this version's way to check). An earlier version let scenarios
   * pass that proved nothing.
   */
  async counts(project: string, flow: string, commit: string, key: string): Promise<boolean> {
    try {
      const { doc, file } = await this.read(project, commit, flow);
      if (!file) return false;
      const image = await this.imageFor(project, flow);
      return key === scenarioKey(doc, file, image, posix.basename(flow));
    } catch {
      return false;
    }
  }

  /**
   * ADR-0041 §5, "Real runs need passing scenarios": undefined when the commit's scenarios of
   * the flow passed in Ansible; else what is missing. A flow with no scenarios file does not pass.
   */
  async refusal(
    project: string,
    flow: { file: string; name: string },
    commit: string,
  ): Promise<ScenariosRefusal | undefined> {
    const c = await this.at(project, flow.file, commit);
    const short = commit.slice(0, 7);
    const counts = !!c && (await this.counts(project, flow.file, commit, c.key));
    if (c?.verdict === 'passed' && counts) return undefined;
    if (c && !counts && !waiting(c.state))
      return {
        verdict: 'not-checked',
        commit,
        message: `Scenarios of ${flow.name} at ${short}: ${CHECKED_BEFORE}. Run scenarios again: real runs of this operation need passing scenarios.`,
      };
    if (!c) {
      const doc = (await flowAt(this.deps.git, project, commit, flow.file)).doc;
      const has =
        !!doc &&
        !!(await this.deps.git
          .read(project, commit, scenariosPathOf(flow.file, doc.flow.key))
          .catch(() => undefined));
      return {
        verdict: 'not-checked',
        commit,
        message: has
          ? `Scenarios of ${flow.name} at ${short}: not checked yet. Run scenarios first: real runs of this operation need passing scenarios.`
          : `${flow.name} has no scenarios at ${short}: real runs of this operation need passing scenarios.`,
      };
    }
    const words =
      c.state === 'queued' || c.state === 'running'
        ? 'being checked'
        : c.verdict === 'simulated'
          ? `${verdictWords(c)}, not passed in Ansible`
          : verdictWords(c);
    return {
      verdict: c.verdict,
      commit,
      message: `Scenarios of ${flow.name} at ${short}: ${words}. Real runs of this operation need passing scenarios.`,
    };
  }
}

const waiting = (state: string) => state === 'queued' || state === 'running';

/** What a verdict that does not count any more is said as. */
export const CHECKED_BEFORE =
  'not checked by this version of the server with the image the flow runs in now';

/** The commit a reused verdict came from, never the commit it is reused at. */
export function sameAsOf(
  settled: { commit_id: string; same_as: string | null },
  commit: string,
): string | null {
  const from = settled.same_as ?? settled.commit_id;
  return from === commit ? null : from;
}
