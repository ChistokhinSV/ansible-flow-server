// AFS-572: a value a schedule keeps for an input the flow it runs no longer takes. It would fail at
// its next time: the pages say it before that.
import { launchFields } from '@ansible-flow/core/run/launch';
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';
import { flowAt, type LaunchConfig } from '../launch/configs';
import { type UnusedValue, unusedValues } from '../launch/unused';
import type { Git } from '../projects/git';
import { getProject } from '../projects/store';

/** `own`: kept by the schedule; `operation`: by its operation, and the schedule gives none. */
export interface ScheduleUnused {
  own: UnusedValue[];
  operation: UnusedValue[];
}

/** For each of these schedules of an operation; none where its flow cannot be read. */
export async function unusedBySchedules(
  deps: { db: Kysely<Schema>; git: Git },
  config: LaunchConfig,
  schedules: readonly { inputs: Record<string, string>; commit?: string | null }[],
  /** Names of the secret inputs the operation has stored. */
  stored: readonly string[] = [],
): Promise<ScheduleUnused[]> {
  const kept = Object.keys(config.inputs).length > 0 || stored.length > 0;
  const given = schedules.map((s) => kept || Object.keys(s.inputs).length > 0);
  if (!given.includes(true)) return schedules.map(() => ({ own: [], operation: [] }));
  const project = await getProject(deps.db, config.project);
  const newest = async () =>
    config.gitRef && config.gitRef !== project?.gitRef
      ? deps.git.resolve(config.project, config.gitRef)
      : project?.commit;
  const read = new Map<string, Promise<ReturnType<typeof launchFields> | undefined>>();
  const fieldsAt = (commit: string) => {
    let found = read.get(commit);
    if (!found) {
      found = (async () => {
        const at = commit || (await newest());
        const flow = at ? await flowAt(deps.git, config.project, at, config.flowFile) : undefined;
        return flow?.doc && launchFields(flow.doc, {}, true);
      })().catch(() => undefined);
      read.set(commit, found);
    }
    return found;
  };
  return Promise.all(
    schedules.map(async (s, i) => {
      const fields = given[i] ? await fieldsAt(s.commit ?? config.commit ?? '') : undefined;
      if (!fields) return { own: [], operation: [] };
      return {
        own: unusedValues(fields, s.inputs, []),
        // As a launch judges them (prepare.ts).
        operation: unusedValues(fields, config.inputs, stored).filter(
          (u) => u.why === 'gone' || !s.inputs[u.name]?.trim(),
        ),
      };
    }),
  );
}

/** The schedules of an operation that are on and would fail for such a value. */
export async function schedulesStopped(
  deps: { db: Kysely<Schema>; git: Git },
  config: LaunchConfig,
): Promise<{ id: string; name: string; inputs: string[] }[]> {
  const rows = await deps.db
    .selectFrom('schedule')
    .select(['id', 'name', 'inputs_json', 'commit_id'])
    .where('config_id', '=', config.id)
    .where('enabled', '=', 1)
    .orderBy('name')
    .execute();
  const unused = await unusedBySchedules(
    deps,
    config,
    rows.map((r) => ({ inputs: JSON.parse(r.inputs_json), commit: r.commit_id })),
  );
  return rows.flatMap((r, i) =>
    unused[i]?.own.length
      ? [{ id: r.id, name: r.name, inputs: unused[i].own.map((u) => u.name) }]
      : [],
  );
}
