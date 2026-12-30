// AFS-572: the inbox's items about launches nobody was in front of: a schedule, or a signed link's
// caller, whose newest try launched nothing. To its owner and to those the operation tells of a
// failed run; to the flow's operators when its owner cannot see to it (gone, disabled, without the
// flow, or a service account). One item for each schedule and link, until it launches or is read.
import type { Kysely } from 'kysely';
import { Access, atLeast } from '../access/grants';
import type { Level } from '../access/types';
import type { Schema } from '../db/schema';
import { askedToSkip, causeOf, type Launcher, standingOf } from '../launch/standing';
import type { RunNotify } from '../notify/types';
import { type Reads, readKey } from './read';
import type { InboxItem, InboxPlace } from './types';

type Db = Kysely<Schema>;
interface Place {
  workspace: InboxPlace;
  project: InboxPlace;
}
/** What ended with its refusal (a one-time schedule, one turned off, a link nobody calls). */
const ENDED_DAYS = 7;
const DAY_MS = 86_400_000;

export async function notLaunchedItems(
  db: Db,
  who: { id: string; login: string; withRead?: boolean },
  now: Date,
  places: Map<string, Place>,
  levelOn: (place: Place, file: string) => Level | '' | undefined,
  reads: Reads,
): Promise<InboxItem[]> {
  const recent = new Date(now.getTime() - ENDED_DAYS * DAY_MS).toISOString();
  const schedules = await db
    .selectFrom('schedule')
    .innerJoin('launch_config', 'launch_config.id', 'schedule.config_id')
    .select([
      'schedule.id as id',
      'schedule.name as name',
      'schedule.kind as kind',
      'schedule.enabled as enabled',
      'schedule.owner_id as owner',
      'schedule.last_at as lastAt',
      'schedule.last_result as lastResult',
      'schedule.last_detail as lastDetail',
      'schedule.off_why as offWhy',
      'schedule.updated_at as updatedAt',
      'launch_config.id as config',
      'launch_config.name as operation',
      'launch_config.project_id as project',
      'launch_config.flow_file as flowFile',
      'launch_config.notify_json as notify',
    ])
    .where((eb) =>
      eb.or([
        eb('schedule.last_result', 'in', ['failed', 'refused', 'skipped']),
        eb('schedule.off_why', 'is not', null),
      ]),
    )
    .execute();
  const links = await db
    .selectFrom('launch_token')
    .innerJoin('launch_config', 'launch_config.id', 'launch_token.config_id')
    .select([
      'launch_token.id as id',
      'launch_token.name as name',
      'launch_token.created_by as owner',
      'launch_config.id as config',
      'launch_config.name as operation',
      'launch_config.project_id as project',
      'launch_config.flow_file as flowFile',
      'launch_config.notify_json as notify',
    ])
    .where('launch_token.last_used_at', '>=', recent)
    .execute();
  if (!schedules.length && !links.length) return [];

  const groups = new Set(
    (
      await db
        .selectFrom('group_member')
        .innerJoin('user_group', 'user_group.id', 'group_member.group_id')
        .select('user_group.name as name')
        .where('group_member.user_id', '=', who.id)
        .execute()
    ).map((g) => g.name.toLowerCase()),
  );
  const concerns = async (r: {
    owner: string;
    project: string;
    flowFile: string;
    notify: string | null;
  }): Promise<Place | undefined> => {
    const place = places.get(r.project);
    const level = place && levelOn(place, r.flowFile);
    if (!place || !level) return undefined;
    if (r.owner === who.id) return place;
    const names = r.notify ? (JSON.parse(r.notify) as RunNotify).to : [];
    if (names.some((n) => n.toLowerCase() === who.login || groups.has(n.toLowerCase())))
      return place;
    return atLeast(level, 'operator') && !(await sees(db, r.owner, place, r.flowFile))
      ? place
      : undefined;
  };

  const out: InboxItem[] = [];
  const add = (
    r: { id: string; name: string; config: string; operation: string },
    by: Launcher['kind'],
    place: Place,
    s: { why: string; since: string; times: number; cause: string },
    off?: true,
  ) => {
    const id = `${r.id}.${s.cause}`;
    const read = reads.has(readKey('not-launched', id));
    if (read && !who.withRead) return;
    out.push({
      kind: 'not-launched',
      id,
      ...(read ? { read: true as const } : {}),
      ...place,
      title:
        by === 'schedule'
          ? `The schedule ${r.name} ${off ? 'is turned off' : 'did not run'}: ${s.why}`
          : `The signed link ${r.name} did not run ${r.operation}: ${s.why}`,
      since: s.since,
      verbs: ['open'],
      notLaunched: {
        by,
        id: r.id,
        name: r.name,
        operation: { id: r.config, name: r.operation },
        why: s.why,
        times: s.times,
        ...(off ? { off } : {}),
      },
    });
  };
  for (const r of schedules) {
    const place = await concerns(r);
    if (!place) continue;
    if (r.enabled !== 1) {
      const at = [r.updatedAt, r.lastAt ?? ''].sort().at(-1) as string;
      if (at < recent) continue;
      if (r.offWhy) {
        const why = r.offWhy;
        add(r, 'schedule', place, { why, since: at, times: 1, cause: causeOf(why, at) }, true);
        continue;
      }
      // One a person paused does not ask for anybody.
      if (r.kind !== 'once' || askedToSkip(r.lastResult ?? '', r.lastDetail ?? '')) continue;
    }
    if (!r.lastResult) continue;
    const s = await standingOf(db, { kind: 'schedule', id: r.id, config: r.config });
    if (s) add(r, 'schedule', place, s);
  }
  for (const r of links) {
    const place = await concerns(r);
    if (!place) continue;
    const s = await standingOf(db, { kind: 'link', id: r.id, config: r.config });
    if (s && s.last >= recent) add(r, 'link', place, s);
  }
  return out;
}

/** Whether the owner can see to it: signs in as a person, and still sees the flow. */
async function sees(db: Db, id: string, place: Place, file: string): Promise<boolean> {
  const user = await db
    .selectFrom('user_account')
    .select(['is_admin', 'disabled', 'service'])
    .where('id', '=', id)
    .executeTakeFirst();
  if (!user || user.disabled === 1 || user.service === 1) return false;
  const access = await Access.of(db, { id, admin: user.is_admin === 1 });
  return !!access.onFlow(place.workspace.id, place.project.id, file);
}
