// AFS-46 (ADR-0040 §3): import AWX or AAP job and workflow templates into a project: flows on a
// new branch (one commit), an operation per template (Check mode, on that branch) and
// its schedules, turned off. AWX is read once, for the preview; the import uses the kept preview
// with the person's mapping of AWX's inventories and credentials. No secret is copied: AWX gives
// none, secret-looking extra variables are left out and named, and credentials are mapped to the
// workspace's or left for later.
import { randomUUID } from 'node:crypto';
import { launchSettingsOf } from '@ansible-flow/core/awx/launch';
import {
  type ScheduleSource,
  schedulesFromApi,
  schedulesFromExport,
} from '@ansible-flow/core/awx/schedules';
import {
  type AwxExport,
  type AwxReader,
  jobTemplateFromApi,
  jobTemplateFromExport,
  playbooksOf,
  type WorkflowSource,
  workflowFromApi,
  workflowFromExport,
} from '@ansible-flow/core/awx/workflow';
import { parseFlow } from '@ansible-flow/core/flow/document';
import { createIdFactory } from '@ansible-flow/core/flow/ids';
import { buildModel } from '@ansible-flow/core/flow/model';
import { newFlowText } from '@ansible-flow/core/flow/template';
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';
import { flowOfSource, refuseDamaged, repositoryIO } from '../drafts/startFrom';
import { freeFlow, repoInventories } from '../firstCheck/repo';
import { valueText } from '../launch/values';
import type { Git } from '../projects/git';
import {
  keepingSchedules,
  madeOfOwn,
  type OwnMade,
  type ScheduleOwn,
  schedulesInFile,
  withOwn,
} from './scheduleOwn';

/** At most this many templates in one import. */
export const MAX_TEMPLATES = 50;
/** A preview is kept this long, then the retention job removes it. */
export const PREVIEW_KEEP_MS = 24 * 3600_000;

export type TemplateKind = 'job' | 'workflow';

/** One AWX credential of a template, and the workspace credentials it may be mapped to. */
export interface CredentialMapping {
  name: string;
  type?: string;
  /** The workspace credential suggested (same name, or the only one of its kinds); none: later. */
  suggested?: string;
  /** The workspace credentials of the kinds it can be (ids). */
  choices: string[];
}

/** One schedule of a template, as it will be made (turned off), or why it is not. */
export interface ScheduleItem {
  name: string;
  enabledInAwx: boolean;
  /** "every day at 02:00, Europe/Berlin", or once at a time. */
  cron?: string;
  onceAt?: string;
  timezone?: string;
  /** Why the server's schedules cannot say it: not imported. */
  unsupported?: string;
  /** The schedule's own limit: it is made on an operation of its own, which has it. */
  limit?: string;
  /** AFS-569: AWX runs it as a check, its template not: an operation of its own, in mode Check. */
  check?: true;
  /** Other settings of its own that are left out, in words ("verbosity 2"). */
  leftSettings?: string[];
  /** Its own variables by name: those it keeps, those that look secret, those the flow lacks. */
  vars?: string[];
  secretVars?: string[];
  notInputs?: string[];
}

/** One template of an import, from its preview to what it made. */
export interface AwxImportItem {
  kind: TemplateKind;
  /** AWX's id (an export file has none). */
  id?: number;
  name: string;
  flow: {
    file: string;
    key: string;
    /** The key it would have had: it was taken. */
    taken?: string;
    steps: number;
    implemented: number;
    drafts: number;
    /** Playbooks the template runs that the repository does not have. */
    missing: string[];
    approvals: number;
    /** AFS-308: drafts that were AWX syncs or system jobs (absent in previews kept before). */
    awxOnly?: number;
  };
  /** What did not map one to one, in the importer's and the reader's words. */
  notes: string[];
  operation: { name: string; mode: 'check' };
  /**
   * AWX's inventory by name ('' when the template has none in AWX), and the repository inventory
   * suggested ('' none). Absent in previews kept before AFS-318 for a template with none.
   */
  inventory?: { awx: string; suggested?: string; why: string };
  credentials: CredentialMapping[];
  /** Extra variables copied as start values (names), and those left out as secret-looking. */
  startValues: string[];
  secretVars: string[];
  limit?: string;
  image?: { awx: string; environment?: { id: string; name: string } };
  schedules: ScheduleItem[];
  /** "imported before as edge-baseline": an earlier import of the same template made that flow. */
  before?: string;
  /** Set once imported: the operation and schedules made. */
  operationId?: string;
  scheduleIds?: string[];
}

/** An item as kept: with the flow's text and the start values, which the answers leave out. */
export interface KeptItem extends AwxImportItem {
  text?: string;
  values?: Record<string, unknown>;
  /** Per schedule: the variables it keeps, as the texts of the flow's inputs. */
  scheduleValues?: Record<string, string>[];
}

export interface AwxImport {
  id: string;
  project: string;
  workspace: string;
  by: { id: string; login: string };
  at: string;
  state: 'preview' | 'imported';
  source: { kind: 'credential' | 'file'; label: string };
  host?: string;
  branch?: string;
  commit?: string;
  items: AwxImportItem[];
  /** Templates that were not read in the preview's time: preview them again. */
  notRead?: string[];
}

type Db = Kysely<Schema>;
type Row = Schema['awx_import'];

const withoutText = (items: KeptItem[]): AwxImportItem[] =>
  items.map(({ text: _t, values: _v, scheduleValues: _s, ...rest }) => rest);

/**
 * AFS-408: what a row keeps. A row written before 1.4 names an item's operation `config` and
 * `configId`: those are read as `operation` and `operationId`, so a kept preview still imports
 * and an earlier import is still known.
 */
function keptOf(json: string): { items: KeptItem[]; notRead?: string[] } {
  const data = JSON.parse(json) as {
    items: (KeptItem & { config?: KeptItem['operation']; configId?: string })[];
    notRead?: string[];
  };
  return {
    ...data,
    items: data.items.map(({ config, configId, ...item }) => ({
      ...item,
      operation: item.operation ?? config,
      ...(item.operationId === undefined && configId !== undefined
        ? { operationId: configId }
        : {}),
    })),
  };
}

function rowOf(row: Row): AwxImport & { kept: KeptItem[] } {
  const data = keptOf(row.items_json);
  return {
    id: row.id,
    project: row.project_id,
    workspace: row.workspace_id,
    by: { id: row.by_id, login: row.by_login },
    at: row.at,
    state: row.state as AwxImport['state'],
    source: { kind: row.source_kind as 'credential' | 'file', label: row.source_label },
    ...(row.awx_host ? { host: row.awx_host } : {}),
    ...(row.branch ? { branch: row.branch } : {}),
    ...(row.commit_id ? { commit: row.commit_id } : {}),
    items: withoutText(data.items),
    ...(data.notRead?.length ? { notRead: data.notRead } : {}),
    kept: data.items,
  };
}

export async function getImport(
  db: Db,
  id: string,
): Promise<(AwxImport & { kept: KeptItem[] }) | undefined> {
  const row = await db.selectFrom('awx_import').selectAll().where('id', '=', id).executeTakeFirst();
  return row ? rowOf(row) : undefined;
}

/** The project's imports and previews, newest first (at most 100). */
export async function listImports(db: Db, project: string): Promise<AwxImport[]> {
  const rows = await db
    .selectFrom('awx_import')
    .selectAll()
    .where('project_id', '=', project)
    .orderBy('at', 'desc')
    .limit(100)
    .execute();
  return rows.map((r) => {
    const { kept: _k, ...one } = rowOf(r);
    return one;
  });
}

/** Earlier imports of the project's templates: by "kind:id" (or "kind:name"), the flow's key. */
export async function earlierImports(db: Db, project: string): Promise<Map<string, string>> {
  const rows = await db
    .selectFrom('awx_import')
    .select(['items_json'])
    .where('project_id', '=', project)
    .where('state', '=', 'imported')
    .orderBy('at', 'asc')
    .execute();
  const out = new Map<string, string>();
  for (const r of rows)
    for (const item of keptOf(r.items_json).items) {
      if (item.operationId === undefined) continue;
      out.set(templateKey(item), item.flow.key);
    }
  return out;
}

/** "job:7", or "job:Firewall baseline" for an export file's template (no id). */
export const templateKey = (t: { kind: TemplateKind; id?: number; name: string }) =>
  `${t.kind}:${t.id ?? t.name}`;

export async function savePreview(
  db: Db,
  input: Omit<AwxImport, 'id' | 'at' | 'state' | 'items'> & {
    items: KeptItem[];
    branch: string;
  },
): Promise<AwxImport> {
  const id = randomUUID();
  const at = new Date().toISOString();
  await db
    .insertInto('awx_import')
    .values({
      id,
      project_id: input.project,
      workspace_id: input.workspace,
      by_id: input.by.id,
      by_login: input.by.login,
      at,
      state: 'preview',
      source_kind: input.source.kind,
      source_label: input.source.label,
      awx_host: input.host ?? null,
      branch: input.branch,
      commit_id: null,
      items_json: JSON.stringify({
        items: input.items,
        ...(input.notRead?.length ? { notRead: input.notRead } : {}),
      }),
    })
    .execute();
  const { kept: _kept, ...shown } = (await getImport(db, id)) as AwxImport & { kept: KeptItem[] };
  return shown;
}

/** Marks a preview imported, only once: false when another import of it came first. */
export async function markImported(
  db: Db,
  id: string,
  done: { branch: string; commit: string; items: KeptItem[] },
): Promise<boolean> {
  const r = await db
    .updateTable('awx_import')
    .set({
      state: 'imported',
      at: new Date().toISOString(),
      branch: done.branch,
      commit_id: done.commit,
      // What it made, without the flows' text (git has it) or the start values (the
      // configurations have them).
      items_json: JSON.stringify({ items: withoutText(done.items) }),
    })
    .where('id', '=', id)
    .where('state', '=', 'preview')
    .executeTakeFirst();
  return Number(r.numUpdatedRows) === 1;
}

/** The retention job: previews older than a day go. */
export async function prunePreviews(db: Db, now = Date.now()): Promise<number> {
  const r = await db
    .deleteFrom('awx_import')
    .where('state', '=', 'preview')
    .where('at', '<', new Date(now - PREVIEW_KEEP_MS).toISOString())
    .executeTakeFirst();
  return Number(r.numDeletedRows);
}

// --- reading templates

/** Where templates are read from: AWX's API (through the designer's base), or an export file. */
export type TemplateSource = { api: AwxReader } | { file: AwxExport & { schedules?: unknown[] } };

/** One template's source, settings and schedules, as the designer reads them. */
async function readTemplate(
  from: TemplateSource,
  t: { kind: TemplateKind; id?: number; name?: string },
): Promise<{ src: WorkflowSource; schedules: ScheduleSource[] }> {
  if ('api' in from) {
    if (t.id === undefined) throw new Error('A template of the API is named by its id');
    const src =
      t.kind === 'job'
        ? await jobTemplateFromApi(from.api, t.id)
        : await workflowFromApi(from.api, t.id);
    const { reader, raw } = keepingSchedules(from.api);
    const schedules = await schedulesFromApi(reader, t.kind, t.id);
    return { src, schedules: withOwn(schedules, raw) };
  }
  const name = t.name ?? '';
  const src =
    t.kind === 'job' ? jobTemplateFromExport(from.file, name) : workflowFromExport(from.file, name);
  return {
    src,
    schedules: withOwn(
      schedulesFromExport(from.file as never, name, t.kind),
      schedulesInFile(from.file, name, t.kind),
    ),
  };
}

const words = (s: string) =>
  s
    .toLowerCase()
    .replace(/\.(ini|ya?ml)$/, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/**
 * AWX's inventory to a file of the repository: one whose name or folder matches AWX's name
 * ("Lab firewalls" and inventories/lab-firewalls.yml), else ansible.cfg's, else the only one,
 * else the one the project's operations all use, else none to pick. AFS-308: `paths`
 * holds every inventory the repository has (also lab.ini at the root), so "the only inventory"
 * is said only when it is.
 */
export function inventoryFor(
  awx: string,
  paths: readonly string[],
  cfg?: string,
  used: readonly string[] = [],
): { suggested?: string; why: string } {
  const want = words(awx);
  const match = !want
    ? undefined
    : paths.find((p) =>
        p
          .split('/')
          .filter(Boolean)
          .some((part) => words(part) === want),
      );
  if (match) return { suggested: match, why: 'matched by name' };
  if (cfg) return { suggested: '', why: `ansible.cfg names ${cfg}` };
  if (paths.length === 1) return { suggested: paths[0] as string, why: 'the only inventory' };
  const usedHere = [...new Set(used)].filter((u) => paths.includes(u));
  if (usedHere.length === 1)
    return { suggested: usedHere[0] as string, why: 'the operations use it' };
  return { why: paths.length ? 'pick one' : 'the repository has no inventory' };
}

/** `base`, or `base-2`, `base-3` … : the first that is not a branch yet. */
export function freeBranch(base: string, taken: readonly string[]): string {
  const has = new Set(taken);
  let name = base;
  for (let n = 2; has.has(name); n++) name = `${base}-${n}`;
  return name;
}

/** The workspace credential kinds an AWX credential type can be. */
export function kindsFor(type: string | undefined): string[] {
  if (type === 'ssh' || type === 'net') return ['ssh_key', 'login'];
  if (type === 'vault') return ['vault'];
  if (type === 'registry') return ['registry'];
  return [];
}

/** The mapping offered for one AWX credential. */
export function credentialFor(
  cred: { name: string; type?: string },
  workspace: readonly { id: string; name: string; kind: string }[],
): CredentialMapping {
  const kinds = kindsFor(cred.type);
  const choices = workspace.filter((w) => kinds.includes(w.kind));
  const same = choices.find((c) => words(c.name) === words(cred.name));
  const suggested = same ?? (choices.length === 1 ? choices[0] : undefined);
  return {
    name: cred.name,
    ...(cred.type ? { type: cred.type } : {}),
    ...(suggested ? { suggested: suggested.id } : {}),
    choices: choices.map((c) => c.id),
  };
}

type Inputs = Record<string, { type?: string }>;

/** The variables of a schedule that are inputs of the flow, as a schedule keeps them. */
export const scheduleValues = (s: ScheduleSource, inputs: Inputs): Record<string, string> =>
  Object.fromEntries(
    Object.entries(s.extraVars ?? {})
      .filter(([k]) => Object.hasOwn(inputs, k))
      .map(([k, v]) => [k, valueText(v, inputs[k]?.type)]),
  );

/** A schedule as the server's schedules can say it, or why not. */
export function scheduleItem(
  s: ScheduleSource,
  inputs: Inputs = {},
  own: OwnMade = {},
): ScheduleItem {
  const names = Object.keys(s.extraVars ?? {});
  const vars = names.filter((k) => Object.hasOwn(inputs, k));
  const notInputs = names.filter((k) => !Object.hasOwn(inputs, k));
  const base = {
    name: s.name,
    enabledInAwx: s.enabled,
    ...(s.limit ? { limit: s.limit } : {}),
    ...(vars.length ? { vars } : {}),
    ...(notInputs.length ? { notInputs } : {}),
    ...(s.secretVars?.length ? { secretVars: s.secretVars } : {}),
    ...(own.check ? { check: own.check } : {}),
    ...(own.leftSettings ? { leftSettings: own.leftSettings } : {}),
  };
  const rule = 'unsupported' in s.when ? s.when.unsupported : undefined;
  if (rule || own.unsupported)
    return { ...base, unsupported: [rule, own.unsupported].filter(Boolean).join('; ') };
  if ('unsupported' in s.when) return base; // Said above; for the types.
  if ('once' in s.when) return { ...base, onceAt: s.when.at, timezone: s.when.timezone };
  return { ...base, cron: s.when.cron, timezone: s.when.timezone };
}

/**
 * Steps of a flow's text: all, implemented, drafts, approvals. AFS-303: a task or subflow is
 * implemented only as its status says (a step left without a binding is a draft, also one the
 * designer would call specified), so the counts are the file's. AFS-308: every step is counted
 * as one or the other (a parallel or a join is implemented, as the file says), and the drafts
 * that were AWX syncs or system jobs are told apart (`awxOnly`): they miss no playbook.
 */
export function countsOf(text: string) {
  const doc = parseFlow(text).doc;
  let steps = 0;
  let implemented = 0;
  let drafts = 0;
  let approvals = 0;
  let awxOnly = 0;
  if (doc)
    for (const { node } of buildModel(doc).nodes.values()) {
      if (node.type === 'start' || node.type === 'end') continue;
      steps++;
      if (node.type === 'approval') approvals++;
      const done = node.status === 'implemented' || node.status === 'tested';
      const draft =
        !done &&
        (node.type === 'task' ||
          node.type === 'subflow' ||
          node.status === 'draft' ||
          node.status === 'specified');
      if (!draft) {
        implemented++;
        continue;
      }
      drafts++;
      if (/^AWX (project sync|inventory sync|system job)\b/.test(node.intent ?? '')) awxOnly++;
    }
  return { steps, implemented, drafts, approvals, awxOnly };
}

export interface PreviewInput {
  git: Git;
  projectId: string;
  commit: string;
  from: TemplateSource;
  templates: { kind: TemplateKind; id?: number; name?: string }[];
  credentials: { id: string; name: string; kind: string }[];
  environments: { id: string; name: string; image?: string }[];
  earlier: Map<string, string>;
  /** When the preview must answer by (ms since the epoch): the rest are "not read". */
  until: number;
  /** AFS-308: the inventories the project's operations run with. */
  used?: readonly string[];
  /** AFS-313: the project's operation names, so the preview names what Import makes. */
  configNames?: readonly string[];
}

/** `base`, or `base 2`, `base 3` … : the first operation name that is free. */
export function nextConfigName(base: string, taken: ReadonlySet<string>): string {
  let name = base;
  for (let n = 2; taken.has(name); n++) name = `${base} ${n}`;
  return name;
}

/** Reads the templates and makes each one's flow, mappings and schedules for the preview. */
export async function previewItems(
  p: PreviewInput,
): Promise<{ items: KeptItem[]; notRead: string[]; failed: string[] }> {
  const files = new Set(await p.git.files(p.projectId, p.commit));
  const inventories = await repoInventories(p.git, p.projectId, p.commit, p.used);
  const io = repositoryIO(p.git, p.projectId, p.commit);
  const keys = new Set<string>();
  const items: KeptItem[] = [];
  const notRead: string[] = [];
  const failed: string[] = [];
  const configNames = new Set(p.configNames ?? []);
  for (const t of p.templates) {
    const label = t.name ?? `${t.kind} template ${t.id}`;
    if (Date.now() > p.until) {
      notRead.push(label);
      continue;
    }
    let read: Awaited<ReturnType<typeof readTemplate>>;
    try {
      read = await readTemplate(p.from, t);
    } catch (e) {
      failed.push(`${label}: ${(e as Error).message}`);
      continue;
    }
    const { src, schedules } = read;
    const settings = launchSettingsOf(src);
    const free = freeFlow(src.name, files, keys);
    keys.add(free.key);
    const newId = createIdFactory();
    io.lossy.clear();
    const made = await flowOfSource(
      src,
      { kind: t.kind, ...(t.id !== undefined ? { id: t.id } : {}) },
      io,
      newFlowText(src.name, free.key, newId),
      newId,
    );
    try {
      refuseDamaged(made.text, io);
    } catch (e) {
      keys.delete(free.key);
      failed.push(`${label}: ${(e as Error).message}`);
      continue;
    }
    const missing: string[] = [...made.missing];
    for (const ref of playbooksOf(src)) {
      const path = ref.replace(/^\.?\//, '');
      if (!files.has(path)) missing.push(path);
    }
    const counts = countsOf(made.text);
    const inputs = (parseFlow(made.text).doc?.flow.inputs ?? {}) as Inputs;
    const env = settings.image ? p.environments.find((e) => e.image === settings.image) : undefined;
    const item: KeptItem = {
      kind: t.kind,
      ...(src.id !== undefined ? { id: src.id } : t.id !== undefined ? { id: t.id } : {}),
      name: src.name,
      flow: {
        file: free.file,
        key: free.key,
        ...(free.taken ? { taken: free.taken } : {}),
        ...counts,
        missing: [...new Set(missing)],
      },
      notes: [...made.notes, ...settings.notes].slice(0, 40),
      operation: { name: nextConfigName(src.name, configNames), mode: 'check' },
      // AFS-318: a template with no inventory in AWX gets the same pick (awx ''): its
      // configuration needs one as much as any other's.
      inventory: {
        awx: settings.inventory ?? '',
        ...inventoryFor(settings.inventory ?? '', inventories.paths, inventories.cfg, p.used),
      },
      credentials: settings.credentials.map((c) => credentialFor(c, p.credentials)),
      startValues: Object.keys(settings.extraVars),
      secretVars: settings.secretVars,
      ...(settings.limit ? { limit: settings.limit } : {}),
      ...(settings.image
        ? {
            image: {
              awx: settings.image,
              ...(env ? { environment: { id: env.id, name: env.name } } : {}),
            },
          }
        : {}),
      schedules: schedules.map((s) =>
        scheduleItem(s, inputs, madeOfOwn((s as { own?: ScheduleOwn }).own, src)),
      ),
      scheduleValues: schedules.map((s) => scheduleValues(s, inputs)),
      text: made.text,
      values: settings.extraVars,
    };
    configNames.add(item.operation.name);
    const before = p.earlier.get(templateKey(item));
    if (before) item.before = before;
    items.push(item);
  }
  return { items, notRead, failed };
}

/** "every day at 02:00" in words, for a cron the import makes (minute hour * * dow). */
export function cronWords(cron: string): string {
  const [m, h, dom, mon, dow] = cron.split(/\s+/);
  const at =
    /^\d+$/.test(m ?? '') && /^\d+$/.test(h ?? '')
      ? `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
      : undefined;
  if (!at) return cron;
  if (dom === '*' && mon === '*' && dow === '*') return `every day at ${at}`;
  const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  if (dom === '*' && mon === '*' && /^[0-6](,[0-6])*$/.test(dow ?? ''))
    return `every ${(dow ?? '')
      .split(',')
      .map((d) => days[Number(d)])
      .join(', ')} at ${at}`;
  return cron;
}
