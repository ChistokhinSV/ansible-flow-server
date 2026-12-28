// AFS-437: a publication's hard scope: the devices any run of its operation may touch, as groups,
// host names or host patterns of the inventory, and how many at most. It is checked on the hosts
// a launch resolves to, at the inventory the run takes, on every path that starts a run. What
// cannot be checked (a pattern, a name no file has) is refused, never read as allowed.
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';
import type { LaunchConfig } from '../launch/configs';
import { type LaunchForm, type PrepareDeps, type PreparedLaunch, varsFor } from '../launch/prepare';
import { stepDevicesWords } from '../launch/stepDevices';
import { inventoryOf } from './form';
import { groupHosts, hostsOf, type InventoryNames } from './store';
import { type ActionHosts, type PublicationScope, scopeOfText } from './types';

export type { PublicationScope } from './types';

/** Ansible runs these on the controller: they are never devices (scope.json). */
const CONTROLLER = new Set(['localhost', '127.0.0.1', '::1']);

const GLOB = /[*?]/;
/** `*` any run of characters, `?` one; everything else as written (readScope takes no other). */
const globOf = (pattern: string): RegExp =>
  new RegExp(
    `^${[...pattern].map((c) => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.+()]/g, '\\$&'))).join('')}$`,
    'u',
  );

/** The inventory hosts a scope allows, and its patterns to match other names against. */
function allowedOf(scope: PublicationScope, inventory: InventoryNames) {
  const hosts = new Set<string>();
  const globs: RegExp[] = [];
  for (const a of scope.allow)
    if (Object.hasOwn(inventory.groups, a))
      for (const h of groupHosts(inventory.groups, a) ?? []) hosts.add(h);
    else if (GLOB.test(a)) globs.push(globOf(a));
    else hosts.add(a);
  return (name: string) => hosts.has(name) || globs.some((g) => g.test(name));
}

const shown = (names: string[]) =>
  names.slice(0, 4).join(', ') + (names.length > 4 ? `, and ${names.length - 4} more` : '');

export interface ScopeRefusal {
  status: 409;
  body: { error: 'outside_scope'; message: string; field?: string; hosts?: string[] };
}

const refusal = (message: string, field?: string, hosts?: string[]): ScopeRefusal => ({
  status: 409,
  body: {
    error: 'outside_scope',
    message,
    ...(field ? { field } : {}),
    ...(hosts?.length ? { hosts } : {}),
  },
});

/**
 * What a launch resolved to, held against a scope: undefined when every device it names is in
 * the scope and there are at most `max`. Each host list is read on its own (a group limit of one
 * field never widens another); the limit only narrows.
 */
export function scopeProblem(
  scope: PublicationScope,
  launch: Pick<
    PreparedLaunch,
    'targets' | 'devices' | 'limit' | 'typedHosts' | 'inputs' | 'stepDevices'
  >,
  fields: readonly { name: string; type?: string; targets?: boolean }[],
  inventory: InventoryNames | undefined,
): ScopeRefusal | undefined {
  if (!inventory)
    return refusal('The inventory cannot be read now, so the scope cannot be checked: try again');
  if (inventory.unread)
    return refusal(
      `The scope cannot be checked: the inventory could not be read here (${inventory.unread})`,
    );
  const allowed = allowedOf(scope, inventory);
  const lists: { field?: string; names: string[] }[] = [];
  const asList = (v: unknown): string[] =>
    Array.isArray(v) ? v.map(String) : typeof v === 'string' ? v.split(',') : [];
  // A wrapped playbook's devices are already resolved: they are what runs.
  if (launch.devices) lists.push({ field: 'devices', names: launch.devices });
  else lists.push({ field: 'targets', names: launch.targets });
  // The targets field of a wrapped playbook is its devices above: what was picked and dropped
  // (confirmed so) does not run.
  for (const f of fields)
    if (f.type === 'host_list' && !(launch.devices && f.targets))
      lists.push({ field: f.name, names: asList(launch.inputs[f.name]) });
  const typed = new Set(launch.typedHosts?.hosts ?? []);
  const devices = new Set<string>();
  /** The input that names a device, to say where to change it (R3T6-13). */
  const namedBy = new Map<string, string>();
  const starts = fields.find((f) => f.targets)?.name;
  for (const list of lists) {
    const text = list.names
      .map((n) => n.trim())
      .filter((n) => n && !typed.has(n))
      .join(',');
    const got = hostsOf(text, inventory);
    // A group (or "all") of a source read only when it runs may have more hosts then.
    const open =
      inventory.dynamic || inventory.cut
        ? list.names
            .map((n) => n.trim())
            .filter((n) => n === 'all' || (inventory.groups[n] && !inventory.hosts.includes(n)))
        : [];
    const unclear = [...got.patterns, ...got.unknown, ...open];
    if (unclear.length)
      return refusal(
        `${shown(unclear)} cannot be checked against the scope: name hosts or groups of the inventory`,
        list.field,
      );
    const by = fields.some((f) => f.name === list.field) ? list.field : starts;
    for (const h of got.hosts)
      if (!CONTROLLER.has(h)) {
        devices.add(h);
        if (by && !namedBy.has(h)) namedBy.set(h, by);
      }
  }
  for (const h of typed) devices.add(h);
  // AFS-463: a step with a target of its own, or one that delegates, reaches devices the pick
  // does not name. What cannot be worked out now is refused.
  const own = launch.stepDevices ?? [];
  const hidden = own.find((u) => u.unknown);
  if (hidden)
    return refusal(
      `The devices of a step cannot be checked against the scope: ${stepDevicesWords(hidden)}`,
    );
  // A wrapped playbook's run is limited to its devices, its other steps too.
  if (!launch.devices)
    for (const u of own) if (u.by === 'target') for (const h of u.hosts) devices.add(h);
  if (launch.limit) {
    const limit = hostsOf(launch.limit, inventory);
    // A pattern in the limit narrows by rules only Ansible applies: the devices stay as picked.
    // Nor does a group whose hosts are found only when it runs: it may keep more than is known.
    const open =
      (inventory.dynamic || inventory.cut) &&
      launch.limit.split(',').some((n) => !inventory.hosts.includes(n.trim()));
    if (!limit.patterns.length && !open) {
      const keep = new Set([...limit.hosts, ...limit.unknown]);
      for (const h of [...devices]) if (!keep.has(h) && !typed.has(h)) devices.delete(h);
    }
  }
  // A limit never holds a delegation back.
  for (const u of own) if (u.by === 'delegate') for (const h of u.hosts) devices.add(h);
  // An empty selection is never "all": a run that reaches no device is not one this scope allows.
  if (!devices.size)
    return refusal('This launch names no devices: pick the devices it runs on', 'targets');
  const outside = [...devices].filter((h) => !allowed(h)).sort();
  const change = [...new Set(outside.flatMap((h) => namedBy.get(h) ?? []))];
  if (outside.length)
    return refusal(
      `${shown(outside)} ${outside.length === 1 ? 'is' : 'are'} outside this operation's scope (${scope.allow.join(', ')})${change.length ? `. Fill in ${change.join(' and ')} with devices of the scope` : ''}`,
      undefined,
      outside,
    );
  if (devices.size > scope.max)
    return refusal(
      `This launch reaches ${devices.size} devices; this operation runs on at most ${scope.max}`,
    );
  return undefined;
}

/** The scope of an operation's publication, read fresh; undefined: none. */
export async function scopeOf(
  db: Kysely<Schema>,
  operation: string,
): Promise<PublicationScope | undefined> {
  const row = await db
    .selectFrom('launch_config')
    .select('form_scope')
    .where('id', '=', operation)
    .executeTakeFirst();
  return scopeOfText(row?.form_scope);
}

/**
 * AFS-437: a prepared launch against its operation's scope, on the inventory the run takes.
 * Undefined: no scope, or inside it. Who may run outside it on purpose is the caller's to say.
 */
export async function scopeRefusal(
  deps: Pick<PrepareDeps, 'db' | 'git' | 'vars'>,
  config: LaunchConfig,
  prepared: { launch: PreparedLaunch; form: LaunchForm },
): Promise<ScopeRefusal | undefined> {
  const scope = await scopeOf(deps.db, config.id);
  if (!scope) return undefined;
  const inventory = await inventoryOf({ db: deps.db, vars: varsFor(deps) }, config, prepared.form);
  return scopeProblem(scope, prepared.launch, prepared.form.fields, inventory);
}

/**
 * AFS-447: the names a launch form offers, cut to its operation's scope, so nobody is offered a
 * device every path that starts a run then refuses. A group stays when all its hosts are in the
 * scope. `cut` false (someone who may change the operation): every name stays, and the answer
 * still says the scope, for a run outside it on purpose.
 */
export async function scopedHosts(
  deps: Pick<PrepareDeps, 'db' | 'git' | 'vars'>,
  config: LaunchConfig,
  form: LaunchForm | undefined,
  answer: ActionHosts,
  cut: boolean,
): Promise<ActionHosts> {
  const scope = await scopeOf(deps.db, config.id);
  if (!scope) return answer;
  const said = { ...answer, scope: { allow: [...scope.allow], max: scope.max } };
  if (!cut || !form) return said;
  const inventory = await inventoryOf({ db: deps.db, vars: varsFor(deps) }, config, form);
  if (!inventory) return said;
  const allowed = allowedOf(scope, inventory);
  const whole = (group: string) => {
    const hosts = (groupHosts(inventory.groups, group) ?? []).filter((h) => !CONTROLLER.has(h));
    return hosts.length > 0 && hosts.every(allowed);
  };
  const groups = answer.groups.filter(whole);
  return {
    ...said,
    hosts: answer.hosts.filter(allowed),
    groups,
    ...(answer.inGroup
      ? {
          inGroup: Object.fromEntries(
            Object.entries(answer.inGroup).map(([g, hosts]) => [g, hosts.filter(allowed)]),
          ),
        }
      : {}),
    ...(answer.sizes
      ? {
          sizes: Object.fromEntries(
            Object.entries(answer.sizes).filter(([g]) => groups.includes(g) || answer.inGroup?.[g]),
          ),
        }
      : {}),
  };
}
