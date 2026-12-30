// AFS-424 (ADR-0043 stage 2): a workspace's own inventories, kept on the server. A static one is
// one YAML text, read and changed with the designer's code as the project's Inventory tab reads a
// file: in memory, as `inventory.yml`. Each save is a version with who made it and what it did.
// No secret-looking value leaves here: the model masks values, the text is masked as it reads
// (inventory/mask.ts), and a text saved back gets the hidden values it still shows from the version
// it was read from.
import { createHash, randomUUID } from 'node:crypto';
import { memoryFs } from '@ansible-flow/core/inventory/memoryFs';
import type { InventoryModel } from '@ansible-flow/core/inventory/model';
import { newInventoryText } from '@ansible-flow/core/inventory/origins';
import type { InventoryChangeOp } from '@ansible-flow/core/inventory/plan';
import type { Kysely } from 'kysely';
import { isAlias, parseDocument, visit } from 'yaml';
import type { Schema, WorkspaceInventoryTable } from '../db/schema';
import { type Gone, goneNames } from '../inventory/goneNames';
import {
  type FileDiff,
  INVENTORY_MAX_FILE_BYTES,
  lineDiff,
  modelOfFs,
} from '../inventory/inventory';
import { NotRestored, restoreHidden, shownText } from '../inventory/mask';
import type { StillNamed } from '../inventory/stillNamedTypes';
import { planWithVaulted } from '../inventory/vaulted';
import { type Revealed, reveal } from '../secrets/credentials';
import type { MasterKey } from '../secrets/masterKey';
import type { SecretResolver } from '../secrets/providers/resolver';
import { answerToRead, answerToShow, isAnswer, isOldAnswer } from './answer';
import {
  allNames,
  bindingsOf,
  CREDENTIAL_VAR,
  changedHosts,
  checkBindings,
  hostCredentials,
} from './credentials';
import { textLines } from './said';
import { READ_KINDS, sourceFile, sourceProblem } from './source';

/** The name a workspace inventory has in a run's folder and in what the pages show. */
export const INVENTORY_FILE = 'inventory.yml';
/** Where a launch's probe finds a workspace inventory in its own checkout. */
export const PROBE_INVENTORY = '.afs-workspace-inventory.yml';
/** Versions kept of one inventory; older ones go as new ones are saved, but those runs need. */
export const INVENTORY_VERSIONS_KEPT = 200;

const NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,62}$/;
/** AFS-426: a dynamic inventory is read hourly unless it says otherwise. */
export const DEFAULT_EVERY_MINUTES = 60;
/** The longest time between two reads: a week. */
const MAX_EVERY_MINUTES = 7 * 24 * 60;
/** AFS-426: what a new dynamic inventory starts as (fictional, NetBox's plugin). */
export const DYNAMIC_SAMPLE = `plugin: netbox.netbox.nb_inventory
# The address and token come from the credentials it reads with:
# a NetBox credential, or an env one with NETBOX_API and NETBOX_TOKEN.
validate_certs: true
group_by:
  - device_roles
  - sites
`;
/**
 * AFS-490: a dynamic inventory whose configuration changed: the answer it had is of the old one,
 * so are its failures. The answers stay for the runs that have them.
 */
const NO_ANSWER = { last_read: null, failed_at: null, read_error: null };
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

/** AFS-426: how a dynamic inventory is read, and how its reads went. */
export interface DynamicState {
  /** The environment whose image reads it; none: the server's default image. */
  environment?: string;
  /** The credentials it reads with (ids): env and NetBox ones. */
  credentials: string[];
  /** Minutes between reads; 0: only on Read now and before launches that ask. */
  everyMinutes: number;
  nextReadAt?: string;
  /** The newest good answer: its number, when it was first and last read so. */
  lastRead?: { number: number; firstAt: string; lastAt: string; version: number };
  /** The newest read failed: when and why (the last good answer stays). */
  failedAt?: string;
  readError?: string;
  /** Being read now. */
  reading?: boolean;
}

export interface WorkspaceInventory {
  id: string;
  workspace: string;
  name: string;
  description?: string;
  kind: 'static' | 'dynamic';
  /** AFS-426: of a dynamic inventory. */
  dynamic?: DynamicState;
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
  /** AFS-569: the version the text was typed from, when it goes over a newer one. */
  begun?: number;
  note?: string;
}

export interface InventoryPlanned {
  base: number;
  lines: string[];
  files: FileDiff[];
  model: InventoryModel;
  /** The text after the change, masked. */
  text: string;
  /** AFS-569: the names the change takes away; what still uses them (the route finds it). */
  gone?: Gone[];
  stillNamed?: StillNamed[];
}

export { shownText } from '../inventory/mask';

export const modelOfText = (text: string, host?: string) =>
  modelOfFs(inventoryFs(text), INVENTORY_FILE, host);

/** Texts whose tree, and whose number of hosts and groups, are kept (the least recent goes). */
const TREES_KEPT = 16;
const COUNTS_KEPT = 1000;
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
type Tree = Pick<InventoryRead, 'model' | 'hostVarsLeftOut'>;
const trees = new Map<string, Promise<Tree>>();
const counts = new Map<string, Promise<{ hosts: number; groups: number }>>();

function kept<T>(of: Map<string, Promise<T>>, max: number, key: string, make: () => Promise<T>) {
  const value = of.get(key) ?? make();
  of.delete(key);
  of.set(key, value);
  value.catch(() => of.delete(key));
  while (of.size > max) of.delete(of.keys().next().value as string);
  return value;
}

/**
 * AFS-569: a text's tree to be shown, read once: a list reads every inventory of the workspace, and
 * thousands of hosts take a second each time. Kept by the text itself, so never an old one, and
 * masked: no value it hides stays in memory for this. Not to be changed by who gets it.
 */
const treeOf = (text: string, host?: string): Promise<Tree> =>
  kept(trees, TREES_KEPT, `${sha256(text)} ${host ?? ''}`, async () => {
    const { model, hostVarsLeftOut } = await modelOfText(text, host);
    return { model, hostVarsLeftOut };
  });

const countsOf = (text: string) =>
  kept(counts, COUNTS_KEPT, sha256(text), async () => {
    const { model } = await treeOf(text);
    const groups = model.groups.filter((g) => g.name !== 'all' && g.name !== 'ungrouped').length;
    return { hosts: model.hosts.length, groups };
  });

/** The text as the designer's code reads it: a dynamic inventory's answer without its marks. */
export const inventoryFs = (text: string) =>
  memoryFs({ [INVENTORY_FILE]: isAnswer(text) ? answerToRead(text) : text });

/**
 * AFS-486: a text saved back from the page: each hidden value it still shows is the one of the same
 * host or group and name. Where that is not certain the save is refused, naming the place.
 */
export function restoreMasked(next: string, old: string): string {
  try {
    return restoreHidden(next, old);
  } catch (e) {
    if (e instanceof NotRestored) throw new InventoryError('invalid', e.message, 'text');
    throw e;
  }
}

/** AFS-426: what a dynamic inventory reads with. */
export interface DynamicSettings {
  environment?: string | null;
  credentials?: string[];
  everyMinutes?: number;
}

/** One file: a variable is written in it, never in host_vars/ or group_vars/. */
const inOneFile = (ops: InventoryChangeOp[]) =>
  ops.map((op) => (op.op === 'set_var' ? { ...op, where: 'inventory' as const } : op));

export class WorkspaceInventories {
  constructor(
    private readonly db: Kysely<Schema>,
    /** AFS-426: who reads dynamic inventories, to say which are being read. */
    private readonly reads?: { isReading(id: string): boolean },
  ) {}

  /** AFS-426: the settings checked against the workspace, as columns. */
  private async settings(workspace: string, input: DynamicSettings) {
    const out: Partial<WorkspaceInventoryTable> = {};
    if (input.environment !== undefined) {
      if (input.environment) {
        const env = await this.db
          .selectFrom('environment')
          .select('id')
          .where('id', '=', input.environment)
          .where('workspace_id', '=', workspace)
          .executeTakeFirst();
        if (!env)
          throw new InventoryError(
            'invalid',
            'No such environment in this workspace',
            'environment',
          );
      }
      out.environment_id = input.environment || null;
    }
    if (input.credentials !== undefined) {
      const ids = [...new Set(input.credentials)];
      const found = ids.length
        ? await this.db
            .selectFrom('credential')
            .select(['id', 'name', 'kind'])
            .where('id', 'in', ids)
            .where('workspace_id', '=', workspace)
            .execute()
        : [];
      if (found.length < ids.length)
        throw new InventoryError('invalid', 'No such credential in this workspace', 'credentials');
      const wrong = found.find((c) => !(READ_KINDS as readonly string[]).includes(c.kind));
      if (wrong)
        throw new InventoryError(
          'invalid',
          `${wrong.name} gives a plugin nothing: an inventory reads with env and NetBox credentials`,
          'credentials',
        );
      out.credentials_json = JSON.stringify(ids);
    }
    if (input.everyMinutes !== undefined) {
      const m = input.everyMinutes;
      if (!Number.isInteger(m) || m < 0 || (m > 0 && m < 5) || m > MAX_EVERY_MINUTES)
        throw new InventoryError(
          'invalid',
          'Read every 5 minutes to a week (10080 minutes), or 0 for only when asked',
          'everyMinutes',
        );
      out.every_minutes = m;
    }
    return out;
  }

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

  /** AFS-426: a dynamic inventory's newest good answer, when launches use it. */
  private async answer(row: WorkspaceInventoryTable) {
    if (row.last_read === null) return undefined;
    const answer = await this.db
      .selectFrom('workspace_inventory_read')
      .selectAll()
      .where('inventory_id', '=', row.id)
      .where('number', '=', row.last_read)
      .executeTakeFirst();
    return answer && answer.version === row.version && !isOldAnswer(answer.text)
      ? answer
      : undefined;
  }

  private async view(
    row: WorkspaceInventoryTable,
    used?: WorkspaceInventory['usedBy'],
  ): Promise<WorkspaceInventory> {
    let hosts: number;
    let groups: number;
    let dynamic: DynamicState | undefined;
    if (row.kind === 'dynamic') {
      const answer = await this.answer(row);
      hosts = answer?.hosts ?? 0;
      groups = answer?.groups ?? 0;
      dynamic = {
        ...(row.environment_id ? { environment: row.environment_id } : {}),
        credentials: JSON.parse(row.credentials_json ?? '[]') as string[],
        everyMinutes: row.every_minutes ?? 0,
        ...(row.next_read_at ? { nextReadAt: row.next_read_at } : {}),
        ...(answer
          ? {
              lastRead: {
                number: answer.number,
                firstAt: answer.first_at,
                lastAt: answer.last_at,
                version: answer.version,
              },
            }
          : {}),
        ...(row.failed_at ? { failedAt: row.failed_at } : {}),
        ...(row.read_error ? { readError: row.read_error } : {}),
        ...(this.reads?.isReading(row.id) ? { reading: true } : {}),
      };
    } else {
      ({ hosts, groups } = await countsOf(row.text));
    }
    return {
      id: row.id,
      workspace: row.workspace_id,
      name: row.name,
      ...(row.description ? { description: row.description } : {}),
      kind: row.kind === 'dynamic' ? 'dynamic' : 'static',
      ...(dynamic ? { dynamic } : {}),
      version: row.version,
      hosts,
      groups,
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
    // AFS-426: a dynamic one's hosts are its newest good answer; its text, the configuration.
    const tree =
      row.kind === 'dynamic'
        ? answerToShow((await this.answer(row))?.text ?? 'all: {}\n')
        : row.text;
    const { model, hostVarsLeftOut } = await treeOf(tree, host);
    return {
      inventory: await this.view(row),
      text: shownText(row.text),
      model,
      ...(hostVarsLeftOut ? { hostVarsLeftOut: true } : {}),
    };
  }

  async create(
    workspace: string,
    input: {
      name: string;
      description?: string | null;
      text?: string;
      kind?: 'static' | 'dynamic';
    } & DynamicSettings,
    by: string,
  ): Promise<WorkspaceInventory> {
    const name = checkName(input.name);
    const kind = input.kind ?? 'static';
    if (kind !== 'static' && kind !== 'dynamic')
      throw new InventoryError('invalid', 'An inventory is static or dynamic', 'kind');
    const text = input.text ?? (kind === 'dynamic' ? DYNAMIC_SAMPLE : newInventoryText());
    await checkText(text, this.db, workspace, kind);
    const id = randomUUID();
    const now = new Date().toISOString();
    const dynamic =
      kind === 'dynamic'
        ? {
            credentials_json: '[]',
            every_minutes: DEFAULT_EVERY_MINUTES,
            ...(await this.settings(workspace, input)),
            // Read soon after it is made.
            next_read_at: now,
          }
        : {};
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
          kind,
          text,
          ...dynamic,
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
    input: {
      name?: string;
      description?: string | null;
      /** AFS-487: the `updatedAt` the change was made against: refused once it is another. */
      updatedAt?: string;
    } & DynamicSettings,
    by: string,
  ): Promise<WorkspaceInventory> {
    const row = await this.row(id);
    const stale = () =>
      new InventoryError(
        'conflict',
        'The inventory was changed by someone else since: begin again from it',
      );
    if (input.updatedAt !== undefined && input.updatedAt !== row.updated_at) {
      // AFS-575: all it sets is so already: its answer was lost, most often.
      const is: [unknown, unknown][] = [
        [input.name?.trim(), row.name],
        [
          input.description === undefined ? undefined : input.description?.trim() || null,
          row.description,
        ],
        [
          input.environment === undefined ? undefined : input.environment || null,
          row.environment_id,
        ],
        [
          input.credentials && JSON.stringify([...new Set(input.credentials)]),
          row.credentials_json,
        ],
        [input.everyMinutes, row.every_minutes],
      ];
      if (is.every(([asked, stored]) => asked === undefined || asked === stored))
        return this.view(row);
      throw stale();
    }
    const name = input.name !== undefined ? checkName(input.name) : row.name;
    const asked =
      input.environment !== undefined ||
      input.credentials !== undefined ||
      input.everyMinutes !== undefined;
    if (asked && row.kind !== 'dynamic')
      throw new InventoryError(
        'invalid',
        'A static inventory is not read: it has no such settings',
      );
    // AFS-426: read again soon with what changed.
    const chosen = asked ? await this.settings(row.workspace_id, input) : {};
    const other = (key: 'environment_id' | 'credentials_json') =>
      chosen[key] !== undefined && chosen[key] !== row[key];
    const settings = asked
      ? {
          ...chosen,
          next_read_at: new Date().toISOString(),
          // AFS-490: another image or other credentials may give other hosts.
          ...(other('environment_id') || other('credentials_json') ? NO_ANSWER : {}),
        }
      : {};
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
    // Later than the last change even within one millisecond: `updatedAt` names one change.
    const now = new Date(
      Math.max(Date.now(), new Date(row.updated_at).getTime() + 1),
    ).toISOString();
    const done = await this.db
      .updateTable('workspace_inventory')
      .set({
        name,
        ...(input.description !== undefined
          ? { description: input.description?.trim() || null }
          : {}),
        ...settings,
        updated_by: by,
        updated_at: now,
      })
      .where('id', '=', id)
      .$if(input.updatedAt !== undefined, (q) =>
        q.where('updated_at', '=', input.updatedAt as string),
      )
      .executeTakeFirst();
    if (Number(done.numUpdatedRows) !== 1) throw stale();
    return this.get(id);
  }

  /** What a change would make, nothing written. */
  async plan(id: string, change: InventoryChange): Promise<InventoryPlanned & { next: string }> {
    return this.planOn(await this.row(id), change);
  }

  /** The change on this row, read once: a save writes over the version it was planned on. */
  private async planOn(
    row: WorkspaceInventoryTable,
    change: InventoryChange,
  ): Promise<InventoryPlanned & { next: string }> {
    if (change.base !== row.version) {
      // AFS-575: this very change is what is stored: most often it was saved and the answer lost.
      if (await this.storedAlready(row, change))
        return {
          base: row.version,
          lines: [],
          files: [],
          model: (await modelOfText(row.kind === 'dynamic' ? 'all: {}\n' : row.text)).model,
          text: shownText(row.text),
          next: row.text,
        };
      throw new InventoryError(
        'conflict',
        `The inventory was saved by ${row.updated_by} since (version ${row.version}): begin again from it`,
      );
    }
    let next: string;
    let lines: string[];
    if (row.kind === 'dynamic') {
      // AFS-426: its hosts come from the plugin; its text is the plugin's configuration.
      if (change.ops?.length || change.text === undefined)
        throw new InventoryError(
          'invalid',
          "A dynamic inventory's hosts come from its plugin: change its configuration",
        );
      next = restoreMasked(change.text, row.text);
      await checkText(next, this.db, row.workspace_id, 'dynamic');
      lines = next === row.text ? [] : ['Change the configuration.'];
      const answer = await this.answer(row);
      return {
        base: row.version,
        lines,
        files: [
          { path: sourceFile(next).file, lines: lineDiff(row.text, next, sourceFile(next).file) },
        ],
        model: (await modelOfText(answerToShow(answer?.text ?? 'all: {}\n'))).model,
        text: shownText(next),
        next,
      };
    }
    if (change.text !== undefined) {
      if (change.ops?.length)
        throw new InventoryError('invalid', 'Send the changes or the text, not both');
      next = restoreMasked(change.text, row.text);
      await checkText(next, this.db, row.workspace_id);
      lines = next === row.text ? [] : await this.said(row, next, change.begun);
    } else {
      const ops = inOneFile(change.ops ?? []);
      if (!ops.length) throw new InventoryError('invalid', 'There is nothing to save');
      const { data } = await modelOfText(row.text);
      const plan = planWithVaulted(data, ops);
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
    const gone = goneNames((await modelOfText(row.text)).model, model, change.ops);
    return {
      base: row.version,
      lines,
      ...(gone.length ? { gone } : {}),
      files: [{ path: INVENTORY_FILE, lines: lineDiff(row.text, next, INVENTORY_FILE) }],
      model,
      text: shownText(next),
      next,
    };
  }

  /** Whether a change made on an older version leaves just what this version is. */
  private async storedAlready(row: WorkspaceInventoryTable, change: InventoryChange) {
    const old = await this.textAt(row.id, change.base);
    if (old === undefined || (change.ops?.length && change.text !== undefined)) return false;
    if (change.text !== undefined)
      try {
        // A value hidden in it is the one of the version it was typed from.
        return restoreHidden(change.text, old) === row.text;
      } catch {
        return false;
      }
    if (!change.ops?.length || row.kind === 'dynamic') return false;
    const plan = planWithVaulted((await modelOfText(old)).data, inOneFile(change.ops));
    return (
      !('error' in plan) && plan.writes.find((w) => w.path === INVENTORY_FILE)?.text === row.text
    );
  }

  /** What a text saved over this version changes, what it undoes of others' versions first. */
  private async said(row: WorkspaceInventoryTable, next: string, begun?: number) {
    const read = async (text: string) => ({ text, model: (await treeOf(text)).model });
    const over = begun !== undefined && begun < row.version;
    const old = over ? await this.textAt(row.id, begun) : undefined;
    const lines = textLines(
      await read(row.text),
      await read(next),
      old === undefined ? undefined : { ...(await read(old)), version: begun as number },
    );
    if (over && old === undefined)
      lines.unshift(
        `Version ${begun} is not kept any more: what this undoes of the versions after it cannot be told from the rest.`,
      );
    return lines;
  }

  async save(
    id: string,
    change: InventoryChange,
    by: string,
  ): Promise<{
    inventory: WorkspaceInventory;
    lines: string[];
    unchanged?: boolean;
    gone?: Gone[];
  }> {
    // AFS-487: one read of the row for the plan and for what the write guards on. Read again
    // after the plan, a save in between would be written over by text that does not have it.
    const row = await this.row(id);
    const planned = await this.planOn(row, change);
    if (planned.next === row.text)
      return { inventory: await this.view(row), lines: planned.lines, unchanged: true };
    const note = change.note?.trim() || shortNote(planned.lines) || 'Edited.';
    await this.write(row, planned.next, note, by);
    return {
      inventory: await this.get(id),
      lines: planned.lines,
      ...(planned.gone ? { gone: planned.gone } : {}),
    };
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
    await checkText(text, this.db, row.workspace_id, row.kind);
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
        .set({
          text,
          version,
          updated_by: by,
          updated_at: now,
          // AFS-426: a dynamic one is read again soon with its new configuration. AFS-490: until
          // then it has no answer to run with.
          ...(row.kind === 'dynamic' ? { next_read_at: now, ...NO_ANSWER } : {}),
        })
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
        .where('version', 'not in', neededByRuns(trx, row.id, 'inventory_version'))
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
    return { version, note: row.note, by: row.by_login, at: row.at, text: shownText(text) };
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
      await trx.deleteFrom('workspace_inventory_read').where('inventory_id', '=', id).execute();
      await trx.deleteFrom('workspace_inventory').where('id', '=', id).execute();
    });
    return view;
  }
}

/** The lines of a change as its version's note: whole lines, as long as a typed one may be. */
function shortNote(lines: string[]): string {
  let note = '';
  for (const [i, line] of lines.entries()) {
    if (note.length + line.length > 1900) return `${note} And ${lines.length - i} more changes.`;
    note = note ? `${note} ${line}` : line;
  }
  return note;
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

/** `*name` without its `&name`, as when the line with the anchor was taken out: Ansible refuses it. */
function refuseLooseAliases(text: string): void {
  const doc = parseDocument(text, { uniqueKeys: false, logLevel: 'error' });
  const anchors = new Set<string>();
  visit(doc, {
    Node: (_key, node) => {
      if (isAlias(node)) {
        if (!anchors.has(node.source))
          throw new InventoryError(
            'invalid',
            `Line ${text.slice(0, node.range?.[0] ?? 0).split('\n').length} uses *${node.source}, which no &${node.source} before it says`,
            'text',
          );
      } else if (node.anchor) anchors.add(node.anchor);
    },
  });
}

/** The text is something Ansible reads as an inventory, and not too large to keep. */
async function checkText(
  text: string,
  db: Kysely<Schema>,
  workspace: string,
  kind = 'static',
): Promise<void> {
  if (Buffer.byteLength(text) > INVENTORY_MAX_FILE_BYTES)
    throw new InventoryError('invalid', 'An inventory is at most 1 MiB', 'text');
  if (kind === 'dynamic') {
    const problem = sourceProblem(text);
    if (problem) throw new InventoryError('invalid', problem, 'text');
    return;
  }
  const { data } = await modelOfText(text);
  const first = data.problems[0];
  if (first)
    throw new InventoryError(
      'invalid',
      `Ansible would refuse line ${first.line + 1}: ${first.message}`,
      'text',
    );
  refuseLooseAliases(text);
  // AFS-425: the credentials it names are the workspace's, of a kind a group or host may name.
  try {
    await checkBindings(db, workspace, bindingsOf(text));
  } catch (e) {
    throw new InventoryError('invalid', (e as Error).message, 'text');
  }
}

/** What a run gets of a workspace inventory: its name now, the newest version and its text. */
export interface InventoryAtLaunch {
  id: string;
  name: string;
  version: number;
  /** AFS-426: of a dynamic inventory, the read (answer) a launch takes: its newest good one. */
  read?: number;
}

/**
 * The newest version of a workspace's inventory, for a launch; undefined when it is gone. AFS-426:
 * a dynamic one's newest good answer, `unread` (why, in words) while it has none. AFS-490: only an
 * answer read with the configuration it has now, and the version is the one it was read with.
 */
export async function inventoryForLaunch(
  db: Kysely<Schema>,
  id: string,
  workspace: string,
): Promise<(InventoryAtLaunch & { text: string; unread?: string }) | undefined> {
  const row = await db
    .selectFrom('workspace_inventory')
    .select(['id', 'name', 'version', 'text', 'kind', 'last_read', 'read_error'])
    .where('id', '=', id)
    .where('workspace_id', '=', workspace)
    .executeTakeFirst();
  if (!row) return undefined;
  const at = { id: row.id, name: row.name, version: row.version };
  if (row.kind !== 'dynamic') return { ...at, text: row.text };
  const answer = await db
    .selectFrom('workspace_inventory_read')
    .select(['number', 'text', 'version'])
    .where('inventory_id', '=', row.id)
    .$if(row.last_read !== null, (q) => q.where('number', '=', row.last_read as number))
    .orderBy('number', 'desc')
    .executeTakeFirst();
  const why = row.read_error ? `: ${row.read_error}` : '';
  const see = 'read it on its page, or see why its reads fail';
  const unread = !answer
    ? `The inventory ${row.name} has not been read yet${why}: ${see}`
    : row.last_read === null || answer.version !== row.version
      ? `The inventory ${row.name} was changed and has not been read since${why}: ${see}`
      : isOldAnswer(answer.text)
        ? `The inventory ${row.name} was read by an older version of this server${why}: ${see}`
        : undefined;
  if (!answer || unread) return { ...at, text: '', unread: unread as string };
  return { ...at, read: answer.number, text: answer.text };
}

/**
 * The text of one version, for a run or a probe of it; undefined when it is gone. AFS-426: with
 * `read`, that answer of a dynamic inventory; undefined too when an older server kept it.
 */
export async function inventoryTextAt(
  db: Kysely<Schema>,
  id: string,
  version: number,
  read?: number | null,
): Promise<string | undefined> {
  const kept = await inventoryKept(db, id, version, read);
  // AFS-489: kept by an older server, its texts may be changed and its unsafe marks lost.
  return kept === undefined || (isDynamicRead(read) && isOldAnswer(kept)) ? undefined : kept;
}

type TextAt = { id: string; version: number; read: number | null };

/**
 * AFS-498: what two launches' workspace inventories give the same hosts otherwise
 * (`changedHosts`). Undefined: one of the texts is no longer kept, or does not read.
 */
export async function hostsChanged(
  db: Kysely<Schema>,
  then: TextAt,
  now: TextAt,
  hosts: readonly string[],
): Promise<{ address: string[]; other: string[] } | undefined> {
  if (then.id === now.id && then.version === now.version && then.read === now.read)
    return { address: [], other: [] };
  const side = async (at: TextAt) => {
    const text = await inventoryTextAt(db, at.id, at.version, at.read);
    return text === undefined ? undefined : { text, model: (await modelOfText(text)).model };
  };
  const [a, b] = [await side(then), await side(now)];
  return a && b ? changedHosts(a, b, hosts) : undefined;
}

const isDynamicRead = (read?: number | null): read is number => read !== undefined && read !== null;

/** Why a run cannot have the inventory it was launched with, and what to do, in words. */
export async function inventoryProblem(
  db: Kysely<Schema>,
  at: { id: string; name: string; version: number; read?: number | null },
): Promise<string> {
  const kept = await inventoryKept(db, at.id, at.version, at.read);
  return kept === undefined
    ? inventoryGone(at)
    : `The answer of the inventory ${at.name} this run was launched with was kept by an older version of this server, which may have changed its values: the run goes no further. Launch it again, with a new read of the inventory`;
}

export const inventoryGone = (at: { name: string; version: number; read?: number | null }) =>
  `${isDynamicRead(at.read) ? `Read ${at.read}` : `Version ${at.version}`} of the inventory ${at.name}, which this run was launched with, is no longer kept: the run goes no further. See what it did so far, then launch it again`;

/**
 * AFS-496: the versions or reads that runs which have not ended were launched with. A run that
 * waits for an approval reads its inventory again when it goes on, however long that takes.
 */
export const neededByRuns = <C extends 'inventory_version' | 'inventory_read'>(
  db: Kysely<Schema>,
  inventory: string,
  column: C,
) =>
  db
    .selectFrom('run')
    .select(column)
    .where('inventory_id', '=', inventory)
    .where('state', 'in', ['queued', 'running', 'waiting'])
    // `not in` a list with a null in it is never true.
    .where(column, 'is not', null)
    .$castTo<{ [K in C]: number }>();

async function inventoryKept(
  db: Kysely<Schema>,
  id: string,
  version: number,
  read?: number | null,
): Promise<string | undefined> {
  if (isDynamicRead(read)) {
    const answer = await db
      .selectFrom('workspace_inventory_read')
      .select('text')
      .where('inventory_id', '=', id)
      .where('number', '=', read)
      .executeTakeFirst();
    return answer?.text;
  }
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
    // AFS-426: a dynamic one's text is its plugin's configuration, not its groups.
    .where('kind', '=', 'static')
    .orderBy('name')
    .execute();
  for (const row of rows) {
    if (!row.text.includes(CREDENTIAL_VAR) || !row.text.includes(name)) continue;
    let bindings: ReturnType<typeof bindingsOf>;
    try {
      bindings = bindingsOf(row.text);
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

/** The ids of the credentials an inventory names (AFS-499: a plan says which they were). */
export async function boundCredentialIds(
  db: Kysely<Schema>,
  workspace: string,
  text: string | undefined,
): Promise<string[]> {
  if (!text?.includes(CREDENTIAL_VAR)) return [];
  return [...(await checkBindings(db, workspace, bindingsOf(text))).values()];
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
  const bindings = bindingsOf(text);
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
    named = hostCredentials(model, text);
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
