// AFS-436 (ADR-0044 §6, test/contract/run-plan.json): a run's plan, the facts it runs with, in
// full, and its fingerprint. Whoever was shown a plan sends the fingerprint back with the launch
// (`expect`): when the facts moved in between (a commit, the inventory, the devices it resolves
// to, an input), the launch is refused with the plan as it is now and nothing runs. The
// fingerprint is a check, not a permission: the launch's own rights and checks still decide.
//
// Only what changes what runs is in it. Names shown beside ids, times, and secret values are not:
// a secret says only whether it is given or stored, so a short password is never hashed into a
// value people see.
import { createHash } from 'node:crypto';
import type { Kysely } from 'kysely';
import type { AtMost } from '../actions/types';
import type { Schema } from '../db/schema';
import { shownNumbers } from './numbers';
import type { LaunchForm, PreparedLaunch } from './prepare';
import { withinLimit } from './reach';
import type { SavedAt } from './savedAt';
import type { StepDevices } from './stepDevices';

export const PLAN_VERSION = 1;

export interface RunPlan {
  version: typeof PLAN_VERSION;
  operation: string;
  commit: string;
  flow: { file: string; key: string; version: number };
  mode: PreparedLaunch['mode'];
  /** The hosts and groups the flow starts on, in order, as given. */
  targets: string[];
  /** A flow that wraps a playbook, or a launch that named its devices: those it runs on, in order. */
  devices?: string[];
  /** The launch named those devices, fewer than it would run on: a run again keeps to them. */
  narrowed?: true;
  /**
   * AFS-570: whether the commit is the one its operation was published at then (absent: it was
   * pinned to none). Kept for Run again, and not a fact: it is not in the fingerprint.
   */
  publication?: 'pinned' | 'other';
  /**
   * AFS-463: the devices steps reach besides those: where a step has a target of its own, what it
   * delegates to, or why that is known only when it runs. Absent: no step does.
   */
  stepDevices?: StepDevices[];
  /** AFS-573: the counts of its form that the run checks on its inventory before its first step. */
  atMost?: AtMost[];
  /** AFS-591: what its device scope allows, which the run holds every connection to. */
  scope?: string[];
  /** Some steps run on the controller, which is none of its devices (runs/controller.ts). */
  controllerSteps?: true;
  limit?: string;
  typedHosts?: PreparedLaunch['typedHosts'];
  /**
   * The inventory: a file of the commit, or a workspace inventory by id and version (and, when
   * dynamic, the answer it runs with: a new one is kept only when it differs).
   */
  inventory?: { file: string } | { workspace: string; version: number; read?: number };
  /** Inputs as the flow gets them; a secret one only as `given`, `stored` or absent. */
  inputs: Record<string, unknown>;
  credentials: string[];
  /**
   * AFS-499: when each credential the run uses (its workspace inventory's too), by id, and each
   * stored secret input it takes, by name, was last saved: replaced contents are another plan.
   */
  saved?: SavedAt;
  image?: string;
  /** The approvals a real run waits at, with who decides each. */
  approvals: { title: string; approvers: string[] }[];
  /** Steps that change devices even in a check. */
  realInCheck: string[];
  /**
   * AFS-505: of a check run: steps whose role, playbook or included file does so, and steps it is
   * not known of. Absent: none.
   */
  insideCheck?: { steps: string[]; unknown: string[] };
  /**
   * AFS-449: where its runs go: the operation's worker targets (a worker by id, or tags, with
   * their conditions and waits) and `lastResort: none` when it never falls back to the server's
   * last resort. Absent: the server's default tags and last resort.
   */
  workers?: NonNullable<PreparedLaunch['route']>;
  /**
   * Run again: the run it runs again, and the hosts it is limited to, in order (none: all of
   * them, as the launch's targets say).
   */
  again?: { run: string; hosts?: string[] };
}

/** The plan of a prepared launch. */
export function planOf(launch: PreparedLaunch, form: LaunchForm): RunPlan {
  const secret = new Map(form.fields.filter((f) => f.secret).map((f) => [f.name, f]));
  const inputs: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(launch.inputs))
    if (!secret.has(name)) inputs[name] = shownNumbers(value);
  // A value typed at launch wins over a stored one (AFS-400).
  for (const [name, field] of secret) {
    const value = launch.inputs[name];
    if (launch.saved?.inputs?.[name]) inputs[name] = 'stored';
    else if (value !== undefined && value !== '') inputs[name] = 'given';
    else if (field.stored) inputs[name] = 'stored';
  }
  const own = launch.workspaceInventory;
  const stepDevices = withinLimit(launch.stepDevices, launch.limitedTo);
  return {
    version: PLAN_VERSION,
    operation: launch.operation,
    commit: launch.commit,
    flow: { file: launch.flow.file, key: launch.flow.key, version: launch.flow.version },
    mode: launch.mode,
    targets: [...launch.targets],
    ...(launch.devices ? { devices: [...launch.devices] } : {}),
    ...(launch.narrowed ? { narrowed: true as const } : {}),
    ...(launch.publication ? { publication: launch.publication } : {}),
    ...(launch.controllerSteps ? { controllerSteps: true as const } : {}),
    ...(stepDevices.length ? { stepDevices } : {}),
    ...(launch.atMost?.length ? { atMost: launch.atMost } : {}),
    ...(launch.scope ? { scope: [...launch.scope] } : {}),
    ...(launch.limit ? { limit: launch.limit } : {}),
    ...(launch.typedHosts ? { typedHosts: launch.typedHosts } : {}),
    ...(own
      ? {
          inventory: {
            workspace: own.id,
            version: own.version,
            ...(own.read !== undefined ? { read: own.read } : {}),
          },
        }
      : launch.inventory
        ? { inventory: { file: launch.inventory } }
        : {}),
    inputs,
    credentials: [...launch.credentials],
    ...(launch.saved ? { saved: structuredClone(launch.saved) } : {}),
    ...(launch.eeImage ? { image: launch.eeImage } : {}),
    ...(launch.route ? { workers: structuredClone(launch.route) } : {}),
    approvals: (form.approvals ?? []).map((a) => ({ title: a.title, approvers: [...a.approvers] })),
    realInCheck: [...(form.happens?.realInCheck ?? [])],
    ...(launch.mode === 'check' && form.happens?.inside
      ? { insideCheck: structuredClone(form.happens.inside) }
      : {}),
  };
}

/** JSON with every object's keys sorted: the same facts always give the same text. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(value ?? null);
}

/** What a caller sends back as `expect`: `sha256:<hex>` of the plan's canonical JSON. */
export const fingerprintOf = ({ publication: _kept, ...facts }: RunPlan): string =>
  factsFingerprint(facts);

/** The same fingerprint of any facts (AFS-481: an operation's form). */
export const factsFingerprint = (facts: unknown): string =>
  `sha256:${createHash('sha256').update(canonical(facts)).digest('hex')}`;

/** What a refused launch answers: its status and body. */
export interface PlanRefusal {
  status: 409 | 428;
  body: { error: string; message: string; plan: unknown; expect: string };
}

/**
 * Whether a launch may go with the plan it would run: refused when the caller expected another
 * plan, or when it must say which plan and did not. `shown` is the plan as this caller may see
 * it (a published operation's runner does not see its credentials); the fingerprint is always of
 * the whole plan.
 */
export function planRefusal(opts: {
  plan: RunPlan;
  expect: string | undefined;
  /** A real run by a program at /api/v2: it must send `expect`. */
  required: boolean;
  /** Where the caller gets a plan to expect, for the words of a 428. */
  checkAt: string;
  shown?: unknown;
}): PlanRefusal | undefined {
  const fingerprint = fingerprintOf(opts.plan);
  const plan = opts.shown ?? opts.plan;
  if (opts.expect && opts.expect !== fingerprint)
    return {
      status: 409,
      body: {
        error: 'plan_changed',
        message:
          'What this would run changed since it was shown (the commit, the inventory, the devices, an input or a credential): look at the plan again and send its expect',
        plan,
        expect: fingerprint,
      },
    };
  if (!opts.expect && opts.required)
    return {
      status: 428,
      body: {
        error: 'plan_expected',
        message: `A real run started by a program at /api/v2 says which plan it runs: send the expect of ${opts.checkAt} with the same body`,
        plan,
        expect: fingerprint,
      },
    };
  return undefined;
}

/** A published operation's runner sees the plan without the credentials it runs with. */
export function runnerPlan(plan: RunPlan): Omit<RunPlan, 'credentials' | 'saved'> {
  const { credentials: _credentials, saved: _saved, ...rest } = plan;
  return rest;
}

/** Keeps the plan with the run it started (`run.plan_json`). */
export async function keepPlan(db: Kysely<Schema>, run: string, plan: RunPlan): Promise<void> {
  await db
    .updateTable('run')
    .set({ plan_json: JSON.stringify(plan) })
    .where('id', '=', run)
    .execute();
}
