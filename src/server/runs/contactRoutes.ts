// AFS-332 (ADR-0041 §3): a run whose remote worker fell silent, over HTTP.
//   POST /api/v1/runs/:id/give-up   Give up on it: an out-of-contact run is lost now, and so is one
//                                   whose container engine does not answer (AFS-505)
// and, for GET /api/v1/runs/:id (routes.ts), how far a lost or out-of-contact run got per host.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import { signedIn } from '../auth/guards';
import type { Schema } from '../db/schema';
import {
  asFarAsKnown,
  changesIn,
  hostPlaces,
  type LostReport,
  reachedBy,
  type SummaryOfPlaces,
  titlesOf,
} from './contact';
import { endedHosts, type FlowEdge, type FlowStep, hostSets, type ViewOfHosts } from './hostSets';
import type { RunHub } from './hub';
import { withNames } from './people';
import { changesByPlaybook } from './playbookChanges';
import { neverReached } from './playHosts';
import { CONTROLLERS, type Run, type RunQueue } from './queue';

const text = (max: number, min = 0) => ({ type: 'string', minLength: min, maxLength: max });
const ID = { params: { type: 'object', properties: { id: text(64, 1) }, required: ['id'] } };

/** A run's designer events, segment by segment (AFS-28): the steps' titles are in them. */
export async function eventsOf(queue: RunQueue, id: string): Promise<string> {
  const segments = await queue.segments(id);
  const last = await queue.runDir(id);
  const dirs = segments.length ? segments.map((s) => s.dir) : last ? [last] : [];
  return (
    await Promise.all(dirs.map((d) => readFile(join(d, 'events.jsonl'), 'utf8').catch(() => '')))
  ).join('\n');
}

/**
 * The devices a run that ended never came to, as its worker said at its end. None for a run that
 * went well: its plays went through their hosts. Nor for a lost one: nobody saw its end, and it
 * may have gone on to every one of them (AFS-516).
 */
export function neverReachedOf(run: Pick<Run, 'state'>, view: unknown): string[] {
  if (run.state === 'succeeded' || run.state === 'lost') return [];
  const v = view as { neverReached?: unknown } | undefined;
  return Array.isArray(v?.neverReached)
    ? v.neverReached.filter((h): h is string => typeof h === 'string' && h !== '')
    : [];
}

/** The events without those of the given steps. */
const eventsWithout = (events: string, steps: ReadonlySet<string>) =>
  !steps.size
    ? events
    : events
        .split('\n')
        .filter((l) => {
          try {
            return !steps.has((JSON.parse(l) as { node?: string }).node ?? '');
          } catch {
            return true;
          }
        })
        .join('\n');

/**
 * How far a run got by what the server heard last (its live view, or the one kept), per host.
 * Undefined for a run that is neither lost nor out of contact (with its worker, or its worker with
 * the container engine).
 */
export async function lostReportOf(
  queue: RunQueue,
  run: Run,
  hub?: RunHub,
): Promise<LostReport | undefined> {
  if (!(run.state === 'lost' || (run.state === 'running' && (run.contact || run.engineAway))))
    return undefined;
  const kept = run.state === 'lost' ? (await queue.contactRecord(run.id)).lost?.report : undefined;
  if (kept) return kept;
  const view = (hub?.live(run.id) ?? (await queue.view(run.id))) as
    | { summary?: SummaryOfPlaces }
    | undefined;
  const all = await eventsOf(queue, run.id);
  const doc = await queue.flowOf?.(run).catch(() => undefined);
  // A run that goes is past its approvals: a view kept while it waited at one is not where its
  // devices were, and hid the change made before it.
  const events = eventsWithout(
    all,
    new Set((doc?.nodes ?? []).filter((n) => n.type === 'approval').map((n) => n.id)),
  );
  const titles = titlesOf(events);
  // AFS-515: what the view does not know of changes, the events of the segments before may say.
  const changed = view?.summary?.changed ?? changesIn(events);
  const summary = view?.summary && {
    ...view.summary,
    ...(changed ? { changed: { ...changed } } : {}),
  };
  // AFS-507: a playbook a step runs says what it changed in the events only. Not known stays so.
  if (summary?.changed)
    for (const [step, hosts] of changesByPlaybook([events]))
      summary.changed[step] = [...new Set([...(summary.changed[step] ?? []), ...hosts])];
  // AFS-432: every device of the limit, not the 20 the pages show, and never the controller.
  const limited = run.hostLimit ? await queue.limitDevicesOf(run.id) : [];
  // AFS-516: and those of the batches that never started.
  const later = neverReached([events], view?.summary?.hosts ?? []);
  const seen = view as ViewOfHosts | undefined;
  const nodes = (doc?.nodes ?? []) as unknown as FlowStep[];
  const edges = (doc?.edges ?? []) as unknown as FlowEdge[];
  const places = hostPlaces(
    summary,
    titles,
    [...new Set([...limited, ...later])],
    true,
    endedHosts(seen, nodes, edges),
  );
  const report = reachedBy(places, events, titles, CONTROLLERS);
  // AFS-515: only a host at an end of the flow is finished. One past its last step known was on
  // its way into the next, which the server had not heard of. Without the flow none is.
  const { stopped } = hostSets(seen, nodes, true, edges);
  const known = asFarAsKnown(report, stopped);
  // A device that failed at an approval (rejected there) is named with its title all the same.
  const every = titlesOf(all);
  return {
    ...known,
    hosts: known.hosts.map((h) => (h.step ? { ...h, step: every.get(h.step) ?? h.step } : h)),
  };
}

export function registerContact(
  app: FastifyInstance,
  deps: { queue: RunQueue; db: Kysely<Schema>; hub?: RunHub },
): void {
  const { queue, hub } = deps;
  /**
   * Give up on it (operators of the flow and administrators: api/catalog.ts): the run is lost now,
   * with how far it got as the server knows it, so it can be run again elsewhere. Its worker may
   * still be running it; when it reconnects it is told to stop, and its report is still taken.
   */
  app.post<{ Params: { id: string } }>(
    '/api/v1/runs/:id/give-up',
    { schema: ID },
    async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const run = await queue.get(request.params.id);
      if (!run) return reply.code(404).send({ error: 'not_found', message: 'No such run' });
      const silent = run.contact ?? run.engineAway;
      if (!silent)
        return reply.code(409).send({
          error: 'conflict',
          message: `Run #${run.number} is not out of contact: only a run whose worker or container engine fell silent is given up on`,
        });
      const report = await lostReportOf(queue, run, hub);
      const person = await deps.db
        .selectFrom('user_account')
        .select('name')
        .where('login', '=', me.login)
        .executeTakeFirst();
      const lost = await queue.giveUp(
        run.id,
        { login: me.login, name: person?.name || me.login },
        report,
      );
      if (lost === undefined)
        return reply.code(404).send({ error: 'not_found', message: 'No such run' });
      if (lost === false)
        return reply.code(409).send({
          error: 'conflict',
          message: `Run #${run.number} is not out of contact any more: look at how it goes, or stop it`,
        });
      const worker = run.contact?.worker ?? run.ranOn?.name ?? '';
      request.auditDetail = {
        worker,
        lastContact: run.contact?.lostAt ?? run.engineAway?.since ?? '',
        ...(run.contact ? {} : { engine: true }),
        ...(report?.step ? { step: report.step } : {}),
      };
      request.log.info(
        { by: me.login, run: run.id, number: run.number, worker },
        'An out-of-contact run was given up on',
      );
      hub?.ended(run.id);
      return (await withNames(deps.db, [lost]))[0];
    },
  );
}
