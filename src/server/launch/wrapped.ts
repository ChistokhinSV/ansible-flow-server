// AFS-422: a flow that wraps a playbook runs on the devices the launch picked, and on no other.
// A wrapped playbook names its own hosts, so the flow's targets do not hold it: the launch works
// out the device set (the pick, within any limit the operation has, against the inventory), runs
// with a limit file of exactly that set, and refuses what it cannot hold to it: plays on the
// controller the operation does not allow, delegation to other hosts, hosts added at run time and
// anything in the playbook it cannot read. After the run, a device counts as done only when a task
// of the playbook's own plays ran for it.
import posix from 'node:path/posix';
import type { FlowDocument, FlowNode } from '@ansible-flow/core/flow/types';
import type { RunSummary } from '@ansible-flow/core/run/events';
import {
  isAlias,
  isMap,
  isScalar,
  isSeq,
  LineCounter,
  type Node,
  parseDocument,
  type YAMLMap,
} from 'yaml';
import { hostsOf, type InventoryNames } from '../actions/store';

/** Names that are the controller, never a device. */
const CONTROLLER = new Set(['localhost', '127.0.0.1', '::1']);
/** The variable the generated code gives a wrapped playbook: the devices of the step. */
const AFD_HOSTS = /^\s*\{\{\s*afd_hosts\s*\}\}\s*$/;
/** Delegation to the host itself. */
export const OWN_HOST = /^\s*\{\{\s*inventory_hostname\s*\}\}\s*$/;
const TEMPLATED = /\{\{|\{%/;
/** Files read for one playbook, at most: a chain that goes on longer is not read. */
const MAX_FILES = 200;

/** A wrapped playbook as read from the repository before the run. */
export interface PlaybookReading {
  /** Each play's host pattern, where it is (file:line). */
  plays: { hosts: string; at: string }[];
  /** Work on the controller: plays on localhost, tasks delegated to it. */
  controller: string[];
  /** What restricted execution cannot hold, each with where it is. */
  refused: string[];
}

/** AFS-463: the code a flow's own steps pull in (roles, task files), as read before the run. */
export interface CodeReading {
  /** Work on the controller. */
  controller: string[];
  /** Tasks delegated by a name or a template, as written, each with where it is. */
  delegates: { to: string; at: string }[];
  /** The loop variables of the tasks: a template that reads one has a value per turn. */
  loops: Set<string>;
  /** What cannot be known before the run, each with where it is. */
  refused: string[];
}

/**
 * AFS-463: reads the roles and task files the steps of a flow name, with everything they pull in,
 * for the hosts their tasks are delegated to.
 */
export async function readCode(
  read: Reader,
  code: { role?: { name: string; tasks?: string }; tasks?: string; why: string },
): Promise<CodeReading> {
  const out: CodeReading = { controller: [], delegates: [], loops: new Set(), refused: [] };
  const files = codeReader(read, code.why, { ...out, plays: [] }, out);
  if (code.role) await files.role(code.role.name, '', code.why, code.role.tasks);
  if (code.tasks) await files.taskFile(posix.normalize(code.tasks), code.why);
  return out;
}

type Reader = (path: string) => Promise<string | undefined>;

const short = (v: string) => (v.length > 60 ? `${v.slice(0, 57)}...` : v);

/**
 * Reads a playbook and everything it pulls in that the repository has: imported playbooks, roles
 * (their tasks, handlers and dependencies) and included or imported task files. `path` is relative
 * to the repository root.
 */
export async function readPlaybook(read: Reader, path: string): Promise<PlaybookReading> {
  const out: PlaybookReading = { plays: [], controller: [], refused: [] };
  await codeReader(read, path, out).playbook(posix.normalize(path), `The playbook ${path}`);
  return out;
}

/**
 * Follows playbooks, roles and task files into `out`. With `code` (a step's own role or tasks),
 * a delegation is noted for the caller to work out; without, it is refused.
 */
function codeReader(read: Reader, path: string, out: PlaybookReading, code?: CodeReading) {
  const seen = new Set<string>();
  let files = 0;

  const load = async (
    file: string,
    why: string,
  ): Promise<{ root: Node; at: (n: Node) => string } | undefined> => {
    if (++files > MAX_FILES) {
      if (files === MAX_FILES + 1)
        out.refused.push(`${path} pulls in more than ${MAX_FILES} files`);
      return undefined;
    }
    const text = await read(file);
    if (text === undefined) {
      out.refused.push(`${why}: the repository has no ${file}`);
      return undefined;
    }
    const lines = new LineCounter();
    const doc = parseDocument(text, { lineCounter: lines });
    if (doc.errors.length) {
      out.refused.push(`${file} is not YAML that can be read`);
      return undefined;
    }
    const at = (n: Node) => `${file}:${n.range ? lines.linePos(n.range[0]).line : 1}`;
    return doc.contents ? { root: doc.contents, at } : undefined;
  };

  const text = (n: unknown): string | undefined =>
    isScalar(n) && (typeof n.value === 'string' || typeof n.value === 'number')
      ? String(n.value)
      : undefined;
  const key = (m: YAMLMap, ...names: string[]): Node | undefined => {
    for (const name of names) {
      const v = m.get(name, true) as Node | undefined;
      if (v !== undefined) return v;
      const fq = m.get(`ansible.builtin.${name}`, true) as Node | undefined;
      if (fq !== undefined) return fq;
    }
    return undefined;
  };
  /** A file path an import or include names, or undefined (said) when it cannot be known now. */
  const fileOf = (n: Node | undefined, where: string, what: string): string | undefined => {
    const value = isMap(n) ? text(n.get('file', true)) : text(n);
    if (value === undefined || TEMPLATED.test(value)) {
      out.refused.push(`${where}: ${what} names its file only when it runs`);
      return undefined;
    }
    return value;
  };

  const role = async (name: string, from: string, where: string, tasks = 'main') => {
    if (TEMPLATED.test(name)) {
      out.refused.push(`${where}: a role named only when it runs`);
      return;
    }
    const near = posix.join(posix.dirname(from), 'roles', name);
    const candidates = [near, posix.join('roles', name)];
    for (const dir of candidates) {
      const main = await firstOf(read, [`${dir}/tasks/${tasks}.yml`, `${dir}/tasks/${tasks}.yaml`]);
      if (!main) continue;
      if (seen.has(`${main}`)) return;
      await taskFile(main, where);
      const handlers = await firstOf(read, [
        `${dir}/handlers/main.yml`,
        `${dir}/handlers/main.yaml`,
      ]);
      if (handlers) await taskFile(handlers, where);
      const meta = await firstOf(read, [`${dir}/meta/main.yml`, `${dir}/meta/main.yaml`]);
      if (meta) {
        const m = await load(meta, where);
        const deps = m && isMap(m.root) ? m.root.get('dependencies', true) : undefined;
        if (isSeq(deps))
          for (const d of deps.items) {
            const n =
              text(d) ??
              (isMap(d) ? (text(d.get('role', true)) ?? text(d.get('name', true))) : undefined);
            if (n) await role(n, meta, m ? m.at(d as Node) : where);
          }
      }
      return;
    }
    out.refused.push(`${where}: the role ${short(name)} is not in the repository`);
  };

  const tasks = async (list: Node | undefined, file: string, at: (n: Node) => string) => {
    // AFS-463: what an alias or a merge key brings is not followed: never taken as nothing there.
    if (isAlias(list)) out.refused.push(`${at(list)}: tasks given by a YAML alias`);
    if (!isSeq(list)) return;
    for (const item of list.items) {
      if (isAlias(item)) out.refused.push(`${at(item)}: a task given by a YAML alias`);
      if (!isMap(item)) continue;
      const where = at(item as Node);
      if (item.has('<<')) out.refused.push(`${where}: a task with a YAML merge key`);
      for (const nested of ['block', 'rescue', 'always']) {
        const inner = item.get(nested, true) as Node | undefined;
        if (inner) await tasks(inner, file, at);
      }
      const to = item.get('delegate_to', true) as Node | undefined;
      const delegate = text(to);
      if (to && delegate === undefined)
        out.refused.push(`${where}: a task delegated to a host that cannot be read`);
      if (delegate !== undefined) {
        if (CONTROLLER.has(delegate.trim()))
          out.controller.push(`${where}: a task delegated to ${delegate.trim()}`);
        else if (!OWN_HOST.test(delegate)) {
          if (code) code.delegates.push({ to: delegate, at: where });
          else out.refused.push(`${where}: a task delegated to ${short(delegate)}`);
        }
      }
      if (code) {
        const control = item.get('loop_control', true);
        const words = Object.fromEntries(item.items.map((p) => [text(p.key) ?? '', true]));
        const set = {
          ...words,
          loop_control: isMap(control)
            ? {
                loop_var: text(control.get('loop_var', true)),
                index_var: text(control.get('index_var', true)),
              }
            : undefined,
        };
        for (const name of loopVars(set)) code.loops.add(name);
      }
      if (key(item, 'local_action')) out.controller.push(`${where}: a local_action`);
      if (key(item, 'add_host')) out.refused.push(`${where}: add_host adds hosts while it runs`);
      const meta = text(key(item, 'meta'));
      if (meta === 'refresh_inventory')
        out.refused.push(`${where}: refresh_inventory reads new hosts while it runs`);
      for (const name of ['include_tasks', 'import_tasks', 'include']) {
        const n = key(item, name);
        if (n === undefined) continue;
        const f = fileOf(n, where, name);
        if (f) await taskFile(posix.join(posix.dirname(file), f), where);
      }
      for (const name of ['include_role', 'import_role']) {
        const n = key(item, name);
        if (!isMap(n)) continue;
        const r = text(n.get('name', true));
        const from = text(n.get('tasks_from', true));
        if (r === undefined) out.refused.push(`${where}: ${name} names no role`);
        else if (from !== undefined && TEMPLATED.test(from))
          out.refused.push(`${where}: ${name} names its tasks only when it runs`);
        else await role(r, file, where, from?.replace(/\.ya?ml$/, '') ?? 'main');
      }
    }
  };

  const taskFile = async (file: string, why: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const f = await load(file, why);
    if (f) await tasks(f.root, file, f.at);
  };

  const playbook = async (file: string, why: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const f = await load(file, why);
    if (!f) return;
    if (!isSeq(f.root)) {
      out.refused.push(`${file} is not a list of plays`);
      return;
    }
    for (const item of f.root.items) {
      if (!isMap(item)) continue;
      const where = f.at(item as Node);
      const imported = key(item, 'import_playbook');
      if (imported !== undefined) {
        const p = fileOf(imported, where, 'import_playbook');
        if (p) await playbook(posix.normalize(posix.join(posix.dirname(file), p)), where);
        continue;
      }
      const hostsNode = item.get('hosts', true);
      const hosts = isSeq(hostsNode)
        ? hostsNode.items.map((h) => text(h) ?? '').join(',')
        : (text(hostsNode) ?? '');
      out.plays.push({ hosts, at: where });
      const names = hosts.split(/[,:]/).map((h) => h.trim());
      if (names.length && names.every((h) => CONTROLLER.has(h)))
        out.controller.push(`${where}: a play on ${hosts.trim()}`);
      for (const section of ['pre_tasks', 'tasks', 'post_tasks', 'handlers'])
        await tasks(item.get(section, true) as Node | undefined, file, f.at);
      const roles = item.get('roles', true);
      if (isSeq(roles))
        for (const r of roles.items) {
          const n =
            text(r) ??
            (isMap(r) ? (text(r.get('role', true)) ?? text(r.get('name', true))) : undefined);
          if (n) await role(n, file, f.at(r as Node));
        }
    }
  };

  return { playbook, role, taskFile };
}

/** The variables a task's loop sets, by its keywords. */
export function loopVars(task: Record<string, unknown>): string[] {
  if (!Object.keys(task).some((k) => k === 'loop' || /^with_[a-z_]+$/.test(k))) return [];
  const control = task.loop_control as Record<string, unknown> | undefined;
  return ['loop_var', 'index_var']
    .map((k) => (k === 'loop_var' ? (control?.[k] ?? 'item') : control?.[k]))
    .filter((v): v is string => typeof v === 'string');
}

async function firstOf(read: Reader, paths: string[]): Promise<string | undefined> {
  for (const p of paths) if ((await read(p)) !== undefined) return p;
  return undefined;
}

/** The enabled playbook steps of a flow, at every level. */
export function playbookSteps(doc: Pick<FlowDocument, 'nodes'>): FlowNode[] {
  const out: FlowNode[] = [];
  const walk = (nodes: readonly FlowNode[]) => {
    for (const n of nodes) {
      if (!n.disabled && n.impl?.kind === 'playbook') out.push(n);
      if (n.subflow?.nodes) walk(n.subflow.nodes);
    }
  };
  walk(doc.nodes);
  return out;
}

/** A device the launch's pick names that does not run, and why. */
export interface DroppedDevice {
  name: string;
  why: string;
}

/** What a launch of a flow that wraps a playbook runs on, or why it does not. */
export type WrappedDevices =
  | {
      ok: true;
      /** The devices, in order. */
      devices: string[];
      /** What the run's limit file holds: the devices, and localhost when the controller works. */
      limit: string[];
      /** Picked names that do not run; non-empty: a person confirms the devices first. */
      dropped: DroppedDevice[];
    }
  | { ok: false; message: string; field?: string };

export interface WrappedInput {
  /** The hosts and groups the flow starts on (the pick). */
  pick: readonly string[];
  /** The operation's or the launch's limit. */
  limit?: string;
  inventory?: InventoryNames;
  /** The inventory's path, for the words. */
  inventoryName?: string;
  readings: readonly PlaybookReading[];
  controllerPlays: boolean;
}

/** AFS-422: the devices a launch of a flow that wraps a playbook runs on, or why it is refused. */
export function wrappedDevices(input: WrappedInput): WrappedDevices {
  const refuse = (message: string, field?: string): WrappedDevices => ({
    ok: false,
    message,
    ...(field ? { field } : {}),
  });
  const refused = input.readings.flatMap((r) => r.refused);
  if (refused.length)
    return refuse(
      `The playbook cannot be held to the picked devices: ${refused[0]}${refused.length > 1 ? ` (and ${refused.length - 1} more)` : ''}`,
    );
  const controller = input.readings.flatMap((r) => r.controller);
  if (controller.length && !input.controllerPlays)
    return refuse(
      `The playbook works on the controller (${controller[0]}), and this operation does not allow plays on the controller`,
    );

  const inv = input.inventory;
  const named = (text: string) =>
    text
      .split(/[,\s]+/)
      .map((n) => n.trim())
      .filter(Boolean);
  const pickNames = input.pick.flatMap(named);
  if (!pickNames.length) return refuse('Pick the devices it runs on');
  const limitNames = input.limit ? named(input.limit) : undefined;
  // A source that finds its hosts when it runs: only names, which the limit file holds as they are.
  const unknownable = !inv || inv.dynamic || inv.cut;
  let picked: string[];
  let limited: Set<string> | undefined;
  const dropped: DroppedDevice[] = [];
  if (unknownable) {
    const where = input.inventoryName ?? 'the inventory';
    const group = [...pickNames, ...(limitNames ?? [])].find(
      (n) => n === 'all' || /[*?:!&~[\]]/.test(n) || inv?.groups[n] !== undefined,
    );
    if (group !== undefined)
      return refuse(
        `The hosts of ${where} are known only when it runs: name the devices one by one, not ${short(group)}`,
        'targets',
      );
    picked = [...new Set(pickNames)];
    limited = limitNames ? new Set(limitNames) : undefined;
  } else {
    const got = hostsOf(pickNames.join(','), inv);
    if (got.patterns.length)
      return refuse(
        `${short(got.patterns[0] as string)} is a pattern: pick the devices or a group by name`,
        'targets',
      );
    picked = got.hosts;
    for (const n of got.unknown)
      dropped.push({ name: n, why: `not in ${input.inventoryName ?? 'the inventory'}` });
    if (limitNames) {
      const lim = hostsOf(limitNames.join(','), inv);
      if (lim.patterns.length)
        return refuse(
          `The limit ${short(lim.patterns[0] as string)} is a pattern: an operation of a playbook needs a limit of names`,
          'limit',
        );
      limited = new Set(lim.hosts);
    }
  }
  const devices: string[] = [];
  for (const h of picked) {
    if (CONTROLLER.has(h)) dropped.push({ name: h, why: 'the controller is not a device' });
    else if (limited && !limited.has(h))
      dropped.push({ name: h, why: "outside the operation's limit" });
    else devices.push(h);
  }
  if (!devices.length)
    return refuse(
      dropped.length
        ? `None of the picked devices can run: ${dropped
            .map((d) => `${d.name} (${d.why})`)
            .slice(0, 3)
            .join(', ')}`
        : 'None of the picked devices can run',
      'targets',
    );

  const limit = [...devices];
  if (controller.length) {
    // localhost in the limit lets the controller's plays run, and any other play that matches it.
    if (inv && !unknownable && inv.hosts.includes('localhost')) {
      for (const play of input.readings.flatMap((r) => r.plays)) {
        const names = named(play.hosts.replace(/:/g, ','));
        if (names.every((n) => CONTROLLER.has(n))) continue;
        const reaches = AFD_HOSTS.test(play.hosts)
          ? hostsOf(pickNames.join(','), inv).hosts.some((h) => CONTROLLER.has(h))
          : TEMPLATED.test(play.hosts) ||
            (() => {
              const got = hostsOf(names.join(','), inv);
              return got.patterns.length > 0 || got.hosts.some((h) => CONTROLLER.has(h));
            })();
        if (reaches)
          return refuse(
            `${play.at}: a play on ${short(play.hosts)} would run on localhost too, which ${input.inventoryName ?? 'the inventory'} has: name the devices in that play, or take localhost out of the inventory`,
          );
      }
    }
    limit.push('localhost');
  }
  return { ok: true, devices, limit, dropped };
}

/** Whether the confirmed devices are exactly the set the launch works out. */
export const sameDevices = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && new Set(a).size === new Set([...a, ...b]).size;

/** The play names the generated code has: every other play is a wrapped playbook's own. */
export function generatedPlayNames(files: readonly { text: string }[]): Set<string> {
  const names = new Set<string>();
  for (const f of files) {
    const doc = parseDocument(f.text);
    const root = doc.contents;
    if (!isSeq(root)) continue;
    for (const item of root.items) {
      if (!isMap(item)) continue;
      const name = item.get('name');
      if (typeof name === 'string') names.add(name);
    }
  }
  return names;
}

/**
 * The devices a task of a wrapped playbook's own plays ran for (ok or failed, never skipped or
 * Gathering Facts), read from the run's events (JSON lines). `added`: hosts a task added at run time.
 */
export function servedDevices(
  events: readonly string[],
  generated: ReadonlySet<string>,
): { served: Set<string>; added: string[] } {
  const served = new Set<string>();
  const added: string[] = [];
  for (const text of events) {
    let own = false;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let e: Record<string, unknown>;
      try {
        e = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (e.event === 'play') own = typeof e.name === 'string' && !generated.has(e.name);
      if (e.event !== 'result') continue;
      const host = e.added as { host?: unknown } | undefined;
      if (own && host && typeof host.host === 'string') added.push(host.host);
      if (!own || typeof e.host !== 'string') continue;
      if (e.task === 'Gathering Facts' || e.status === 'skipped' || e.status === 'unreachable')
        continue;
      served.add(e.host);
    }
  }
  return { served, added };
}

/** The words for a device a wrapped playbook did no work for. */
export const NOTHING_RAN = 'Nothing ran for this device';

/**
 * A run's summary with the devices nothing ran for failed at the playbook step: off every port
 * they left by there and after it, on its `failed` port, said in the outcome.
 */
export function failUnserved(
  s: RunSummary,
  hosts: readonly string[],
  doc: Pick<FlowDocument, 'nodes' | 'edges'>,
  step: string,
  title: string,
): RunSummary {
  const off = new Set(hosts);
  const outcome = { ...s.outcome };
  for (const h of hosts) outcome[h] = NOTHING_RAN;
  const after = new Set<string>([step]);
  const walk = (level: Pick<FlowDocument, 'nodes' | 'edges'>): boolean => {
    if (!level.nodes.some((n) => n.id === step)) {
      return level.nodes.some(
        (n) => n.subflow && walk(n.subflow as Pick<FlowDocument, 'nodes' | 'edges'>),
      );
    }
    let grew = true;
    while (grew) {
      grew = false;
      for (const e of level.edges ?? [])
        if (after.has(e.from.node) && !after.has(e.to.node)) {
          after.add(e.to.node);
          grew = true;
        }
    }
    return true;
  };
  walk(doc);
  const nodes: RunSummary['nodes'] = {};
  for (const [id, ports] of Object.entries(s.nodes)) {
    if (!after.has(id)) {
      nodes[id] = ports;
      continue;
    }
    const kept: Record<string, string[]> = {};
    for (const [p, list] of Object.entries(ports)) {
      const rest = list.filter((h) => !off.has(h));
      if (rest.length) kept[p] = rest;
    }
    if (Object.keys(kept).length) nodes[id] = kept;
  }
  nodes[step] = { ...(nodes[step] ?? {}), failed: [...(nodes[step]?.failed ?? []), ...hosts] };
  const failures = [
    ...s.failures.filter((f) => !off.has(f.host)),
    ...hosts.map((host) => ({ host, node: step, task: title, msg: NOTHING_RAN })),
  ];
  return { ...s, outcome, nodes, failures };
}
