// Runs over HTTP. Until access levels exist (AFS-27): everyone signed in sees runs;
// administrators launch (launch/routes.ts), cancel and relaunch.
//   GET  /api/v1/runs?project=&flow=&state=&config=&by=&q=&limit=&before=
//   GET  /api/v1/runs/:id
//   POST /api/v1/runs/:id/cancel
//   (Run again, POST /api/v1/runs/:id/relaunch: relaunch.ts, AFS-240)
//   GET  /api/v1/runs/:id/output       what Ansible wrote, secrets hidden
//   GET  /api/v1/runs/:id/view         how it went, as the designer shows it
//   GET  /api/v1/runs/:id/events       all of that, live (server-sent events)
//   GET  /api/v1/runs/:id/hosts/:node/:host   what one host did in one step
//   GET  /api/v1/runs/:id/hosts/:host         what one host did, step by step
import { existsSync } from 'node:fs';
import { open, readFile, stat } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { stripAnsi } from '@ansible-flow/core/run/ansi';
import { hostOutput, type OutputEntry } from '@ansible-flow/core/run/events';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import { accessOf } from '../access/grants';
import { closeGates, type Gate, gatesOf } from '../approvals/gates';
import { signedIn } from '../auth/guards';
import type { Schema } from '../db/schema';
import { getWorkspace } from '../projects/store';
import { lostReportOf } from './contactRoutes';
import { readBefore } from './cursor';
import type { RunHub, RunNews } from './hub';
import { withNames } from './people';
import { ACTIVE, type Run, type RunQueue, type RunState, STATES } from './queue';
import { forReader, mayDebugRun, outputForReader, viewForReader } from './stepping';

const text = (max: number, min = 0) => ({ type: 'string', minLength: min, maxLength: max });
const ID = { params: { type: 'object', properties: { id: text(64, 1) }, required: ['id'] } };
const NONE = { error: 'not_found', message: 'No such run' };
/** How much output a watcher gets at first: the end of it. */
const FIRST_OUTPUT = 1024 * 1024;
/** How often a watcher's stream looks at the run's record, and says it is still there. */
const LOOK_MS = 1000;
const KEEP_ALIVE_MS = 15_000;

/**
 * AFS-485: how much of the output's `bytes` ends whole: not inside a letter of more bytes than
 * one, nor inside a colour code. The rest goes with the next piece.
 */
export function wholeEnd(bytes: Buffer): number {
  let end = bytes.length;
  for (let back = 1; back <= Math.min(4, end); back++) {
    const byte = bytes[end - back] as number;
    if ((byte & 0xc0) === 0x80) continue;
    const needs = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    if (needs > back) end -= back;
    break;
  }
  const code = bytes.lastIndexOf(0x1b, end - 1);
  // A colour code is short: an escape far back is some other text, and holds nothing up.
  if (
    end > 0 &&
    code >= Math.max(0, end - 32) &&
    /^.(?:\[[0-?]*[ -/]*)?$/s.test(bytes.toString('latin1', code, end))
  )
    end = code;
  return end;
}

/** Up to `max` bytes of a file from `from`, and whether they are its last ones. */
async function readFrom(
  file: string,
  from: number,
  max: number,
): Promise<{ bytes: Buffer; last: boolean }> {
  const handle = await open(file, 'r').catch(() => undefined);
  if (!handle) return { bytes: Buffer.alloc(0), last: true };
  try {
    const { size } = await handle.stat();
    const start = Math.min(from, size);
    const length = Math.min(size - start, max);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    return { bytes: buffer.subarray(0, bytesRead), last: start + bytesRead >= size };
  } finally {
    await handle.close();
  }
}

export function registerRuns(
  app: FastifyInstance,
  queue: RunQueue,
  /** Where a run's output is kept, when this server runs flows. */
  outputFile?: (runId: string) => string,
  /** What runs going here say while they go. */
  hub?: RunHub,
  /** The database, to read who may see which runs. */
  db?: Kysely<Schema>,
  /** AFS-185: an approval closed because its run was stopped (its approvers are told). */
  gateClosed?: (run: string, gate: string) => void,
): void {
  /** The streams open now: a server that closes ends them, or it would wait for them. */
  const streams = new Set<ServerResponse>();
  /** AFS-143: who asked for each run by name too: the pages show people by their names. */
  const named = async (runs: Run[]): Promise<Run[]> => {
    if (!db || runs.length === 0) return runs;
    // AFS-146: a failed run whose approval was decided against reads as that.
    const failed = runs.filter((r) => r.state === 'failed').map((r) => r.id);
    const against = new Map(
      failed.length
        ? (
            await db
              .selectFrom('run_gate')
              .select(['run_id', 'status'])
              .where('run_id', 'in', failed)
              .where('status', 'in', ['rejected', 'timed out'])
              .execute()
          ).map((g) => [g.run_id, g.status as 'rejected' | 'timed out'])
        : [],
    );
    return (await withNames(db, runs)).map((r) => {
      const decided = against.get(r.id);
      return {
        ...r,
        ...(decided ? { decidedAgainst: decided } : {}),
      };
    });
  };
  /** A run's events: a run of a flow with approvals ran in segments, a folder each (AFS-28). */
  const eventsOf = async (id: string): Promise<string> => {
    const segments = await queue.segments(id);
    const last = await queue.runDir(id);
    const dirs = segments.length ? segments.map((s) => s.dir) : last ? [last] : [];
    return (
      await Promise.all(dirs.map((d) => readFile(join(d, 'events.jsonl'), 'utf8').catch(() => '')))
    ).join('\n');
  };
  /** AFS-147: one run as its page shows it: what it ran with, named. */
  const nameOne = async (run: Run | undefined) => {
    if (!run) return undefined;
    const [one] = await named([run]);
    if (!db || !one) return one;
    const creds = run.credentials.length
      ? new Map(
          (
            await db
              .selectFrom('credential')
              .select(['id', 'name'])
              .where('id', 'in', run.credentials)
              .execute()
          ).map((c) => [c.id, c.name]),
        )
      : new Map<string, string>();
    // The image names its environment: a registered image, or one of its builds.
    const image = run.eeImage;
    const env = image
      ? ((await db
          .selectFrom('environment')
          .select(['id', 'name', 'workspace_id'])
          .where('image', '=', image)
          .executeTakeFirst()) ??
        (await db
          .selectFrom('environment_build')
          .innerJoin('environment', 'environment.id', 'environment_build.environment_id')
          .select(['environment.id', 'environment.name', 'environment.workspace_id'])
          // AFS-71: a launch names a pushed build by its pushed name.
          .where((eb) =>
            eb.or([
              eb('environment_build.image', '=', image),
              eb('environment_build.pushed_image', '=', image),
            ]),
          )
          .executeTakeFirst()))
      : undefined;
    // AFS-170: whether the image was the server's default is recorded when the run starts; runs
    // from before that read their operation as it is now.
    const recorded = await db
      .selectFrom('run')
      .select('ee_default')
      .where('id', '=', run.id)
      .executeTakeFirst();
    const config =
      recorded?.ee_default == null && run.eeImage && run.operation
        ? await db
            .selectFrom('launch_config')
            .select(['environment_id', 'ee_image'])
            .where('id', '=', run.operation.id)
            .executeTakeFirst()
        : undefined;
    const serverDefault =
      recorded?.ee_default === 1 || (!!config && !config.environment_id && !config.ee_image);
    const view = (await queue.view(run.id)) as { skippedTargets?: unknown } | undefined;
    const skipped = Array.isArray(view?.skippedTargets)
      ? view.skippedTargets.filter((t): t is string => typeof t === 'string')
      : [];
    // AFS-332: a run lost with its worker, or out of contact: how far it got, per host.
    const lostReport = await lostReportOf(queue, run, hub).catch(() => undefined);
    return {
      ...one,
      ...(lostReport ? { lostReport } : {}),
      ...(one.contact && lostReport?.step
        ? { contact: { ...one.contact, step: lostReport.step } }
        : {}),
      ...(run.credentials.length
        ? { credentialNames: run.credentials.map((id) => creds.get(id) ?? id) }
        : {}),
      ...(env ? { environment: { id: env.id, name: env.name, workspace: env.workspace_id } } : {}),
      ...(skipped.length ? { skippedTargets: skipped } : {}),
      ...(serverDefault ? { serverDefault: true as const } : {}),
    };
  };
  /** AFS-259: who reads all of a run: anyone, but all of a debug run only its driver. */
  const readsAll = (
    run: { step?: { debug?: boolean }; requestedBy: { login: string } },
    me: { login: string; admin: boolean },
  ) => !run.step?.debug || mayDebugRun(me, run.requestedBy.login);
  app.addHook('preClose', async () => {
    for (const stream of streams) stream.end();
    streams.clear();
  });
  app.get<{ Params: { id: string } }>(
    '/api/v1/runs/:id/output',
    { schema: ID },
    async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const run = await queue.get(request.params.id);
      if (!run) return reply.code(404).send(NONE);
      const file = outputFile?.(run.id);
      reply.header('content-type', 'text/plain; charset=utf-8').header('cache-control', 'no-store');
      if (!file || !existsSync(file)) return reply.send('');
      // Kept with Ansible's colour codes for the run page (AFS-96); as text, plain. The file is
      // bounded (MAX_OUTPUT), so it is read whole.
      const text = stripAnsi(await readFile(file, 'utf8'));
      // AFS-259: a debug run's log point lines are its driver's.
      return reply.send(readsAll(run, me) ? text : outputForReader(text));
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/v1/runs/:id/view',
    { schema: ID },
    async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const run = await queue.get(request.params.id);
      if (!run) return reply.code(404).send(NONE);
      const view = hub?.live(request.params.id) ?? (await queue.view(request.params.id));
      // AFS-259: a debug run's point conditions, log messages and log lines are its driver's.
      return (
        (view && viewForReader(view, run, me)) ??
        reply
          .code(404)
          .send({ error: 'not_found', message: 'The run has not started, or never ran' })
      );
    },
  );

  /**
   * What one host did in one step of the run, from its events: what the canvas shows when a
   * host is picked on a step. Works while the run goes.
   */
  app.get<{ Params: { id: string; node: string; host: string } }>(
    '/api/v1/runs/:id/hosts/:node/:host',
    {
      schema: {
        params: {
          type: 'object',
          properties: { id: text(64, 1), node: text(64, 1), host: text(500, 1) },
          required: ['id', 'node', 'host'],
        },
      },
    },
    async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      if (!(await queue.get(request.params.id))) return reply.code(404).send(NONE);
      const events = await eventsOf(request.params.id);
      return { entries: hostOutput(events, request.params.node, request.params.host) };
    },
  );

  /**
   * AFS-170: what one host did in the whole run, step by step in the order they ran: what the
   * run page opens from its host list.
   */
  app.get<{ Params: { id: string; host: string } }>(
    '/api/v1/runs/:id/hosts/:host',
    {
      schema: {
        params: {
          type: 'object',
          properties: { id: text(64, 1), host: text(500, 1) },
          required: ['id', 'host'],
        },
      },
    },
    async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      const id = request.params.id;
      const host = request.params.host;
      if (!(await queue.get(id))) return reply.code(404).send(NONE);
      // AFS-193: a run of a flow with approvals: segment by segment, each approval the host
      // waited at (and how it was decided) after the segment that ended there.
      const segments = await queue.segments(id);
      const gates = db && segments.length ? await gatesOf(db, id) : [];
      if (!gates.length) return { steps: hostSteps(await eventsOf(id), host) };
      const steps: ReturnType<typeof hostSteps> = [];
      for (const segment of segments) {
        const events = await readFile(join(segment.dir, 'events.jsonl'), 'utf8').catch(() => '');
        steps.push(...hostSteps(events, host));
        for (const gate of gates)
          if (gate.segment === segment.name && gate.hosts?.includes(host))
            steps.push(gateStep(gate));
      }
      return { steps };
    },
  );

  /**
   * Everything about a run as it happens, as server-sent events: `run` (its record, when it
   * changes), `view` (the designer's view, about twice a second while it goes), `output` (new
   * output, with `next`: where to go on from after a reconnect) and `end`. A watcher that comes
   * back with `?from=<next>` gets the output from there.
   */
  app.get<{ Params: { id: string }; Querystring: { from?: number } }>(
    '/api/v1/runs/:id/events',
    {
      schema: {
        ...ID,
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: { from: { type: 'integer', minimum: 0 } },
        },
      },
    },
    async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const id = request.params.id;
      let run = await nameOne(await queue.get(id));
      if (!run) return reply.code(404).send(NONE);
      // AFS-259: someone who does not drive a debug run gets its record, view and output without
      // the points' conditions and log messages, and without the log points' lines.
      const all = readsAll(run, me);
      const reader = run;
      const viewFor = (v: unknown) => viewForReader(v, reader, me);

      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        // A proxy must pass each event on at once, not gather them.
        'x-accel-buffering': 'no',
      });
      let streaming = true;
      const send = (event: string, data: unknown) => {
        if (streaming) raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      const sendView = (v: unknown) => send('view', viewFor(v));
      const file = outputFile?.(id);
      let next = request.query.from ?? 0;
      let sending = Promise.resolve();
      /** The run has ended: what is left of the output goes, a last line without its newline too. */
      let ended = false;
      /** Sends the output written since `next`, one piece after another. */
      const flush = () => {
        sending = sending.then(async () => {
          if (!file || !streaming) return;
          for (;;) {
            const { bytes, last } = await readFrom(file, next, 256 * 1024);
            if (!bytes.length) return;
            // The end of a run that ended goes as it is.
            const asIs = ended && last ? bytes.length : wholeEnd(bytes);
            const lines = bytes.lastIndexOf(0x0a) + 1;
            // A piece of a longer output ends with a line; the newest output goes as it comes.
            // A reader gets whole lines, so no log point line is cut where it would be read.
            const end = all ? (last ? asIs : lines || asIs) : lines || (ended ? asIs : 0);
            if (!end) return;
            const text = bytes.toString('utf8', 0, end);
            next += end;
            send('output', { text: all ? text : outputForReader(text), next });
          }
        });
        return sending;
      };

      send('run', forReader(run, me));
      const view = hub?.live(id) ?? (await queue.view(id));
      if (view) sendView(view);
      // A first look at a long output gets its end, and is told what it does not get.
      if (file && request.query.from === undefined) {
        const size = await stat(file).then(
          (info) => info.size,
          () => 0,
        );
        if (size > FIRST_OUTPUT) {
          // AFS-485: from a line's start, not from inside a letter or a colour code.
          const from = size - FIRST_OUTPUT;
          const { bytes } = await readFrom(file, from, 256 * 1024);
          const line = bytes.indexOf(0x0a) + 1;
          const letter = bytes.findIndex((b) => (b & 0xc0) !== 0x80);
          next = from + (line || Math.max(0, letter));
          send('output', { text: `… ${next} bytes of earlier output are not shown here\n`, next });
        }
      }
      await flush();

      let changed = await queue.changedAt(id);
      let ending = false;
      let unsubscribe: (() => void) | undefined;
      let looking: NodeJS.Timeout | undefined;
      let alive: NodeJS.Timeout | undefined;
      const stop = () => {
        streaming = false;
        unsubscribe?.();
        clearInterval(looking);
        clearInterval(alive);
        streams.delete(raw);
      };
      const finish = async () => {
        if (ending) return;
        ending = true;
        ended = true;
        await flush();
        const last = await queue.view(id);
        if (last) sendView(last);
        send('end', { state: run?.state });
        stop();
        raw.end();
      };
      if (!ACTIVE.includes(run.state as RunState)) {
        await finish();
        return reply;
      }

      streams.add(raw);
      raw.on('close', stop);
      unsubscribe = hub?.subscribe(id, (news: RunNews) => {
        if (news.kind === 'view') sendView(news.view);
        else if (news.kind === 'output') void flush();
      });
      // The record is looked at too: a run another server has, a cancel, a run that ended.
      looking = setInterval(() => {
        void (async () => {
          const at = await queue.changedAt(id);
          if (at === changed) return;
          changed = at;
          run = await nameOne(await queue.get(id));
          if (!run) return finish();
          send('run', forReader(run, me));
          if (!ACTIVE.includes(run.state as RunState)) await finish();
        })().catch(() => undefined);
      }, LOOK_MS);
      alive = setInterval(() => {
        if (streaming) raw.write(': still here\n\n');
      }, KEEP_ALIVE_MS);
      return reply;
    },
  );

  app.get<{
    Querystring: {
      workspace?: string;
      project?: string;
      flow?: string;
      state?: RunState | 'rejected' | 'paused' | 'going' | 'out-of-contact';
      operation?: string;
      by?: string;
      worker?: string;
      q?: string;
      since?: string;
      limit?: number;
      before?: string;
    };
  }>(
    '/api/v1/runs',
    {
      // AFS-408: the operation filter was `config` before 1.4. A client that still sends it is
      // told the new name, before the form check (which would only say "unknown") and before a
      // workspace token's scope check (which, with no operation named, would say "out of scope").
      preValidation: async (request, reply) => {
        if ('config' in (request.query as object))
          return reply.code(400).send({
            error: 'invalid',
            message:
              'The filter config is operation since Ansible Flow Server 1.4: ask ?operation=<id>',
            field: 'config',
          });
      },
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            // AFS-274: a workspace's runs, by its key (or id).
            workspace: text(100, 1),
            project: text(64, 1),
            flow: text(500, 1),
            // AFS-193: and rejected (a failed run decided against); failed leaves those out.
            // AFS-205: and paused (a step-by-step run paused before a step); waiting has them too.
            // AFS-232, AFS-417: and going (every run not ended: queued, running, paused, waiting).
            state: {
              type: 'string',
              enum: [...STATES, 'rejected', 'paused', 'going', 'out-of-contact'],
            },
            // An operation's id: its runs.
            operation: text(64, 1),
            // A login: the runs that person asked for.
            by: text(200, 1),
            // AFS-338: a worker's id or name: the runs it took.
            worker: text(63, 1),
            // AFS-147: words in the flow's name or file, the configuration's, or a login; or #number.
            q: text(200),
            // AFS-356: runs made at or after a time (Home's "Today" links).
            since: text(40, 1),
            limit: { type: 'integer', minimum: 1, maximum: 200 },
            // A time, or where the last page ended: `createdAt,number,id` of its last run.
            before: text(120, 1),
          },
        },
      },
    },
    async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      if (request.query.before && !readBefore(request.query.before))
        return reply.code(400).send({
          error: 'invalid',
          message: "before is a time, or the last run's createdAt,number,id",
          field: 'before',
        });
      if (request.query.since && Number.isNaN(Date.parse(request.query.since)))
        return reply.code(400).send({
          error: 'invalid',
          message: 'since is a time, like 2026-12-08T00:00:00.000Z',
          field: 'since',
        });
      // Only the runs of what this person may see: the filters narrow that, never widen it.
      const access = db ? await accessOf(db, request) : undefined;
      const visible = access?.visible();
      const { workspace: asked, ...filter } = request.query;
      // AFS-499: a token made for one workspace lists that one's, as the queue and approvals do.
      let workspace = me.token?.workspace;
      if (asked) {
        // AFS-274: one the person may not see is not said to be there, as one that does not exist.
        const found = db ? await getWorkspace(db, asked) : undefined;
        if (!found || (access && !access.sees(found.id)))
          return reply
            .code(404)
            .send({ error: 'not_found', message: `There is no workspace ${asked}` });
        workspace = found.id;
      }
      // AFS-253: a debug run's point conditions are its driver's.
      return (
        await named(
          await queue.list({
            ...filter,
            ...(workspace ? { workspace } : {}),
            ...(visible ? { visible } : {}),
          }),
        )
      ).map((r) => forReader(r, me));
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/v1/runs/:id',
    { schema: ID },
    async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const run = await nameOne(await queue.get(request.params.id));
      if (!run) return reply.code(404).send(NONE);
      // AFS-358 (R1E3-2): a queued run (a debug run too) says that it waits and why, so its page
      // says so instead of a step it has not begun.
      const queued =
        run.state === 'queued'
          ? (await queue.queueView().catch(() => [])).find((q) => q.run.id === run.id)
          : undefined;
      const shown = forReader(run, me);
      return queued
        ? { ...shown, waits: { reason: queued.reason, since: queued.waitingSince } }
        : shown;
    },
  );

  /**
   * Stops a run: at once when no worker has it, else at the worker's next heartbeat. Asking
   * again changes nothing and answers with the run as it is; AFS-251: a run that has ended is
   * refused (409), so neither the answer nor the audit says a stop that did not happen.
   */
  app.post<{ Params: { id: string } }>(
    '/api/v1/runs/:id/cancel',
    { schema: ID },
    async (request, reply) => {
      // operator on the run's flow: checked before (api/catalog.ts).
      const me = signedIn(request, reply);
      if (!me) return reply;
      const before = await queue.get(request.params.id);
      if (before && !ACTIVE.includes(before.state))
        return reply.code(409).send({
          error: 'conflict',
          message: `Run #${before.number} has already ended: there is nothing to stop`,
        });
      const run = await queue.cancel(request.params.id, me.login);
      if (!run) return reply.code(404).send(NONE);
      // AFS-28: a run stopped while it waits for approval asks nobody any more.
      if (run.state === 'cancelled' && db)
        for (const gate of await closeGates(db, run.id, me.login)) gateClosed?.(run.id, gate);
      // AFS-147: a run that ended here and now has its view in its record, not a live one.
      if (run.state === 'cancelled') hub?.ended(run.id);
      else hub?.publish(run.id, { kind: 'state' });
      request.log.info(
        { by: me.login, run: run.id, number: run.number, state: run.state },
        run.state === 'cancelled' ? 'Run cancelled' : 'Run asked to stop',
      );
      // AFS-326: named, as the page had it: the page shows this answer in place of what it held.
      return reply.code(202).send((await named([run]))[0]);
    },
  );
}

/**
 * AFS-170: one host's results in each step it ran in, in the order the steps ran. A step is named
 * as its play is ("[key] Title" says Title); its routing tasks are left out, as on the canvas.
 */
/** AFS-193: an approval a host waited at, as a step of what the host did. */
export function gateStep(gate: Gate): { node: string; step: string; entries: OutputEntry[] } {
  const by = gate.decidedByName ?? gate.decidedBy;
  const entry: OutputEntry =
    gate.status === 'waiting'
      ? { task: 'for a decision', status: 'waiting' }
      : gate.status === 'timed out'
        ? { task: 'nobody decided in time', status: 'timed out' }
        : {
            task: by ? `by ${by}` : '',
            status: gate.status === 'cancelled' ? 'run stopped' : gate.status,
            ...(gate.comment ? { msg: gate.comment } : {}),
          };
  return { node: gate.node.id, step: gate.node.title, entries: [entry] };
}

export function hostSteps(
  events: string,
  host: string,
): { node: string; step: string; entries: OutputEntry[] }[] {
  const names = new Map<string, string>();
  const order: string[] = [];
  let playNode: string | null = null;
  for (const line of events.split('\n')) {
    if (!line.trim()) continue;
    let e: { event?: string; node?: string; name?: string; host?: string };
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.event === 'play') {
      playNode = e.node ?? null;
      if (e.node && e.name && !names.has(e.node))
        names.set(e.node, e.name.replace(/^\[[^\]]*\]\s*/, ''));
    }
    const node = e.node ?? playNode;
    if (e.event === 'result' && e.host === host && node && !order.includes(node)) order.push(node);
  }
  return order
    .map((node) => ({
      node,
      step: names.get(node) ?? node,
      entries: hostOutput(events, node, host),
    }))
    .filter((s) => s.entries.length > 0);
}
