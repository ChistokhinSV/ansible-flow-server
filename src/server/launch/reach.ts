// AFS-463: the devices the steps of a flow reach besides the ones its run starts on: a step's own
// inventory_target (its own or its subflow's) and what it delegates to. Worked out before the run
// from the flow, the run's inputs and the inventory, for the plan people are shown and for the
// device scope of a published operation. What only the run can know is said as that, never left out.
import { engineFor } from '@ansible-flow/core/engine/engines';
import { effectiveTargets } from '@ansible-flow/core/engine/targets';
import { disabledBy } from '@ansible-flow/core/flow/disabled';
import { modelOf } from '@ansible-flow/core/flow/model';
import type { FlowDocument, FlowNode } from '@ansible-flow/core/flow/types';
import { parse } from 'yaml';
import { hostsOf, type InventoryNames } from '../actions/store';
import { hostNames, patternWords } from './hostNames';
import type { InventoryReading } from './reading';
import type { StepDevices } from './stepDevices';
import {
  type Assigned,
  assign,
  defaultsOf,
  factName,
  type GroupBy,
  groupNames,
  groupsNamed,
  keepsFacts,
  mergeAssigned,
  type Turns,
  textOf,
  turnedBy,
  WAY,
  type WaySet,
  wayIn,
} from './ways';
import {
  ADDRESS,
  addressIn,
  addressSet,
  loopVars,
  OWN_HOST,
  type Reader,
  readCode,
  roleFiles,
} from './wrapped';

/** Ansible runs these on the controller: they are never devices. */
const CONTROLLER = new Set(['localhost', '127.0.0.1', '::1']);
const TEMPLATE = /\{\{|\{%|\{#/;
const short = (v: string) => (v.length > 60 ? `${v.slice(0, 57)}...` : v);

/** A value as a template writes it into a text; undefined: not known well enough to say. */
const written = (value: unknown): string | undefined =>
  typeof value === 'boolean'
    ? // As Python writes them: a host "sw-true" is not "sw-True".
      value
      ? 'True'
      : 'False'
    : typeof value === 'string' || typeof value === 'number'
      ? String(value)
      : undefined;

/**
 * A name or template filled in from the run's inputs. What only the run can say stays a template: an
 * input the run does not have too, as whatever the inventory or a role gives that name counts then.
 */
function filled(
  text: string,
  inputs: Record<string, unknown>,
  shadowed: ReadonlySet<string>,
): string {
  const alone = /^\s*\{\{[^{}]*\}\}\s*$/.test(text);
  return text.replaceAll(
    /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*(\|\s*join\((['"]),\3\)\s*)?\}\}/g,
    (whole, name: string, joined?: string) => {
      const value = shadowed.has(name) || !Object.hasOwn(inputs, name) ? undefined : inputs[name];
      // A list is its names only on its own or joined: in a text it is written with its brackets.
      return (
        (Array.isArray(value) ? (joined || alone ? value.join(',') : undefined) : written(value)) ??
        whole
      );
    },
  );
}

/** `filled`; undefined: only the run can say. */
function filledIn(...args: Parameters<typeof filled>): string | undefined {
  const out = filled(...args);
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

/**
 * What in the inventory's own variables leads elsewhere than its names say: an address, or the way
 * to it, built, also through other variables, from an input of the run or from what its code sets,
 * and a localhost that is another machine.
 */
function redirected(turns: Turns): string | undefined {
  const { defs } = turns;
  for (const [name, own] of Object.entries(defs)) {
    const address = ADDRESS.test(name);
    if (!address && !WAY.test(name)) continue;
    const by = turnedBy(
      own.map((d) => d.template ?? d.value ?? ''),
      turns,
      { fixed: !address, seen: new Set([name]) },
    );
    if (by) return `the inventory builds ${name} from ${by}: ${FIX(name)}`;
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

/** Options of ssh that say how it talks to a device, and never which device. */
const HOW = new RegExp(
  `^(?:${[
    '(?:HostKey|Kex|PubkeyAccepted|CASignature)Algorithms|PubkeyAcceptedKeyTypes|Ciphers|MACs',
    'StrictHostKeyChecking|(?:User|Global)KnownHostsFile|CheckHostIP|HashKnownHosts|UpdateHostKeys',
    'VerifyHostKeyDNS|RequiredRSASize|FingerprintHash|HostbasedAuthentication',
    'ConnectTimeout|ConnectionAttempts|ServerAlive(?:Interval|CountMax)|TCPKeepAlive|IPQoS',
    'PreferredAuthentications|(?:Pubkey|Password|KbdInteractive|ChallengeResponse)Authentication',
    'GSSAPI(?:Authentication|DelegateCredentials)|NumberOfPasswordPrompts|BatchMode',
    'Identit(?:iesOnly|yFile)|ForwardAgent|ForwardX11|AddressFamily|Compression|LogLevel',
    'ControlMaster|ControlPersist',
  ].join('|')})\\s*[= ]`,
  'i',
);

/** R5T2-5: fixed ssh arguments that only say how to talk to a device; in doubt they are not. */
function onlyHow(name: string, value: string | undefined): boolean {
  if (!/^ansible_(ssh|scp|sftp)_(common_|extra_)?args$/.test(name)) return false;
  if (value === undefined || /[{}\\$`%]/.test(value)) return false;
  const words = [...value.trim().matchAll(/(?:[^\s'"]|'[^']*'|"[^"]*")+|['"]/g)].map(([w]) =>
    w.replace(/'([^']*)'|"([^"]*)"/g, (_, a?: string, b?: string) => a ?? b ?? ''),
  );
  for (let i = 0; i < words.length; i++) {
    const word = words[i] as string;
    if (/^-(?:[46CqaAxTtO]|v+)$/.test(word)) continue;
    if (word === '-i' && words[i + 1]) i++;
    else if (
      word === '-o' ? !HOW.test(words[++i] ?? '') : !/^-o./.test(word) || !HOW.test(word.slice(2))
    )
      return false;
  }
  return true;
}

/**
 * R4T2-2: a `group_by` gives a device the variables of a group it was not in. Where an input chooses
 * the group, one that sets an address or the way to a device is refused, and what the others set is
 * known only when it runs. A group named by fixed text is the flow's own choice of the way, and of
 * ssh arguments that name no other device, never of the address; one named by what the device says of itself is the inventory's.
 */
function regrouped(
  given: readonly (GroupBy & { step?: string })[],
  turns: Turns,
  parents: Record<string, string[]>,
  /** A name with what the run knows of it written in. */
  fill: (name: string) => string,
  /** Gets what the variables of those groups may become. */
  sets: Assigned,
): { why: string; step?: string }[] {
  const out: { why: string; step?: string }[] = [];
  const known = new Set(Object.entries(parents).flat(2));
  for (const own of Object.values(turns.defs))
    for (const d of own) if (d.scope.group) known.add(d.scope.group);
  for (const { names, at, step } of given) {
    const chosen: string[] = [];
    let by: string | undefined;
    for (const name of names) {
      const from = turnedBy([name], turns, { onlyInputs: true });
      if (from) by ??= from;
      if (from || !TEMPLATE.test(name)) chosen.push(from ? fill(name) : name);
    }
    if (!chosen.length) continue;
    const tests = chosen.map(groupsNamed);
    // Every host is in `all`, and one outside a group in `ungrouped`: nothing new.
    const groups = new Set(
      [...known].filter((g) => g !== 'all' && g !== 'ungrouped' && tests.some((t) => t(g))),
    );
    for (const g of groups) for (const p of parents[g] ?? []) if (p !== 'all') groups.add(p);
    const gained: [string, string | undefined][] = [];
    for (const [name, own] of Object.entries(turns.defs))
      for (const d of own) {
        if (d.scope.kind !== 'group' || (d.scope.group && !groups.has(d.scope.group))) continue;
        const value = d.template ?? d.value;
        gained.push([name, by ? undefined : value]);
        if (!by && onlyHow(name, value)) continue;
        if (!ADDRESS.test(name) && !(by && WAY.test(name))) continue;
        const why = `${at || 'the step'} puts devices into a group${by ? ` chosen by ${by}` : ''}, and the group ${d.scope.group ?? 'there'} sets ${name}, so it may connect to another device`;
        if (!out.some((o) => o.why === why)) out.push({ why, ...(step ? { step } : {}) });
      }
    for (const [name, value] of gained) assign(sets, name, value);
    if (by) for (const name of ['group_names', 'groups']) assign(sets, name);
  }
  return out;
}

/** What to change where a value of the run chooses the device, or the way to it. */
const FIX = (name: string) => `give ${name} a value of its own per host or group instead`;

const moduleOf = (ref: string | undefined) =>
  (ref ?? '').trim().replace(/^ansible\.(builtin|legacy)\./, '');

/** What the generated code gives every play itself: no value of a step or of an input is in it. */
const OWN_NAMES = new Set(['flow_node_id', 'afd_repo_root']);

/**
 * R5T2-1, -3: the names the generated playbook gives a value to, with it: what it keeps of a step is
 * under names nobody wrote in the flow (`<step>_result`, `afd_<step>__<output>`).
 */
function generatedNames(doc: FlowDocument): Assigned {
  const out: Assigned = new Map();
  const set = (name: string, value?: unknown) => {
    if (!OWN_NAMES.has(name)) assign(out, name, value);
  };
  const walk = (at: unknown): void => {
    if (Array.isArray(at)) for (const v of at) walk(v);
    else if (at && typeof at === 'object')
      for (const [key, v] of Object.entries(at)) {
        const named = key === 'vars' || moduleOf(key) === 'set_fact';
        if (named && v && typeof v === 'object')
          for (const [name, value] of Object.entries(v)) set(name, value);
        if (key === 'register' && typeof v === 'string') set(v);
        walk(v);
      }
  };
  try {
    const code = engineFor(doc).generate(doc, { source: 'flow.yaml' });
    for (const f of code.files) walk(parse(f.text, { logLevel: 'silent' }));
  } catch {
    // Code that cannot be generated never runs: the run says so itself.
  }
  return out;
}

export interface ReachOf {
  doc: FlowDocument;
  /**
   * The values the run gets, and only those: an input left out of the run is not here, whatever its
   * default. Without the secret ones: a target that reads a secret is not said.
   */
  inputs: Record<string, unknown>;
  /** The names of the inputs whose values the run gets and `inputs` does not have. */
  hidden?: readonly string[];
  /** The inventory's names; asked for only when some step has devices of its own. */
  inventory: () => Promise<InventoryNames | undefined>;
  /** Reads a file of the commit: with it, the roles and task files of the steps are followed. */
  read?: Reader;
  /** Every file of the commit, for the variable files of those roles. */
  files?: () => Promise<readonly string[]>;
  /** The names the playbooks it wraps may give a value to, and the values that are written there. */
  sets?: Assigned;
  /** Where those playbooks set the way to a device by a template. */
  ways?: readonly WaySet[];
  /** The names those playbooks give `set_stats`. */
  stats?: Iterable<string>;
  /** Where those playbooks put devices into groups, and what their loops go over. */
  groupBys?: readonly GroupBy[];
  loopTexts?: Assigned;
  /** The inventory's variables read whole; absent: the short ones its names came with. */
  reading?: () => Promise<InventoryReading>;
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
  const assigned: Assigned = new Map();
  mergeAssigned(assigned, opts.sets);
  const ways: (WaySet & { node?: FlowNode })[] = [...(opts.ways ?? [])];
  const groupBys: (GroupBy & { step?: string })[] = [...(opts.groupBys ?? [])];
  const loopTexts: Assigned = new Map();
  mergeAssigned(loopTexts, opts.loopTexts);
  /** What a step's inputs are read from, as templates. */
  const links: Assigned = new Map();
  /** What the part of the run after an approval gets over its inputs (`set_stats`). */
  const carried = new Set<string>(opts.stats);
  const approval = [...model.nodes.values()].some(({ node }) => node.type === 'approval');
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
    const defaults = opts.read ? defaultsOf(keywords.module_defaults) : [];
    if (!defaults)
      add(node, 'delegate', 'module_defaults', {
        unknown: 'its module_defaults are known only when it runs',
      });
    /** R5T2-2: what `module_defaults` gives a module: as if its task were given it. */
    const byDefault = (module: string) =>
      (defaults ?? []).flatMap(([name, args]) => (name === module && args ? [args] : []));
    const preset: Record<string, unknown> = {};
    for (const args of byDefault('set_fact'))
      if (typeof args === 'object') Object.assign(preset, args);
      else
        add(node, 'delegate', 'set_fact', { unknown: 'it names its variable only when it runs' });
    const sets = line
      ? [...line.matchAll(/([^\s=]+)=/g)].map((m) => m[1] ?? '')
      : Object.keys(given);
    const names = [
      ...Object.keys(vars),
      ...Object.keys(node.inputs ?? {}),
      ...Object.keys(node.outputs ?? {}),
      ...Object.keys(preset),
      ...sets,
      ...shadowed,
      ...[impl.register, keywords.register].filter((n) => typeof n === 'string'),
    ];
    // An input of a step takes its value from another step, unless one is written there.
    const written = Object.entries(node.inputs ?? {}).filter(([, v]) => typeof v !== 'object');
    const fixed: Record<string, unknown> = {
      ...Object.fromEntries(written),
      ...preset,
      ...(line
        ? Object.fromEntries(
            [...line.matchAll(/([^\s=]+)=("[^"]*"|'[^']*'|\S*)/g)].map((m) => [m[1], m[2]]),
          )
        : given),
      ...vars,
    };
    for (const name of names) assign(assigned, name, fixed[name]);
    // R5T2-3: a fact that is kept is read as `ansible_facts.<name>` too.
    if (keepsFacts(preset) || (ref === 'set_fact' && [params, keywords.args].some(keepsFacts)))
      for (const name of [...Object.keys(preset), ...(ref === 'set_fact' ? sets : [])])
        if (name !== 'cacheable') assign(assigned, factName(name), fixed[name]);
    for (const name of shadowed)
      for (const [k, v] of Object.entries(keywords))
        if (/^(loop|with_\w+)$/.test(k)) assign(loopTexts, name, v);
    for (const [name, v] of Object.entries(node.inputs ?? {})) {
      const from = (v as { from?: unknown } | null)?.from;
      const last = typeof from === 'string' ? /([A-Za-z_]\w*)$/.exec(from)?.[1] : undefined;
      if (last && last !== name) assign(links, name, `{{ ${last} }}`);
    }
    for (const args of byDefault('group_by'))
      groupBys.push({
        names: typeof args === 'string' ? [args] : groupNames(args),
        at: '',
        step: node.title?.trim() || node.key,
      });
    if (impl.kind === 'module' && ref === 'group_by')
      groupBys.push({
        names: [impl.params, keywords.args].flatMap((a) =>
          typeof a === 'string' && !/(^|\s)key=/.test(a) ? [a] : groupNames(a),
        ),
        at: '',
        step: node.title?.trim() || node.key,
      });
    // The way to the device: fixed it is the flow's own choice, a template may be a runner's.
    const way = (name: string, value: unknown, whole = false) => {
      const found = wayIn(name, value, whole);
      if (found) ways.push({ name: found, value: textOf(value), at: '', node });
    };
    for (const [name, value] of Object.entries(fixed)) way(name, value);
    if (line) way('', line, true);
    for (const k of ['connection', 'port']) way(`ansible_${k}`, keywords[k] ?? '');
    const taken = opts.read ? names.find((n) => WAY.test(n) && fixed[n] === undefined) : undefined;
    if (taken)
      add(node, 'delegate', taken, {
        unknown: `the step sets ${taken} when it runs, so it may connect to another device`,
      });
    const address =
      names.find((n) => ADDRESS.test(n)) ??
      addressSet(keywords) ??
      addressIn(line, true) ??
      addressSet(given);
    if (address)
      add(node, 'delegate', address, {
        unknown: `the step sets ${address}, so it may connect to another device`,
      });
    if (approval) {
      const given = byDefault('set_stats') as { data?: object }[];
      if (impl.kind === 'module' && ref === 'set_stats') given.push(params);
      const data = given.flatMap((g) => Object.keys(g.data ?? {}));
      for (const name of data) carried.add(name);
      const sent = data.find((n) => ADDRESS.test(n));
      if (sent)
        add(node, 'delegate', sent, {
          unknown: `the step sets ${sent}, so what runs after the approval may connect to another device`,
        });
    }
    if (impl.kind === 'module' && ref === 'add_host')
      add(node, 'target', 'add_host', { unknown: 'it adds hosts while it runs' });
    if (
      impl.kind === 'module' &&
      ref === 'meta' &&
      JSON.stringify(impl.params ?? '').includes('refresh_inventory')
    )
      add(node, 'target', 'refresh_inventory', { unknown: 'it reads new hosts while it runs' });
    const args = typeof keywords.args === 'string' ? keywords.args : '';
    if (
      (ref === 'set_fact' && (TEMPLATE.test(args) || sets.some((n) => TEMPLATE.test(n)))) ||
      Object.keys(preset).some((n) => TEMPLATE.test(n))
    )
      add(node, 'delegate', 'set_fact', { unknown: 'it names its variable only when it runs' });
    if (!opts.read) continue;
    if (
      (impl.kind === 'module' && ref === 'include_vars') ||
      byDefault('include_vars').some((a) =>
        typeof a === 'object' ? 'file' in a || 'dir' in a || '_raw_params' in a : true,
      )
    )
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
    mergeAssigned(assigned, got.sets);
    // Its tasks have the step's module_defaults too: which of its names are facts is not told apart.
    if (keepsFacts(preset))
      for (const [name, values] of got.sets)
        for (const v of values) assign(assigned, factName(name), v);
    ways.push(...got.ways.map((w) => ({ ...w, node })));
    // A loop's variable has a value per turn.
    for (const name of got.loops) assign(assigned, name);
    mergeAssigned(loopTexts, got.loopTexts);
    groupBys.push(...got.groupBys.map((g) => ({ ...g, step: node.title?.trim() || node.key })));
    for (const name of got.stats) carried.add(name);
    for (const why of got.refused) add(node, 'delegate', String(file ?? role), { unknown: why });
    // An outer loop's variable is seen by the tasks inside.
    for (const d of got.delegates)
      add(node, 'delegate', d.to.trim(), { shadowed: new Set([...shadowed, ...got.loops]) });
  }
  const names = [...Object.keys(inputs), ...(opts.hidden ?? [])];
  const wayInput = opts.read ? names.find((n) => WAY.test(n)) : undefined;
  if (wayInput)
    uses.set(wayInput, {
      steps: ['every step'],
      by: 'delegate',
      to: wayInput,
      hosts: [],
      shadowed: new Set(),
      unknown: `the input ${wayInput} chooses how every step connects: take the input out, and ${FIX(wayInput)} in the inventory`,
    });
  const own = names.find((n) => ADDRESS.test(n));
  if (own)
    uses.set(own, {
      steps: ['every step'],
      by: 'delegate',
      to: own,
      hosts: [],
      shadowed: new Set(),
      unknown: `the input ${own} sends every step to that address`,
    });
  if (opts.read)
    for (const [name, values] of generatedNames(opts.doc))
      if (!assigned.has(name)) mergeAssigned(assigned, new Map([[name, values]]));
  if (!uses.size && !opts.read) return [];
  const inventory = await opts.inventory();
  const reading = opts.read ? await opts.reading?.() : undefined;
  // After an approval what `set_stats` gave stands in the place of an input.
  if (approval) for (const name of carried) assign(assigned, name);
  const turns: Turns = {
    defs: reading?.defs ?? inventory?.defs ?? {},
    inputs: new Set(names),
    sets: assigned,
  };
  if (opts.read && groupBys.length) {
    const from: Assigned = new Map();
    for (const all of [assigned, loopTexts, links]) mergeAssigned(from, all);
    const over = new Set([...loopTexts.keys(), ...(approval ? carried : [])]);
    // An input of a step stands for what it is read from.
    const link = (name: string) =>
      name.replaceAll(/\{\{\s*(\w+)\s*\}\}/g, (all, n: string) => {
        const to = Object.hasOwn(inputs, n) || over.has(n) ? undefined : links.get(n);
        return (to?.length === 1 ? to[0] : undefined) ?? all;
      });
    const found = regrouped(
      groupBys,
      { ...turns, sets: from },
      reading?.parents ?? {},
      (name) => filled(link(name), inputs, over),
      assigned,
    );
    for (const { why, step } of found)
      uses.set(why, {
        steps: [step ?? 'the playbook'],
        by: 'delegate',
        to: 'group_by',
        hosts: [],
        shadowed: new Set(),
        unknown: why,
      });
  }
  const redirects = opts.read ? redirected(turns) : undefined;
  for (const w of opts.read ? ways : []) {
    const by = turnedBy([w.value], turns, { fixed: true, seen: new Set([w.name]) });
    if (!by) continue;
    const why = `${w.at || 'the step'} sets ${w.name} from ${by}, so it may connect to another device: give it a fixed value`;
    uses.set(why, {
      steps: [w.node?.title?.trim() || w.node?.key || 'the playbook'],
      by: 'delegate',
      to: w.name,
      hosts: [],
      shadowed: new Set(),
      unknown: why,
    });
  }
  for (const why of [...(redirects ? [redirects] : []), ...(reading?.unread ?? [])])
    uses.set(why, {
      steps: ['every step'],
      by: 'delegate',
      to: 'the inventory',
      hosts: [],
      shadowed: new Set(),
      unknown: why,
    });
  return [...uses.values()].map(({ shadowed, ...use }) => {
    if (use.unknown) return use;
    const text = filledIn(use.to, inputs, approval ? new Set([...shadowed, ...carried]) : shadowed);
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
