// AFS-333 (ADR-0041 §3): what the server asks of a remote worker's jobs besides their lease, and
// the answers, passed through the database (`worker_command`) so any server node may ask and any
// node the worker talks to may take the answer (1.5's HA needs it):
//
//   step     Step, Continue, Pause, Retry or Stop for a step-by-step or debug run; answered with
//            the refusal, if any, and the driver's control (kept with the run)
//   points   new pause points or failure filters; answered as step, nobody waits for it
//   inspect  variables, evaluate or watch at a debug run's pause; the request waits up to 10 s
//   probe    a launch's inventory read on the worker (the launch dialog's hosts); waits up to 30 s
//
// A command row is given to its worker once (`answered_at` is when it was given). Its answer is a
// row of kind `answer` with the id `answer:<command id>`; both go once the answer was read, so a
// pause's variables do not stay in the database. A command nobody took before its wait ended is
// removed: a late worker never carries out a Step its person gave up on.
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { InspectAnswer, StepPause } from '@ansible-flow/core/run/step';
import type { Kysely } from 'kysely';
import { recordAudit } from '../audit/store';
import type { Schema } from '../db/schema';
import type { InventoryAnswer, InventoryQuestion } from '../launch/facts';
import type { Logger } from '../log';
import { serverMeta } from '../meta';
import type { Git } from '../projects/git';
import { keepInspected } from '../runs/debugStore';
import { hide } from '../runs/hide';
import { type Mask, maskAnswer, maskInventory } from '../runs/hideRun';
import { type ProbeSecrets, probeSecretsOf } from '../runs/probes';
import type { RunQueue, StepRecord } from '../runs/queue';
import { type DriveAsk, type InspectAsk, pauseRefusal } from '../runs/stepping';
import { BUILT_IN } from '../runs/targets';
import type { MasterKey } from '../secrets/masterKey';
import { JobRefused } from './jobs';

/** How long a step command and an inspect wait for the worker's answer. */
export const ANSWER_MS = 10_000;
/** How long the launch dialog's inventory waits for a worker (ADR-0041 §3). */
export const PROBE_MS = 30_000;
/** How often a wait looks at the database for what another node took. */
const POLL_MS = 100;

type Worker = { id: string; name: string };

/** What a worker answers to `step` and `points`. */
export interface DriveAnswer {
  error?: string;
  paused?: boolean;
  control?: StepRecord['control'];
}

/** What a worker answers to `inspect`: the run's answer and the pause it is about. */
export interface InspectReply {
  answer: InspectAnswer;
  pause?: { id: string; node: string; play?: string };
}

export interface WorkerCommandsDeps {
  db: Kysely<Schema>;
  queue: RunQueue;
  git: Git;
  key: MasterKey;
  log: Logger;
  /** Masks a run's text with the secrets this node sent its worker (when it was this node). */
  mask: (run: string) => Mask;
}

const answerId = (id: string) => `answer:${id}`;
const secretsId = (id: string) => `secrets:${id}`;

export class WorkerCommands {
  /** Wakes this node's long polls and waits at once; other nodes find rows within POLL_MS. */
  private readonly bell = new EventEmitter();
  /** The credential values sent for a probe, to mask its answer (in memory, this node). */
  private readonly probeHidden = new Map<string, string[]>();

  constructor(private readonly deps: WorkerCommandsDeps) {
    this.bell.setMaxListeners(0);
  }

  /** A command for a worker, given at its next `commands` call. */
  async send(worker: string, run: string | null, kind: string, body: unknown): Promise<string> {
    const id = randomUUID();
    await this.deps.db
      .insertInto('worker_command')
      .values({
        id,
        worker_id: worker,
        run_id: run,
        kind,
        body_json: JSON.stringify(body),
        at: new Date().toISOString(),
        answered_at: null,
      })
      .execute();
    this.bell.emit(`worker:${worker}`);
    return id;
  }

  /** Resolves when a command for the worker may be waiting, or after `ms`. */
  waitFor(worker: string, ms: number): Promise<void> {
    return this.ring(`worker:${worker}`, ms);
  }

  private ring(name: string, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.bell.off(name, done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.bell.on(name, done);
    });
  }

  /** The answer to a command, waited for up to `ms`; both rows go once it is read. */
  private async answerOf<T>(id: string, ms: number): Promise<T | undefined> {
    const until = Date.now() + ms;
    for (;;) {
      const row = await this.deps.db
        .selectFrom('worker_command')
        .select('body_json')
        .where('id', '=', answerId(id))
        .executeTakeFirst();
      if (row) {
        await this.drop(id);
        return row.body_json ? (JSON.parse(row.body_json) as T) : undefined;
      }
      const left = until - Date.now();
      if (left <= 0) {
        await this.drop(id);
        return undefined;
      }
      await this.ring(answerId(id), Math.min(POLL_MS, left));
    }
  }

  private async drop(id: string): Promise<void> {
    await this.deps.db
      .deleteFrom('worker_command')
      .where('id', 'in', [id, answerId(id)])
      .execute()
      .catch(() => undefined);
  }

  /** The command a worker answers, when it is that worker's and not answered yet. */
  private async commandOf(worker: Worker, id: string, kinds: string[]) {
    const row = await this.deps.db
      .selectFrom('worker_command')
      .selectAll()
      .where('id', '=', id)
      .where('worker_id', '=', worker.id)
      .executeTakeFirst();
    if (!row || !kinds.includes(row.kind))
      throw new JobRefused(409, 'not_asked', 'No such request for this worker: it may have ended');
    return row;
  }

  /**
   * A worker's answer to a command about one of its runs (it comes in the run's event batch):
   * kept for whoever waits, and what is kept with the run is kept now (a step's control, what a
   * pause showed), on whichever node took it.
   */
  async answer(worker: Worker, run: string, id: string, body: unknown): Promise<void> {
    const command = await this.commandOf(worker, id, ['step', 'points', 'inspect']).catch(
      () => undefined,
    );
    // Asked of another run, or given up on: nothing waits for it.
    if (!command || command.run_id !== run) return;
    const asked = command.body_json
      ? (JSON.parse(command.body_json) as Record<string, unknown>)
      : {};
    let kept = body;
    if (command.kind === 'inspect') {
      const reply = body as InspectReply;
      // The run masked it; the server masks again with the values it sent.
      const answer = maskAnswer(reply.answer ?? {}, this.deps.mask(run));
      kept = { ...reply, answer };
      await keepInspected(
        this.deps.db,
        run,
        asked as unknown as InspectAsk,
        reply.pause,
        answer,
      ).catch((e) => this.deps.log.warn({ err: e, run }, 'What a pause showed was not kept'));
    } else {
      const reply = body as DriveAnswer;
      const pointsBy = typeof asked.login === 'string' && asked.points ? asked.login : undefined;
      if (reply.control)
        await this.deps.queue.keepControl(run, reply.control, pointsBy).catch(() => undefined);
      // Nobody waits for new points: their answer is not kept.
      if (command.kind === 'points') {
        await this.drop(id);
        return;
      }
    }
    await this.keepAnswer(worker, run, id, kept);
  }

  private async keepAnswer(worker: Worker, run: string | null, id: string, body: unknown) {
    const now = new Date().toISOString();
    await this.deps.db
      .insertInto('worker_command')
      .values({
        id: answerId(id),
        worker_id: worker.id,
        run_id: run,
        kind: 'answer',
        body_json: JSON.stringify(body),
        at: now,
        answered_at: now,
      })
      .onConflict((oc) => oc.column('id').doNothing())
      .execute();
    this.bell.emit(answerId(id));
  }

  /** The remote worker a run is on, when it started there: undefined for the server's own. */
  private async remoteRun(id: string) {
    const run = await this.deps.queue.get(id);
    if (!run?.ranOn || run.ranOn.id === BUILT_IN || run.state !== 'running' || !run.startedAt)
      return undefined;
    return { run, worker: run.ranOn };
  }

  /**
   * Step, Continue, Pause, Retry or Stop, or new pause points, for a run on a remote worker:
   * undefined when it is not on one. A command waits for the worker's answer; points do not.
   */
  async drive(id: string, ask: DriveAsk, by: string): Promise<DriveAnswer | undefined> {
    const on = await this.remoteRun(id);
    if (!on) return undefined;
    const paused = !!(on.run.pausedBefore || on.run.pausedAfter);
    // The run's output says who went on by name, as on the server.
    const name = await this.deps.queue.personName(by).catch(() => by);
    const body = { ...ask, by: name, login: by };
    if (!ask.command) {
      await this.send(on.worker.id, id, 'points', body);
      return { paused };
    }
    // The worker holds the run and checks the pause named. One of another version finishes its runs
    // without knowing of it: the server then goes by the view it kept.
    if (ask.pause && !(await this.checksPause(on.worker.id))) {
      const view = (await this.deps.queue.view(id)) as
        | { step?: { paused?: StepPause } }
        | undefined;
      const moved = pauseRefusal(ask.command, ask.pause, view?.step?.paused);
      if (moved) return { error: moved, paused };
    }
    const sent = await this.send(on.worker.id, id, 'step', body);
    const got = await this.answerOf<DriveAnswer>(sent, ANSWER_MS);
    if (!got)
      return {
        error: `${on.worker.name} did not answer within ${ANSWER_MS / 1000} seconds: it may be out of contact. Stop on the run's page stops the run when it is back`,
        paused,
      };
    return { ...(got.error ? { error: got.error } : {}), paused: got.paused ?? paused };
  }

  /** Whether a worker is of this server's version: it checks the pause a command names itself. */
  private async checksPause(worker: string): Promise<boolean> {
    const row = await this.deps.db
      .selectFrom('worker')
      .select('version')
      .where('id', '=', worker)
      .executeTakeFirst();
    return row?.version === serverMeta().version;
  }

  /** A question to a debug run paused on a remote worker; undefined when it is not on one. */
  async inspect(id: string, ask: InspectAsk): Promise<InspectAnswer | undefined> {
    const on = await this.remoteRun(id);
    if (!on) return undefined;
    const sent = await this.send(on.worker.id, id, 'inspect', ask);
    const got = await this.answerOf<InspectReply>(sent, ANSWER_MS);
    if (!got)
      return {
        error: `${on.worker.name} did not answer within ${ANSWER_MS / 1000} seconds: it may be out of contact`,
      };
    return got.answer;
  }

  /**
   * The launch dialog's inventory, read on a remote worker (it waits up to 30 s). Secret inputs
   * are not sent; the worker fetches the commit's files and the credentials the inventory needs
   * with the request's id.
   */
  async probe(worker: Worker, q: InventoryQuestion): Promise<InventoryAnswer> {
    const { secretInputs, via: _via, ...rest } = q;
    const hidden = new Set(secretInputs ?? []);
    const inputs = Object.fromEntries(Object.entries(q.inputs).filter(([n]) => !hidden.has(n)));
    const id = await this.send(worker.id, null, 'probe', { question: { ...rest, inputs } });
    const got = await this.answerOf<{ answer?: InventoryAnswer }>(id, PROBE_MS);
    this.probeHidden.delete(id);
    await this.drop(secretsId(id));
    if (got?.answer) return { ...got.answer, worker: worker.name };
    const why = `${worker.name} did not read the inventory within ${PROBE_MS / 1000} seconds: it may be busy or out of contact`;
    return {
      factsError: why,
      ...(q.groups ? { groups: [], groupHosts: {}, groupsError: why } : {}),
      environment: q.image,
      worker: worker.name,
    };
  }

  /** The question of a probe the worker was given and has not answered. */
  async probeQuestion(worker: Worker, id: string): Promise<InventoryQuestion> {
    const row = await this.commandOf(worker, id, ['probe']);
    const answered = await this.deps.db
      .selectFrom('worker_command')
      .select('id')
      .where('id', '=', answerId(id))
      .executeTakeFirst();
    if (answered || !row.answered_at || Date.now() - Date.parse(row.at) > 2 * PROBE_MS)
      throw new JobRefused(409, 'not_asked', 'This inventory request has ended');
    return (JSON.parse(row.body_json ?? '{}') as { question: InventoryQuestion }).question;
  }

  /** The repository at the probe's commit, as a tar.gz. */
  async probeSnapshot(worker: Worker, id: string): Promise<NodeJS.ReadableStream> {
    const q = await this.probeQuestion(worker, id);
    return this.deps.git.archive(q.project, q.commit);
  }

  /**
   * What the probe's inventory needs of its credentials, once per request. Audited by name
   * (`worker.probe-secrets`), never the values.
   */
  async probeSecrets(worker: Worker, id: string): Promise<ProbeSecrets> {
    const { db, key, log } = this.deps;
    const q = await this.probeQuestion(worker, id);
    const marked = await db
      .insertInto('worker_command')
      .values({
        id: secretsId(id),
        worker_id: worker.id,
        run_id: null,
        kind: 'secrets',
        body_json: JSON.stringify({ probe: id }),
        at: new Date().toISOString(),
        answered_at: new Date().toISOString(),
      })
      .onConflict((oc) => oc.column('id').doNothing())
      .executeTakeFirst();
    if (Number(marked.numInsertedOrUpdatedRows ?? 0) !== 1)
      throw new JobRefused(409, 'sent', 'The credentials of this request were sent already');
    const got = await probeSecretsOf(db, key, log)(q);
    this.probeHidden.set(
      id,
      [...Object.values(got.vars.processEnv), ...(got.signIn ? [got.signIn.password] : [])].filter(
        (v) => v.length >= 4,
      ),
    );
    const names = q.credentials.length
      ? await db.selectFrom('credential').select('name').where('id', 'in', q.credentials).execute()
      : [];
    await recordAudit(db, {
      actor: null,
      source: 'server',
      action: 'worker.probe-secrets',
      object: { type: 'worker', id: worker.id, name: worker.name },
      result: 'ok',
      detail: { project: q.project, credentials: names.map((n) => n.name) },
    }).catch(() => undefined);
    return got;
  }

  /** The worker's answer to a probe: masked again with what was sent, kept for who waits. */
  async probeAnswer(worker: Worker, id: string, answer: InventoryAnswer): Promise<void> {
    await this.probeQuestion(worker, id);
    const values = this.probeHidden.get(id);
    const masked = values?.length ? maskInventory(answer, (t) => hide(t, values)) : answer;
    await this.keepAnswer(worker, null, id, { answer: masked });
  }

  /**
   * A job left its worker: the commands nobody took go (the secrets marker stays). Answers are
   * left to whoever waits for them (they read and remove them, or remove them at their wait's
   * end); an answer that comes after its command went is not kept.
   */
  async forget(run: string): Promise<void> {
    await this.deps.db
      .deleteFrom('worker_command')
      .where('run_id', '=', run)
      .where('kind', 'in', ['step', 'points', 'inspect'])
      .execute()
      .catch(() => undefined);
  }
}

type Question = Omit<InventoryQuestion, 'image'> & { image?: string };

/**
 * AFS-333 (ADR-0041 §3): the launch dialog's inventory is read where the configuration's runs
 * would run: on the first of its targets with a worker online, the server's own probe when that
 * is the built-in worker. None online: said so, nothing is read.
 */
export function inventoryReader(
  queue: RunQueue,
  remote: WorkerCommands,
  local: (q: Question) => Promise<InventoryAnswer>,
  defaultImage: () => Promise<string>,
): (q: Question) => Promise<InventoryAnswer> {
  return async (q) => {
    const on = await queue.probeWorkerFor(q.config, q.project, q.image).catch(() => undefined);
    if (on && !on.builtIn)
      return remote.probe(on, { ...q, image: q.image ?? (await defaultImage()) });
    if (!on && q.config) {
      const why = "No worker of this operation's targets is online to read its inventory";
      return {
        factsError: why,
        ...(q.groups ? { groups: [], groupHosts: {}, groupsError: why } : {}),
        environment: q.image ?? '',
      };
    }
    return local(q);
  };
}
