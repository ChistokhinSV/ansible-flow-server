// AFS-126: an empty flow in the pages starts from something, as the designer's empty canvas offers
// in VS Code: a sample flow, a playbook of the project's repository, or an AWX workflow or job
// template. Each becomes the draft's flow in one edit (Ctrl+Z takes it back); the flow keeps its
// id and key (the file's), the rest is what was imported. Only a flow that has no step yet.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { samplesDir } from '@ansible-flow/assets';
import { allTemplates, findApiBase, onApiBase, type TemplateRow } from '@ansible-flow/core/awx/api';
import { importWorkflow } from '@ansible-flow/core/awx/import';
import {
  type AwxReader,
  jobTemplateFromApi,
  playbooksOf,
  type WorkflowSource,
  workflowFromApi,
} from '@ansible-flow/core/awx/workflow';
import { parseFlow } from '@ansible-flow/core/flow/document';
import type { IdFactory } from '@ansible-flow/core/flow/ids';
import { buildModel, ROOT } from '@ansible-flow/core/flow/model';
import { settleDocument } from '@ansible-flow/core/flow/status';
import { flowText } from '@ansible-flow/core/flow/text';
import type { FlowDocument, FlowNode } from '@ansible-flow/core/flow/types';
import { generatedDirOf } from '@ansible-flow/core/import/outline';
import { importPlaybook } from '@ansible-flow/core/import/playbook';
import { exists, type SourceIO } from '@ansible-flow/core/import/read';
import { type PlaybookForm, readPlaybook } from '@ansible-flow/core/import/source';
import type { Git } from '../projects/git';
import { sampleFiles } from '../projects/start';
import { isDamaged, notUtf8, textOf } from '../projects/utf8';

export class StartFromError extends Error {
  constructor(
    readonly code: 'refused' | 'not_found' | 'unreachable',
    message: string,
  ) {
    super(message);
    this.name = 'StartFromError';
  }
}

/** True when the flow's top level has nothing but Start and End. */
export function hasNoSteps(text: string): boolean {
  const doc = parseFlow(text).doc;
  if (!doc) return false;
  const top = buildModel(doc).levels.get(ROOT)?.nodes ?? [];
  return top.every((n) => n.type === 'start' || n.type === 'end');
}

/**
 * The imported flow as the draft's: its id, key, name, version and owner kept (AFS-151: a sample's
 * version 3 and owner netops are not this flow's), everything else the import's.
 */
export function asDraftFlow(current: string, imported: FlowDocument): string {
  const doc = parseFlow(current).doc;
  if (!doc) throw new StartFromError('refused', 'The flow does not read: fix it first');
  const { owner: _theirs, ...rest } = imported.flow;
  const flow = {
    ...rest,
    ...(doc.flow.id ? { id: doc.flow.id } : {}),
    key: doc.flow.key,
    ...(doc.flow.name ? { name: doc.flow.name } : {}),
    version: doc.flow.version ?? 1,
    ...(doc.flow.owner ? { owner: doc.flow.owner } : {}),
  };
  return flowText({ ...imported, flow });
}

/**
 * AFS-151: the steps of a flow as the designer's Readiness counts them: every node on every level
 * but Start and End.
 */
export function stepCount(text: string): number {
  const doc = parseFlow(text).doc;
  if (!doc) return 0;
  let n = 0;
  for (const { node } of buildModel(doc).nodes.values())
    if (node.type !== 'start' && node.type !== 'end') n++;
  return n;
}

/** The flow text of a sample project (samples/projects.json), or why not. */
export function sampleFlowText(key: string): string {
  const list = JSON.parse(readFileSync(join(samplesDir, 'projects.json'), 'utf8')) as {
    projects?: { key: string; files: { from: string; to: string }[] }[];
  };
  const sample = list.projects?.find((p) => p.key === key);
  const flow = sample?.files.find((f) => f.to.endsWith('.flow.yaml'));
  if (!flow) throw new StartFromError('not_found', `No sample "${key}"`);
  return readFileSync(join(samplesDir, flow.from), 'utf8');
}

/** AFS-173: a repository file a start from a sample adds with the flow, when the draft is saved. */
export interface DraftFile {
  path: string;
  bytes: Buffer;
}

/**
 * AFS-173: the repository files a sample's flow binds (each role's folder, a playbook), from the
 * sample's own files, to be committed with the flow so it runs at once. What the project has
 * already is kept, never overwritten: a role the project has keeps the project's whole folder
 * (a role half one, half the other would run neither). `notes` say what is added and what not.
 */
export async function sampleBindings(
  key: string,
  doc: FlowDocument,
  io: SourceIO,
  flowFile: string,
): Promise<{ files: DraftFile[]; notes: string[] }> {
  const shipped = sampleFiles(key);
  const dir = flowFile.includes('/') ? flowFile.slice(0, flowFile.lastIndexOf('/')) : '';
  const files: DraftFile[] = [];
  const added: string[] = [];
  const notes: string[] = [];
  // AFS-192: what the project keeps of its own is said once, all names in one sentence.
  const keptRoles: string[] = [];
  const keptFiles: string[] = [];
  const exists = async (path: string) => (io.exists ? io.exists(path) : false);
  const bound = new Map<string, 'role' | 'playbook'>();
  for (const { node } of buildModel(doc).nodes.values())
    if (node.impl && (node.impl.kind === 'role' || node.impl.kind === 'playbook') && node.impl.ref)
      bound.set(node.impl.ref, node.impl.kind);
  for (const [ref, kind] of bound) {
    if (kind === 'role') {
      // Collection roles (namespace.collection.role) come from Galaxy, not from the repository.
      if (!/^[A-Za-z0-9_-]+$/.test(ref)) continue;
      const folder = `roles/${ref}`;
      const own = [...shipped].filter(([p]) => p.startsWith(`${folder}/`));
      if (!own.length) {
        notes.push(
          `It uses the role ${ref}, which the sample does not have either: add roles/${ref} to the repository, or bind another.`,
        );
        continue;
      }
      if ((await exists(folder)) || (dir && (await exists(`${dir}/${folder}`)))) {
        keptRoles.push(ref);
        continue;
      }
      for (const [path, f] of own) files.push({ path, bytes: f.bytes });
      added.push(folder);
      continue;
    }
    const path = ref.replace(/^\.?\//, '');
    const f = shipped.get(path);
    if (!f) continue;
    if (await exists(path)) {
      keptFiles.push(path);
      continue;
    }
    files.push({ path, bytes: f.bytes });
    added.push(path);
  }
  const kept = [
    ...(keptRoles.length
      ? [`${keptRoles.length === 1 ? 'the role' : 'the roles'} ${andList(keptRoles)}`]
      : []),
    ...(keptFiles.length ? [andList(keptFiles)] : []),
  ];
  if (kept.length) {
    const one = keptRoles.length + keptFiles.length === 1;
    notes.push(
      `The project has ${kept.join(' and ')} already: it keeps its own, the sample's ${one ? 'is' : 'are'} not added.`,
    );
  }
  if (added.length)
    notes.unshift(
      `Save adds the sample's ${added.join(', ')} to the repository with the flow (${files.length} file${files.length === 1 ? '' : 's'}).`,
    );
  return { files, notes };
}

/** a, b and c. */
const andList = (items: string[]): string =>
  items.length < 2 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

/** AFS-503: `lossy`: the files read so far that are not UTF-8 text. */
export interface RepositoryIO extends SourceIO {
  lossy: Set<string>;
}

/** Refuses what was made of the files `io` read when it has a character lost in it (AFS-503). */
export function refuseDamaged(made: string, io: RepositoryIO): void {
  if (isDamaged(made, io.lossy)) throw new StartFromError('refused', notUtf8(io.lossy));
}

/** The project's files at a commit, as the designer's importers read them. */
export function repositoryIO(git: Git, projectId: string, commit: string): RepositoryIO {
  const lossy = new Set<string>();
  let files: Promise<string[]> | undefined;
  const all = () => {
    files ??= git.files(projectId, commit);
    return files;
  };
  return {
    lossy,
    async read(path) {
      const file = path.replace(/^\.?\//, '');
      const bytes = await git.read(projectId, commit, file).catch(() => undefined);
      return bytes && textOf(bytes, file, lossy);
    },
    async list(dir) {
      const prefix = dir ? `${dir.replace(/\/+$/, '')}/` : '';
      const seen = new Map<string, boolean>();
      for (const f of await all()) {
        if (!f.startsWith(prefix)) continue;
        const rest = f.slice(prefix.length);
        const slash = rest.indexOf('/');
        const name = slash < 0 ? rest : rest.slice(0, slash);
        if (name) seen.set(name, (seen.get(name) ?? false) || slash >= 0);
      }
      return [...seen].map(([name, isDir]) => ({ name, dir: isDir }));
    },
    async exists(path) {
      const p = path.replace(/^\.?\//, '');
      return (await all()).some((f) => f === p || f.startsWith(`${p}/`));
    },
  };
}

/**
 * The playbooks of the repository: YAML files outside flows/ and the folders of roles, tasks,
 * vars and the like whose top is a list of plays (`hosts:` or `import_playbook:`).
 */
export async function playbooksIn(git: Git, projectId: string, commit: string): Promise<string[]> {
  const skip =
    /(^|\/)(flows|roles|tasks|handlers|vars|defaults|group_vars|host_vars|templates|files|meta|collections|\.[^/]+)\//;
  const candidates = (await git.files(projectId, commit)).filter(
    (f) => /\.ya?ml$/.test(f) && !skip.test(f),
  );
  const out: string[] = [];
  for (const f of candidates.slice(0, 400)) {
    const text = (await git.read(projectId, commit, f).catch(() => undefined))?.toString('utf8');
    if (
      text &&
      /^-\s+(name:.*\n\s+)?(hosts|import_playbook|ansible\.builtin\.import_playbook):/m.test(text)
    )
      out.push(f);
  }
  return out;
}

/** A playbook of the repository as the draft's flow. */
export async function fromPlaybook(
  io: SourceIO,
  path: string,
  current: string,
  file: string,
  newId: IdFactory,
): Promise<{ text: string; notes: string[]; steps: number }> {
  const read = await readPlaybook(io, path);
  if (!read.playbook?.plays.length)
    throw new StartFromError(
      'refused',
      read.notes.join(' ') || `${path} has no plays: import the playbook that uses it`,
    );
  const key = parseFlow(current).doc?.flow.key ?? 'flow';
  const result = importPlaybook(
    read.playbook,
    { key, newId, generatedDir: generatedDirOf(file, key) },
    read.notes,
  );
  return {
    text: asDraftFlow(current, result.doc),
    notes: result.notes,
    steps: result.counts.steps,
  };
}

/** AWX's API with a token, for the importer; every request has a time limit. */
export function awxReader(url: string, token: string, timeoutMs = 20_000) {
  const base = url.replace(/\/+$/, '');
  const get = async <T>(path: string): Promise<T> => {
    // AFS-46: the designer's readers ask for /api/v2/ paths, or AAP 2.5's /api/controller/v2/
    // (onApiBase); AWX's own links are full paths too.
    const target = path.startsWith('http')
      ? path
      : path.startsWith('/api/')
        ? `${base}${path}`
        : `${base}/api/v2/${path.replace(/^\/+/, '').replace(/^api\/v2\//, '')}`;
    if (new URL(target).origin !== new URL(base).origin)
      throw new StartFromError('refused', 'AWX pointed outside its own address');
    let reply: Response;
    try {
      const signal = AbortSignal.timeout(timeoutMs);
      let at = target;
      for (let hops = 0; ; hops++) {
        reply = await fetch(at, {
          headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
          redirect: 'manual',
          signal,
        });
        const location = reply.headers.get('location');
        if (reply.status < 300 || reply.status > 399 || !location || hops >= 5) break;
        // AFS-574: the token, and the trust in what is read, are for this address only.
        const next = new URL(location, at);
        if (next.origin !== new URL(base).origin)
          throw new StartFromError(
            'refused',
            `AWX at ${base} redirects to ${next.origin}: the token is not sent there. If that is AWX's address, set it in the credential`,
          );
        at = next.href;
      }
    } catch (e) {
      if (e instanceof StartFromError) throw e;
      throw new StartFromError(
        'unreachable',
        `Cannot reach AWX at ${base}: ${(e as Error).message}`,
      );
    }
    if (reply.status === 401 || reply.status === 403)
      throw new StartFromError('refused', `AWX at ${base} does not accept the credential's token`);
    if (!reply.ok)
      throw new StartFromError('unreachable', `AWX answered ${reply.status} for ${path}`);
    return (await reply.json()) as T;
  };
  return {
    base,
    get,
    async all<T>(path: string): Promise<T[]> {
      const out: T[] = [];
      let next: string | null = path.includes('?')
        ? `${path}&page_size=200`
        : `${path}?page_size=200`;
      for (let pages = 0; next && pages < 50; pages++) {
        const page: { results: T[]; next: string | null } = await get(next);
        out.push(...page.results);
        next = page.next;
      }
      return out;
    },
  };
}

export type AwxTemplate = TemplateRow;

/**
 * AWX's API where it is: /api/v2/, or /api/controller/v2/ on AAP 2.5 and later (the designer's
 * findApiBase), with AWX's version. The reader then sends the designer's /api/v2/ paths there.
 */
export async function awxApi(
  reader: AwxReader,
): Promise<{ reader: AwxReader; base: string; version?: string }> {
  let found: Awaited<ReturnType<typeof findApiBase>>;
  try {
    found = await findApiBase(reader);
  } catch (e) {
    if (e instanceof StartFromError && e.code === 'refused') throw e;
    throw new StartFromError('unreachable', (e as Error).message);
  }
  return {
    reader: onApiBase(reader, found.base),
    base: found.base,
    ...(found.version ? { version: found.version } : {}),
  };
}

/**
 * AFS-46 (ADR-0040 D9): the workflow and job templates the token reaches, by the designer's
 * listTemplates (every page), with each one's survey, schedule count and playbook or steps.
 */
export async function awxTemplates(reader: AwxReader): Promise<AwxTemplate[]> {
  return allTemplates((await awxApi(reader)).reader, { steps: false });
}

/**
 * An AWX template as the draft's flow; a job node whose playbook the repository has becomes its
 * steps (as in VS Code).
 */
export async function fromAwx(
  reader: AwxReader,
  template: { kind: 'workflow' | 'job'; id: number },
  io: SourceIO,
  current: string,
  newId: IdFactory,
): Promise<{ text: string; notes: string[]; steps: number }> {
  const api = (await awxApi(reader)).reader;
  const src: WorkflowSource =
    template.kind === 'job'
      ? await jobTemplateFromApi(api, template.id)
      : await workflowFromApi(api, template.id);
  return flowOfSource(src, template, io, current, newId);
}

/** AFS-46: a template read already (from the API or an export file) as a flow's text. */
export async function flowOfSource(
  src: WorkflowSource,
  template: { kind: 'workflow' | 'job'; id?: number },
  io: SourceIO,
  current: string,
  newId: IdFactory,
): Promise<{ text: string; notes: string[]; steps: number; missing: string[] }> {
  const present = new Set<string>();
  const playbooks = new Map<string, PlaybookForm>();
  for (const ref of playbooksOf(src)) {
    const read = await readPlaybook(io, ref.replace(/^\.?\//, '')).catch(() => undefined);
    if (!read?.playbook) continue;
    present.add(ref);
    if (read.playbook.plays.length) playbooks.set(ref, read.playbook);
  }
  const key = parseFlow(current).doc?.flow.key ?? 'flow';
  const result = importWorkflow(src, {
    key,
    newId,
    ...(template.id !== undefined ? { sourceId: template.id } : {}),
    hasPlaybook: (r) => present.has(r),
    playbooks,
    kind: template.kind === 'job' ? 'awx_job_template' : 'awx_workflow',
  });
  const drafted = await draftMissing(result.doc, io, present);
  return {
    text: asDraftFlow(current, drafted.doc),
    notes: result.notes,
    steps: result.counts.steps,
    missing: drafted.missing,
  };
}

const plain = (ref: string) => ref.replace(/^\.?\//, '');
const dirOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');

/**
 * AFS-303: a step bound to a playbook or a role the repository does not have is a draft. The
 * designer's import says so in its notes and counts, but a format 2 flow's status follows its
 * binding (a bound step is implemented), so the step is written without the binding: its intent
 * names what AWX ran. A role of a collection (a dotted name) or a templated name is not looked
 * for: the repository cannot say whether Ansible finds it.
 */
export async function draftMissing(
  doc: FlowDocument,
  io: SourceIO,
  present: ReadonlySet<string>,
): Promise<{ doc: FlowDocument; missing: string[] }> {
  const out = structuredClone(doc);
  const books = [...present].map(plain);
  const roleDirs = ['roles', ...books.map((b) => [dirOf(b), 'roles'].filter(Boolean).join('/'))];
  const cfg = (await io.read('ansible.cfg').catch(() => undefined)) ?? '';
  const rolesPath = /^\s*roles_path\s*=\s*(.+)$/m.exec(cfg)?.[1];
  if (rolesPath)
    for (const p of rolesPath.split(/[:,]/).map((x) => plain(x.trim())))
      if (p && !p.startsWith('/') && !p.startsWith('~')) roleDirs.push(p.replace(/\/+$/, ''));
  const has = async (path: string) => exists(io, path).catch(() => false);
  const found = async (impl: NonNullable<FlowNode['impl']>): Promise<boolean> => {
    const ref = plain(impl.ref);
    if (impl.kind === 'playbook') {
      if (present.has(impl.ref) || books.includes(ref) || (await has(ref))) return true;
      for (const b of books) if (dirOf(b) && (await has(`${dirOf(b)}/${ref}`))) return true;
      return false;
    }
    if (impl.kind === 'role') {
      if (/[{.]/.test(ref)) return true;
      if (ref.includes('/')) return has(ref);
      for (const d of new Set(roleDirs)) if (await has(`${d}/${ref}`)) return true;
      return false;
    }
    return true;
  };
  const missing: string[] = [];
  const visit = async (nodes: FlowNode[] | undefined) => {
    for (const node of nodes ?? []) {
      await visit(node.subflow?.nodes);
      const impl = node.impl;
      if (node.type !== 'task' || !impl || (await found(impl))) continue;
      const params = Object.keys(impl.params ?? {});
      const said = `AWX ran the ${impl.kind} ${impl.ref}${params.length ? ` (with ${params.join(', ')})` : ''}, which is not in this repository: add it and bind the step, or import again.`;
      // AFS-308: AWX's description and these words are two sentences ("Save the running
      // configuration. AWX ran …"), not one run together.
      const own = node.intent?.trim();
      node.intent = own ? `${/[.!?:]$/.test(own) ? own : `${own}.`} ${said}` : said;
      delete node.impl;
      node.status = 'draft';
      missing.push(plain(impl.ref));
    }
  };
  await visit(out.nodes);
  return { doc: missing.length ? settleDocument(out) : doc, missing: [...new Set(missing)] };
}

/**
 * AFS-151: what a start from something was, for the toast of its undo: "the import of site.yml",
 * an AWX template's name, or a sample flow, with its steps as Readiness counts them.
 */
export function startedFrom(text: string): { what: string; steps: number } {
  const from = parseFlow(text).doc?.flow.imported_from;
  const what = !from
    ? 'the sample flow'
    : from.template
      ? `the import of ${from.template}`
      : from.path
        ? `the import of ${from.path}`
        : 'the import';
  return { what, steps: stepCount(text) };
}
