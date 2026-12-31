// AFS-463: the devices the steps of a flow reach besides the ones its run starts on: a step's own
// inventory_target (its own or its subflow's) and what it delegates to. Worked out before the run
// from the flow, the run's inputs and the inventory, for the plan people are shown and for the
// device scope of a published operation. What only the run can know is said as that, never left out.
import posix from 'node:path/posix';
import { engineFor } from '@ansible-flow/core/engine/engines';
import { effectiveTargets } from '@ansible-flow/core/engine/targets';
import { disabledBy } from '@ansible-flow/core/flow/disabled';
import { modelOf } from '@ansible-flow/core/flow/model';
import type { FlowDocument, FlowNode } from '@ansible-flow/core/flow/types';
import { parse } from 'yaml';
import { groupHosts, hostsOf, type InventoryNames } from '../actions/store';
import { filesNamed, fixedFor, givenTo, type NamedFile } from './fixedNames';
import { hostNames, patternWords } from './hostNames';
import { fixedParts, textsIn } from './jinja';
import type { InventoryReading } from './reading';
import { harmless, type ModuleTask, namedVariables, openNames, ranBy } from './setters';
import type { StepDevices } from './stepDevices';
import {
  type Assigned,
  assign,
  defaultsOf,
  FAILED,
  factName,
  type GroupBy,
  groupNames,
  groupsNamed,
  keepsFacts,
  mergeAssigned,
  resultTexts,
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
  factWords,
  filesByFacts,
  loopVars,
  OWN_HOST,
  type Reader,
  readCode,
  roleFiles,
  writtenLoop,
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

/** What the inventory builds an address, or the way to one, from. */
const builtFrom = (name: string, turns: Turns, outside = false) =>
  turnedBy(
    (turns.defs[name] ?? []).map((d) => d.template ?? d.value ?? ''),
    turns,
    {
      fixed: !ADDRESS.test(name),
      outside,
      ...(outside ? { facts: 'all' } : {}),
      seen: new Set([name]),
    },
  );

/**
 * What in the inventory's own variables leads elsewhere than its names say: an address, or the way
 * to it, built, also through other variables, from an input of the run or from what its code sets,
 * and a localhost that is another machine.
 */
function redirected(turns: Turns): string | undefined {
  for (const [name, own] of Object.entries(turns.defs)) {
    if (!ADDRESS.test(name) && !WAY.test(name)) continue;
    const by = builtFrom(name, turns, true);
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

const UNREAD = ", and the variables of a dynamic inventory's groups are known only when it runs";

/** Connections over the network to `ansible_host`. */
const TALKS =
  /^(['"]?)(ansible\.(builtin|netcommon)\.)?(ssh|smart|paramiko(_ssh)?|libssh|network_cli|netconf|httpapi)\1$/;

/**
 * AFS-573: whether a device that gets this connection is reached at the same place: it goes to
 * `ansible_host`, and nothing gives one connection an address, a port or a proxy of its own.
 */
function onlyTalks(kind: string | undefined, { defs, sets }: Turns): boolean {
  // The port of httpapi has a name of its own: with `ansible_port` alone it is another one.
  const port = !kind?.includes('httpapi');
  return (
    TALKS.test(kind ?? '') &&
    Object.entries(defs).every(
      ([name, own]) =>
        !(ADDRESS.test(name) || WAY.test(name)) ||
        /^ansible_(connection|host)$/.test(name) ||
        (port && name === 'ansible_port') ||
        own.every((d) => onlyHow(name, d.value)),
    ) &&
    ![...sets.keys()].some((name) => ADDRESS.test(name) || WAY.test(name))
  );
}

/** AFS-573: fixed ssh arguments that only say how to talk to a device; in doubt they are not. */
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
 * AFS-573: a `group_by` gives a device the variables of a group it was not in. Where an input chooses
 * the group, one that sets an address or the way to a device is refused, and what the others set is
 * known only when it runs. A group named by fixed text is the flow's own choice of the way, and of
 * ssh arguments that name no other device, never of the address; one named by what the device says of
 * itself is the inventory's. A step's result is that too, unless an input can change it: then it is
 * refused where a group it can name changes which device is reached.
 */
function regrouped(
  given: readonly (GroupBy & { step?: string })[],
  turns: Turns,
  parents: Record<string, string[]>,
  /** A name with what the run knows of it written in. */
  fill: (name: string) => string,
  /** Gets what the variables of those groups may become. */
  sets: Assigned,
  /** What the results of the steps are made of. */
  results: Assigned,
  /** Whether every device of the run is in this group already: it gets nothing new there. */
  inside: (group: string) => boolean,
  /** The groups known of an inventory whose others, with their variables, only the run finds. */
  dynamic: readonly string[] | undefined,
): { why: string; step?: string }[] {
  const out: { why: string; step?: string }[] = [];
  const known = new Set(Object.entries(parents).flat(2));
  for (const own of Object.values(turns.defs))
    for (const d of own) if (d.scope.group) known.add(d.scope.group);
  for (const { names, at, step } of given) {
    const chosen: string[] = [];
    /** Those a step's result names, where an input can change that result; and which. */
    const answered: string[] = [];
    /** Those an input names, as written and as filled in. */
    const direct: [string, string][] = [];
    let by: string | undefined;
    let through: string | undefined;
    for (const name of names) {
      const from = turnedBy([name], turns, { onlyInputs: true });
      if (from) {
        by ??= from;
        direct.push([name, fill(name)]);
      }
      if (from || !TEMPLATE.test(name)) chosen.push(from ? fill(name) : name);
      const made = from
        ? undefined
        : (turnedBy([name], turns, { onlyInputs: true, results }) ??
          // What a step is given from a file says nothing of the device; the name of a group does.
          turnedBy([name], turns, { onlyInputs: true, outside: true, facts: 'own' }));
      if (made) {
        through ??= made;
        answered.push(name);
      }
    }
    const say = (why: string) => {
      const all = `${at || 'the step'} puts devices into a group${why}`;
      if (!out.some((o) => o.why === all)) out.push({ why: all, ...(step ? { step } : {}) });
    };
    const groupsOf = (texts: readonly string[]) => {
      const tests = texts.map(groupsNamed);
      // Every host is in `all`, and one outside a group in `ungrouped`: nothing new.
      const groups = new Set(
        [...known].filter((g) => g !== 'all' && g !== 'ungrouped' && tests.some((t) => t(g))),
      );
      for (const g of groups) for (const p of parents[g] ?? []) if (p !== 'all') groups.add(p);
      return groups;
    };
    /** Whether one can be a group that is not read; a text of its own that no known group has is new. */
    const unread = (names: readonly (readonly [string, string])[]) =>
      !!dynamic &&
      names.some(
        ([name, filled]) =>
          !/\w/.test(fixedParts(name).join('')) || [...known, ...dynamic].some(groupsNamed(filled)),
      );
    if (by && unread(direct)) say(` chosen by ${by}${UNREAD}`);
    if (through) {
      const from = ` chosen by a step's result, which is built from ${through}`;
      if (unread(answered.map((n) => [n, n]))) say(`${from}${UNREAD}`);
      const groups = groupsOf(answered);
      const got = new Set<string>();
      for (const [name, own] of Object.entries(turns.defs))
        for (const d of own) {
          const { kind, group } = d.scope;
          if (kind !== 'group' || (group && (!groups.has(group) || inside(group)))) continue;
          got.add(name);
          const value = d.template ?? d.value;
          const reach = (n: string) => ADDRESS.test(n) || WAY.test(n);
          const same = name === 'ansible_connection' && onlyTalks(value, turns);
          const built =
            reach(name) && !same && !onlyHow(name, value)
              ? ''
              : Object.keys(turns.defs).find(
                  (n) =>
                    n !== name &&
                    reach(n) &&
                    builtFrom(n, {
                      defs: turns.defs,
                      inputs: new Set(),
                      sets: new Map([[name, [undefined]]]),
                    }),
                );
          if (built === undefined) continue;
          say(
            `${from}, and the group ${group ?? 'there'} sets ${name}${built && `, which ${built} is built from`}, so it may connect to another device`,
          );
        }
      for (const name of got) assign(sets, name);
      for (const name of ['group_names', 'groups']) assign(sets, name);
    }
    if (!chosen.length) continue;
    const groups = groupsOf(chosen);
    const gained: [string, string | undefined][] = [];
    for (const [name, own] of Object.entries(turns.defs))
      for (const d of own) {
        if (d.scope.kind !== 'group' || (d.scope.group && !groups.has(d.scope.group))) continue;
        const value = d.template ?? d.value;
        gained.push([name, by ? undefined : value]);
        if (!by && onlyHow(name, value)) continue;
        if (!ADDRESS.test(name) && !(by && WAY.test(name))) continue;
        say(
          `${by ? ` chosen by ${by}` : ''}, and the group ${d.scope.group ?? 'there'} sets ${name}, so it may connect to another device`,
        );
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
 * AFS-573: the names the generated playbook gives a value to, with it: what it keeps of a step is
 * under names nobody wrote in the flow (`<step>_result`, `afd_<step>__<output>`).
 */
function generatedNames(doc: FlowDocument): { sets: Assigned; results: Assigned } {
  const out: Assigned = new Map();
  const results: Assigned = new Map();
  const set = (name: string, value?: unknown) => {
    if (!OWN_NAMES.has(name)) assign(out, name, value);
  };
  const walk = (at: unknown, around: readonly string[] = []): void => {
    if (Array.isArray(at)) for (const v of at) walk(v, around);
    else if (at && typeof at === 'object') {
      const task = at as Record<string, unknown>;
      const inner = [...around, ...textsIn([task.environment, task.module_defaults])];
      if (!('block' in task || 'hosts' in task) && 'name' in task)
        for (const text of [...resultTexts(task), ...around])
          for (const name of [
            ...FAILED,
            ...(typeof task.register === 'string' ? [task.register] : []),
          ])
            assign(results, name, text);
      for (const [key, v] of Object.entries(at)) {
        const named = key === 'vars' || moduleOf(key) === 'set_fact';
        if (named && v && typeof v === 'object')
          for (const [name, value] of Object.entries(v)) set(name, value);
        if (key === 'set_fact') for (const name of namedVariables({ set_fact: v })) set(name);
        if (key === 'register' && typeof v === 'string') set(v);
        walk(v, inner);
      }
    }
  };
  try {
    const code = engineFor(doc).generate(doc, { source: 'flow.yaml' });
    for (const f of code.files) walk(parse(f.text, { logLevel: 'silent' }));
  } catch {
    // Code that cannot be generated never runs: the run says so itself.
  }
  return { sets: out, results };
}

/** Puts in the place of a `lookup('template', ...)` the text of the files of the commit it can be. */
async function readTemplates(results: Assigned, read: Reader, files: readonly string[]) {
  const texts = new Map<string, Promise<string[]>>();
  const textsOf = async (name: string) => {
    const at = name.replace(/^(\.\.?\/)+/, '');
    const found = files.filter((f) => f === at || f.endsWith(`/${at}`));
    const all = await Promise.all(found.map(read));
    // One that was not read may hold anything, and one with signs of its own for `{{` too.
    return all.map((t) =>
      typeof t === 'string' && !/^#jinja2:.*_start_string/.test(t) ? t : '{{ vars }}',
    );
  };
  for (const [name, values] of results) {
    const out: (string | undefined)[] = [];
    for (const value of new Set(values)) {
      const more: string[] = [];
      let text = value ?? '';
      for (const [call, , file = ''] of text.matchAll(
        /\blookup\(\s*(['"])(?:ansible\.builtin\.)?template\1\s*,\s*['"]([^'"{}]+)['"]\s*(?=[,)])/g,
      )) {
        if (!texts.has(file)) texts.set(file, textsOf(file));
        const got = (await texts.get(file)) ?? [];
        if (!got.length) continue;
        text = text.replace(call, () => "lookup('file', ''");
        more.push(...got);
      }
      out.push(text, ...more);
    }
    results.set(name, out);
  }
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
  /** What the results of their tasks are made of. */
  results?: Assigned;
  /** Their tasks, by module. */
  modules?: readonly ModuleTask[];
  /** The files they name by a template, with those that were read for it. */
  named?: readonly NamedFile[];
  /** The devices the run is for, as names and groups. */
  devices?: readonly string[];
  /** The inventory's variables read whole; absent: the short ones its names came with. */
  reading?: () => Promise<InventoryReading>;
}

/** Whether a step of the flow puts devices into groups. */
export const movesDevices = (doc: FlowDocument) => JSON.stringify(doc.nodes).includes('group_by');

/** The keyword a file named by a template is said under, where only the run knows it. */
export const NAMED_FILE = 'a file it includes';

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
  /** What the results of the steps are made of, by the names they are read by. */
  const results: Assigned = new Map();
  mergeAssigned(results, opts.results);
  const modules: ModuleTask[] = [...(opts.modules ?? [])];
  /** What a step's inputs are read from, as templates. */
  const links: Assigned = new Map();
  /** What the part of the run after an approval gets over its inputs (`set_stats`). */
  const carried = new Set<string>(opts.stats);
  const approval = [...model.nodes.values()].some(({ node }) => node.type === 'approval');
  const targets = effectiveTargets(model);
  const namedFiles: NamedFile[] = [...(opts.named ?? [])];
  /** AFS-573: the inventory's values for the names of files; every device's where a step has its own. */
  const fixedNow = async () => {
    const inventory = await opts.inventory();
    const picked =
      opts.devices && targets.size === 0
        ? filledIn(opts.devices.join(','), inputs, new Set())
        : undefined;
    const got = picked ? named(picked, inventory) : undefined;
    return fixedFor(
      inventory,
      (await opts.reading?.())?.defs ?? {},
      got && !got.unknown ? got.hosts : undefined,
      movesDevices(opts.doc) || groupBys.length > 0,
    );
  };
  for (const [id, { node }] of model.nodes) {
    if (disabledBy(model, id)) continue;
    const target = targets.get(id);
    if (target) add(node, 'target', target);
    for (const [name, v] of Object.entries(node.outputs ?? {})) {
      const from = (v as { from?: unknown } | null)?.from;
      const last = typeof from === 'string' ? /([A-Za-z_]\w*)$/.exec(from)?.[1] : undefined;
      if (last && last !== name) assign(results, name, `{{ ${last} }}`);
    }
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
    /** AFS-573: what `module_defaults` gives a module: as if its task were given it. */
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
    // AFS-573: a variable that a parameter names, and the one an include_vars of a role gets.
    const named = opts.read
      ? [
          ...(impl.kind === 'module' && ref !== 'set_fact' ? namedVariables(params) : []),
          ...namedVariables([keywords.args, keywords.module_defaults]),
          ...byDefault('include_vars').flatMap((a) =>
            typeof a === 'object' ? [String((a as { name?: unknown }).name ?? '')] : [],
          ),
        ].filter(Boolean)
      : [];
    if (named.some((n) => TEMPLATE.test(n)))
      add(node, 'delegate', 'set_fact', { unknown: 'it names its variable only when it runs' });
    const names = [
      ...named,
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
    // AFS-573: a fact that is kept is read as `ansible_facts.<name>` too.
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
    const answers = [
      ...resultTexts({ ...keywords, params: impl.params, inputs: node.inputs }),
      ...(ref === 'template' ? resultTexts({ template: impl.params }) : []),
    ];
    const called = impl.kind === 'module' ? (impl.ref ?? '') : '';
    const ran = called ? ranBy(called, [impl.params, keywords.args]) : [];
    for (const module of ran.length ? ran : [''])
      modules.push({
        module,
        texts: answers,
        ...(called && harmless(called) ? { harmless: true } : {}),
      });
    for (const name of [
      ...named,
      ...Object.keys(node.outputs ?? {}),
      ...[impl.register, keywords.register].filter((n) => typeof n === 'string'),
    ])
      for (const text of [...answers, ...textsIn(node.outputs?.[name])])
        assign(results, name, text);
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
    const name = file ?? role;
    const templated = TEMPLATE.test(String(name));
    const chosen = templated && typeof name === 'string' && /^include_/.test(ref);
    const turns = writtenLoop(keywords);
    const could = chosen ? filesNamed(name, await fixedNow(), turns) : undefined;
    const there = chosen && include === 'tasks' ? ((await opts.files?.()) ?? []) : [];
    const byFacts =
      chosen && !could && include === 'tasks' ? filesByFacts(name, there, ['.']) : undefined;
    // One that is not there fails the task of its device.
    const values =
      byFacts ??
      (include === 'role' ? could : could?.filter((v) => there.includes(posix.normalize(v))));
    if (values?.length)
      namedFiles.push({
        text: String(name),
        values: could ?? values,
        own: turns,
        ...(byFacts ? { facts: true } : {}),
        why: `the step ${node.key} names its ${include === 'role' ? 'role' : 'file'}`,
      });
    if (
      !own ||
      typeof (file ?? role) !== 'string' ||
      !(file ?? role) ||
      (templated && !values?.length)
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
        ...(typeof file === 'string'
          ? { tasks: values ?? [file] }
          : { role: { names: values ?? [String(role)], ...own } }),
      },
      opts.files ?? (async () => []),
      fixedNow,
    );
    namedFiles.push(...got.named);
    mergeAssigned(assigned, got.sets);
    // Its tasks have the step's module_defaults too: which of its names are facts is not told apart.
    if (keepsFacts(preset))
      for (const [name, values] of got.sets)
        for (const v of values) assign(assigned, factName(name), v);
    ways.push(...got.ways.map((w) => ({ ...w, node })));
    // A loop's variable has a value per turn.
    for (const name of got.loops) assign(assigned, name);
    mergeAssigned(loopTexts, got.loopTexts);
    mergeAssigned(results, got.results);
    const over = textsIn([keywords.environment, keywords.module_defaults]);
    for (const { module, texts } of got.modules)
      modules.push({ module, texts: [...texts, ...over] });
    for (const name of got.results.keys()) for (const text of over) assign(results, name, text);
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
  if (opts.read) {
    const made = generatedNames(opts.doc);
    for (const [name, values] of made.sets)
      if (!assigned.has(name)) mergeAssigned(assigned, new Map([[name, values]]));
    mergeAssigned(results, made.results);
  }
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
  const from: Assigned = new Map();
  for (const all of [assigned, loopTexts, links]) mergeAssigned(from, all);
  const files = opts.read && opts.files ? await opts.files() : [];
  let whole: Promise<void> | undefined;
  /** `results`, with the templates that are read into them. */
  const read = () => {
    whole ??= opts.read ? readTemplates(results, opts.read, files) : Promise.resolve();
    return whole;
  };
  /** The devices the steps run on; undefined: not all of them are known. */
  const on = [
    opts.devices?.join(','),
    ...[...uses.values()].filter((u) => u.by === 'target').map((u) => u.to),
  ].map((text) => {
    const to =
      text && filledIn(text, inputs, new Set([...loopTexts.keys(), ...(approval ? carried : [])]));
    const got = to ? named(to, inventory) : undefined;
    return !got || got.unknown ? undefined : got.hosts;
  });
  if (opts.read) {
    // AFS-573: what gathers the facts of a device may be a module of the repository too.
    const gather = /^[ \t]*facts_modules[ \t]*[=:][ \t]*(.+)$/m.exec(
      String((await opts.read('ansible.cfg')) ?? ''),
    )?.[1];
    const named = [
      ...(turns.defs.ansible_facts_modules ?? []).map((d) => d.template ?? d.value ?? ''),
      ...(assigned.get('ansible_facts_modules') ?? []).map((v) => v ?? ''),
    ];
    for (const module of `setup ${[gather, ...named].join(' ')}`.match(/[\w.]+/g) ?? [])
      modules.push({ module, texts: [] });
    // AFS-591: the module `package` runs, where a variable names it.
    const uses = [
      ...(turns.defs.ansible_package_use ?? []).map((d) => d.template ?? d.value ?? ''),
      ...(assigned.get('ansible_package_use') ?? []).map((v) => v ?? ''),
    ].filter((u) => u && u !== 'auto');
    if (uses.length || Object.hasOwn(inputs, 'ansible_package_use')) {
      const texts = modules.flatMap((m) => (m.module.endsWith('.apk') ? m.texts : []));
      for (const u of uses.length ? uses : ['{{'])
        modules.push({ module: u.includes('{') ? '{{' : u, texts });
    }
    /** AFS-591: a name only a step's result has, also by a loop over one. */
    const kept = (name: string): boolean => {
      if (!name || Object.hasOwn(inputs, name)) return false;
      // What a `register` gives has no text of its own here.
      if (assigned.get(name)?.some((v) => v !== undefined)) return false;
      // A loop over fixed values has no job of its own in it.
      const over = loopTexts.get(name)?.filter((t) => t === undefined || t.includes('{{'));
      return over?.length
        ? over.every((t) => {
            const of = /^\s*\{\{\s*([A-Za-z_]\w*)\.results\s*\}\}\s*$/.exec(t ?? '')?.[1];
            return !!of && of !== name && !loopTexts.has(of) && kept(of);
          })
        : results.has(name);
    };
    const by = async (texts: string[]) => {
      await read();
      return turnedBy(texts, { ...turns, sets: from }, { onlyInputs: true, results });
    };
    turns.open = {
      ...(await openNames(modules, by, opts.read, files, kept)),
      has: (name) => Object.hasOwn(turns.defs, name) && !!turns.defs[name]?.length,
      covers: (name) => {
        const own = Object.hasOwn(turns.defs, name) ? (turns.defs[name] ?? []) : [];
        if (on.some((hosts) => !hosts)) return own.length > 0;
        return on
          .flatMap((hosts) => hosts ?? [])
          .every((h) => own.some(({ scope }) => givenTo(scope, h, inventory?.groups ?? {})));
      },
    };
  }
  if (opts.read && groupBys.length) {
    const over = new Set([...loopTexts.keys(), ...(approval ? carried : [])]);
    // An input of a step stands for what it is read from.
    const link = (name: string) =>
      name.replaceAll(/\{\{\s*(\w+)\s*\}\}/g, (all, n: string) => {
        const to = Object.hasOwn(inputs, n) || over.has(n) ? undefined : links.get(n);
        return (to?.length === 1 ? to[0] : undefined) ?? all;
      });
    await read();
    const found = regrouped(
      groupBys,
      { ...turns, sets: from },
      reading?.parents ?? {},
      (name) => filled(link(name), inputs, over),
      assigned,
      results,
      (group) => {
        const has = new Set(groupHosts(inventory?.groups ?? {}, group));
        return on.every((hosts) => hosts?.every((h) => has.has(h)));
      },
      inventory?.dynamic ? Object.keys(inventory.groups) : undefined,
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
  for (const { text, values, own, facts, why } of opts.read ? namedFiles : []) {
    const seen = new Set(Object.keys(own));
    const by = turnedBy([text], turns, { fixed: true, outside: true, seen });
    if (
      facts &&
      !by &&
      // Given a value there, it may be the way to a file elsewhere.
      factWords(text).every((n) =>
        [
          ...(turns.defs[n] ?? []).map((d) => d.template ?? d.value),
          ...(assigned.get(n) ?? []),
        ].every((v) => v !== undefined && !/[/\\{]/.test(v)),
      )
    )
      continue;
    const known = fixedFor(
      inventory,
      turns.defs,
      on.some((h) => !h) ? undefined : (on.flat() as string[]),
      groupBys.length > 0,
    );
    const now = by ? undefined : filesNamed(text, known && { ...known, sets: assigned }, own);
    if (now?.every((v) => values.includes(v))) continue;
    const all = `${why} ${by ? `from ${by}` : 'only when it runs'}`;
    uses.set(all, {
      steps: ['the playbook'],
      by: 'delegate',
      to: NAMED_FILE,
      hosts: [],
      shadowed: new Set(),
      unknown: all,
    });
  }
  const redirects = opts.read ? redirected(turns) : undefined;
  for (const w of opts.read ? ways : []) {
    const by = turnedBy([w.value], turns, {
      fixed: true,
      outside: true,
      facts: 'all',
      seen: new Set([w.name]),
    });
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
