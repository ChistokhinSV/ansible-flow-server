// Approval gates (AFS-28). A run of a flow with top-level approvals runs segment by segment
// (the designer's runSegments steps, ADR-0021); when hosts wait at an approval, the run records
// the gate and waits, holding no worker. Someone allowed decides it, or its time runs out; the
// run then goes back to the queue and continues with the segment the decision picks.
//
// Who may decide a gate:
//   - the `approve` grant on the flow (or its workspace), or an administrator;
//   - and, when the approval names approvers, being one of them (by login or by a group);
//     administrators may always decide, as they may do everything;
//   - not who launched the run, unless the workspace allows it (self_approve).

import { createHash, randomUUID } from 'node:crypto';
import type { ApprovalFields } from '@ansible-flow/core/flow/types';
import type { RunApproval } from '@ansible-flow/core/protocol';
import type { Kysely } from 'kysely';
import type { Access } from '../access/grants';
import { recordAudit } from '../audit/store';
import { isOutage } from '../db/outage';
import type { Schema } from '../db/schema';
import { hostsChanged } from '../inventories/store';
import { SUMMARY_MAX } from '../runs/summaries';
import type {
  CheckRunEvidence,
  Compared,
  Comparison,
  Gate,
  GateEvidence,
  GateStatus,
  RunChanger,
} from './types';

export type { Gate, GateStatus };

type Db = Kysely<Schema>;
type Row = Schema['run_gate'];

export const DECISIONS = ['approved', 'rejected'] as const;
export type Decision = (typeof DECISIONS)[number];

/**
 * AFS-133: the hosts waiting at a gate: the carried set `flow_<key>_waiting` (the designer's
 * name for the approval's waiting hosts), else any `_waiting` set.
 */
export function waitingHosts(carriedJson: string | null, key: string): string[] | undefined {
  if (!carriedJson) return undefined;
  try {
    const sets = (JSON.parse(carriedJson) as { afd_hostsets?: Record<string, unknown> })
      .afd_hostsets;
    if (!sets) return undefined;
    const own = sets[`flow_${key.replace(/[^A-Za-z0-9_]/g, '_')}_waiting`];
    const any = Object.entries(sets).find(([name]) => name.endsWith('_waiting'))?.[1];
    const hosts = Array.isArray(own) ? own : Array.isArray(any) ? any : undefined;
    return hosts?.filter((h): h is string => typeof h === 'string');
  } catch {
    return undefined;
  }
}

const gateOf = (row: Row): Gate => {
  const approval = (row.approval_json ? JSON.parse(row.approval_json) : {}) as ApprovalFields & {
    next?: Gate['next'];
    intent?: string;
    after?: string[];
    rejectedAfter?: string[];
    rejectedEnds?: boolean;
    summary?: string;
  };
  const hosts = waitingHosts(row.carried_json, row.node_key);
  const evidence = keptOf(row.evidence_json);
  return {
    id: row.id,
    run: row.run_id,
    node: { id: row.node_id, key: row.node_key, title: row.title },
    segment: row.segment,
    status: row.status as GateStatus,
    ...(row.deadline ? { deadline: row.deadline } : {}),
    approvers: approval.approvers ?? [],
    notify: approval.notify ?? [],
    ...(approval.message ? { message: approval.message } : {}),
    ...(approval.intent ? { intent: approval.intent } : {}),
    ...(approval.summary ? { summary: approval.summary } : {}),
    ...(row.decided_by ? { decidedBy: row.decided_by } : {}),
    ...(row.decided_at ? { decidedAt: row.decided_at } : {}),
    ...(row.comment ? { comment: row.comment } : {}),
    ...(hosts ? { hosts } : {}),
    ...(approval.next && Object.keys(approval.next).length ? { next: approval.next } : {}),
    ...(approval.after?.length ? { after: approval.after } : {}),
    ...(approval.rejectedAfter ? { rejectedAfter: approval.rejectedAfter } : {}),
    ...(approval.rejectedEnds ? { rejectedEnds: true } : {}),
    ...(evidence ? { evidence } : {}),
    createdAt: row.created_at,
  };
};

/** AFS-431: SQL null is a gate from before evidence was kept; JSON null, nothing to weigh. */
function keptOf(json: string | null): GateEvidence | undefined {
  if (json === null) return { state: 'legacy' };
  try {
    return (JSON.parse(json) as GateEvidence | null) ?? undefined;
  } catch {
    return { state: 'unverifiable', why: 'The kept evidence cannot be read' };
  }
}

export interface NewGate {
  /** Its id, when the caller must be able to find it again; else one is made. */
  id?: string;
  run: string;
  node: { id: string; key: string; title: string };
  segment: string;
  /** The host sets the segment carried: what the next segment starts with. */
  carried: Record<string, unknown>;
  deadline?: Date;
  /** AFS-571: how long to wait for a decision, counted from when the gate opens here. */
  timeoutSeconds?: number;
  approval?: ApprovalFields;
  /** AFS-146: where each decision sends the waiting hosts, by the next step's title. */
  next?: Gate['next'];
  /** AFS-193: the approval step's intent: what the approvers read when it has no message. */
  intent?: string;
  /** AFS-271: the steps on the approved path, by title (`approvedPath`). */
  after?: string[];
  /** AFS-412: the steps on the rejected path, by title, and whether it ends (`rejectedPath`). */
  rejectedAfter?: string[];
  rejectedEnds?: boolean;
  /** AFS-395: what the flow rendered for the approvers (Markdown, HTML allowed), masked. */
  summary?: string;
  /**
   * AFS-431: what the deciders are shown (`gateEvidence`), kept with the gate. Absent: a run of
   * no operation, nothing to weigh.
   */
  evidence?: GateEvidence;
}

/** Longer than this (100 years) is no time limit, and no date either. */
const LONGEST_SECONDS = 100 * 366 * 86_400;

/**
 * A run reached an approval: the gate waits. Its time to decide counts by this server's clock from
 * now (AFS-571): a worker reaches it earlier when it is cut off, and its clock may be wrong. A run
 * waits at one approval at a time: a gate left open by a report cut short before the run waited
 * gives way to the one its report sent again opens.
 */
export async function openGate(db: Db, input: NewGate, now = new Date()): Promise<Gate> {
  await closeGates(db, input.run);
  const seconds = input.timeoutSeconds;
  const deadline =
    seconds !== undefined && seconds > 0 && seconds <= LONGEST_SECONDS
      ? new Date(now.getTime() + seconds * 1000)
      : input.deadline;
  const row: Row = {
    id: input.id ?? randomUUID(),
    run_id: input.run,
    node_id: input.node.id,
    node_key: input.node.key,
    title: input.node.title,
    segment: input.segment,
    status: 'waiting',
    carried_json: JSON.stringify(input.carried),
    deadline: deadline ? deadline.toISOString() : null,
    approval_json:
      input.approval ||
      input.next ||
      input.intent ||
      input.after?.length ||
      input.rejectedAfter ||
      input.summary
        ? JSON.stringify({
            ...input.approval,
            ...(input.summary?.trim()
              ? { summary: input.summary.trim().slice(0, SUMMARY_MAX + 1) }
              : {}),
            ...(input.next ? { next: input.next } : {}),
            ...(input.intent?.trim() ? { intent: input.intent.trim() } : {}),
            ...(input.after?.length ? { after: input.after } : {}),
            ...(input.rejectedAfter ? { rejectedAfter: input.rejectedAfter } : {}),
            ...(input.rejectedEnds ? { rejectedEnds: true } : {}),
          })
        : null,
    decided_by: null,
    decided_at: null,
    comment: null,
    created_at: now.toISOString(),
    evidence_json: JSON.stringify(input.evidence ?? null),
  };
  await db.insertInto('run_gate').values(row).execute();
  return gateOf(row);
}

/** How far `approvedPath` lists: enough to see what an approval lets happen, short enough to read. */
export const PATH_STEPS = 8;

/**
 * AFS-271: the steps the hosts go through once an approval is approved, by title, in order: the
 * approved port's step, then each step's ok port, up to an end. A step that branches (a decision,
 * another approval, parallel paths) is the last one listed: past it the way depends on the hosts.
 */
export function approvedPath(doc: PathDoc, gate: string): string[] {
  return walk(doc, gate, 'approved').titles;
}

type PathDoc = {
  nodes: { id: string; title: string; type?: string }[];
  edges?: { from: { node: string; port: string }; to: { node: string } }[];
};

function walk(doc: PathDoc, gate: string, port: string) {
  const titles: string[] = [];
  const seen = new Set<string>([gate]);
  let ends = false;
  let edge = doc.edges?.find((e) => e.from.node === gate && e.from.port === port);
  while (edge && titles.length < PATH_STEPS) {
    const to = edge.to.node;
    const node = doc.nodes.find((n) => n.id === to);
    if (!node || seen.has(node.id)) break;
    seen.add(node.id);
    titles.push(node.title);
    if (node.type === 'end') {
      ends = true;
      break;
    }
    edge = doc.edges?.find((e) => e.from.node === node.id && e.from.port === 'ok_hosts');
  }
  return { titles, ends };
}

/**
 * AFS-412: the way a rejection sends the hosts, as `approvedPath` from the rejected port: the
 * steps before the end it reaches (the end itself is "then ends"), and whether it reaches one.
 */
export function rejectedPath(doc: PathDoc, gate: string): { steps: string[]; ends: boolean } {
  const { titles, ends } = walk(doc, gate, 'rejected');
  return { steps: ends ? titles.slice(0, -1) : titles, ends };
}

const ENDED = ['succeeded', 'failed', 'cancelled', 'lost'];

/** AFS-412: what of a run the comparison reads. */
export interface RunSide {
  commit: string;
  inventory: string | null;
  limit: string | null;
  /** The chosen hosts of a run again on some hosts (its hosts file); null: none. */
  chosen: string[] | null;
  /** The hosts it actually had (its view); undefined: no view kept. */
  hosts: string[] | undefined;
  /** Its inputs in full (secrets too), opened on the server; undefined: not readable. */
  inputs: Record<string, unknown> | undefined;
  /** Its inputs as shown: secrets as ***. */
  shown: Record<string, unknown>;
  /**
   * AFS-430: the workspace inventory it ran with (AFS-424), and of a dynamic one the read
   * (AFS-426); null or absent: a file of the repository.
   */
  workspace?: { id: string; name: string; version: number; read: number | null } | null;
  /** AFS-430: hosts typed at launch for a check run (AFS-427); null or absent: none. */
  typed?: string[] | null;
}

const LISTED = 6;
const list = (names: readonly string[]) =>
  names.length > LISTED
    ? `${names.slice(0, LISTED).join(', ')} and ${names.length - LISTED} more`
    : names.join(', ');
/** Key order does not make two values differ. */
const stable = (v: unknown): string =>
  JSON.stringify(v, (_k, x) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([p], [q]) => p.localeCompare(q)))
      : x,
  ) ?? 'undefined';
const sorted = (names: readonly string[] | null | undefined) =>
  names?.length ? [...new Set(names)].sort() : null;
const selectionWords = (r: RunSide) => {
  const asked = r.chosen
    ? `chosen hosts ${list(r.chosen)}`
    : r.limit
      ? `"${r.limit}"`
      : 'none, all hosts of the inventory';
  return r.typed?.length ? `${asked}; typed hosts ${list(r.typed)}` : asked;
};
/** "+sw-08 −sw-07": what `now` has that `then` had not, and the other way. */
const plusMinus = (then: readonly string[], now: readonly string[]) => {
  const before = new Set(then);
  const after = new Set(now);
  const added = now.filter((h) => !before.has(h)).sort();
  const gone = then.filter((h) => !after.has(h)).sort();
  return [
    ...(added.length ? [`+${list(added)}`] : []),
    // U+2212 MINUS SIGN: a hyphen would read as part of a host name.
    ...(gone.length ? [`\u2212${list(gone)}`] : []),
  ].join(' ');
};

/**
 * AFS-412: an earlier check run compared with this run, line by line. Inputs are compared from
 * the opened values, never the shown copy (two secrets both read ***); a secret that differs is
 * said to, never shown. A side without what a line needs reads "not verified".
 */
export function compareRuns(
  check: RunSide,
  now: RunSide,
  /**
   * AFS-498: of the hosts both had, those the two workspace inventories give another address or
   * other variables; null: could not be told; absent: not workspace inventories.
   */
  changed?: { address: string[]; other: string[] } | null,
): Compared {
  const commit: Comparison =
    check.commit === now.commit
      ? { is: 'same' }
      : { is: 'differs', how: `${check.commit.slice(0, 7)} then, ${now.commit.slice(0, 7)} now` };

  let inputs: Comparison;
  if (!check.inputs || !now.inputs) inputs = { is: 'not verified' };
  else {
    const names = [...new Set([...Object.keys(check.inputs), ...Object.keys(now.inputs)])].sort();
    const differ = names.filter((n) => stable(check.inputs?.[n]) !== stable(now.inputs?.[n]));
    const secret = (n: string) => check.shown[n] === '***' || now.shown[n] === '***';
    const plain = differ.filter((n) => !secret(n));
    const hidden = differ.filter(secret);
    inputs = differ.length
      ? {
          is: 'differs',
          how: [
            ...(plain.length ? [list(plain)] : []),
            ...(hidden.length === 1
              ? ['a protected input differs']
              : hidden.length
                ? [`${hidden.length} protected inputs differ`]
                : []),
          ].join('; '),
        }
      : { is: 'same' };
  }

  // AFS-430: the full values are compared, never the shortened words: a 7th chosen host that
  // differs is a difference even when the first six are the same.
  const asked = (r: RunSide) => ({
    chosen: sorted(r.chosen),
    limit: r.chosen ? null : (r.limit ?? null),
    typed: sorted(r.typed),
  });
  const was = asked(check);
  const is = asked(now);
  let selection: Comparison;
  if (stable(was) === stable(is)) selection = { is: 'same', how: selectionWords(now) };
  else {
    const how: string[] = [];
    if (was.chosen && is.chosen && was.limit === is.limit)
      how.push(`chosen hosts ${plusMinus(was.chosen, is.chosen)}`);
    else if (stable([was.chosen, was.limit]) !== stable([is.chosen, is.limit]))
      how.push(
        `${selectionWords({ ...check, typed: null })} then, ${selectionWords({ ...now, typed: null })} now`,
      );
    if (stable(was.typed) !== stable(is.typed))
      how.push(`typed hosts ${plusMinus(was.typed ?? [], is.typed ?? [])}`);
    selection = { is: 'differs', how: how.join('; ') };
  }

  let devices: Comparison;
  if (!check.hosts || !now.hosts) devices = { is: 'not verified' };
  else {
    const how = [
      plusMinus(check.hosts, now.hosts),
      // The same name with another address can be another device.
      changed?.address.length ? `another address for ${list(changed.address)}` : '',
    ]
      .filter(Boolean)
      .join('; ');
    const count = `${now.hosts.length} ${now.hosts.length === 1 ? 'device' : 'devices'}`;
    // Files of the repository are not read again: at another commit, only the names are known.
    const names = changed === undefined && check.commit !== now.commit;
    devices = how
      ? { is: 'differs', how }
      : changed === null
        ? { is: 'not verified', how: `the same names, but their addresses could not be compared` }
        : { is: 'same', how: names ? `${count}, compared by name` : count };
  }

  // The same file is said as that: its content may have changed between the two runs.
  const file = (r: RunSide) => r.inventory ?? "the project's default inventory";
  const where = (r: RunSide) =>
    r.workspace ? `${r.workspace.name} (workspace inventory)` : file(r);
  const a = check.workspace;
  const b = now.workspace;
  let inventory: Comparison;
  if (a && b && a.id === b.id) {
    const read = (r: number | null) => (r === null ? '' : `, read ${r}`);
    // AFS-430: a new read of a dynamic inventory is not by itself a difference: the hosts and
    // addresses it gave are compared under Devices, other variables below.
    inventory =
      a.version !== b.version
        ? { is: 'differs', how: `${b.name}: version ${a.version} then, version ${b.version} now` }
        : a.read === b.read
          ? { is: 'same', how: `same version: ${b.name}, version ${b.version}${read(b.read)}` }
          : {
              is: 'same',
              how: `same version: ${b.name}, version ${b.version}; read ${a.read ?? 'none'} then, read ${b.read ?? 'none'} now`,
            };
  } else if (a || b) inventory = { is: 'differs', how: `${where(check)} then, ${where(now)} now` };
  else
    inventory =
      file(check) === file(now)
        ? { is: 'same', how: `same file: ${file(now)}` }
        : { is: 'differs', how: `${file(check)} then, ${file(now)} now` };
  // AFS-498: the same version can have given its hosts other values (a new read).
  if (changed?.other.length)
    inventory = {
      is: 'differs',
      how: `${inventory.how}; other variables for ${list(changed.other)}`,
    };

  return { commit, inputs, selection, devices, inventory };
}

const COMPARED_COLUMNS = [
  'id',
  'commit_id',
  'inventory',
  'run_limit',
  'limit_hosts_json',
  'view_json',
  'inputs_shown_json',
  'inventory_id',
  'inventory_name',
  'inventory_version',
  'inventory_read',
  'typed_hosts',
] as const;

const parsed = <T>(json: string | null): T | undefined => {
  if (!json) return undefined;
  try {
    return JSON.parse(json) as T;
  } catch {
    return undefined;
  }
};

async function comparedSide(
  row: Pick<Schema['run'], (typeof COMPARED_COLUMNS)[number]>,
  open: ((run: string) => Promise<Record<string, unknown> | undefined>) | undefined,
): Promise<RunSide> {
  const hosts = parsed<{ summary?: { hosts?: unknown } }>(row.view_json)?.summary?.hosts;
  const chosen = parsed<unknown>(row.limit_hosts_json);
  const typed = parsed<{ hosts?: unknown }>(row.typed_hosts)?.hosts;
  return {
    commit: row.commit_id,
    inventory: row.inventory,
    limit: row.run_limit,
    chosen: Array.isArray(chosen) ? chosen.map(String) : null,
    hosts: Array.isArray(hosts) ? hosts.map(String) : undefined,
    inputs: open ? await open(row.id).catch(() => undefined) : undefined,
    shown: parsed<Record<string, unknown>>(row.inputs_shown_json) ?? {},
    workspace:
      row.inventory_id && row.inventory_version !== null
        ? {
            id: row.inventory_id,
            name: row.inventory_name ?? 'The workspace inventory',
            version: row.inventory_version,
            read: row.inventory_read,
          }
        : null,
    typed: Array.isArray(typed) ? typed.map(String) : null,
  };
}

/**
 * AFS-271: the last check run of a run's operation that had ended when the run was
 * launched: what was known then, so a check run still going at launch is not evidence when it
 * ends later. A run of no configuration has none to weigh (undefined). The index
 * `run_config_mode_created` (migration 0042) keeps it off a scan of every run. AFS-412: compared
 * with the run line by line; `open` reads a run's sealed inputs (never shown or logged).
 */
export async function evidenceOf(
  db: Db,
  run: { id: string; config?: string | undefined; commit: string; createdAt: string },
  open?: (run: string) => Promise<Record<string, unknown> | undefined>,
  /**
   * AFS-431: the hosts the run had, from the view it reports now (masked by the server): when
   * the gate opens, its view is not saved yet.
   */
  reported?: string[],
): Promise<Gate['evidence']> {
  if (!run.config) return undefined;
  const last = await db
    .selectFrom('run')
    .select(['number', 'state', 'ended_at', ...COMPARED_COLUMNS])
    .where('config_id', '=', run.config)
    .where('mode', '=', 'check')
    .where('id', '!=', run.id)
    .where('state', 'in', ENDED)
    .where('created_at', '<', run.createdAt)
    .where('ended_at', '<', run.createdAt)
    .orderBy('created_at', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (!last) return {};
  const mine = await db
    .selectFrom('run')
    .select([...COMPARED_COLUMNS])
    .where('id', '=', run.id)
    .executeTakeFirst();
  let compared: Compared | undefined;
  if (mine) {
    const now = await comparedSide(mine, open);
    if (reported) now.hosts = [...new Set(reported.map(String))];
    const then = await comparedSide(last, open);
    const both = now.hosts?.filter((h) => then.hosts?.includes(h)) ?? [];
    compared = compareRuns(
      then,
      now,
      then.workspace && now.workspace
        ? ((await hostsChanged(db, then.workspace, now.workspace, both).catch(() => undefined)) ??
            null)
        : undefined,
    );
    // AFS-431: what a worker reports is weighed, never trusted: hosts outside the hosts the run
    // was given cannot have been its devices.
    const given = now.chosen || now.typed ? [...(now.chosen ?? []), ...(now.typed ?? [])] : null;
    const outside = given && now.hosts?.filter((h) => !given.includes(h));
    if (outside?.length)
      compared.devices = {
        is: 'not verified',
        how: `the run reported hosts it was not given: ${outside.sort().join(', ')}`,
      };
  }
  const checkRun: CheckRunEvidence = {
    id: last.id,
    number: last.number,
    state: last.state,
    ...(last.ended_at ? { endedAt: last.ended_at } : {}),
    sameCommit: last.commit_id === run.commit,
    ...(compared ? { compared } : {}),
  };
  return { checkRun };
}

/** AFS-431: names what a decider was shown: the same facts, the same version. */
export function evidenceVersion(e: GateEvidence): string {
  const facts = { checkRun: e.checkRun ?? null, state: e.state ?? null, why: e.why ?? null };
  return createHash('sha256').update(stable(facts)).digest('hex').slice(0, 16);
}

const stamped = (e: GateEvidence): GateEvidence => ({ ...e, version: evidenceVersion(e) });

/**
 * AFS-431: the evidence of a gate that opens now, to keep with it: from the run's row and the
 * hosts its incoming (masked) view reports. A comparison that fails is kept as unverifiable, so
 * the gate still opens, never without its evidence. Undefined: a run of no operation.
 */
export async function gateEvidence(
  db: Db,
  runId: string,
  open: ((run: string) => Promise<Record<string, unknown> | undefined>) | undefined,
  reported: unknown,
  now = new Date(),
): Promise<GateEvidence | undefined> {
  const recordedAt = now.toISOString();
  try {
    const run = await db
      .selectFrom('run')
      .select(['config_id', 'commit_id', 'created_at'])
      .where('id', '=', runId)
      .executeTakeFirst();
    if (!run?.config_id) return undefined;
    const hosts = Array.isArray(reported) ? reported.map(String) : undefined;
    const found = await evidenceOf(
      db,
      { id: runId, config: run.config_id, commit: run.commit_id, createdAt: run.created_at },
      open,
      hosts,
    );
    if (!found) return undefined;
    return stamped({ ...found, state: found.checkRun ? 'recorded' : 'none', recordedAt });
  } catch (e) {
    // Nothing can be said while the database is away: whoever opens the gate asks again.
    if (isOutage(e)) throw e;
    return stamped({
      state: 'unverifiable',
      why: 'The earlier check could not be compared when the approval opened',
      recordedAt,
    });
  }
}

/**
 * AFS-431: a gate that was waiting before evidence was kept: the facts as they are now, said as
 * read now. A decision must name this version: a changed basis is never confirmed unseen.
 */
export async function currentEvidence(
  db: Db,
  run: { id: string; config?: string | undefined; commit: string; createdAt: string },
  open?: (run: string) => Promise<Record<string, unknown> | undefined>,
  now = new Date(),
): Promise<GateEvidence | undefined> {
  const found = await evidenceOf(db, run, open).catch(() => undefined);
  if (!run.config) return undefined;
  return stamped({
    ...(found ?? {}),
    state: 'current',
    ...(found ? {} : { why: 'The earlier check could not be compared' }),
    readAt: now.toISOString(),
  });
}

export async function gatesOf(db: Db, run: string): Promise<Gate[]> {
  const rows = await db
    .selectFrom('run_gate')
    .selectAll()
    .where('run_id', '=', run)
    .orderBy('created_at')
    .execute();
  // AFS-146: whoever decided, by name too.
  const names = await namesOf(
    db,
    rows.map((r) => r.decided_by ?? ''),
  );
  return rows.map((r) => withNames(gateOf(r), names));
}

/** The gate a run decided last (or waits at): what its next segment starts from. */
export async function lastGate(
  db: Db,
  run: string,
): Promise<(Gate & { carried: Record<string, unknown> }) | undefined> {
  const row = await db
    .selectFrom('run_gate')
    .selectAll()
    .where('run_id', '=', run)
    .orderBy('created_at', 'desc')
    .executeTakeFirst();
  if (!row) return undefined;
  const names = await namesOf(db, [row.decided_by ?? '']);
  return { ...withNames(gateOf(row), names), carried: JSON.parse(row.carried_json) };
}

/** Whether a gate's time to decide has run out: nobody decides it any more (AFS-470). */
export const pastDeadline = (gate: Pick<Gate, 'deadline'>, now = new Date()): boolean =>
  !!gate.deadline && Date.parse(gate.deadline) <= now.getTime();

/**
 * Decides a waiting gate. False when it is not waiting any more (decided by someone else, timed
 * out, its run stopped): the first decision counts. AFS-470: past its deadline a gate only times
 * out, also in the seconds before the server gets to it.
 */
export async function decideGate(
  db: Db,
  id: string,
  decision: {
    status: Exclude<GateStatus, 'waiting'>;
    by: string;
    comment?: string;
    /**
     * AFS-445: the evidence the decider was shown, for a gate that kept none (it was waiting at
     * the upgrade): kept with the decision, so it says what it was made on.
     */
    evidence?: GateEvidence;
  },
  now = new Date(),
): Promise<boolean> {
  let query = db.updateTable('run_gate');
  if (decision.status !== 'timed out')
    query = query.where((eb) =>
      eb.or([eb('deadline', 'is', null), eb('deadline', '>', now.toISOString())]),
    );
  const done = await query
    .set({
      status: decision.status,
      decided_by: decision.by,
      decided_at: now.toISOString(),
      comment: decision.comment?.trim() || null,
      ...(decision.evidence ? { evidence_json: JSON.stringify(decision.evidence) } : {}),
    })
    .where('id', '=', id)
    .where('status', '=', 'waiting')
    .executeTakeFirst();
  return Number(done.numUpdatedRows) > 0;
}

/** Gates whose time is up and nobody decided. */
export async function dueGates(db: Db, now = new Date()): Promise<Gate[]> {
  const rows = await db
    .selectFrom('run_gate')
    .selectAll()
    .where('status', '=', 'waiting')
    .where('deadline', 'is not', null)
    .where('deadline', '<=', now.toISOString())
    .execute();
  return rows.map(gateOf);
}

/** The approvals of a run as the designer shows them (RunView.approvals). */
export function approvalsOf(
  gates: Gate[],
  mayDecide?: (gate: Gate) => boolean,
): Record<string, RunApproval> {
  const out: Record<string, RunApproval> = {};
  for (const g of gates) {
    if (g.status === 'cancelled') continue;
    out[g.node.id] = {
      status: g.status,
      // AFS-146: the hosts that wait (or waited) here, for the node's Run tab.
      ...(g.hosts?.length ? ({ hosts: g.hosts } as object) : {}),
      ...(g.decidedBy ? { by: g.decidedByName ?? g.decidedBy } : {}),
      ...(g.decidedAt ? { at: g.decidedAt } : {}),
      ...(g.comment ? { comment: g.comment } : {}),
      // AFS-395: for the step's Run tab on a canvas that shows it (not this server's pages).
      ...(g.summary ? ({ summary: g.summary } as object) : {}),
      // AFS-421: the message as the run rendered it (else as written), for the same Run tab.
      ...(g.message ? { message: g.message } : {}),
      ...(g.status === 'waiting' && mayDecide?.(g) ? { mayDecide: true } : {}),
    };
  }
  return out;
}

export interface Decider {
  user: { id: string; login: string; admin: boolean; groups: string[] };
  access: Access;
}

/** AFS-146: display names of these logins (a login without one names itself). */
export async function namesOf(db: Db, logins: string[]): Promise<Map<string, string>> {
  const wanted = [...new Set(logins.filter(Boolean).map((l) => l.toLowerCase()))];
  if (!wanted.length) return new Map();
  const rows = await db
    .selectFrom('user_account')
    .select(['login', 'name'])
    .where('login', 'in', wanted)
    .execute();
  return new Map(rows.filter((r) => r.name).map((r) => [r.login, r.name]));
}

/** A gate with its decider named as the pages name people. */
export function withNames(gate: Gate, names: Map<string, string>): Gate {
  const name = gate.decidedBy ? names.get(gate.decidedBy.toLowerCase()) : undefined;
  return name ? { ...gate, decidedByName: name } : gate;
}

/**
 * AFS-146: who may decide a gate, by name, for whoever waits on it: the approval's approvers
 * (people by display name, groups by name), else the people and groups holding approve on the
 * flow or its workspace. Who launched the run, and who changed what it does (AFS-493), are left out
 * (`except`) when the workspace does not let them decide. Administrators may always decide and are not listed.
 */
export async function decidersOf(
  db: Db,
  gate: Gate,
  place: { workspace: string; project: string; flowFile: string },
  except: readonly { id: string; login: string }[] = [],
): Promise<string[]> {
  const out: string[] = [];
  const ids = except.map((e) => e.id);
  if (gate.approvers.length) {
    const names = await namesOf(db, gate.approvers);
    // AFS-571: one who is deleted or disabled since does not decide it.
    const wanted = gate.approvers.map((a) => a.toLowerCase());
    const [people, groups] = await Promise.all([
      db
        .selectFrom('user_account')
        .select('login')
        .where('login', 'in', wanted)
        .where('disabled', '=', 0)
        .execute(),
      db.selectFrom('user_group').select('name').execute(),
    ]);
    const there = new Set([
      ...people.map((p) => p.login),
      ...groups.map((g) => g.name.toLowerCase()),
    ]);
    for (const a of gate.approvers)
      if (
        there.has(a.toLowerCase()) &&
        !except.some((e) => e.login.toLowerCase() === a.toLowerCase())
      )
        out.push(names.get(a.toLowerCase()) ?? a);
    return apartFrom(db, out, ids);
  }
  return apartFrom(db, await approveHolders(db, place, ids), ids);
}

/**
 * AFS-211: a group among the deciders that the launcher is in says who else decides: "Sam Reyes
 * (change-board)", its other members by name; a group with nobody else, or with no members at
 * all (AFS-493), is left out. A launcher
 * who reads "change-board decides it" while in change-board cannot tell who can act.
 */
async function apartFrom(db: Db, names: string[], out: readonly string[]): Promise<string[]> {
  if (!names.length) return names;
  const groups = new Set(
    (await db.selectFrom('user_group').select('name').where('name', 'in', names).execute()).map(
      (g) => g.name,
    ),
  );
  const rows = await db
    .selectFrom('user_group')
    .innerJoin('group_member', 'group_member.group_id', 'user_group.id')
    .innerJoin('user_account', 'user_account.id', 'group_member.user_id')
    .select([
      'user_group.name as group',
      'user_account.id as user',
      'user_account.login',
      'user_account.name',
      'user_account.disabled',
    ])
    .where('user_group.name', 'in', names)
    .execute();
  const members = new Map<string, typeof rows>();
  for (const r of rows) members.set(r.group, [...(members.get(r.group) ?? []), r]);
  return names.flatMap((name) => {
    const of = members.get(name);
    if (groups.has(name) && !of?.some((m) => !m.disabled)) return [];
    if (!of?.some((m) => out.includes(m.user))) return [name];
    const others = of
      .filter((m) => !out.includes(m.user) && !m.disabled)
      .map((m) => m.name || m.login)
      .sort((a, b) => a.localeCompare(b));
    if (!others.length) return [];
    const who =
      others.length === 1 ? others[0] : `${others.slice(0, -1).join(', ')} or ${others.at(-1)}`;
    return [`${who} (${name})`];
  });
}

/**
 * AFS-146, AFS-224: who an approval with no approvers asks: the people and groups holding approve
 * on the flow or its workspace, by name (a person by display name, a group by its name), sorted.
 * `except`: ids of people left out (who launched the run, when they may not decide it).
 * Administrators may always decide and are not listed.
 */
export async function approveHolders(
  db: Db,
  place: { workspace: string; project: string; flowFile: string },
  except: readonly string[] = [],
): Promise<string[]> {
  const out: string[] = [];
  const grants = await db
    .selectFrom('access_grant')
    .leftJoin('user_account', 'user_account.id', 'access_grant.principal_id')
    .leftJoin('user_group', 'user_group.id', 'access_grant.principal_id')
    .select([
      'access_grant.principal_type as type',
      'access_grant.principal_id as id',
      'user_account.login',
      'user_account.name as person',
      'user_account.disabled',
      'user_group.name as group',
    ])
    .where('access_grant.level', '=', 'approve')
    .where('access_grant.workspace_id', '=', place.workspace)
    .where((eb) =>
      eb.or([
        eb('access_grant.project_id', 'is', null),
        eb.and([
          eb('access_grant.project_id', '=', place.project),
          eb('access_grant.flow_file', '=', place.flowFile),
        ]),
      ]),
    )
    .execute();
  for (const g of grants) {
    if (g.type === 'group' && g.group) out.push(g.group);
    else if (g.type === 'user' && g.login && !g.disabled && !except.includes(g.id))
      out.push(g.person || g.login);
  }
  return [...new Set(out)].sort((a, b) => a.localeCompare(b));
}

/**
 * AFS-211: whether this person would decide an approval of this flow if they had not launched the
 * run: one of its approvers (by login or a group of theirs), or, with none named, holding approve
 * on the flow or its workspace (themselves or through a group).
 */
export async function wouldDecide(
  db: Db,
  approvers: readonly string[],
  place: { workspace: string; project: string; flowFile: string },
  user: string,
): Promise<boolean> {
  const person = await db
    .selectFrom('user_account')
    .select('login')
    .where('id', '=', user)
    .executeTakeFirst();
  if (!person) return false;
  const groups = await db
    .selectFrom('group_member')
    .innerJoin('user_group', 'user_group.id', 'group_member.group_id')
    .select(['user_group.id', 'user_group.name'])
    .where('group_member.user_id', '=', user)
    .execute();
  if (approvers.length) {
    const names = new Set([person.login, ...groups.map((g) => g.name)].map((n) => n.toLowerCase()));
    return approvers.some((a) => names.has(a.toLowerCase()));
  }
  const held = await db
    .selectFrom('access_grant')
    .select('id')
    .where('level', '=', 'approve')
    .where('workspace_id', '=', place.workspace)
    .where('principal_id', 'in', [user, ...groups.map((g) => g.id)])
    .where((eb) =>
      eb.or([
        eb('project_id', 'is', null),
        eb.and([eb('project_id', '=', place.project), eb('flow_file', '=', place.flowFile)]),
      ]),
    )
    .executeTakeFirst();
  return !!held;
}

/**
 * AFS-571: nobody on the server may decide this approval now, administrators counted in: then its
 * run waits without an answer. The rule of `whyNot`, asked of everyone who can sign in. `except`:
 * who launched the run and who shaped it, where the workspace does not let them decide.
 */
export async function nobodyDecides(
  db: Db,
  approvers: readonly string[],
  place: { workspace: string; project: string; flowFile: string },
  except: readonly string[],
): Promise<boolean> {
  const people = (
    await db
      .selectFrom('user_account')
      .select(['id', 'login', 'is_admin'])
      .where('disabled', '=', 0)
      .execute()
  ).filter((p) => !except.includes(p.id));
  if (people.some((p) => p.is_admin === 1)) return false;
  return !(await grantedDecides(db, approvers, place, except));
}

/**
 * AFS-571: whether anybody who can sign in may decide it by a grant, not only as an administrator:
 * without one the administrators are asked, who are told of no other approval.
 */
export async function grantedDecides(
  db: Db,
  approvers: readonly string[],
  place: { workspace: string; project: string; flowFile: string },
  except: readonly string[],
): Promise<boolean> {
  const people = (
    await db.selectFrom('user_account').select(['id', 'login']).where('disabled', '=', 0).execute()
  ).filter((p) => !except.includes(p.id));
  const grants = await db
    .selectFrom('access_grant')
    .select('principal_id')
    .where('level', '=', 'approve')
    .where('workspace_id', '=', place.workspace)
    .where((eb) =>
      eb.or([
        eb('project_id', 'is', null),
        eb.and([eb('project_id', '=', place.project), eb('flow_file', '=', place.flowFile)]),
      ]),
    )
    .execute();
  const holders = new Set(grants.map((g) => g.principal_id));
  const wanted = new Set(approvers.map((a) => a.toLowerCase()));
  const members = await db
    .selectFrom('group_member')
    .innerJoin('user_group', 'user_group.id', 'group_member.group_id')
    .select(['group_member.user_id as user', 'user_group.id', 'user_group.name'])
    .execute();
  return people.some((p) => {
    const groups = members.filter((m) => m.user === p.id);
    return (
      (holders.has(p.id) || groups.some((g) => holders.has(g.id))) &&
      (!wanted.size ||
        wanted.has(p.login.toLowerCase()) ||
        groups.some((g) => wanted.has(g.name.toLowerCase())))
    );
  });
}

/** Where an approval of a flow is decided, and whether who launches a run may decide it. */
export async function approvalPlace(
  db: Db,
  project: { id: string; workspace: string },
  flowFile: string,
): Promise<{
  workspace: string;
  project: string;
  flowFile: string;
  key: string;
  selfApprove: boolean;
}> {
  const row = await db
    .selectFrom('workspace')
    .select(['key', 'self_approve'])
    .where('id', '=', project.workspace)
    .executeTakeFirstOrThrow();
  return {
    workspace: project.workspace,
    project: project.id,
    flowFile,
    key: row.key,
    selfApprove: row.self_approve === 1,
  };
}

/** Why this person may not decide this gate; undefined when they may. */
export function whyNot(
  who: Decider,
  gate: Gate,
  run: {
    workspace: string;
    project: string;
    flowFile: string;
    requestedBy: string;
    changedBy?: readonly RunChanger[];
  },
  selfApprove: boolean,
): string | undefined {
  if (!who.user.admin) {
    if (!who.access.approves(run.workspace, run.project, run.flowFile))
      // AFS-289: in the Access page's words, not the API's ("grant").
      return 'Only people given Approve on this flow or its workspace decide its approvals';
    if (gate.approvers.length) {
      const names = new Set([who.user.login, ...who.user.groups].map((n) => n.toLowerCase()));
      if (!gate.approvers.some((a) => names.has(a.toLowerCase())))
        return `Only ${gate.approvers.join(', ')} may decide this approval`;
    }
  }
  if (!selfApprove && run.requestedBy === who.user.id)
    // AFS-193: said to the launcher, who cannot open the setting that changes it: no pointer to
    // a page they do not have, only who can.
    return 'You launched this run, so others decide its approvals (only an administrator can change that)';
  // AFS-493: nor does who chose what somebody else's schedule or signed link runs.
  const changed = selfApprove ? undefined : run.changedBy?.find((c) => c.id === who.user.id);
  if (changed)
    return `You changed the ${changed.what === 'schedule' ? 'schedule this run comes from' : 'operation this run is of, after it was scheduled or linked'}, so others decide its approvals (only an administrator can change that)`;
  return undefined;
}

/**
 * A run that stops while it waits takes its waiting gate with it: nobody is asked any more.
 * Resolves with the gates it closed (AFS-185: their approvers are told).
 */
export async function closeGates(db: Db, run: string, by?: string): Promise<string[]> {
  const open = await db
    .selectFrom('run_gate')
    .select('id')
    .where('run_id', '=', run)
    .where('status', '=', 'waiting')
    .execute();
  if (!open.length) return [];
  await db
    .updateTable('run_gate')
    // AFS-110: who stopped the run is who cancelled its gate (the page said "by nobody").
    .set({
      status: 'cancelled',
      ...(by ? { decided_by: by, decided_at: new Date().toISOString() } : {}),
    })
    .where('run_id', '=', run)
    .where('status', '=', 'waiting')
    .execute();
  return open.map((g) => g.id);
}

/** What decides a gate and lets its run go on in one write (`RunQueue.resumeWhen`). */
export interface GateQueue {
  resumeWhen(run: string, decide: (trx: Db) => Promise<boolean>, now?: Date): Promise<boolean>;
  endWaiting(
    run: string,
    read: (trx: Db) => Promise<EndAtGate | undefined>,
    now?: Date,
  ): Promise<string | undefined>;
}

/** How a waiting run ends at its approval without going on. */
export interface EndAtGate {
  error: string;
  /** The approval's step: its hosts read as stopped there. */
  at: string;
  approvals: Record<string, RunApproval>;
}

/** A gate whose time ran out times out and its run goes on; false when it was decided already. */
export const timeOutGate = (queue: GateQueue, gate: Gate, now = new Date()): Promise<boolean> =>
  queue.resumeWhen(
    gate.run,
    (trx) =>
      decideGate(
        trx,
        gate.id,
        { status: 'timed out', by: 'the server', comment: 'Nobody decided in time' },
        now,
      ),
    now,
  );

/** AFS-570: the audit log has who decided every other approval: that nobody did is there too. */
export async function timeOutSaid(db: Db, gate: Gate, now = new Date()): Promise<void> {
  const run = await db
    .selectFrom('run')
    .select(['number', 'flow_name'])
    .where('id', '=', gate.run)
    .executeTakeFirst();
  if (!run) return;
  await recordAudit(db, {
    at: now.toISOString(),
    actor: null,
    source: 'server',
    action: 'approval.time-out',
    object: { type: 'run', id: gate.run, name: `${run.flow_name} #${run.number}` },
    result: 'ok',
    detail: { approval: gate.node.title, decision: 'timed out' },
  }).catch(() => undefined);
}

/**
 * Gates whose time ran out time out: the server decides them so, and their runs go on, the
 * waiting hosts through the approval's timeout port. Resolves with the runs that went on.
 */
export async function timeOutDue(
  db: Db,
  queue: GateQueue,
  now = new Date(),
  /** AFS-29: told of each gate that timed out. */
  timedOut?: (run: string, gate: string) => void,
): Promise<string[]> {
  const went: string[] = [];
  for (const gate of await dueGates(db, now)) {
    if (!(await timeOutGate(queue, gate, now))) continue;
    await timeOutSaid(db, gate, now);
    went.push(gate.run);
    timedOut?.(gate.run, gate.id);
  }
  return went;
}

/**
 * AFS-470: how old a decision may be for its run to go on by itself after a crash. A server that
 * restarts is back within minutes, and who decided still expects the run to go. Later, someone may
 * have done the work by hand, so an old approval must not start changing devices unasked.
 */
export const GOES_ON_WITHIN_MS = 15 * 60_000;

/** A decision taken a moment ago; one whose time is missing or ahead of the clock is not. */
const isRecent = (gate: Gate, now: Date): boolean =>
  Math.abs(now.getTime() - Date.parse(gate.decidedAt ?? '')) <= GOES_ON_WITHIN_MS;

/** Why a run ends at an old decision: what was decided, what ran, what to do now. */
function tooOld(gate: Gate): string {
  const when = gate.decidedAt
    ? `at ${gate.decidedAt.slice(0, 16).replace('T', ' ')} UTC`
    : 'at a time that was not kept';
  const who = gate.decidedByName ?? gate.decidedBy;
  const decided =
    gate.status === 'timed out'
      ? `The approval ${gate.node.title} timed out ${when}`
      : `The approval ${gate.node.title} was ${gate.status} ${when}${who ? ` by ${who}` : ''}`;
  return `${decided}, but the server stopped before the run went on. Nothing after the approval ran. That was too long ago for the run to go on by itself: check its devices, then start it again`;
}

/**
 * AFS-470: runs that wait although their newest approval is decided. A server that died between
 * the two writes (they were two once) left such runs, and nothing would have woken them. One
 * decided a moment ago goes on; one decided longer ago ends as failed and says why.
 */
export async function resumeDecided(
  db: Db,
  queue: GateQueue,
  now = new Date(),
): Promise<{ went: string[]; ended: { run: string; why: string }[] }> {
  const waiting = await db
    .selectFrom('run')
    .select('id')
    .where('state', '=', 'waiting')
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('run_gate')
            .select('run_gate.id')
            .whereRef('run_gate.run_id', '=', 'run.id')
            .where('run_gate.status', '=', 'waiting'),
        ),
      ),
    )
    .execute();
  const went: string[] = [];
  const ended: { run: string; why: string }[] = [];
  for (const { id } of waiting) {
    const decided = async (trx: Db) => {
      const gate = await lastGate(trx, id);
      return gate && gate.status !== 'waiting' && gate.status !== 'cancelled' ? gate : undefined;
    };
    const recent = async (trx: Db) => {
      const gate = await decided(trx);
      return !!gate && isRecent(gate, now);
    };
    if (await queue.resumeWhen(id, recent, now)) {
      went.push(id);
      continue;
    }
    const why = await queue.endWaiting(
      id,
      async (trx) => {
        const gate = await decided(trx);
        if (!gate || isRecent(gate, now)) return undefined;
        return {
          error: tooOld(gate),
          at: gate.node.id,
          approvals: approvalsOf(await gatesOf(trx, id)),
        };
      },
      now,
    );
    if (why) ended.push({ run: id, why });
  }
  return { went, ended };
}
