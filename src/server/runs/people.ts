// The people a run names (who asked for it, who set its pause points, who pressed Pause), with
// their names beside their logins: the pages show people by their names. Every answer that carries
// a run goes through here, or a page that takes one shows a login where the name was (AFS-326).
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';
import type { Run } from './queue';

export async function withNames(db: Kysely<Schema> | undefined, runs: Run[]): Promise<Run[]> {
  if (!db || runs.length === 0) return runs;
  const ids = [...new Set(runs.map((r) => r.requestedBy.id))];
  const logins = [
    ...new Set(runs.flatMap((r) => [r.step?.pointsBy, r.pausedBy?.login]).filter((l) => !!l)),
  ] as string[];
  const people = await db
    .selectFrom('user_account')
    .select(['id', 'login', 'name'])
    .where((eb) =>
      eb.or([eb('id', 'in', ids), ...(logins.length ? [eb('login', 'in', logins)] : [])]),
    )
    .execute();
  const byId = new Map(people.filter((p) => p.name).map((p) => [p.id, p.name]));
  const byLogin = new Map(people.filter((p) => p.name).map((p) => [p.login, p.name]));
  return runs.map((r) => {
    const name = byId.get(r.requestedBy.id);
    const points = r.step?.pointsBy ? byLogin.get(r.step.pointsBy) : undefined;
    const paused = r.pausedBy ? byLogin.get(r.pausedBy.login) : undefined;
    return {
      ...r,
      ...(name ? { requestedBy: { ...r.requestedBy, name } } : {}),
      ...(r.step && points ? { step: { ...r.step, pointsByName: points } } : {}),
      ...(r.pausedBy && paused ? { pausedBy: { ...r.pausedBy, name: paused } } : {}),
    };
  });
}
