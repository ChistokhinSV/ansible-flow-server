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
import type { LaunchForm, PreparedLaunch } from './prepare';

export const PLAN_VERSION = 1;

export interface RunPlan {
  version: typeof PLAN_VERSION;
  operation: string;
  commit: string;
  flow: { file: string; key: string; version: number };
  mode: PreparedLaunch['mode'];
  /** The hosts and groups the flow starts on, in order, as given. */
  targets: string[];
  /** A flow that wraps a playbook: the devices it runs on, in order. */
  devices?: string[];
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
  image?: string;
  /** The approvals a real run waits at, with who decides each. */
  approvals: { title: string; approvers: string[] }[];
  /** Steps that change devices even in a check. */
  realInCheck: string[];
}

/** The plan of a prepared launch. */
export function planOf(launch: PreparedLaunch, form: LaunchForm): RunPlan {
  const secret = new Map(form.fields.filter((f) => f.secret).map((f) => [f.name, f]));
  const inputs: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(launch.inputs))
    if (!secret.has(name)) inputs[name] = value;
  // A value typed at launch wins over a stored one (AFS-400).
  for (const [name, field] of secret) {
    const value = launch.inputs[name];
    if (value !== undefined && value !== '') inputs[name] = 'given';
    else if (field.stored) inputs[name] = 'stored';
  }
  const own = launch.workspaceInventory;
  return {
    version: PLAN_VERSION,
    operation: launch.operation,
    commit: launch.commit,
    flow: { file: launch.flow.file, key: launch.flow.key, version: launch.flow.version },
    mode: launch.mode,
    targets: [...launch.targets],
    ...(launch.devices ? { devices: [...launch.devices] } : {}),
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
    ...(launch.eeImage ? { image: launch.eeImage } : {}),
    approvals: (form.approvals ?? []).map((a) => ({ title: a.title, approvers: [...a.approvers] })),
    realInCheck: [...(form.happens?.realInCheck ?? [])],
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
export const fingerprintOf = (plan: RunPlan): string =>
  `sha256:${createHash('sha256').update(canonical(plan)).digest('hex')}`;
