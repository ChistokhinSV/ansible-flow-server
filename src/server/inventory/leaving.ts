// A change that takes more with it than it says. Designer packages up to 2.0.0-rc.10 delete the
// groups a YAML inventory nests in a deleted group, and lose or change the variables of a host that
// leaves one group, its address among them, or of a moved group; they see a group put inside itself
// in one file only. Newer ones keep all of it: this finds nothing there.
import {
  editInventory,
  groupTree,
  type InventoryFile,
  inlineVars,
} from '@ansible-flow/core/inventory/edit';
import {
  type InventoryChangeOp,
  type InventoryPlan,
  pathBefore,
} from '@ansible-flow/core/inventory/plan';

const probe = editInventory(
  [{ path: 'h.yml', kind: 'yaml', text: 'a:\n  children:\n    b:\n      hosts:\n        h:\n' }],
  { op: 'remove_group', group: 'a' },
);
const KEEPS = probe.ok && !!probe.files[0]?.text.includes('h:');

/** Such a designer reads the first of several values; a run uses the last. */
const varsOf = (files: readonly InventoryFile[], host: string) => {
  const groups = [...groupTree(files)].filter(([, g]) => g.hosts.has(host)).map(([name]) => name);
  const out = new Map<string, string>();
  for (const f of files) {
    const all = [...groups, 'ungrouped'].flatMap((under) =>
      inlineVars([f], { host, under, ranges: true }),
    );
    for (const v of all.sort((x, y) => x.line - y.line))
      out.set(v.key, JSON.stringify([v.value, v.raw, v.vaulted]));
  }
  return out;
};

/** Why the plan is not made, or undefined. */
export function takesMore(
  texts: readonly InventoryFile[],
  ops: readonly InventoryChangeOp[],
  plan: InventoryPlan,
): string | undefined {
  const leaving = ops.flatMap((op) =>
    op?.op === 'move_host' || (op?.op === 'remove_host' && op.group) ? [op.host] : [],
  );
  const removed = ops.flatMap((op) => (op?.op === 'remove_group' ? [op.group] : []));
  const moved = ops.flatMap((op) =>
    op?.op === 'move_group' || (op?.op === 'add_group' && op.parent) ? [op.group] : [],
  );
  if (KEEPS || ![leaving, removed, moved].some((l) => l.length)) return undefined;
  const after = texts.map((f) => {
    const w = plan.writes.find((x) => pathBefore(x.path, plan.renames) === f.path);
    return w ? { ...f, text: w.text } : f;
  });
  const was = groupTree(texts);
  const now = groupTree(after);
  const renamed = new Set(ops.flatMap((op) => (op?.op === 'rename_group' ? [op.group] : [])));
  const under = (tree: typeof was, group: string) => {
    const inside = new Set<string>([group]);
    for (const name of inside) for (const [n, g] of tree) if (g.parents.has(name)) inside.add(n);
    return inside;
  };
  for (const group of moved) {
    const inside = under(now, group);
    if ([...(now.get(group)?.parents ?? [])].some((p) => inside.has(p)))
      return `${group} would be inside itself, by what another file says: a group cannot hold itself`;
    leaving.push(...[...under(was, group)].flatMap((n) => [...(was.get(n)?.hosts ?? [])]));
  }
  for (const group of removed) {
    const inside = under(was, group);
    const lost = [...inside].filter((n) => !removed.includes(n) && !renamed.has(n) && !now.has(n));
    if (lost.length)
      return `Removing ${group} would also remove what is inside it: ${lost.join(', ')}. Move it out of ${group} on the Files tab first`;
    leaving.push(...[...inside].flatMap((n) => [...(was.get(n)?.hosts ?? [])]));
  }
  const there = new Set([...now.values()].flatMap((g) => [...g.hosts]));
  for (const host of new Set(leaving)) {
    if (!there.has(host)) continue;
    const had = varsOf(texts, host);
    const has = varsOf(after, host);
    const key = [...new Set([...had.keys(), ...has.keys()])].find(
      (k) =>
        had.get(k) !== has.get(k) &&
        !ops.some(
          (op) =>
            (op.op === 'set_var' || op.op === 'remove_var') && op.host === host && op.key === k,
        ),
    );
    if (key)
      return `${key} of ${host} would change, as several groups write variables on it: change it on the Files tab`;
  }
  return undefined;
}
