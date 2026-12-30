// AFS-569: the names a change of an inventory takes away, and what each is called after it.
import type { InventoryModel } from '@ansible-flow/core/inventory/model';
import type { InventoryChangeOp } from '@ansible-flow/core/inventory/plan';

export interface Gone {
  name: string;
  kind: 'group' | 'host';
  /** What it is called now. */
  now?: string;
}

/** Whether a change set takes any name away: others need no second look at the inventory. */
export const takesNames = (ops: readonly InventoryChangeOp[]) =>
  ops.some((op) => /^(remove|rename)_(group|host)$/.test(op.op));

/** The groups and hosts of the inventory before a change that it no longer has after it. */
export function goneNames(
  before: Pick<InventoryModel, 'groups' | 'hosts'>,
  after: Pick<InventoryModel, 'groups' | 'hosts'>,
  ops: readonly InventoryChangeOp[] = [],
): Gone[] {
  const left = new Set([...after.groups, ...after.hosts].map((x) => x.name));
  const now = (kind: Gone['kind'], name: string) => {
    let at = name;
    for (const op of ops)
      if (op.op === `rename_${kind}` && (op as unknown as Record<string, string>)[kind] === at)
        at = (op as { to: string }).to;
    return at !== name && left.has(at) ? { now: at } : {};
  };
  const of = (kind: Gone['kind'], names: { name: string }[]) =>
    names
      .filter((x) => !left.has(x.name) && x.name !== 'all' && x.name !== 'ungrouped')
      .map((x) => ({ name: x.name, kind, ...now(kind, x.name) }));
  return [...of('group', before.groups), ...of('host', before.hosts)];
}
