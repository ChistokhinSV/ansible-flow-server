// The devices a run was for, by its launch and its inventory at its commit. Asked only where the
// run itself never said a word of its hosts (its worker or its server was killed in its first
// seconds): it may have changed any of them, so they are named as not known, not left out.
import { buildVarIndex } from '@ansible-flow/core/inventory/varIndex';
import type { Kysely } from 'kysely';
import { hostsOf, type InventoryNames } from '../actions/store';
import type { Schema } from '../db/schema';
import { INVENTORY_FILE, inventoryFs, inventoryTextAt } from '../inventories/store';
import type { VarIndexes } from '../projects/vars';
import { globbed, wantedNames } from './inventoryCheck';
import type { Run } from './queue';

async function namesFor(
  deps: { db: Kysely<Schema>; vars: VarIndexes },
  run: Run,
): Promise<InventoryNames | undefined> {
  const own = run.workspaceInventory;
  if (!own)
    return deps.vars.index(run.project, run.commit, {
      inventory: run.inventory ?? '',
    });
  const text = await inventoryTextAt(deps.db, own.id, own.version, own.read);
  return text === undefined
    ? undefined
    : buildVarIndex(inventoryFs(text), { inventory: INVENTORY_FILE });
}

/**
 * Its devices, in order. A name the inventory does not have is kept as it was given; a pattern
 * that only Ansible can read names none.
 */
export async function runDevices(
  deps: { db: Kysely<Schema>; vars: VarIndexes },
  run: Run,
): Promise<string[]> {
  const names = (await namesFor(deps, run).catch(() => undefined)) ?? { hosts: [], groups: {} };
  const read = (text: string) => {
    const got = hostsOf(text, names);
    const hosts = got.patterns.flatMap((p) => names.hosts.filter((h) => globbed(p, h)));
    return {
      hosts: [...got.hosts, ...got.unknown.filter((n) => n !== 'all'), ...hosts],
      whole: got.patterns.every((p) => /^[\w.*?-]+$/.test(p)),
    };
  };
  const all = [...read(run.targets.join(',')).hosts, ...(run.typedHosts?.hosts ?? [])];
  const limit = run.limit ? read(run.limit) : undefined;
  // A limit that cannot be read here narrows nothing: too many named is the safe side.
  const kept = limit?.whole ? all.filter((h) => limit.hosts.includes(h)) : all;
  return [...new Set(kept)];
}

/**
 * R2T6-1: the names a run is started for, asked as it is taken: whichever of them the inventory
 * Ansible reads does not have did not run. A run that names no inventory takes the one Ansible's own
 * configuration has, which only Ansible knows: its groups are then names, not the devices in them.
 */
export async function runWanted(
  deps: { db: Kysely<Schema>; vars: VarIndexes },
  run: Run,
  limitHosts?: readonly string[],
): Promise<string[]> {
  const names =
    run.workspaceInventory || run.inventory
      ? await namesFor(deps, run).catch(() => undefined)
      : undefined;
  return wantedNames(run, limitHosts, names);
}
