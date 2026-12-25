// AFS-425: a group or host of a workspace inventory names a workspace credential with the variable
// `afs_credential` (a name, or a list of names), in the inventory's text, so it is versioned with
// it. A run gets those hosts' connection from that credential; the operation's credentials apply
// to the others. Only the connection kinds: an SSH key without a passphrase, a login, a become.
import { chmod, chown, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { InventoryModel } from '@ansible-flow/core/inventory/model';
import type { InventoryChangeOp } from '@ansible-flow/core/inventory/plan';
import { planInventoryChanges } from '@ansible-flow/core/inventory/plan';
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';
import type { Revealed } from '../secrets/credentials';
import { KIND_NAME } from '../secrets/kinds';
import { type AnswerChange, changedAnswer, isAnswer } from './answer';

export const CREDENTIAL_VAR = 'afs_credential';
/** The kinds a group or host may name: they say how to connect, and nothing run-wide. */
export const BOUND_KINDS = ['ssh_key', 'login', 'become'] as const;
/** The variables of the operation's credentials a group's or host's credential replaces. */
export const CONNECTION_VARS = [
  'ansible_user',
  'ansible_password',
  'ansible_become_password',
  'ansible_become_method',
  'ansible_become_user',
];

export type Target = { group: string } | { host: string };
export interface Binding {
  target: Target;
  names: string[];
}

const namesOf = (value: unknown): string[] | undefined => {
  if (typeof value === 'string') return value.trim() ? [value.trim()] : [];
  if (Array.isArray(value) && value.every((v) => typeof v === 'string'))
    return value.map((v) => v.trim()).filter(Boolean);
  return undefined;
};

/** Where the inventory names credentials; a value that is not a name or a list of names throws. */
export function bindingsOf(model: InventoryModel): Binding[] {
  const out: Binding[] = [];
  const add = (target: Target, vars: InventoryModel['hosts'][number]['vars']) => {
    const v = vars?.find((x) => x.key === CREDENTIAL_VAR);
    if (!v) return;
    const names = namesOf(v.value);
    if (!names)
      throw new Error(
        `${CREDENTIAL_VAR} of ${'group' in target ? `group ${target.group}` : target.host} is a credential's name or a list of names`,
      );
    out.push({ target, names });
  };
  for (const g of model.groups) add({ group: g.name }, g.vars);
  for (const h of model.hosts) add({ host: h.name }, h.vars);
  return out;
}

export const allNames = (bindings: Binding[]) => [...new Set(bindings.flatMap((b) => b.names))];

/**
 * The credentials each host gets, as Ansible decides a variable: its own, else its deepest group's
 * (`all` the shallowest), groups of one depth in name order, the last winning.
 */
export function hostCredentials(model: InventoryModel, bindings: Binding[]): Map<string, string[]> {
  const ofGroup = new Map<string, string[]>();
  const ofHost = new Map<string, string[]>();
  for (const b of bindings)
    if ('group' in b.target) ofGroup.set(b.target.group, b.names);
    else ofHost.set(b.target.host, b.names);
  const groups = new Map(model.groups.map((g) => [g.name, g]));
  const depth = new Map<string, number>();
  const depthOf = (name: string, seen = new Set<string>()): number => {
    if (name === 'all') return 0;
    const known = depth.get(name);
    if (known !== undefined) return known;
    if (seen.has(name)) return 1;
    seen.add(name);
    const parents = groups.get(name)?.parents ?? ['all'];
    const d = 1 + Math.max(0, ...parents.map((p) => depthOf(p, seen)));
    depth.set(name, d);
    return d;
  };
  const ancestors = (name: string, out = new Set<string>()): Set<string> => {
    if (out.has(name)) return out;
    out.add(name);
    for (const p of groups.get(name)?.parents ?? []) ancestors(p, out);
    return out;
  };
  const result = new Map<string, string[]>();
  for (const h of model.hosts) {
    const own = ofHost.get(h.name);
    if (own) {
      result.set(h.name, own);
      continue;
    }
    const all = new Set<string>(['all']);
    for (const g of h.groups) ancestors(g, all);
    const ranked = [...all]
      .filter((g) => ofGroup.has(g))
      .sort((a, b) => depthOf(a) - depthOf(b) || a.localeCompare(b));
    const last = ranked.at(-1);
    if (last) result.set(h.name, ofGroup.get(last) as string[]);
  }
  return result;
}

/**
 * Checks the names against the workspace's credentials: each exists, is of a connection kind, and
 * one target names at most one of each kind. Gives their ids by name.
 */
export async function checkBindings(
  db: Kysely<Schema>,
  workspace: string,
  bindings: Binding[],
): Promise<Map<string, string>> {
  const names = allNames(bindings);
  if (!names.length) return new Map();
  const rows = await db
    .selectFrom('credential')
    .select(['id', 'name', 'kind'])
    .where('workspace_id', '=', workspace)
    .where('name', 'in', names)
    .execute();
  const byName = new Map(rows.map((r) => [r.name, r]));
  for (const b of bindings) {
    const where = 'group' in b.target ? `group ${b.target.group}` : `host ${b.target.host}`;
    const kinds = new Set<string>();
    for (const name of b.names) {
      const c = byName.get(name);
      if (!c) throw new Error(`No credential "${name}" in this workspace (${where})`);
      if (!(BOUND_KINDS as readonly string[]).includes(c.kind))
        throw new Error(
          `"${name}" is ${KIND_NAME[c.kind as keyof typeof KIND_NAME] ?? c.kind}: a group or host names an SSH key, a login or a become password (${where})`,
        );
      // An SSH key and a login both set the user: one of them, as one connection.
      const slot = c.kind === 'become' ? 'become' : 'connect';
      if (kinds.has(slot))
        throw new Error(
          `${where} names two credentials to ${slot === 'become' ? 'become' : 'connect'} with: name one`,
        );
      kinds.add(slot);
    }
  }
  return new Map(rows.map((r) => [r.name, r.id]));
}

/** The variables a credential gives its hosts; an SSH key's file is written into `keysDir`. */
function varsOf(c: Revealed, keyPath: string): Record<string, string> {
  switch (c.kind) {
    case 'ssh_key':
      return {
        ansible_ssh_private_key_file: keyPath,
        ...(c.fields.username ? { ansible_user: c.fields.username } : {}),
      };
    case 'login':
      return {
        ...(c.fields.username ? { ansible_user: c.fields.username } : {}),
        ansible_password: c.secret.password ?? '',
      };
    case 'become':
      return {
        ansible_become_password: c.secret.password ?? '',
        ...(c.fields.method ? { ansible_become_method: c.fields.method } : {}),
        ...(c.fields.username ? { ansible_become_user: c.fields.username } : {}),
      };
    default:
      throw new Error(`${c.name} (${KIND_NAME[c.kind]}) is not for a group or host`);
  }
}

export interface RunInventory {
  /** The inventory with each `afs_credential` replaced by its credential's variables. */
  text: string;
  /** The operation's connection variables, moved into the inventory's `all` group. */
  moved: string[];
  secrets: string[];
  notes: string[];
}

/**
 * The inventory a run gets: each group's or host's `afs_credential` replaced by the variables of
 * those credentials (an SSH key's file written into `dir`, seen at `seenAs` in the container), and
 * the operation's connection variables put on `all`, where a group's or host's own win over them
 * (as extra variables they would win over every group). Undefined: the inventory names none.
 */
export async function runInventory(
  readData: (text: string) => Promise<{ data: unknown; model: InventoryModel }>,
  text: string,
  bound: Revealed[],
  operationVars: Record<string, string>,
  dir: string,
  seenAs: string,
  owner: { uid: number; gid: number } | undefined,
): Promise<RunInventory | undefined> {
  const { data, model } = await readData(text);
  const bindings = bindingsOf(model);
  if (!bindings.length) return undefined;
  const byName = new Map(bound.map((c) => [c.name, c]));
  const out: RunInventory = { text, moved: [], secrets: [], notes: [] };
  const keys = new Map<string, string>();
  const keyOf = async (c: Revealed) => {
    const known = keys.get(c.name);
    if (known) return known;
    if (c.secret.passphrase)
      throw new Error(
        `The SSH key "${c.name}" has a passphrase: a group or host names a key without one`,
      );
    const file = `inventory-key-${keys.size + 1}`;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    await writeFile(join(dir, file), `${(c.secret.privateKey ?? '').trimEnd()}\n`, { mode: 0o600 });
    await chmod(join(dir, file), 0o600);
    if (owner) {
      await chown(dir, owner.uid, owner.gid);
      await chown(join(dir, file), owner.uid, owner.gid);
    }
    keys.set(c.name, `${seenAs}/${file}`);
    return `${seenAs}/${file}`;
  };
  const ops: InventoryChangeOp[] = [];
  const changes: AnswerChange[] = [];
  for (const b of bindings) {
    const vars: Record<string, string> = {};
    for (const name of b.names) {
      const c = byName.get(name);
      if (!c) throw new Error(`The inventory names the credential "${name}", which is gone`);
      Object.assign(vars, varsOf(c, c.kind === 'ssh_key' ? await keyOf(c) : ''));
      for (const v of Object.values(c.secret)) if (v) out.secrets.push(v);
    }
    ops.push({ op: 'remove_var', ...b.target, key: CREDENTIAL_VAR } as InventoryChangeOp);
    changes.push({ ...b.target, remove: CREDENTIAL_VAR, set: vars });
    for (const [key, value] of Object.entries(vars))
      ops.push({ op: 'set_var', ...b.target, key, value, where: 'inventory' } as InventoryChangeOp);
  }
  for (const key of CONNECTION_VARS)
    if (operationVars[key] !== undefined) {
      ops.push({
        op: 'set_var',
        group: 'all',
        key,
        value: operationVars[key],
        where: 'inventory',
      } as InventoryChangeOp);
      changes.push({ group: 'all', set: { [key]: operationVars[key] as string } });
      out.moved.push(key);
    }
  if (isAnswer(text)) {
    // AFS-489: a dynamic inventory's answer stays the exact JSON it is.
    out.text = changedAnswer(text, changes);
  } else {
    const plan = planInventoryChanges(data as never, ops);
    if ('error' in plan) throw new Error(plan.error);
    out.text = plan.writes[0]?.text ?? text;
  }
  for (const [name, hosts] of countBy(hostCredentials(model, bindings)))
    out.notes.push(`"${name}" for ${hosts} host${hosts === 1 ? '' : 's'} of the inventory`);
  return out;
}

const countBy = (map: Map<string, string[]>) => {
  const n = new Map<string, number>();
  for (const names of map.values()) for (const name of names) n.set(name, (n.get(name) ?? 0) + 1);
  return n;
};
