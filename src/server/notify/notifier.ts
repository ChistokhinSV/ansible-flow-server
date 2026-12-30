// Notifications (AFS-29): what happens is told to whom it concerns.
//   approval.waiting       a run waits at an approval: its approvers (as the approval names them,
//                          else who holds the approve grant), and whom the approval's notify names
//   approval.decided       approved, rejected or timed out: who launched the run, and the notify list
//   run.ended              as an operation says: when its runs fail, or whenever they end
//   certificate.expiring   the server certificate nears its end: the administrators, once per step
//   stream.failing         an event stream sent nothing for 15 minutes: the administrators, once per spell
//   worker.offline         a worker sent no heartbeat for 10 minutes: the administrators, once per outage
//   run.out-of-contact     a run's remote worker fell silent: who launched it and the flow's operators, once
//   schedule.refused       a schedule's real run was refused for its scenarios: the schedule's owner
// Events are written to the outbox (store.ts) and sent from there by the channels, with tries again
// on failures that can pass. What happens never waits for its notification, and never fails
// because of one: an error here is logged.

import type { Kysely } from 'kysely';
import type { ActionReply } from '../actions/types';
import { grantedDecides, waitingHosts, wouldDecide } from '../approvals/gates';
import type { LaunchedThrough } from '../approvals/shapers';
import { type AbsentHost, absentWords, type Gate, throughWords } from '../approvals/types';
import type { Schema } from '../db/schema';
import type { Logger } from '../log';
import type { CommitsLost, LostWaits } from '../projects/lostTypes';
import { type LostReason, type LostReport, lostWords, placeWords } from '../runs/contact';
import { countsText, type OutcomeCount } from '../runs/counts';
import { summaryPlain } from '../runs/summaries';
import { STATE_WORDS } from '../runs/words';
import type { CertificateInfo } from '../tls/certificates';
import type { Channel, Message } from './channels';
import { tellCommitsLost } from './commitsLost';
import { saidWhy, tell, tellAdministrators, untoldWords } from './instead';
import { type NotLaunched, tellNotLaunched } from './notLaunched';
import {
  adminContacts,
  approverContacts,
  contactsOfNames,
  eachOnce,
  launcherContacts,
  operatorContacts,
  placesOf,
  untoldNames,
} from './recipients';
import { replyTarget } from './replies';
import { smtpSettings } from './settings';
import {
  dueTargets,
  enqueue,
  getDelivery,
  markFailed,
  markSent,
  type Outgoing,
  pruneDeliveries,
  shownTarget,
  type Taken,
  takeDue,
} from './store';
import type { ChannelKind, Delivery, EventKind, RunNotify } from './types';

type Db = Kysely<Schema>;

/** The days before a certificate's end at which administrators are told; then once it ended. */
export const CERTIFICATE_STEPS = [30, 14, 7, 3, 1];

export interface NotifierOptions {
  /** Where links point (AFS_PUBLIC_URL); without it messages carry no links. */
  publicUrl?: string;
  /** Sent and given-up messages are kept this many days. */
  keepDays: number;
  /** How often the outbox is looked at. */
  everyMs?: number;
}

/** A time as a message says it: `2026-11-13 21:26 UTC` (the payload keeps the exact time). */
const readable = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

/** AFS-498: how many places are sent to at once; the rest follow as these are done. */
const LINES = 20;

interface RunFacts {
  id: string;
  number: number;
  state: string;
  mode: string;
  flowFile: string;
  flowName: string;
  configId: string | null;
  configName: string | null;
  requestedBy: string;
  requestedLogin: string;
  /** AFS-493: who else decided what it does, and the signed link it came by. */
  through: LaunchedThrough & { schedule?: string };
  /** AFS-146: who launched it, by display name (the login when they have none). */
  requestedName: string;
  /** The inputs, secret-looking values as ***. */
  inputs: Record<string, unknown>;
  error: string | null;
  project: { id: string; key: string; name: string };
  workspace: { id: string; key: string; name: string };
  /** AFS-232: a failed run whose approval was rejected or not decided in time, as the pages say. */
  against?: 'rejected' | 'timed out';
  /** AFS-407: its hosts counted by where they ended, once it ended and they were counted. */
  counts?: OutcomeCount[];
}

/** AFS-232: how a run ended in words: a rejected one reads rejected, as on its page. */
const endedWords = (run: RunFacts): string =>
  run.state === 'failed' && run.against === 'rejected'
    ? 'rejected'
    : run.state === 'failed' && run.against === 'timed out'
      ? 'not decided in time'
      : (ENDED_WORDS[run.state] ?? run.state);

/** AFS-571: what a check run is, in every message of one: a mail alone read as a real upgrade. */
const isCheck = (run: RunFacts) => run.mode !== 'real';
const CHECK_LINE =
  "It was a check run (Ansible's check mode): it shows what would change. Only steps set to run even in a check did anything.";
/** Where its hosts ended; of a check these are the ends they would come to. */
const hostsLine = (run: RunFacts): string[] =>
  run.counts?.length
    ? [`${isCheck(run) ? 'Hosts, in the check only' : 'Hosts'}: ${countsText(run.counts)}.`]
    : [];

/** AFS-312: a decided approval's mail subject starts with what was decided. */
const DECIDED_SUBJECT: Record<string, string> = {
  approved: 'Approved',
  rejected: 'Rejected',
  'timed out': 'Not decided in time',
};
const ENDED = new Set(['succeeded', 'failed', 'cancelled', 'lost']);
const UNSUCCESSFUL = new Set(['failed', 'lost']);
/** AFS-143: how a run ended, in the words the pages use. */
const ENDED_WORDS = STATE_WORDS;

/** The name people launch it by: the flow's own may say nothing to who decides. */
const operationLine = (run: { configName?: string | null }) =>
  run.configName ? [`Operation: ${run.configName}.`] : [];

/** AFS-571: the devices an approval's mail names as not there, the first 20. */
const absentLines = (absent: readonly AbsentHost[]): string[] =>
  absent.length
    ? [
        `Did not get to this approval (${absent.length}):`,
        ...absent.slice(0, 20).map((h) => `  ${absentWords(h)}`),
        ...(absent.length > 20 ? [`  and ${absent.length - 20} more`] : []),
      ]
    : [];

export class Notifier {
  private readonly channels: Map<ChannelKind, Channel>;
  private timer: NodeJS.Timeout | undefined;
  private going: Promise<void> = Promise.resolve();
  /**
   * AFS-498: the places being sent to now, one message after another each. A receiver that hangs
   * holds up its own messages and nobody else's.
   */
  private readonly lines = new Map<string, Promise<void>>();
  /** Work started by events: a server that stops waits for it. */
  private readonly pending = new Set<Promise<unknown>>();
  private stopped = false;
  /** AFS-332: how far a lost run got, per host (runs/contactRoutes.ts), for run.ended. */
  lostReport?: (runId: string) => Promise<
    | {
        report?: LostReport;
        lost?: {
          reason: LostReason;
          by?: string;
          worker?: string;
          lastContact?: string;
        };
      }
    | undefined
  >;

  /** AFS-571: the devices that did not get to a waiting approval (approvals/notHere.ts). */
  notHere?:
    | ((gate: Pick<Gate, 'run' | 'status' | 'hosts' | 'node'>) => Promise<AbsentHost[]>)
    | undefined;

  constructor(
    private readonly db: Db,
    channels: Channel[],
    private readonly log: Logger,
    private readonly options: NotifierOptions,
  ) {
    this.channels = new Map(channels.map((c) => [c.kind, c]));
  }

  start(): void {
    this.timer = setInterval(() => void this.deliver(), this.options.everyMs ?? 10_000);
    this.timer.unref();
    void this.deliver();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    await Promise.allSettled([...this.pending]);
    await this.going;
    await Promise.allSettled([...this.lines.values()]);
    await this.going;
  }

  /** Resolves once the events told so far are written and what was due is sent (for tests). */
  async idle(): Promise<void> {
    do {
      await Promise.allSettled([...this.pending]);
      await this.going;
      await Promise.allSettled([...this.lines.values()]);
    } while (this.pending.size || this.lines.size);
    await this.going;
  }

  /** Begins to send what is due; each place's messages go out on their own. */
  deliver(): Promise<void> {
    this.going = this.going
      .then(() => this.sendDue())
      .catch((e) => {
        this.log.error({ err: e }, 'Sending notifications failed');
      });
    return this.going;
  }

  private async sendDue(): Promise<void> {
    if (this.stopped) return;
    const room = LINES - this.lines.size;
    if (room <= 0) return;
    for (const target of await dueTargets(this.db, [...this.lines.keys()], room)) {
      const line = this.sendTo(target)
        .catch((e) => {
          this.log.error({ err: e }, 'Sending notifications failed');
          return false;
        })
        .then((more) => {
          this.lines.delete(target);
          // What came for this place as its last message went, and places that found no room.
          if (more) void this.deliver();
        });
      this.lines.set(target, line);
    }
  }

  /**
   * Sends one place its messages, in the order they fell due. Each is taken as its turn comes: one
   * taken early would fall due again, and go out twice, while the ones before it hang. Resolves
   * with whether any was sent.
   */
  private async sendTo(target: string): Promise<boolean> {
    let any = false;
    while (!this.stopped) {
      const [taken] = await takeDue(this.db, 1, new Date(), target);
      if (!taken) break;
      any = true;
      await this.sendOne(taken);
    }
    return any;
  }

  private async sendOne(taken: Taken): Promise<void> {
    const channel = this.channels.get(taken.channel);
    const sent = channel
      ? await channel
          .send(taken.target, taken.message, { id: taken.id, event: taken.event })
          .catch((e: unknown): { ok: false; retry: boolean; error: string } => ({
            ok: false,
            retry: true,
            error: (e as Error).message?.slice(0, 300) ?? 'unknown error',
          }))
      : { ok: false as const, retry: false, error: `No ${taken.channel} channel` };
    if (sent.ok) return markSent(this.db, taken.id);
    // A test is tried once: whoever sent it reads the answer now, not in hours.
    const next = await markFailed(this.db, taken, sent.error, sent.retry && taken.event !== 'test');
    // Never the target in full: a webhook's address can be its secret.
    this.log.warn(
      {
        delivery: taken.id,
        event: taken.event,
        channel: taken.channel,
        to: shownTarget(taken.channel, taken.target),
        attempt: taken.attempts,
        why: sent.error,
      },
      next === 'retry'
        ? 'A notification was not sent: it is tried again'
        : 'A notification was given up on',
    );
  }

  /** Removes sent and given-up messages past their keeping. */
  async prune(): Promise<number> {
    return pruneDeliveries(this.db, this.options.keepDays);
  }

  /** Runs an event's work in the background: logged when it fails, waited for by stop(). */
  private track(what: string, work: () => Promise<unknown>): void {
    if (this.stopped) return;
    const p = work()
      .then(() => this.deliver())
      .catch((e) => this.log.error({ err: e, event: what }, 'A notification could not be made'));
    this.pending.add(p);
    void p.finally(() => this.pending.delete(p));
  }

  private link(path: string): string | undefined {
    return this.options.publicUrl ? `${this.options.publicUrl}${path}` : undefined;
  }

  private async runFacts(id: string): Promise<RunFacts | undefined> {
    const row = await this.db
      .selectFrom('run')
      .innerJoin('project', 'project.id', 'run.project_id')
      .innerJoin('workspace', 'workspace.id', 'project.workspace_id')
      .leftJoin('schedule', 'schedule.id', 'run.schedule_id')
      .select([
        'run.id',
        'run.schedule_id',
        'schedule.name as schedule_name',
        'run.number',
        'run.state',
        'run.mode',
        'run.flow_file',
        'run.flow_name',
        'run.config_id',
        'run.config_name',
        'run.requested_by',
        'run.requested_login',
        'run.shaped_by_json',
        'run.inputs_shown_json',
        'run.error',
        'run.outcome_counts_json',
        'project.id as project_id',
        'project.key as project_key',
        'project.name as project_name',
        'workspace.id as workspace_id',
        'workspace.key as workspace_key',
        'workspace.name as workspace_name',
      ])
      .where('run.id', '=', id)
      .executeTakeFirst();
    if (!row) return undefined;
    const person = await this.db
      .selectFrom('user_account')
      .select('name')
      .where('id', '=', row.requested_by)
      .executeTakeFirst();
    let inputs: Record<string, unknown> = {};
    try {
      inputs = JSON.parse(row.inputs_shown_json) as Record<string, unknown>;
    } catch {
      // No inputs to tell.
    }
    const against =
      row.state === 'failed'
        ? (
            await this.db
              .selectFrom('run_gate')
              .select('status')
              .where('run_id', '=', row.id)
              .where('status', 'in', ['rejected', 'timed out'])
              .orderBy('decided_at', 'desc')
              .executeTakeFirst()
          )?.status
        : undefined;
    return {
      ...(against === 'rejected' || against === 'timed out' ? { against } : {}),
      id: row.id,
      number: row.number,
      state: row.state,
      mode: row.mode,
      flowFile: row.flow_file,
      flowName: row.flow_name,
      configId: row.config_id,
      configName: row.config_name,
      requestedBy: row.requested_by,
      requestedLogin: row.requested_login,
      through: {
        ...(row.shaped_by_json ? (JSON.parse(row.shaped_by_json) as LaunchedThrough) : {}),
        ...(row.schedule_id ? { schedule: row.schedule_name ?? '' } : {}),
      },
      requestedName: person?.name || row.requested_login,
      inputs,
      error: row.error,
      ...(row.outcome_counts_json
        ? { counts: JSON.parse(row.outcome_counts_json) as OutcomeCount[] }
        : {}),
      project: { id: row.project_id, key: row.project_key, name: row.project_name },
      workspace: { id: row.workspace_id, key: row.workspace_key, name: row.workspace_name },
    };
  }

  /** A run as a payload carries it: what it is, never its inputs. */
  private runPayload(run: RunFacts) {
    const link = this.link(`/runs/${run.id}`);
    return {
      id: run.id,
      number: run.number,
      state: run.state,
      mode: run.mode,
      flow: { file: run.flowFile, name: run.flowName },
      project: run.project,
      workspace: run.workspace,
      ...(run.configName ? { operation: run.configName } : {}),
      requestedBy: run.requestedLogin,
      // AFS-232: a run ended by a rejection says so beside its state.
      ...(run.against ? { decidedAgainst: run.against } : {}),
      ...(run.error && run.state !== 'succeeded' ? { error: run.error } : {}),
      // AFS-407: where its hosts ended, counted once each.
      ...(run.counts ? { counts: run.counts } : {}),
      ...(link ? { link } : {}),
    };
  }

  private envelope(kind: EventKind, extra: Record<string, unknown>) {
    return {
      event: kind,
      at: new Date().toISOString(),
      server: this.options.publicUrl ?? null,
      ...extra,
    };
  }

  // AFS-143: a run as the pages name it (flow #number), its workspace and project by name.
  private where(run: RunFacts) {
    return `${isCheck(run) ? 'The check run ' : ''}${run.flowName} #${run.number} (${run.workspace.name} / ${run.project.name})`;
  }

  /** Who a waiting approval asks (its approvers), and who it tells (its notify list). */
  private async asked(run: RunFacts, approval: { approvers?: string[]; notify?: string[] }) {
    const self = await this.db
      .selectFrom('workspace')
      .select('self_approve')
      .where('id', '=', run.workspace.id)
      .executeTakeFirst();
    const selfApprove = self?.self_approve === 1;
    // AFS-493: nor is who changed what it does.
    const behind = [
      { id: run.requestedBy, login: run.requestedLogin },
      ...(run.through.changedBy ?? []),
    ];
    // Who launched the run is not asked when they may not decide it (no self-approval).
    const approvers = approval.approvers?.length
      ? (
          await contactsOfNames(this.db, approval.approvers, {
            workspace: run.workspace.id,
            project: run.project.id,
            flowFile: run.flowFile,
          })
        ).filter((c) => selfApprove || !behind.some((b) => b.login === c.label))
      : await approverContacts(
          this.db,
          { workspace: run.workspace.id, project: run.project.id, flowFile: run.flowFile },
          selfApprove ? [] : behind.map((b) => b.id),
        );
    // AFS-145: a flow's approval lists, like a configuration's, reach only who may see the flow.
    const told = await contactsOfNames(this.db, approval.notify ?? [], {
      workspace: run.workspace.id,
      project: run.project.id,
      flowFile: run.flowFile,
    });
    // AFS-211: "who does not decide it" only of a launcher who would otherwise be asked.
    const launcherLeftOut =
      !selfApprove &&
      (await wouldDecide(
        this.db,
        approval.approvers ?? [],
        { workspace: run.workspace.id, project: run.project.id, flowFile: run.flowFile },
        run.requestedBy,
      ).catch(() => false));
    const place = {
      workspace: run.workspace.id,
      project: run.project.id,
      flowFile: run.flowFile,
    };
    const granted = await grantedDecides(
      this.db,
      approval.approvers ?? [],
      place,
      selfApprove ? [] : behind.map((b) => b.id),
    );
    // AFS-571: when nobody but an administrator can decide it, or none of those who can is told, the
    // administrators are asked. Who may decide is the same as before.
    const admins =
      granted && placesOf(approvers).length
        ? []
        : (await adminContacts(this.db)).filter(
            (c) => selfApprove || !behind.some((b) => b.login === c.label),
          );
    return { approvers, told, admins, granted, launcherLeftOut };
  }

  /** Tells those `asked` found; an approval nobody hears of would wait until its time runs out. */
  private async tellAsked(
    run: RunFacts,
    approval: { approvers?: string[]; notify?: string[] },
    asked: Awaited<ReturnType<Notifier['asked']>>,
    event: { kind: 'approval.waiting' | 'approval.decided'; message: Message },
  ): Promise<void> {
    const { approvers, told, granted } = asked;
    const to = placesOf([...approvers, ...told]);
    if (to.length) await enqueue(this.db, { ...event, run: run.id }, to);
    if (granted && placesOf(approvers).length) return;
    const place = {
      workspace: run.workspace.id,
      project: run.project.id,
      flowFile: run.flowFile,
    };
    const names = eachOnce(approval.approvers ?? []);
    const untold = await untoldNames(this.db, names, place);
    const missing = names.length
      ? untoldWords(
          names.map(
            (n) => untold.find((u) => u.name === n) ?? { name: n, why: 'may not decide it' },
          ),
        )
      : granted
        ? 'those with Approve on this flow have no address'
        : 'nobody else has Approve on this flow';
    const named = names.length > 0 || !!approval.notify?.length;
    const mail = named || !!(await smtpSettings(this.db));
    const admins = placesOf(asked.admins).filter((p) => mail || p.channel !== 'email');
    if (admins.length)
      await enqueue(
        this.db,
        {
          ...event,
          message: saidWhy(
            event.message,
            `You get this as an administrator: nobody else can both decide it and be told (${missing}).`,
          ),
          run: run.id,
        },
        admins.filter(
          (a) =>
            !to.some(
              (p) => p.channel === a.channel && p.target.toLowerCase() === a.target.toLowerCase(),
            ),
        ),
      );
    else if (!to.length)
      await tell(this.db, { ...event, run: run.id }, [], {
        place,
        owner: run.requestedBy,
        missing,
        named,
      });
  }

  /**
   * AFS-185: the run stopped while its approval waited: who was asked is told it no longer
   * waits, so nobody goes to decide a run that has ended.
   */
  approvalCancelled(runId: string, gateId: string): void {
    this.track('approval.decided', async () => {
      const run = await this.runFacts(runId);
      const gate = await this.db
        .selectFrom('run_gate')
        .selectAll()
        .where('id', '=', gateId)
        .executeTakeFirst();
      if (!run || !gate || gate.status !== 'cancelled') return;
      const approval = (gate.approval_json ? JSON.parse(gate.approval_json) : {}) as {
        approvers?: string[];
        notify?: string[];
      };
      const asked = await this.asked(run, approval);
      const by = gate.decided_by
        ? ((
            await this.db
              .selectFrom('user_account')
              .select('name')
              .where('login', '=', gate.decided_by)
              .executeTakeFirst()
          )?.name ?? gate.decided_by)
        : undefined;
      const link = this.link(`/runs/${run.id}`);
      const lines = [
        `"${gate.title}" of ${this.where(run)} no longer waits for a decision: the run was stopped${by ? ` by ${by}` : ''}.`,
        ...operationLine(run),
        'Nothing is left to decide.',
        ...(link ? [link] : []),
      ];
      const message: Message = {
        subject: `Approval no longer waits: ${gate.title} - ${run.flowName} #${run.number}`,
        text: lines.join('\n'),
        payload: this.envelope('approval.decided', {
          run: this.runPayload(run),
          approval: {
            node: { id: gate.node_id, key: gate.node_key, title: gate.title },
            status: gate.status,
            ...(gate.decided_by ? { decidedBy: gate.decided_by } : {}),
            ...(gate.decided_at ? { decidedAt: gate.decided_at } : {}),
          },
          ...(link ? { link } : {}),
        }),
      };
      await this.tellAsked(run, approval, asked, { kind: 'approval.decided', message });
    });
  }

  /** A run waits at an approval: its approvers are asked. */
  approvalWaiting(runId: string, gateId: string): void {
    this.track('approval.waiting', async () => {
      const run = await this.runFacts(runId);
      const gate = await this.db
        .selectFrom('run_gate')
        .selectAll()
        .where('id', '=', gateId)
        .executeTakeFirst();
      if (!run || !gate) return;
      const approval = (gate.approval_json ? JSON.parse(gate.approval_json) : {}) as {
        approvers?: string[];
        notify?: string[];
        message?: string;
        intent?: string;
        summary?: string;
        next?: Gate['next'];
      };
      // AFS-571: without a timeout path of its own the run takes the rejected one.
      const after = approval.next?.timeout ?? approval.next?.rejected;
      const asked = await this.asked(run, approval);
      // AFS-395: what the flow found for the approvers, as text (a mail shows no HTML of it).
      const found = approval.summary ? summaryPlain(approval.summary) : '';
      // AFS-193: what is decided: the approval's message (else its step's intent) and the hosts.
      // AFS-421: the message may be Markdown with HTML now: as text, as the summary is.
      const about =
        (approval.message?.trim() ? summaryPlain(approval.message) : '') || approval.intent?.trim();
      const hosts = waitingHosts(gate.carried_json, gate.node_key) ?? [];
      const shownHosts =
        hosts.length > 20
          ? `${hosts.slice(0, 20).join(', ')} and ${hosts.length - 20} more`
          : hosts.join(', ');
      const absent =
        (await this.notHere?.({
          run: run.id,
          status: 'waiting',
          hosts,
          node: { id: gate.node_id, key: gate.node_key, title: gate.title },
        }).catch(() => undefined)) ?? [];
      const link = this.link(`/runs/${run.id}`);
      // AFS-146: what the approver needs to decide: the run's inputs (secrets as ***), and
      // whether it changes anything.
      const inputs = Object.entries(run.inputs).map(
        ([name, value]) =>
          `  ${name} = ${(typeof value === 'string' ? value : JSON.stringify(value)).slice(0, 200)}`,
      );
      const lines = [
        `${this.where(run)} waits for a decision at "${gate.title}".`,
        ...operationLine(run),
        ...(about ? ['', about, ''] : []),
        ...(found ? [...(about ? [] : ['']), found, ''] : []),
        ...(hosts.length
          ? [`${hosts.length === 1 ? 'Host' : `Hosts (${hosts.length})`} waiting: ${shownHosts}`]
          : []),
        ...absentLines(absent),
        // AFS-193: a list or group address reaches who launched it too: they do not decide it.
        `Launched by ${run.requestedName} (${run.mode === 'real' ? 'a real run' : 'a check run'})${asked.launcherLeftOut ? ', who does not decide it' : ''}.`,
        // AFS-493: who chose what it does, when that was not its launcher alone.
        ...throughWords(run.through),
        ...(inputs.length ? ['Inputs:', ...inputs] : []),
        ...(gate.deadline
          ? [
              `Nobody deciding by ${readable(gate.deadline)}: it times out${after ? ` and the hosts go to "${after}"` : ''}.`,
            ]
          : []),
        link ? `Decide: ${link}` : 'Decide on the Approvals page of the server.',
      ];
      const message: Message = {
        subject: `Approval waits: ${gate.title} - ${run.flowName} #${run.number}`,
        text: lines.join('\n'),
        payload: this.envelope('approval.waiting', {
          run: this.runPayload(run),
          approval: {
            node: { id: gate.node_id, key: gate.node_key, title: gate.title },
            status: gate.status,
            approvers: approval.approvers ?? [],
            ...(about && approval.message?.trim() ? { message: about } : {}),
            ...(approval.intent ? { intent: approval.intent } : {}),
            ...(found ? { summary: found } : {}),
            ...(hosts.length ? { hosts } : {}),
            ...(absent.length ? { notHere: absent } : {}),
            ...(gate.deadline ? { deadline: gate.deadline } : {}),
          },
          ...(link ? { link } : {}),
        }),
      };
      await this.tellAsked(run, approval, asked, { kind: 'approval.waiting', message });
    });
  }

  /** An approval was decided (or timed out): who launched the run is told, and the notify list. */
  approvalDecided(runId: string, gateId: string): void {
    this.track('approval.decided', async () => {
      const run = await this.runFacts(runId);
      const gate = await this.db
        .selectFrom('run_gate')
        .selectAll()
        .where('id', '=', gateId)
        .executeTakeFirst();
      if (!run || !gate || gate.status === 'waiting' || gate.status === 'cancelled') return;
      const approval = (gate.approval_json ? JSON.parse(gate.approval_json) : {}) as {
        notify?: string[];
        next?: { approved?: string; rejected?: string; timeout?: string };
      };
      const link = this.link(`/runs/${run.id}`);
      // AFS-146: the decider by name; the hosts' next step by its title, as the flow names it.
      const decider = gate.decided_by
        ? ((
            await this.db
              .selectFrom('user_account')
              .select('name')
              .where('login', '=', gate.decided_by)
              .executeTakeFirst()
          )?.name ?? gate.decided_by)
        : undefined;
      const next =
        gate.status === 'approved'
          ? approval.next?.approved
          : gate.status === 'rejected'
            ? approval.next?.rejected
            : (approval.next?.timeout ?? approval.next?.rejected);
      const lines = [
        gate.status === 'timed out'
          ? `"${gate.title}" of ${this.where(run)} timed out: nobody decided in time.`
          : `"${gate.title}" of ${this.where(run)} was ${gate.status} by ${decider ?? 'nobody'}.`,
        ...operationLine(run),
        ...(gate.comment && gate.status !== 'timed out' ? [`Comment: ${gate.comment}`] : []),
        gate.status === 'approved'
          ? `The run goes on with the approved hosts${next ? `, to "${next}"` : ''}.`
          : next
            ? `The hosts that waited go to "${next}" and do not go on.`
            : 'The hosts that waited go where the flow sends them and do not go on.',
        ...(link ? [link] : []),
      ];
      const message: Message = {
        // AFS-312: "Approved: Change approval - …", not "Approval approved: …".
        subject: `${DECIDED_SUBJECT[gate.status] ?? `Approval ${gate.status}`}: ${gate.title} - ${run.flowName} #${run.number}`,
        text: lines.join('\n'),
        payload: this.envelope('approval.decided', {
          run: this.runPayload(run),
          approval: {
            node: { id: gate.node_id, key: gate.node_key, title: gate.title },
            status: gate.status,
            ...(gate.decided_by ? { decidedBy: gate.decided_by } : {}),
            ...(gate.decided_at ? { decidedAt: gate.decided_at } : {}),
            ...(gate.comment ? { comment: gate.comment } : {}),
          },
          ...(link ? { link } : {}),
        }),
      };
      const place = {
        workspace: run.workspace.id,
        project: run.project.id,
        flowFile: run.flowFile,
      };
      const names = approval.notify ?? [];
      const to = placesOf([
        ...(await launcherContacts(this.db, run.requestedBy)),
        ...(await contactsOfNames(this.db, names, place)),
      ]);
      // An approved run of a program goes on as it should: nobody misses the news.
      if (!to.length && !names.length && gate.status === 'approved') return;
      await tell(this.db, { kind: 'approval.decided', message, run: run.id }, to, {
        place,
        missing: untoldWords(await untoldNames(this.db, [run.requestedLogin, ...names], place)),
        named: names.length > 0,
      });
    });
  }

  /** A run ended: told as its operation says. */
  runEnded(runId: string): void {
    this.track('run.ended', async () => {
      const run = await this.runFacts(runId);
      if (!run || !ENDED.has(run.state) || !run.configId) return;
      await this.replyToSystem(run);
      const config = await this.db
        .selectFrom('launch_config')
        .select('notify_json')
        .where('id', '=', run.configId)
        .executeTakeFirst();
      const notify = config?.notify_json
        ? (JSON.parse(config.notify_json) as RunNotify)
        : undefined;
      if (!notify?.to.length) return;
      if (notify.when === 'failed' && !UNSUCCESSFUL.has(run.state)) return;
      const link = this.link(`/runs/${run.id}`);
      // AFS-332 (ADR-0041 §3): a run lost with its worker carries its lost report.
      const lost =
        run.state === 'lost' ? await this.lostReport?.(run.id).catch(() => undefined) : undefined;
      const lines = [
        `${this.where(run)} ${endedWords(run)}.`,
        ...(isCheck(run) ? [CHECK_LINE] : []),
        // AFS-407: "Hosts: 5 hosts: 2 upgraded · 1 rolled back · 2 skipped".
        ...hostsLine(run),
        ...operationLine(run),
        `Launched by ${run.requestedName}.`,
        ...(run.error && run.state !== 'succeeded' ? [`Why: ${run.error}`] : []),
        ...lostLines(lost),
        ...(link ? [link] : []),
      ];
      const message: Message = {
        subject: `${isCheck(run) ? 'Check run' : 'Run'} ${endedWords(run)}: ${run.flowName} #${run.number}`,
        text: lines.join('\n'),
        payload: this.envelope('run.ended', {
          run: this.runPayload(run),
          ...(lost?.report ? { lostReport: lost.report } : {}),
          ...(link ? { link } : {}),
        }),
      };
      const place = {
        workspace: run.workspace.id,
        project: run.project.id,
        flowFile: run.flowFile,
      };
      await tell(
        this.db,
        { kind: 'run.ended', message, run: run.id },
        // AFS-145: only who may see the flow's runs now, whatever the list said when saved.
        placesOf(await contactsOfNames(this.db, notify.to, place)),
        {
          place,
          owner: run.requestedBy,
          missing: untoldWords(await untoldNames(this.db, notify.to, place)),
          named: true,
        },
      );
    });
  }

  /**
   * AFS-176: a run started from a NetBox or Zabbix link tells that system how it ended, when its
   * action says so: a journal entry on the object, a message on the problem. Once per run.
   */
  private async replyToSystem(run: RunFacts): Promise<void> {
    const reply = await this.db
      .selectFrom('launch_reply')
      .innerJoin('launch_config', 'launch_config.id', 'launch_reply.config_id')
      .select([
        'launch_reply.system',
        'launch_reply.object',
        'launch_config.form_title as title',
        'launch_config.form_reply_json as reply_json',
      ])
      .where('launch_reply.run_id', '=', run.id)
      .executeTakeFirst();
    if (!reply?.reply_json) return;
    const settings = JSON.parse(reply.reply_json) as ActionReply;
    if (settings.system !== reply.system) return;
    if (settings.when === 'failed' && run.state === 'succeeded') return;
    const system = settings.system === 'netbox' ? 'NetBox' : 'Zabbix';
    const link = this.link(`/operations/runs/${run.id}`);
    const how =
      run.state === 'succeeded'
        ? 'went well'
        : run.state === 'cancelled'
          ? 'was stopped before it ended'
          : 'did not go well';
    const lines = [
      `Ansible Flow Server: "${reply.title}" ${how} (${run.mode === 'real' ? 'run' : 'check run'} #${run.number}).`,
      `Started by ${run.requestedName} from a ${system} link.`,
      ...(isCheck(run) ? [CHECK_LINE] : []),
      ...hostsLine(run),
      ...(run.error && run.state !== 'succeeded' ? [`Why: ${run.error.slice(0, 500)}`] : []),
      ...(link ? [`How it went: ${link}`] : []),
    ];
    const message: Message = {
      subject: `${reply.title} ${how}${isCheck(run) ? ' (check run)' : ''}`,
      text: lines.join('\n'),
      payload: {
        kind:
          run.state === 'succeeded' ? 'success' : run.state === 'cancelled' ? 'warning' : 'danger',
        run: run.id,
        mode: run.mode,
        object: reply.object,
      },
    };
    await enqueue(this.db, { kind: 'run.ended', message, run: run.id, dedupe: `reply:${run.id}` }, [
      {
        channel: settings.system,
        recipient: `${system} ${reply.object}`,
        target: replyTarget(settings.credential, reply.object),
      },
    ]);
  }

  /**
   * The server certificate as it is now. Administrators are told when it comes within 30, 14, 7,
   * 3 and 1 days of its end, and when it has ended: each step once, whatever restarts between.
   */
  certificate(info: CertificateInfo): void {
    const step =
      info.daysLeft < 0
        ? 'expired'
        : [...CERTIFICATE_STEPS].reverse().find((s) => info.daysLeft <= s);
    if (step === undefined) return;
    this.track('certificate.expiring', async () => {
      const expired = step === 'expired';
      const link = this.link('/');
      const subject = expired
        ? `The server certificate has expired (${readable(info.notAfter)})`
        : `The server certificate expires in ${info.daysLeft} ${info.daysLeft === 1 ? 'day' : 'days'}`;
      const lines = [
        `${subject}.`,
        `Subject: ${info.subject}`,
        `Names: ${info.names.join(', ')}`,
        `Not after: ${readable(info.notAfter)}`,
        'Replace it with the cert commands of the server (cert request, cert install).',
        ...(link ? [link] : []),
      ];
      const message: Message = {
        subject,
        text: lines.join('\n'),
        payload: this.envelope('certificate.expiring', {
          certificate: {
            subject: info.subject,
            names: info.names,
            notAfter: info.notAfter,
            daysLeft: info.daysLeft,
            fingerprint: info.fingerprint,
          },
        }),
      };
      await tellAdministrators(this.db, {
        kind: 'certificate.expiring',
        message,
        dedupe: `certificate:${info.fingerprint}:${step}`,
      });
    });
  }

  /**
   * AFS-53: an event streaming destination has sent nothing for 15 minutes: the administrators
   * are told, once for each time it starts failing (`since`).
   */
  streamFailing(sink: { id: string; name: string; since: string; error?: string }): void {
    this.track('stream.failing', async () => {
      const link = this.link('/admin/streams');
      const subject = `Event stream "${sink.name}" has sent nothing since ${readable(sink.since)}`;
      const lines = [
        `${subject}.`,
        ...(sink.error ? [`Last error: ${sink.error}`] : []),
        'What it should get waits, up to its backlog limit; past it the oldest is dropped.',
        ...(link ? [link] : []),
      ];
      const message: Message = {
        subject,
        text: lines.join('\n'),
        payload: this.envelope('stream.failing', {
          stream: {
            id: sink.id,
            name: sink.name,
            since: sink.since,
            ...(sink.error ? { error: sink.error } : {}),
          },
        }),
      };
      await tellAdministrators(this.db, {
        kind: 'stream.failing',
        message,
        dedupe: `stream-failing:${sink.id}:${sink.since}`,
      });
    });
  }

  /**
   * AFS-328: a worker has sent no heartbeat for 10 minutes: the administrators are told, once for
   * each outage (`lastSeenAt` names it).
   */
  /**
   * AFS-332 (ADR-0041 §3): a run's remote worker fell silent: who launched it and the flow's
   * operators are told, once (the run goes on out of contact; the worker may still finish it).
   */
  runOutOfContact(runId: string, worker: string, lastContact: string): void {
    this.track('run.out-of-contact', async () => {
      const run = await this.runFacts(runId);
      if (!run) return;
      const place = {
        workspace: run.workspace.id,
        project: run.project.id,
        flowFile: run.flowFile,
      };
      const link = this.link(`/runs/${run.id}`);
      const subject = `Out of contact: ${isCheck(run) ? 'check run ' : ''}${run.flowName} #${run.number} on ${worker}`;
      const lines = [
        `${this.where(run)}: its worker ${worker} was last heard at ${readable(lastContact)}.`,
        'It finishes the run and reports when it reconnects; until then what it does is not known. If nothing comes by the contact limit the run is lost. Operators of the flow can give up on it and run it again on another worker.',
        `Launched by ${run.requestedName}.`,
        ...(link ? [link] : []),
      ];
      const message: Message = {
        subject,
        text: lines.join('\n'),
        payload: this.envelope('run.out-of-contact', {
          run: this.runPayload(run),
          worker,
          lastContact,
          ...(link ? { link } : {}),
        }),
      };
      await tell(
        this.db,
        { kind: 'run.out-of-contact', message, run: run.id, dedupe: `contact:${run.id}` },
        placesOf([
          ...(await launcherContacts(this.db, run.requestedBy)),
          ...(await operatorContacts(this.db, place)),
        ]),
        {
          place,
          missing: 'neither who launched it nor an operator of the flow has an address',
          named: false,
        },
      );
    });
  }

  /** AFS-572: a schedule or a signed link launched nothing (notLaunched.ts). */
  notLaunched(told: NotLaunched): void {
    this.track(told.link ? 'link.refused' : 'schedule.refused', () =>
      tellNotLaunched(
        this.db,
        told,
        (path) => this.link(path),
        (kind, extra) => this.envelope(kind, extra),
      ),
    );
  }

  /** AFS-568: a project's source no longer has commits it had. */
  commitsLost(project: string, lost: CommitsLost, waits: LostWaits): void {
    this.track('project.commits-lost', () =>
      tellCommitsLost(
        this.db,
        project,
        lost,
        waits,
        (path) => this.link(path),
        (kind, extra) => this.envelope(kind, extra),
      ),
    );
  }

  workerOffline(worker: { id: string; name: string; lastSeenAt?: string; tags: string[] }): void {
    this.track('worker.offline', async () => {
      const link = this.link('/admin/workers');
      const since = worker.lastSeenAt ? readable(worker.lastSeenAt) : 'its registration';
      const subject = `Worker ${worker.name} has been offline since ${since}`;
      const lines = [
        `${subject}.`,
        ...(worker.tags.length ? [`Tags: ${worker.tags.join(', ')}`] : []),
        'It takes no job while it is offline. Jobs it started are out of contact until it reports, or until their limit.',
        ...(link ? [link] : []),
      ];
      const message: Message = {
        subject,
        text: lines.join('\n'),
        payload: this.envelope('worker.offline', {
          worker: {
            id: worker.id,
            name: worker.name,
            tags: worker.tags,
            ...(worker.lastSeenAt ? { lastSeenAt: worker.lastSeenAt } : {}),
          },
        }),
      };
      await tellAdministrators(this.db, {
        kind: 'worker.offline',
        message,
        dedupe: `worker-offline:${worker.id}:${worker.lastSeenAt ?? ''}`,
      });
    });
  }

  /**
   * A test message to one place, sent now: resolves with how it went (also in the delivery log).
   */
  async test(channel: ChannelKind, target: string, by: string): Promise<Delivery | undefined> {
    const link = this.link('/admin/notifications');
    const message: Message = {
      subject: 'A test from Ansible Flow Server',
      text: [
        `${by} sent this test from the Notifications page. When you can read it, ${channel === 'email' ? 'email' : 'this webhook'} works.`,
        ...(link ? [link] : []),
      ].join('\n'),
      payload: this.envelope('test', { by }),
    };
    // Named by what the log may show: a webhook's address can be its secret.
    const place: Outgoing = { channel, recipient: shownTarget(channel, target), target };
    const [id] = await enqueue(this.db, { kind: 'test', message }, [place]);
    // The answer is of this message: its place's own line, not every other's.
    await this.deliver();
    await this.lines.get(target);
    return id ? getDelivery(this.db, id) : undefined;
  }
}

/** AFS-332: a lost run's report in a message's lines: why, the worker, the hosts part-way first. */
function lostLines(
  lost:
    | {
        report?: LostReport;
        lost?: {
          reason: LostReason;
          by?: string;
          worker?: string;
          lastContact?: string;
        };
      }
    | undefined,
): string[] {
  if (!lost?.lost) return [];
  const out = [
    `Lost: ${lostWords(lost.lost)}${lost.lost.worker ? ` (worker ${lost.lost.worker}${lost.lost.lastContact ? `, last heard at ${readable(lost.lost.lastContact)}` : ''})` : ''}.`,
  ];
  const hosts = lost.report?.hosts ?? [];
  if (lost.report?.step) out.push(`It was in ${lost.report.step}.`);
  for (const h of hosts.slice(0, 20)) out.push(`  ${h.host}: ${placeWords(h)}`);
  if (hosts.length > 20) out.push(`  and ${hosts.length - 20} more hosts`);
  return out;
}
