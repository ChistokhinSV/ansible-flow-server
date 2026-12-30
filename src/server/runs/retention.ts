// How long ended runs are kept: a run that ended more than `days` ago, or beyond the `perFlow`
// runs of its flow in its project that ended last, goes, with its output and the designer's run
// folder. Counted from its end, not its start: a run may wait for an approval for longer than runs
// are kept, and what it then did must stay to be read. Runs that are going are never removed.
import { rm } from 'node:fs/promises';
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';
import { setSetting, topNumberKey } from '../db/settings';
import { besideOutput } from '../workers/batch';
import { ACTIVE } from './queue';

export interface Retention {
  /** Runs that ended more than this many days ago go. */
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
  // AFS-567: only what decides is read of every run. The kind is asked for, not read: in SQLite it
  // stands behind the run's view, which may be of megabytes.
  const endedOf = (kind: 'flow' | 'scenarios') =>
    db
      .selectFrom('run')
      .select((eb) => [
        'id',
        'project_id',
        'flow_file',
        eb.fn.coalesce('ended_at', 'created_at').as('ended'),
      ])
      .where('kind', '=', kind)
      .where('state', 'not in', [...ACTIVE])
      .orderBy('ended', 'desc')
      .orderBy('created_at', 'desc')
      .execute();
  const seen = new Map<string, number>();
  // AFS-45: a scenario check's job is not one of the flow's runs: it goes by age only.
  const gone = (await endedOf('scenarios')).filter((run) => run.ended < cutoff).map((r) => r.id);
  for (const run of await endedOf('flow')) {
    const flow = `${run.project_id}\u0000${run.flow_file}`;
    const rank = (seen.get(flow) ?? 0) + 1;
    seen.set(flow, rank);
    if (run.ended < cutoff || rank > keep.perFlow) gone.push(run.id);
  }
  // AFS-571: a run's number is never given again, also when no run is left to count from.
  if (gone.length)
    for (const top of await db
      .selectFrom('run')
      .select(['project_id', (eb) => eb.fn.max('number').as('number')])
      .where('number', '>', 0)
      .groupBy('project_id')
      .execute())
      await setSetting(db, topNumberKey(top.project_id), String(top.number));
  for (const id of gone) {
    const run = await db
      .selectFrom('run')
      .select(['id', 'run_dir', 'segments_json'])
      .where('id', '=', id)
      .executeTakeFirst();
    if (!run) continue;
    await db.deleteFrom('run').where('id', '=', run.id).execute();
    for (const file of [outputFile(run.id), ...besideOutput(outputFile(run.id))])
      await rm(file, { force: true }).catch(() => undefined);
    // A run of a flow with approvals has a folder per segment, and its gates (AFS-28).
    const dirs = new Set([
      ...(run.run_dir ? [run.run_dir] : []),
      ...((run.segments_json ? JSON.parse(run.segments_json) : []) as { dir: string }[]).map(
        (s) => s.dir,
      ),
    ]);
    for (const dir of dirs) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    await db.deleteFrom('run_gate').where('run_id', '=', run.id).execute();
    await db.deleteFrom('launch_reply').where('run_id', '=', run.id).execute();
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
