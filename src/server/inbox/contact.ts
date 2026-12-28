// AFS-332 (ADR-0041 §3): the inbox's items about runs whose remote worker fell silent.
//   contact  a run out of contact: to who launched it and the flow's operators, while it lasts
//   twice    hosts this run and another both changed (a lost run's late report after a run
//            again): to who launched each run and the flow's operators, until read
// A lost run is a `failed` item of who launched it (inbox.ts), with why it was lost.
import type { Kysely } from 'kysely';
import { atLeast } from '../access/grants';
import type { Level } from '../access/types';
import type { Schema } from '../db/schema';
import { contactOf } from '../runs/contact';
import { type Reads, readKey } from './read';
import type { InboxItem, InboxPlace, InboxRun } from './types';

type Db = Kysely<Schema>;
interface Place {
  workspace: InboxPlace;
  project: InboxPlace;
}
type RunRow = {
  id: string;
  number: number;
  flow_file: string;
  flow_name: string;
  mode: string;
  config_name: string | null;
  step_json: string | null;
};

const DAY_MS = 86_400_000;
/** Hosts changed twice are said this long, or until read. */
export const TWICE_DAYS = 30;
const MOST = 20;

export async function contactItems(
  db: Db,
  who: { id: string; withRead?: boolean },
  now: Date,
  places: Map<string, Place>,
  levelOn: (place: Place, file: string) => Level | '' | undefined,
  runOf: (r: RunRow) => InboxRun,
  reads: Reads,
): Promise<InboxItem[]> {
  const fields = [
    'id',
    'number',
    'project_id',
    'flow_file',
    'flow_name',
    'mode',
    'config_name',
    'step_json',
    'requested_by',
    'worker_name',
    'contact_lost_at',
    'late_report_json',
    'ended_at',
    'created_at',
  ] as const;
  /** Who launched it, or operates its flow. */
  const concerns = (r: { project_id: string; flow_file: string; requested_by: string }) => {
    const place = places.get(r.project_id);
    if (!place) return undefined;
    const level = levelOn(place, r.flow_file);
    if (r.requested_by === who.id ? !!level : atLeast(level || undefined, 'operator')) return place;
    return undefined;
  };
  const out: InboxItem[] = [];
  const silent = await db
    .selectFrom('run')
    .select([...fields])
    .where('state', '=', 'running')
    .where('contact_lost_at', 'is not', null)
    .orderBy('contact_lost_at')
    .limit(200)
    .execute();
  for (const r of silent) {
    const place = concerns(r);
    if (!place || out.length >= MOST) continue;
    out.push({
      kind: 'contact',
      id: r.id,
      ...place,
      title: `${r.requested_by === who.id ? 'Your run ' : ''}${r.flow_name} #${r.number} is out of contact: ${r.worker_name ?? 'its worker'} was last heard at ${(r.contact_lost_at as string).slice(11, 16)} UTC`,
      since: r.contact_lost_at as string,
      verbs: ['open'],
      run: runOf(r),
      contact: { worker: r.worker_name ?? '', lastContact: r.contact_lost_at as string },
    });
  }
  const twice = await db
    .selectFrom('run')
    .select([...fields])
    // Said by itself too: the index of the few runs with such a report is used then.
    .where('late_report_json', 'is not', null)
    .where('late_report_json', 'like', '%"changedTwice"%')
    .where('updated_at', '>=', new Date(now.getTime() - TWICE_DAYS * DAY_MS).toISOString())
    .orderBy('updated_at', 'desc')
    .limit(200)
    .execute();
  let listed = 0;
  for (const r of twice) {
    const place = concerns(r);
    if (!place) continue;
    const read = reads.has(readKey('twice', r.id));
    if (read && !who.withRead) continue;
    const pairs = contactOf(r.late_report_json).changedTwice ?? [];
    const hosts = [...new Set(pairs.flatMap((p) => p.hosts.map((h) => h.host)))];
    if (!hosts.length || listed++ >= MOST) continue;
    const others = pairs.map((p) => `#${p.run.number}`).join(', ');
    out.push({
      kind: 'twice',
      id: r.id,
      ...(read ? { read: true as const } : {}),
      ...place,
      title: `Hosts changed by both ${r.flow_name} #${r.number} and ${others}: ${hosts.slice(0, 3).join(', ')}${hosts.length > 3 ? ` and ${hosts.length - 3} more` : ''}. Check these devices`,
      since: r.ended_at ?? r.created_at,
      verbs: ['open'],
      run: runOf(r),
      twice: { hosts, runs: pairs.map((p) => p.run) },
    });
  }
  return out;
}
