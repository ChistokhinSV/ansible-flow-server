// AFS-424 (ADR-0043 stage 2): a workspace's own inventories, kept on the server. A static one is
// one YAML text, read and changed with the designer's code as the project's Inventory tab reads a
// file: in memory, as `inventory.yml`. Each save is a version with who made it and what it did.
// No secret-looking value leaves here: the model masks values, the text is masked line by line
// (`maskText`), and a text saved back gets the hidden values it still shows from the version it
// was read from.
import { randomUUID } from 'node:crypto';
import { memoryFs } from '@ansible-flow/core/inventory/memoryFs';
import type { InventoryModel } from '@ansible-flow/core/inventory/model';
import { newInventoryText } from '@ansible-flow/core/inventory/origins';
import { type InventoryChangeOp, planInventoryChanges } from '@ansible-flow/core/inventory/plan';
import type { Kysely } from 'kysely';
import type { Schema, WorkspaceInventoryTable } from '../db/schema';
import {
  type FileDiff,
  INVENTORY_MAX_FILE_BYTES,
  lineDiff,
  maskText,
  modelOfFs,
} from '../inventory/inventory';
import { type Revealed, reveal } from '../secrets/credentials';
import type { MasterKey } from '../secrets/masterKey';
import type { SecretResolver } from '../secrets/providers/resolver';
import {
  allNames,
  bindingsOf,
  CREDENTIAL_VAR,
  checkBindings,
  hostCredentials,
} from './credentials';

/** The name a workspace inventory has in a run's folder and in what the pages show. */
export const INVENTORY_FILE = 'inventory.yml';
/** Where a launch's probe finds a workspace inventory in its own checkout. */
export const PROBE_INVENTORY = '.afs-workspace-inventory.yml';
/** Versions kept of one inventory; older ones go as new ones are saved. */
export const INVENTORY_VERSIONS_KEPT = 200;

const NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,62}$/;
/** What `maskText` writes in place of a value the pages must not see. */
const MASKS = ['(hidden: the name looks like a secret)', '(vaulted)'];

export class InventoryError extends Error {
  constructor(
    readonly code: 'invalid' | 'not_found' | 'taken' | 'in_use' | 'conflict',
    message: string,
    readonly field?: string,
  ) {
    super(message);
    this.name = 'InventoryError';
  }
}

export interface WorkspaceInventory {
  id: string;
  workspace: string;
  name: string;
  description?: string;
  kind: 'static';
  version: number;
  hosts: number;
  groups: number;
  createdBy: string;
  createdAt: string;
  updatedBy: string;
  updatedAt: string;
  /** The operations that run with it: [{id, name, project}]. */
  usedBy: { id: string; name: string; project: string }[];
}

export interface InventoryVersion {
  version: number;
  note: string;
  by: string;
  at: string;
}

/** What GET answers: the inventory, its text masked, and its model (values masked too). */
export interface InventoryRead {
  inventory: WorkspaceInventory;
  text: string;
  model: InventoryModel;
  hostVarsLeftOut?: boolean;
}

/** A change asked: ops of the designer's `inventory` tool, or the whole text. */
export interface InventoryChange {
  /** The version it was made against: a save on another one is refused. */
  base: number;
  ops?: InventoryChangeOp[];
  text?: string;
  note?: string;
}

export interface InventoryPlanned {
  base: number;
  lines: string[];
  files: FileDiff[];
  model: InventoryModel;
  /** The text after the change, masked. */
  text: string;
}

export const modelOfText = (text: string, host?: string) =>
  modelOfFs(memoryFs({ [INVENTORY_FILE]: text }), INVENTORY_FILE, host);

/** What a text edit changes, in the words of the ops: the hosts and groups added and removed. */
async function textLines(before: string, after: string): Promise<string[]> {
  const [was, now] = [(await modelOfText(before)).model, (await modelOfText(after)).model];
  const lines: string[] = [];
  const diff = (kind: string, a: string[], b: string[]) => {
    const added = b.filter((n) => !a.includes(n));
    const gone = a.filter((n) => !b.includes(n));
    if (added.length) lines.push(`Add ${kind} ${added.join(', ')}.`);
    if (gone.length) lines.push(`Remove ${kind} ${gone.join(', ')}.`);
  };
  diff(
    'host',
    was.hosts.map((h) => h.name),
    now.hosts.map((h) => h.name),
  );
  diff(
    'group',
    was.groups.map((g) => g.name),
    now.groups.map((g) => g.name),
  );
  return lines.length ? lines : ['Edit the text: variables or layout.'];
}

const masked = (text: string) => {
  const lines = maskText(text);
  return lines.length ? `${lines.join('\n')}\n` : '';
};

/**
 * A text saved back from the page: each line the page was shown masked and sent unchanged is the
 * line it hid, in order. A hidden value still there after that was never the page's to see: the
 * save is refused rather than writing the mask as the value.
 */
export function restoreMasked(next: string, old: string): string {
  const raw = old === '' ? [] : old.replace(/\n$/, '').split('\n');
  const shown = maskText(old);
  const hidden = new Map<string, string[]>();
  shown.forEach((line, i) => {
    const was = raw[i] as string;
    if (line === was) return;
    const list = hidden.get(line) ?? [];
    list.push(was);
    hidden.set(line, list);
  });
  const out = next
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => hidden.get(line)?.shift() ?? line);
  const left = out.findIndex((line) => MASKS.some((m) => line.includes(m)));
  if (left >= 0)
    throw new InventoryError(
      'invalid',
      `Line ${left + 1} keeps a hidden value whose line changed: type the value again, or put the line back as it was`,
      'text',
    );
  return out.join('\n');
}

export class WorkspaceInventories {
  constructor(private readonly db: Kysely<Schema>) {}

  private async usedBy(ids: string[]) {
    if (!ids.length) return new Map<string, WorkspaceInventory['usedBy']>();
    const rows = await this.db
      .selectFrom('launch_config')
      .select(['id', 'name', 'project_id', 'inventory_id'])
      .where('inventory_id', 'in', ids)
      .orderBy('name')
      .execute();
    const out = new Map<string, WorkspaceInventory['usedBy']>();
    for (const r of rows) {
      const list = out.get(r.inventory_id as string) ?? [];
      list.push({ id: r.id, name: r.name, project: r.project_id });
      out.set(r.inventory_id as string, list);
    }
    return out;
  }

  private async view(
    row: WorkspaceInventoryTable,
    used?: WorkspaceInventory['usedBy'],
  ): Promise<WorkspaceInventory> {
    const { model } = await modelOfText(row.text);
    return {
      id: row.id,
      workspace: row.workspace_id,
      name: row.name,
      ...(row.description ? { description: row.description } : {}),
      kind: 'static',
      version: row.version,
      hosts: model.hosts.length,
      groups: model.groups.filter((g) => g.name !== 'all' && g.name !== 'ungrouped').length,
      createdBy: row.created_by,
      createdAt: row.created_at,
      updatedBy: row.updated_by,
      updatedAt: row.updated_at,
      usedBy: used ?? (await this.usedBy([row.id])).get(row.id) ?? [],
    };
  }

  private async row(id: string): Promise<WorkspaceInventoryTable> {
    const row = await this.db
      .selectFrom('workspace_inventory')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!row) throw new InventoryError('not_found', 'No such inventory');
    return row;
  }

  async list(workspace: string): Promise<WorkspaceInventory[]> {
    const rows = await this.db
      .selectFrom('workspace_inventory')
      .selectAll()
      .where('workspace_id', '=', workspace)
      .orderBy('name')
      .execute();
    const used = await this.usedBy(rows.map((r) => r.id));
    return Promise.all(rows.map((r) => this.view(r, used.get(r.id) ?? [])));
  }

  async get(id: string): Promise<WorkspaceInventory> {
    return this.view(await this.row(id));
  }

  /** The text a run gets: in full, at the version it was launched with. */
  textAt(id: string, version: number): Promise<string | undefined> {
    return inventoryTextAt(this.db, id, version);
  }

  async read(id: string, host?: string): Promise<InventoryRead> {
    const row = await this.row(id);
    const { model, hostVarsLeftOut } = await modelOfText(row.text, host);
    return {
      inventory: await this.view(row),
      text: masked(row.text),
      model,
      ...(hostVarsLeftOut ? { hostVarsLeftOut: true } : {}),
    };
  }

  async create(
    workspace: string,
    input: { name: string; description?: string | null; text?: string },
    by: string,
  ): Promise<WorkspaceInventory> {
    const name = checkName(input.name);
    const text = input.text ?? newInventoryText();
    await checkText(text, this.db, workspace);
    const id = randomUUID();
    const now = new Date().toISOString();
    await this.db.transaction().execute(async (trx) => {
      const taken = await trx
        .selectFrom('workspace_inventory')
        .select('id')
        .where('workspace_id', '=', workspace)
        .where('name', '=', name)
        .executeTakeFirst();
      if (taken)
        throw new InventoryError('taken', `The workspace has an inventory ${name}`, 'name');
      await trx
        .insertInto('workspace_inventory')
        .values({
          id,
          workspace_id: workspace,
          name,
          description: input.description?.trim() || null,
          kind: 'static',
          text,
          version: 1,
          created_by: by,
          created_at: now,
          updated_by: by,
          updated_at: now,
        })
        .execute();
      await trx
        .insertInto('workspace_inventory_version')
        .values({ inventory_id: id, version: 1, text, note: 'Made.', by_login: by, at: now })
        .execute();
    });
    return this.get(id);
  }

  async rename(
    id: string,
    input: { name?: string; description?: string | null },
    by: string,
  ): Promise<WorkspaceInventory> {
    const row = await this.row(id);
    const name = input.name !== undefined ? checkName(input.name) : row.name;
    if (name !== row.name) {
      const taken = await this.db
        .selectFrom('workspace_inventory')
        .select('id')
        .where('workspace_id', '=', row.workspace_id)
        .where('name', '=', name)
        .executeTakeFirst();
      if (taken)
        throw new InventoryError('taken', `The workspace has an inventory ${name}`, 'name');
    }
    await this.db
      .updateTable('workspace_inventory')
      .set({
        name,
        ...(input.description !== undefined
          ? { description: input.description?.trim() || null }
          : {}),
        updated_by: by,
        updated_at: new Date().toISOString(),
      })
      .where('id', '=', id)
      .execute();
    return this.get(id);
  }

  /** What a change would make, nothing written. */
  async plan(id: string, change: InventoryChange): Promise<InventoryPlanned & { next: string }> {
    const row = await this.row(id);
    if (change.base !== row.version)
      throw new InventoryError(
        'conflict',
        `The inventory was saved by ${row.updated_by} since (version ${row.version}): begin again from it`,
      );
    let next: string;
    let lines: string[];
    if (change.text !== undefined) {
      if (change.ops?.length)
        throw new InventoryError('invalid', 'Send the changes or the text, not both');
      next = restoreMasked(change.text, row.text);
      await checkText(next, this.db, row.workspace_id);
      lines = next === row.text ? [] : await textLines(row.text, next);
    } else {
      const ops = (change.ops ?? []).map((op) =>
        // One file: a variable is written in it, never in host_vars/ or group_vars/.
        op.op === 'set_var' ? { ...op, where: 'inventory' as const } : op,
      );
      if (!ops.length) throw new InventoryError('invalid', 'There is nothing to save');
      const { data } = await modelOfText(row.text);
      const plan = planInventoryChanges(data, ops);
      if ('error' in plan) throw new InventoryError('invalid', plan.error);
      if (plan.renames.length || plan.writes.some((w) => w.path !== INVENTORY_FILE))
        throw new InventoryError(
          'invalid',
          'A workspace inventory is one file: its variables are written in it',
        );
      next = plan.writes.find((w) => w.path === INVENTORY_FILE)?.text ?? row.text;
      await checkText(next, this.db, row.workspace_id);
      lines = plan.lines;
    }
    const { model } = await modelOfText(next);
    return {
      base: row.version,
      lines,
      files: [{ path: INVENTORY_FILE, lines: lineDiff(row.text, next) }],
      model,
      text: masked(next),
      next,
    };
  }

  async save(
    id: string,
    change: InventoryChange,
    by: string,
  ): Promise<{ inventory: WorkspaceInventory; lines: string[]; unchanged?: boolean }> {
    const planned = await this.plan(id, change);
    const row = await this.row(id);
    if (planned.next === row.text)
      return { inventory: await this.view(row), lines: planned.lines, unchanged: true };
    const note = change.note?.trim() || planned.lines.join(' ') || 'Edited.';
    await this.write(row, planned.next, note, by);
    return { inventory: await this.get(id), lines: planned.lines };
  }

  /** A new version with an old version's text. */
  async restore(id: string, version: number, base: number, by: string) {
    const row = await this.row(id);
    if (base !== row.version)
      throw new InventoryError(
        'conflict',
        `The inventory was saved by ${row.updated_by} since (version ${row.version}): begin again from it`,
      );
    const text = await this.textAt(id, version);
    if (text === undefined) throw new InventoryError('not_found', 'No such version');
    if (text === row.text) return { inventory: await this.view(row), unchanged: true };
    // AFS-425: an old version may name a credential deleted or renamed since.
    await checkText(text, this.db, row.workspace_id);
    await this.write(row, text, `Restored version ${version}.`, by);
    return { inventory: await this.get(id) };
  }

  private async write(row: WorkspaceInventoryTable, text: string, note: string, by: string) {
    const now = new Date().toISOString();
    const version = row.version + 1;
    await this.db.transaction().execute(async (trx) => {
      // Saved by someone else between the plan and now: theirs stays, this one is refused.
      const done = await trx
        .updateTable('workspace_inventory')
        .set({ text, version, updated_by: by, updated_at: now })
        .where('id', '=', row.id)
        .where('version', '=', row.version)
        .executeTakeFirst();
      if (Number(done.numUpdatedRows) !== 1)
        throw new InventoryError('conflict', 'The inventory was saved by someone else just now');
      await trx
        .insertInto('workspace_inventory_version')
        .values({ inventory_id: row.id, version, text, note, by_login: by, at: now })
        .execute();
      await trx
        .deleteFrom('workspace_inventory_version')
        .where('inventory_id', '=', row.id)
        .where('version', '<=', version - INVENTORY_VERSIONS_KEPT)
        .execute();
    });
  }

  async versions(id: string): Promise<InventoryVersion[]> {
    await this.row(id);
    const rows = await this.db
      .selectFrom('workspace_inventory_version')
      .select(['version', 'note', 'by_login', 'at'])
      .where('inventory_id', '=', id)
      .orderBy('version', 'desc')
      .execute();
    return rows.map((r) => ({ version: r.version, note: r.note, by: r.by_login, at: r.at }));
  }

  async version(id: string, version: number) {
    await this.row(id);
    const text = await this.textAt(id, version);
    if (text === undefined) throw new InventoryError('not_found', 'No such version');
    const row = await this.db
      .selectFrom('workspace_inventory_version')
      .select(['note', 'by_login', 'at'])
      .where('inventory_id', '=', id)
      .where('version', '=', version)
      .executeTakeFirstOrThrow();
    return { version, note: row.note, by: row.by_login, at: row.at, text: masked(text) };
  }

  async delete(id: string): Promise<WorkspaceInventory> {
    const row = await this.row(id);
    const view = await this.view(row);
    if (view.usedBy.length)
      throw new InventoryError(
        'in_use',
        `Operations run with it: ${view.usedBy.map((u) => u.name).join(', ')}. Give them another inventory first`,
      );
    await this.db.transaction().execute(async (trx) => {
      await trx.deleteFrom('workspace_inventory_version').where('inventory_id', '=', id).execute();
      await trx.deleteFrom('workspace_inventory').where('id', '=', id).execute();
    });
    return view;
  }
}

function checkName(raw: string): string {
  const name = raw.trim();
  if (!NAME.test(name))
    throw new InventoryError(
      'invalid',
      'A name is 1 to 63 letters, digits, spaces, dots, dashes or underscores, starting with a letter or digit',
      'name',
    );
  return name;
}

/** The text is something Ansible reads as an inventory, and not too large to keep. */
async function checkText(text: string, db: Kysely<Schema>, workspace: string): Promise<void> {
  if (Buffer.byteLength(text) > INVENTORY_MAX_FILE_BYTES)
    throw new InventoryError('invalid', 'An inventory is at most 1 MiB', 'text');
  const { data, model } = await modelOfText(text);
  const first = data.problems[0];
  if (first)
    throw new InventoryError(
      'invalid',
      `Ansible would refuse line ${first.line + 1}: ${first.message}`,
      'text',
    );
  // AFS-425: the credentials it names are the workspace's, of a kind a group or host may name.
  try {
    await checkBindings(db, workspace, bindingsOf(model));
  } catch (e) {
    throw new InventoryError('invalid', (e as Error).message, 'text');
  }
}

/** What a run gets of a workspace inventory: its name now, the newest version and its text. */
export interface InventoryAtLaunch {
  id: string;
  name: string;
  version: number;
}

/** The newest version of a workspace's inventory, for a launch; undefined when it is gone. */
export async function inventoryForLaunch(
  db: Kysely<Schema>,
  id: string,
  workspace: string,
): Promise<(InventoryAtLaunch & { text: string }) | undefined> {
  const row = await db
    .selectFrom('workspace_inventory')
    .select(['id', 'name', 'version', 'text'])
    .where('id', '=', id)
    .where('workspace_id', '=', workspace)
    .executeTakeFirst();
  return row ?? undefined;
}

/** The text of one version, for a run or a probe of it; undefined when it is gone. */
export async function inventoryTextAt(
  db: Kysely<Schema>,
  id: string,
  version: number,
): Promise<string | undefined> {
  const row = await db
    .selectFrom('workspace_inventory_version')
    .select('text')
    .where('inventory_id', '=', id)
    .where('version', '=', version)
    .executeTakeFirst();
  return row?.text;
}

/**
 * AFS-425: the first workspace inventory whose newest version names the credential `name`, and
 * where: a credential so named is not deleted or renamed from under it.
 */
export async function inventoryNaming(
  db: Kysely<Schema>,
  workspace: string,
  name: string,
): Promise<{ inventory: string; where: string } | undefined> {
  const rows = await db
    .selectFrom('workspace_inventory')
    .select(['name', 'text'])
    .where('workspace_id', '=', workspace)
    .orderBy('name')
    .execute();
  for (const row of rows) {
    if (!row.text.includes(CREDENTIAL_VAR) || !row.text.includes(name)) continue;
    let bindings: ReturnType<typeof bindingsOf>;
    try {
      bindings = bindingsOf((await modelOfText(row.text)).model);
    } catch {
      continue;
    }
    const b = bindings.find((x) => x.names.includes(name));
    if (b)
      return {
        inventory: row.name,
        where: 'group' in b.target ? `group ${b.target.group}` : `host ${b.target.host}`,
      };
  }
  return undefined;
}

/**
 * AFS-425: the credentials a run's inventory names, read in full for its run (through the run's
 * resolver, as its own credentials are). None when it names none.
 */
export async function boundCredentials(
  db: Kysely<Schema>,
  key: MasterKey,
  workspace: string,
  text: string | undefined,
  resolver?: SecretResolver,
): Promise<Revealed[]> {
  if (!text?.includes(CREDENTIAL_VAR)) return [];
  const bindings = bindingsOf((await modelOfText(text)).model);
  const names = allNames(bindings);
  const ids = await checkBindings(db, workspace, bindings);
  const out: Revealed[] = [];
  for (const name of names) {
    const c = await reveal(db, key, ids.get(name) as string, resolver);
    if (!c) throw new Error(`The inventory names the credential "${name}", which is gone`);
    out.push(c);
  }
  return out;
}

/** How many hosts of a group of connections the launch form names. */
const CONNECTION_HOSTS_SHOWN = 8;

/**
 * AFS-425: the hosts a launch runs on, grouped by the credentials their inventory names for them
 * (`via: []`: the operation's own). Undefined when the inventory names none.
 */
export async function inventoryConnections(
  text: string | undefined,
  hosts: string[],
): Promise<{ via: string[]; count: number; hosts: string[] }[] | undefined> {
  if (!text?.includes(CREDENTIAL_VAR)) return undefined;
  const { model } = await modelOfText(text);
  let named: Map<string, string[]>;
  try {
    named = hostCredentials(model, bindingsOf(model));
  } catch {
    return undefined;
  }
  if (!named.size) return undefined;
  const groups = new Map<string, { via: string[]; count: number; hosts: string[] }>();
  for (const host of hosts) {
    const via = named.get(host) ?? [];
    const key = JSON.stringify(via);
    const g = groups.get(key) ?? { via, count: 0, hosts: [] };
    g.count += 1;
    if (g.hosts.length < CONNECTION_HOSTS_SHOWN) g.hosts.push(host);
    groups.set(key, g);
  }
  // The operation's own last: the inventory's are what the person did not set on the operation.
  return [...groups.values()].sort((a, b) => Number(!a.via.length) - Number(!b.via.length));
}
