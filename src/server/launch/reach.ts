// AFS-463: the devices the steps of a flow reach besides the ones its run starts on: a step's own
// inventory_target (its own or its subflow's) and what it delegates to. Worked out before the run
// from the flow, the run's inputs and the inventory, for the plan people are shown and for the
// device scope of a published operation. What only the run can know is said as that, never left out.
import { effectiveTargets } from '@ansible-flow/core/engine/targets';
import { disabledBy } from '@ansible-flow/core/flow/disabled';
import { modelOf } from '@ansible-flow/core/flow/model';
import type { FlowDocument, FlowNode } from '@ansible-flow/core/flow/types';
import { hostsOf, type InventoryNames } from '../actions/store';
import { hostNames, patternWords } from './hostNames';
import type { StepDevices } from './stepDevices';
import { ADDRESS, addressIn, addressSet, loopVars, OWN_HOST, readCode, roleFiles } from './wrapped';

/** Ansible runs these on the controller: they are never devices. */
const CONTROLLER = new Set(['localhost', '127.0.0.1', '::1']);
const TEMPLATE = /\{\{|\{%|\{#/;
const short = (v: string) => (v.length > 60 ? `${v.slice(0, 57)}...` : v);

/** A name or template filled in from the run's inputs; undefined: only the run can say. */
function filledIn(
  text: string,
  inputs: Record<string, unknown>,
  shadowed: ReadonlySet<string>,
): string | undefined {
  const out = text.replaceAll(
    /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:\|\s*join\((['"]),\2\)\s*)?\}\}/g,
    (whole, name: string) => {
      const value = shadowed.has(name) ? undefined : inputs[name];
      return value === undefined || value === null
        ? whole
        : Array.isArray(value)
          ? value.join(',')
          : String(value);
    },
  );
  return TEMPLATE.test(out) ? undefined : out;
}

const RUN_ONLY = 'its value is known only when it runs';

/** The devices a host pattern names, or why they cannot be known. */
function named(
  text: string,
  inventory: InventoryNames | undefined,
): Pick<StepDevices, 'hosts' | 'unknown'> {
  // Ansible cuts a pattern without a comma at its blanks: `core 01` is core and 01 there.
  const parts = /\s/.test(text.trim()) ? patternWords(text) : hostNames(text);
  if (parts.length && parts.every((n) => CONTROLLER.has(n))) return { hosts: [] };
  if (!inventory) return { hosts: [], unknown: 'the inventory cannot be read' };
  if (inventory.dynamic || inventory.cut) {
    const group = parts.find((n) => !CONTROLLER.has(n) && !inventory.hosts.includes(n));
    if (group !== undefined)
      return { hosts: [], unknown: `the hosts of ${short(group)} are known only when it runs` };
  }
  const got = hostsOf(parts.join(','), inventory);
  if (got.patterns[0] !== undefined)
    return { hosts: [], unknown: `${short(got.patterns[0])} is a pattern` };
  if (got.unknown[0] !== undefined)
    return { hosts: [], unknown: `${short(got.unknown[0])} is not in the inventory` };
  return { hosts: got.hosts.filter((h) => !CONTROLLER.has(h)) };
}

/** The one host a task is delegated to: a name, never a group, whatever the inventory has. */
function delegated(
  name: string,
  inventory: InventoryNames | undefined,
): Pick<StepDevices, 'hosts' | 'unknown'> {
  const host = name.trim();
  if (CONTROLLER.has(host)) return { hosts: [] };
  if (!inventory) return { hosts: [], unknown: 'the inventory cannot be read' };
  return inventory.hosts.includes(host)
    ? { hosts: [host] }
    : { hosts: [], unknown: `${short(host)} is not a host of the inventory` };
}

/** The names a template reads: an attribute or a text is one only behind `vars` and `hostvars`. */
function variables(template: string): string[] {
  const any = /\b(host)?vars\b/.test(template);
  const text = any ? template : template.replace(/'[^']*'|"[^"]*"/g, ' ');
  return [...text.matchAll(any ? /[A-Za-z_]\w*/g : /(?<![\w.])[A-Za-z_]\w*/g)].map(([w]) => w);
}

/**
 * What in the inventory's own variables leads elsewhere than its names say: an address built, also
 * through other variables, from an input of the run or from what its code sets, and a localhost
 * that is another machine.
 */
function redirected(
  inventory: InventoryNames | undefined,
  inputs: readonly string[],
  sets: ReadonlySet<string>,
): string | undefined {
  const defs = inventory?.defs ?? {};
  const given = new Set(inputs);
  for (const [name, own] of Object.entries(defs)) {
    if (!ADDRESS.test(name)) continue;
    const seen = new Set([name]);
    const reads = [name];
    for (let v = reads.pop(); v !== undefined; v = reads.pop())
      // A template inside a map or a list is in its value.
      for (const d of defs[v] ?? [])
        for (const m of (d.template ?? d.value ?? '').matchAll(/\{[{%](.*?)(?:[%}]\}|$)/gs))
          for (const word of variables(m[1] ?? '')) {
            if (given.has(word)) return `the inventory builds ${name} from the input ${word}`;
            if (seen.has(word)) continue;
            if (sets.has(word))
              return `the inventory builds ${name} from ${word}, which the run sets`;
            seen.add(word);
            reads.push(word);
          }
    for (const d of own) {
      const host = d.scope.kind === 'host' ? d.scope.host : undefined;
      if (
        /host$/.test(name) &&
        host &&
        CONTROLLER.has(host) &&
        !CONTROLLER.has((d.value ?? '').replace(/^['"]|['"]$/g, ''))
      )
        return `the inventory sends ${host} to another address`;
    }
  }
  return undefined;
}

const moduleOf = (ref: string | undefined) =>
  (ref ?? '').trim().replace(/^ansible\.(builtin|legacy)\./, '');

export interface ReachOf {
  doc: FlowDocument;
  /** The run's inputs, without the secret ones: a target that reads a secret is not said. */
  inputs: Record<string, unknown>;
  /** The inventory's names; asked for only when some step has devices of its own. */
  inventory: () => Promise<InventoryNames | undefined>;
  /** Reads a file of the commit: with it, the roles and task files of the steps are followed. */
  read?: (path: string) => Promise<string | undefined>;
  /** Every file of the commit, for the variable files of those roles. */
  files?: () => Promise<readonly string[]>;
  /** The names the playbooks it wraps may give a value to. */
  sets?: Iterable<string>;
}

/** AFS-463: the devices the steps reach besides the run's own, in the order of the flow. */
export async function stepDevicesOf(opts: ReachOf): Promise<StepDevices[]> {
  const model = modelOf(opts.doc);
  const { inputs } = opts;
  const uses = new Map<string, StepDevices & { shadowed: Set<string> }>();
  const add = (
    node: FlowNode,
    by: StepDevices['by'],
    to: string,
    more: { unknown?: string; shadowed?: Iterable<string> } = {},
  ) => {
    const step = node.title?.trim() || node.key;
    const key = JSON.stringify([by, to, more.unknown ?? '', [...(more.shadowed ?? [])]]);
    const use = uses.get(key);
    if (use) {
      if (!use.steps.includes(step)) use.steps.push(step);
      return;
    }
    uses.set(key, {
      steps: [step],
      by,
      to,
      hosts: [],
      shadowed: new Set(more.shadowed ?? []),
      ...(more.unknown ? { unknown: more.unknown } : {}),
    });
  };

  /** Names the run's own code may give a value to. */
  const assigned = new Set<string>(opts.sets);
  const targets = effectiveTargets(model);
  for (const [id, { node }] of model.nodes) {
    if (disabledBy(model, id)) continue;
    const target = targets.get(id);
    if (target) add(node, 'target', target);
    const impl = node.impl;
    if (!impl) continue;
    const keywords = impl.keywords ?? {};
    const shadowed = loopVars(keywords);
    const to = keywords.delegate_to;
    if (to !== undefined && to !== null && !OWN_HOST.test(String(to)))
      add(node, 'delegate', String(to).trim(), { shadowed });
    const vars = (keywords.vars ?? {}) as Record<string, unknown>;
    const params = (impl.params ?? {}) as Record<string, unknown>;
    const ref = moduleOf(impl.ref);
    // A fact, a role's parameter: every step after it goes to that address too.
    const given = impl.kind === 'role' || ref === 'set_fact' || /_role$/.test(ref) ? params : {};
    const line = typeof given === 'string' ? (given as string) : '';
    const sets = line
      ? [...line.matchAll(/([^\s=]+)=/g)].map((m) => m[1] ?? '')
      : Object.keys(given);
    const names = [
      ...Object.keys(vars),
      ...Object.keys(node.inputs ?? {}),
      ...Object.keys(node.outputs ?? {}),
      ...sets,
      ...shadowed,
      ...[impl.register, keywords.register].filter((n) => typeof n === 'string'),
    ];
    for (const name of names) assigned.add(name);
    const address =
      names.find((n) => ADDRESS.test(n)) ??
      addressSet(keywords) ??
      addressIn(line, true) ??
      addressSet(given);
    if (address)
      add(node, 'delegate', address, {
        unknown: `the step sets ${address}, so it may connect to another device`,
      });
    if (impl.kind === 'module' && ref === 'add_host')
      add(node, 'target', 'add_host', { unknown: 'it adds hosts while it runs' });
    if (
      impl.kind === 'module' &&
      ref === 'meta' &&
      JSON.stringify(impl.params ?? '').includes('refresh_inventory')
    )
      add(node, 'target', 'refresh_inventory', { unknown: 'it reads new hosts while it runs' });
    const args = typeof keywords.args === 'string' ? keywords.args : '';
    if (ref === 'set_fact' && (TEMPLATE.test(args) || sets.some((n) => TEMPLATE.test(n))))
      add(node, 'delegate', 'set_fact', { unknown: 'it names its variable only when it runs' });
    if (!opts.read) continue;
    if (impl.kind === 'module' && ref === 'include_vars')
      add(node, 'delegate', 'include_vars', {
        unknown: 'it reads variables while it runs, which may name another device',
      });
    const apply = params.apply as Record<string, unknown> | undefined;
    if (/^include_(tasks|role)$/.test(ref) && apply) {
      const applied = apply.delegate_to;
      if (typeof apply !== 'object' || addressSet(apply))
        add(node, 'delegate', 'apply', { unknown: 'it may connect to another device' });
      else if (applied !== undefined && !OWN_HOST.test(String(applied)))
        add(node, 'delegate', String(applied).trim(), { shadowed });
    }
    // A role or a file of tasks: its own tasks may be delegated too.
    const include = impl.kind === 'module' && /^(include|import)_(tasks|role)$/.exec(ref)?.[2];
    const file =
      include === 'tasks'
        ? typeof impl.params === 'string'
          ? impl.params
          : params.file
        : undefined;
    const role = impl.kind === 'role' ? impl.ref : include === 'role' ? params.name : undefined;
    if (impl.kind !== 'role' && !include) continue;
    const own = roleFiles((k) => params[k]);
    if (
      !own ||
      typeof (file ?? role) !== 'string' ||
      !(file ?? role) ||
      TEMPLATE.test(String(file ?? role))
    ) {
      add(node, 'delegate', String(file ?? role ?? impl.ref), {
        unknown: 'its tasks are named only when it runs',
      });
      continue;
    }
    const got = await readCode(
      opts.read,
      {
        why: `the step ${node.key}`,
        ...(typeof file === 'string' ? { tasks: file } : { role: { name: String(role), ...own } }),
      },
      opts.files ?? (async () => []),
    );
    for (const name of got.sets) assigned.add(name);
    for (const why of got.refused) add(node, 'delegate', String(file ?? role), { unknown: why });
    // An outer loop's variable is seen by the tasks inside.
    for (const d of got.delegates)
      add(node, 'delegate', d.to.trim(), { shadowed: new Set([...shadowed, ...got.loops]) });
  }
  const own = Object.keys(inputs).find((n) => ADDRESS.test(n));
  if (own)
    uses.set(own, {
      steps: ['every step'],
      by: 'delegate',
      to: own,
      hosts: [],
      shadowed: new Set(),
      unknown: `the input ${own} sends every step to that address`,
    });
  if (!uses.size && !opts.read) return [];
  const inventory = await opts.inventory();
  const redirects = opts.read ? redirected(inventory, Object.keys(inputs), assigned) : undefined;
  if (redirects)
    uses.set(redirects, {
      steps: ['every step'],
      by: 'delegate',
      to: 'the inventory',
      hosts: [],
      shadowed: new Set(),
      unknown: redirects,
    });
  return [...uses.values()].map(({ shadowed, ...use }) => {
    if (use.unknown) return use;
    const text = filledIn(use.to, inputs, shadowed);
    if (text === undefined) return { ...use, unknown: RUN_ONLY };
    return {
      ...use,
      ...(use.by === 'target' ? named(text, inventory) : delegated(text, inventory)),
    };
  });
}

/**
 * What a run held to these hosts still reaches: a limit narrows where steps run, never where
 * they delegate. The steps left with no device are not listed.
 */
export function withinLimit(
  uses: readonly StepDevices[] | undefined,
  hosts: readonly string[] | undefined,
): StepDevices[] {
  const keep = hosts && new Set(hosts);
  return (uses ?? [])
    .map((u) =>
      u.by === 'target' && keep && !u.unknown
        ? { ...u, hosts: u.hosts.filter((h) => keep.has(h)) }
        : u,
    )
    .filter((u) => u.unknown || u.hosts.length);
}
