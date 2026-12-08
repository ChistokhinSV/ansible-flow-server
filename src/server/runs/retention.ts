// How long ended runs are kept: a run older than `days`, or beyond the newest `perFlow` ended
// runs of its flow in its project, goes, with its output and the designer's run folder. Runs
// that are going are never removed.
import { rm } from 'node:fs/promises';
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';
import { ACTIVE } from './queue';

export interface Retention {
  /** Ended runs older than this many days go. */
  days: number;
  /** Of one flow in one project, at most this many ended runs stay. */
  perFlow: number;
}

/**
 * Removes the runs past their keeping. `outputFile` says where a run's output is. Resolves with
 * how many runs went.
 */
export async function pruneRuns(
  db: Kysely<Schema>,
  keep: Retention,
  outputFile: (runId: string) => string,
  now = new Date(),
): Promise<number> {
  const cutoff = new Date(now.getTime() - keep.days * 24 * 60 * 60 * 1000).toISOString();
  const ended = await db
    .selectFrom('run')
    .select(['id', 'project_id', 'flow_file', 'created_at', 'run_dir', 'segments_json', 'kind'])
    .where('state', 'not in', [...ACTIVE])
    .orderBy('created_at', 'desc')
    .execute();
  const seen = new Map<string, number>();
  const gone: { id: string; run_dir: string | null; segments_json: string | null }[] = [];
  for (const run of ended) {
    // AFS-45: a scenario check's job is not one of the flow's runs: it goes by age only.
    if (run.kind === 'scenarios') {
      if (run.created_at < cutoff) gone.push(run);
      continue;
    }
    const flow = `${run.project_id}\u0000${run.flow_file}`;
    const rank = (seen.get(flow) ?? 0) + 1;
    seen.set(flow, rank);
    if (run.created_at < cutoff || rank > keep.perFlow) gone.push(run);
  }
  for (const run of gone) {
    await db.deleteFrom('run').where('id', '=', run.id).execute();
    await rm(outputFile(run.id), { force: true }).catch(() => undefined);
    // A run of a flow with approvals has a folder per segment, and its gates (AFS-28).
    const dirs = new Set([
      ...(run.run_dir ? [run.run_dir] : []),
      ...((run.segments_json ? JSON.parse(run.segments_json) : []) as { dir: string }[]).map(
        (s) => s.dir,
      ),
    ]);
    for (const dir of dirs) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    await db.deleteFrom('run_gate').where('run_id', '=', run.id).execute();
    await db.deleteFrom('action_reply').where('run_id', '=', run.id).execute();
    // AFS-179: what a debug run's pauses showed (ADR-0038 §1: deleted with the run).
    await db.deleteFrom('run_debug').where('run_id', '=', run.id).execute();
  }
  await pruneScenarioChecks(db, cutoff);
  return gone.length;
}

/**
 * AFS-45 (ADR-0041 §5): scenario checks are kept as long as runs are, except the newest of each
 * flow and branch, which stays: it is the verdict a launch reads.
 */
async function pruneScenarioChecks(db: Kysely<Schema>, cutoff: string): Promise<void> {
  const old = await db
    .selectFrom('scenario_check')
    .select(['id', 'project_id', 'flow_file', 'git_ref'])
    .where('created_at', '<', cutoff)
    .execute();
  if (!old.length) return;
  const newest = await db
    .selectFrom('scenario_check')
    .select(['project_id', 'flow_file', 'git_ref', (eb) => eb.fn.max('created_at').as('at')])
    .groupBy(['project_id', 'flow_file', 'git_ref'])
    .execute();
  const kept = new Set<string>();
  for (const n of newest) {
    const row = await db
      .selectFrom('scenario_check')
      .select('id')
      .where('project_id', '=', n.project_id)
      .where('flow_file', '=', n.flow_file)
      .where('created_at', '=', String(n.at))
      .executeTakeFirst();
    if (row) kept.add(row.id);
  }
  const gone = old.filter((c) => !kept.has(c.id)).map((c) => c.id);
  for (let i = 0; i < gone.length; i += 500)
    await db
      .deleteFrom('scenario_check')
      .where('id', 'in', gone.slice(i, i + 500))
      .execute();
}
