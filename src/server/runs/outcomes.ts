// AFS-213 (ADR-0040 §5): how each host of a run that ended went, one plain line per host:
// "sw-edge-01: changed", "sw-edge-04: failed at Apply config, put back as it was", "fw-01:
// unreachable", "not reached". The words are the designer's `hostOutcomes`, read from the flow at
// the run's commit and the run's summary; the server does not guess what a rollback is.
//
//   GET /api/v1/runs/:id/hosts?page=   {hosts: [{name, outcome, ok, step?, putBack, error?}],
//                                       total, page, next?}, 500 a page
//
// The run's hosts are those its summary names, those a stop left waiting and a Run again's named
// hosts (when it named few enough to keep them all): a host the run never reached is listed only
// when it was named, since a group in the targets is not a host. Errors are masked with the run's
// secret inputs, on top of the masking its output had when it was written.
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import type { RunSummary } from '@ansible-flow/core/run/events';
import { type HostOutcome, hostOutcomes } from '@ansible-flow/core/run/outcome';
import type { FastifyInstance } from 'fastify';
import { signedIn } from '../auth/guards';
import { flowAt } from '../launch/configs';
import type { Git } from '../projects/git';
import { ACTIVE, type Run, type RunQueue } from './queue';

/** One host's line, as the API gives it. */
export interface HostOutcomeLine {
  name: string;
  outcome: HostOutcome['outcome'];
  /** It went well (a failure a rollback put back to a good end counts). */
  ok: boolean;
  /** Where it went wrong (or stopped). */
  step?: { key: string; title: string };
  /** A rollback step put it back as it was. */
  putBack: boolean;
  /** The first failed task's message, masked, at most 300 characters. */
  error?: string;
}

export const OUTCOME_PAGE = 500;

/** The part of a run's view this reads. */
interface ViewOfOutcomes {
  summary?: RunSummary;
  step?: { stopped?: { hosts?: string[]; failed?: string[] } };
}

/** The lines of a run that ended, or undefined while it goes or when it never reached a host. */
export async function runOutcomes(
  deps: { git: Git; queue: RunQueue },
  run: Run,
  view?: unknown,
): Promise<HostOutcomeLine[] | undefined> {
  if (ACTIVE.includes(run.state)) return undefined;
  const v = (view ?? (await deps.queue.view(run.id))) as ViewOfOutcomes | undefined;
  if (!v?.summary) return undefined;
  const flow = await flowAt(deps.git, run.project, run.commit, run.flow.file).catch(
    () => undefined,
  );
  const doc: FlowDocument | undefined = flow && 'doc' in flow ? flow.doc : undefined;
  if (!doc) return undefined;
  const skipped = new Set(run.skippedTargets ?? []);
  const hosts = [
    ...new Set([
      ...(v.summary.hosts ?? []),
      ...(v.step?.stopped?.hosts ?? []),
      ...(v.step?.stopped?.failed ?? []),
      ...(run.hostLimit?.count === run.hostLimit?.hosts.length ? (run.hostLimit?.hosts ?? []) : []),
    ]),
  ].filter((h) => h && !skipped.has(h));
  const secrets = await secretInputs(deps.queue, run);
  return hostOutcomes(doc, v.summary, {
    hosts,
    stopped: run.state === 'cancelled',
    secrets,
  }).map(lineOf);
}

const lineOf = (o: HostOutcome): HostOutcomeLine => ({
  name: o.name,
  outcome: o.outcome,
  ok: o.ok,
  ...(o.step ? { step: { key: o.step.key, title: o.step.title } } : {}),
  putBack: o.putBack,
  ...(o.error ? { error: o.error } : {}),
});

/** The values of the run's inputs it shows as ***: what an error must not say either. */
async function secretInputs(queue: RunQueue, run: Run): Promise<string[]> {
  const hidden = Object.entries(run.inputs)
    .filter(([, shown]) => shown === '***')
    .map(([name]) => name);
  if (!hidden.length) return [];
  const full = await queue.inputsOf(run.id).catch(() => undefined);
  return hidden.flatMap((name) => {
    const value = full?.[name];
    return typeof value === 'string' && value.length >= 3 ? [value] : [];
  });
}

/**
 * "1 was put back as it was" / "2 were put back as they were": said after the outcome line, also
 * when the run still failed (the standard Rollback pattern ends at a Failed end).
 */
export function putBackWords(lines: readonly HostOutcomeLine[] | undefined): string | undefined {
  const n = lines?.filter((l) => l.putBack).length ?? 0;
  if (!n) return undefined;
  return n === 1 ? '1 was put back as it was' : `${n} were put back as they were`;
}

/** "sw-edge-04: failed at Apply config, put back as it was": a line in words, for agents. */
export function outcomeWords(line: HostOutcomeLine): string {
  const at =
    line.step && (line.outcome === 'failed' || line.outcome === 'stopped')
      ? ` at ${line.step.title}`
      : '';
  return `${line.name}: ${line.outcome}${at}${line.putBack ? ', put back as it was' : ''}`;
}

export function registerRunHosts(app: FastifyInstance, deps: { git: Git; queue: RunQueue }): void {
  app.get<{ Params: { id: string }; Querystring: { page?: number } }>(
    '/api/v1/runs/:id/hosts',
    {
      schema: {
        params: {
          type: 'object',
          properties: { id: { type: 'string', minLength: 1, maxLength: 64 } },
          required: ['id'],
        },
        querystring: {
          type: 'object',
          properties: { page: { type: 'integer', minimum: 1, maximum: 10_000 } },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      // ro on the run's flow: checked before (api/catalog.ts).
      if (!signedIn(request, reply)) return reply;
      const run = await deps.queue.get(request.params.id);
      if (!run) return reply.code(404).send({ error: 'not_found', message: 'No such run' });
      const lines = (await runOutcomes(deps, run)) ?? [];
      const page = request.query.page ?? 1;
      const from = (page - 1) * OUTCOME_PAGE;
      const hosts = lines.slice(from, from + OUTCOME_PAGE);
      return {
        hosts,
        total: lines.length,
        page,
        ...(from + OUTCOME_PAGE < lines.length ? { next: page + 1 } : {}),
        ...(ACTIVE.includes(run.state) ? { going: true } : {}),
      };
    },
  );
}
