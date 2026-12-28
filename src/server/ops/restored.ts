// AFS-474: the first start after a restore. A backup holds work that was under way when it was
// taken, and the server it was taken from went on: a queued run ran, a one-time schedule fired, a
// message was sent. Nothing in the backup says so. Going on with that work could run it a second
// time on its devices, so none of it goes on by itself: a person looks and starts it again.
//
// `restore` leaves a mark with the rows, in the same transaction; the first start settles it
// before anything takes work, and removes it. An ordinary restart finds no mark and does nothing.
import { existsSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Kysely } from 'kysely';
import { recordAudit } from '../audit/store';
import type { Schema } from '../db/schema';
import { getSetting } from '../db/settings';
import { HOLDER } from '../db/workHold';
import type { Logger } from '../log';
import { stoppedView } from '../runs/queue';
import { cutOffDue, nextTime } from '../schedules/schedules';

type Db = Kysely<Schema>;

const MARK = 'restore.unsettled';
const readable = (iso: string) => `${iso.slice(0, 16).replace('T', ' ')} UTC`;

/** Leaves the mark: these rows are of the backup made at `backupAt`. */
export async function markRestored(db: Db, backupAt: string): Promise<void> {
  // The backup may hold a mark of its own (taken of a restored server that never started).
  await db.deleteFrom('setting').where('name', '=', MARK).execute();
  // Whose work the database was when it was taken: this server need not wait for that one.
  await db.deleteFrom('setting').where('name', '=', HOLDER).execute();
  await db
    .insertInto('setting')
    .values({ name: MARK, value: backupAt, updated_at: new Date().toISOString() })
    .execute();
}

const CUT = '.afs-restore-unfinished';

/**
 * AFS-475: `restore` leaves this file from before it drops anything until all is in. One that was
 * cut off would else start as a healthy server with nothing in it, or half of it.
 */
export async function restoring(dataDir: string, file: string): Promise<() => Promise<void>> {
  const mark = join(dataDir, CUT);
  await writeFile(mark, `${file}\n`, { mode: 0o600 });
  return () => rm(mark, { force: true });
}

/** Why the server must not start on this data folder; undefined when it may. */
export function unfinishedRestore(config: { dataDir: string }): string | undefined {
  const mark = join(config.dataDir, CUT);
  if (!existsSync(mark)) return undefined;
  return `A restore into this server was cut off, so its data is not complete. Run it again, or restore another backup, with --force: restore <file> --force.`;
}

export interface Settled {
  /** Runs that had not ended: lost now. */
  runs: string[];
  /** One-time schedules turned off, by name. */
  off: { id: string; name: string; why: string }[];
  /** Repeating schedules whose time had passed, moved to their next one. */
  moved: number;
  /** Messages not sent yet: given up on. */
  messages: number;
  /** Environment builds that had not ended. */
  builds: number;
}

/** Holds the work of a restored backup. Undefined when this start is not the first after one. */
export async function settleRestored(
  db: Db,
  log: Logger,
  now = new Date(),
): Promise<Settled | undefined> {
  if ((await getSetting(db, MARK)) === undefined) return undefined;
  const at = now.toISOString();
  const done: Settled = { runs: [], off: [], moved: 0, messages: 0, builds: 0 };
  let from = '';
  const mine = await db.transaction().execute(async (trx) => {
    // Two servers started at once on one database: whoever removes the mark settles.
    const mark = await trx
      .deleteFrom('setting')
      .where('name', '=', MARK)
      .returning('value')
      .executeTakeFirst();
    if (!mark) return false;
    from = readable(mark.value);

    const runs = await trx
      .selectFrom('run')
      .select(['id', 'number', 'kind', 'flow_name', 'state', 'view_json'])
      .where('state', 'in', ['queued', 'running', 'waiting'])
      .orderBy('created_at')
      .execute();
    for (const run of runs) {
      const was =
        run.state === 'queued'
          ? 'was waiting in the queue'
          : run.state === 'waiting'
            ? 'was waiting for an approval'
            : 'was going';
      const error =
        run.kind === 'scenarios'
          ? `The server was restored from the backup of ${from}: check again`
          : `The server was restored from the backup of ${from}, when this run ${was}. What it did after that is not known, and it was not started again: look at its devices before you run it again`;
      const gate = await trx
        .selectFrom('run_gate')
        .select('node_id')
        .where('run_id', '=', run.id)
        .where('status', '=', 'waiting')
        .executeTakeFirst();
      await trx
        .updateTable('run')
        .set({
          state: 'lost',
          error,
          ended_at: at,
          updated_at: at,
          // No worker has it any more: one that still runs it is told so when it calls.
          lease_owner: null,
          lease_token: null,
          lease_until: null,
          contact_lost_at: null,
          step_paused: null,
          step_paused_after: null,
          // Between its parts its view reads as ended well, or as waiting for a decision. One that
          // was going keeps the step it was in: how far each host got is read from it.
          ...(run.view_json && run.state !== 'running'
            ? {
                view_json: JSON.stringify({
                  ...(stoppedView(run.view_json, '', gate?.node_id) as object),
                  error,
                }),
              }
            : {}),
        })
        .where('id', '=', run.id)
        .execute();
      if (run.kind === 'scenarios')
        await trx
          .updateTable('scenario_check')
          .set({ state: 'error', error, ended_at: at, updated_at: at })
          .where('job_id', '=', run.id)
          .where('state', 'in', ['queued', 'running'])
          .execute();
      else done.runs.push(`${run.flow_name} #${run.number}`);
    }
    // Nobody decides for a run that ended, and what was asked of a worker then is not asked now.
    await trx
      .updateTable('run_gate')
      .set({
        status: 'cancelled',
        decided_by: 'server',
        decided_at: at,
        comment: 'The server was restored',
      })
      .where('status', '=', 'waiting')
      .execute();
    await trx.deleteFrom('worker_command').where('answered_at', 'is', null).execute();
    await trx.deleteFrom('api_token').where('run_id', 'is not', null).execute();

    const schedules = await trx
      .selectFrom('schedule')
      .selectAll()
      .where((eb) =>
        eb.or([
          eb.and([eb('enabled', '=', 1), eb('next_at', '<=', at)]),
          // AFS-478: taken as the backup was made: the server it is of went on with it.
          eb('firing_json', 'is not', null),
        ]),
      )
      .execute();
    for (const s of schedules) {
      const fire = cutOffDue(s);
      // A repeating one goes on from its next time, still ahead; so does one changed since.
      if (fire && s.enabled && s.next_at && s.next_at > at) {
        await trx
          .updateTable('schedule')
          .set({
            firing_json: null,
            last_at: at,
            last_result: 'skipped',
            last_detail: `Due at ${readable(fire)}: the server was restored from the backup of ${from}, and whether it ran before that is not known`,
            last_run_id: null,
            last_errors_json: null,
          })
          .where('id', '=', s.id)
          .execute();
        continue;
      }
      if (!fire && !s.next_at) {
        await trx
          .updateTable('schedule')
          .set({ firing_json: null })
          .where('id', '=', s.id)
          .execute();
        continue;
      }
      const due = readable(fire ?? (s.next_at as string));
      const next = s.kind === 'once' || !s.enabled ? null : nextTime(s, now);
      const why = next
        ? `Due at ${due}, not run: the server was restored from the backup of ${from}, and whether it ran before that is not known`
        : `The server was restored from the backup of ${from}, and its time (${due}) has passed: whether it ran is not known`;
      await trx
        .updateTable('schedule')
        .set({
          next_at: next,
          firing_json: null,
          ...(next ? {} : { enabled: 0, off_why: why, updated_at: at }),
          last_at: at,
          last_result: 'skipped',
          last_detail: why,
          last_run_id: null,
          last_errors_json: null,
        })
        .where('id', '=', s.id)
        .execute();
      if (next) done.moved++;
      else done.off.push({ id: s.id, name: s.name, why });
    }

    // A message may start work elsewhere (a webhook), and was most likely sent. It stays in the
    // delivery log, where an administrator can send it.
    const messages = await trx
      .updateTable('notification')
      .set({
        status: 'failed',
        next_at: at,
        last_error: `The server was restored from the backup of ${from}: it may have been sent before that`,
      })
      .where('status', '=', 'pending')
      .executeTakeFirst();
    done.messages = Number(messages.numUpdatedRows);

    // A run start sent again with its key must still find its first answer: the keys are kept a
    // day from now, not from before the outage. One the backup caught without its answer says
    // that nobody knows, instead of being dropped after a while and starting the run.
    await trx
      .updateTable('idempotency_key')
      .set({
        status: 409,
        answer: JSON.stringify({
          error: 'conflict',
          message: `The server was restored from the backup of ${from}, when the first request with this Idempotency-Key was being answered: whether it started a run is not known. Look at the runs, then send it with a new key`,
        }),
      })
      .where('status', 'is', null)
      .execute();
    await trx.updateTable('idempotency_key').set({ created_at: at }).execute();

    const builds = await trx
      .updateTable('environment_build')
      .set({
        state: 'failed',
        error: `The server was restored from the backup of ${from}: build it again`,
        ended_at: at,
      })
      .where('state', 'in', ['queued', 'building'])
      .executeTakeFirst();
    done.builds = Number(builds.numUpdatedRows);
    return true;
  });
  if (!mine) return undefined;

  log.warn(
    {
      backup: from,
      runs: done.runs.length,
      schedulesOff: done.off.length,
      schedulesMoved: done.moved,
      messages: done.messages,
      builds: done.builds,
    },
    'First start after a restore: nothing the backup had under way goes on by itself. Runs that had not ended are lost, one-time schedules whose time passed are off',
  );
  const audit = (entry: Parameters<typeof recordAudit>[1]) =>
    recordAudit(db, entry).catch((e) => log.error({ err: e }, 'The audit log was not written'));
  await audit({
    actor: null,
    source: 'server',
    action: 'server.restore',
    object: { type: 'server' },
    result: 'ok',
    detail: {
      backup: from,
      runsLost: done.runs.slice(0, 100),
      schedulesOff: done.off.map((s) => s.name).slice(0, 100),
      schedulesMoved: done.moved,
      messagesNotSent: done.messages,
      buildsEnded: done.builds,
    },
  });
  for (const s of done.off)
    await audit({
      actor: null,
      source: 'server',
      action: 'schedule.change',
      object: { type: 'schedule', id: s.id, name: s.name },
      result: 'ok',
      detail: { changed: ['enabled'], why: s.why },
    });
  return done;
}
