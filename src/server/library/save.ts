// AFS-202 (ADR-0040 §2): a subflow of a flow being edited, saved to a library project as a flow of
// its own. The designer makes the library flow (`libraryFlowFromSubflow`: Start, the subflow and
// End, the subflow's contract as the flow's inputs and outputs, steps that run this repository's
// files as drafts there); the server writes it as one commit in the library project, by the person,
// through the Files save (the source first, recorded like a push). Then, when asked, the draft's
// subflow becomes the library's copy with the designer's `adoptReference`, an edit of the draft
// that Ctrl+Z takes back and the draft's own Save commits. The playbooks and roles the steps run
// stay where they are (product owner, 2026-11-29). AFS-394: unless the person asks to copy them:
// the roles and files the library lacks then go into the same commit, and the steps that run them
// keep their status there.
// AFS-405: a client that edits the flow outside the server (VS Code) sends the flow and, when it
// copies, the files of what the steps run: the same plan, the same commit and audit entry. There
// is no draft to change, so the answer carries what the client needs to make its own step the
// library's copy.
import { parseFlow } from '@ansible-flow/core/flow/document';
import { SLUG } from '@ansible-flow/core/flow/ids';
import {
  errorNodes,
  type LibraryNeed,
  type LibraryRead,
  libraryFlowFromSubflow,
  saveToLibraryRefusal,
} from '@ansible-flow/core/flow/library';
import { buildModel } from '@ansible-flow/core/flow/model';
import { subflowsOf } from '@ansible-flow/core/flow/refs';
import { contentStatus } from '@ansible-flow/core/flow/status';
import { flowText } from '@ansible-flow/core/flow/text';
import type { FlowDocument, FlowNode } from '@ansible-flow/core/flow/types';
import { validateFlow } from '@ansible-flow/core/flow/validate';
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';
import { DraftError, type Drafts, type Editor } from '../drafts/drafts';
import { branchHead, type FileChange, type FilesDeps, saveFiles } from '../projects/files';
import { LIBRARY_SCHEME } from '../projects/library';
import { listProjects, listWorkspaces, type Project } from '../projects/store';
import { isDamaged, notUtf8 } from '../projects/utf8';

export class LibrarySaveRefused extends Error {
  constructor(
    readonly code: 'invalid' | 'not_found' | 'forbidden' | 'conflict',
    message: string,
    readonly taken?: Taken,
  ) {
    super(message);
    this.name = 'LibrarySaveRefused';
  }
}

/** A library project as the person may reach it. */
export interface LibraryPlace {
  project: Project;
  workspaceKey: string;
  /** `<workspace>/<project>`. */
  name: string;
}

/** The flow a key already names in the library: its version, and its last commit. */
export interface Taken {
  file: string;
  version: number;
  by?: string;
  at?: string;
}

export interface SaveAsk {
  node: string;
  library: string;
  key?: string;
  name?: string;
  message?: string;
  replace?: boolean;
  link?: boolean;
  /** AFS-394: copy the roles and files the steps run, where the library lacks them. */
  copy?: boolean;
}

/** AFS-394: how much one save copies beside the flow. */
export const COPY_MAX_FILES = 500;
export const COPY_MAX_BYTES = 8 * 1024 * 1024;

export interface Planned {
  library: string;
  workspace: string;
  file: string;
  key: string;
  name: string;
  version: number;
  taken?: Taken;
  /** The subflow saved: its key and title in this flow. */
  subflow: { key: string; title: string };
  /** The library flow's inputs and outputs: its contract. */
  contract: { inputs: string[]; outputs: string[] };
  /**
   * Files of this repository the steps run; `missing`: the library project does not have it.
   * AFS-394: `files`: how many files of this project a copy of it takes there (a role's folder, or
   * the one file); absent when this project does not have it at the draft's commit either.
   */
  needs: (LibraryNeed & { missing: boolean; files?: number })[];
  /** AFS-394: what a save with `copy` adds beside the flow. */
  copy?: { files: number; bytes: number };
  reads: LibraryRead[];
  message: string;
}

/** The draft a subflow is saved from. */
export interface DraftAt {
  id: string;
  text: string;
  project: Project;
  /** `<workspace>/<project>`, for the message. */
  where: string;
  file: string;
  baseCommit: string;
}

/** AFS-405: a file a client sends with its flow: a path in its repository and the bytes. */
export interface SentFile {
  path: string;
  base64: string;
  executable?: boolean;
}

/** AFS-405: the flow a client sends, and the files its steps run. */
export interface SentAt {
  text: string;
  /** What the client calls where it comes from (its repository's folder). */
  where: string;
  file: string;
  sent: SentFile[];
}

const isSent = (at: DraftAt | SentAt): at is SentAt => 'sent' in at;

/** A sent path names a file inside a repository, as git writes it. */
const SAFE_PATH = /^(?!\/)(?!.*(^|\/)\.{1,2}(\/|$))[^\\\0]+$/;

export interface SaveDeps extends FilesDeps {
  drafts: Drafts;
}

/** The library project `<workspace>/<project>` names, when the person may read its workspace. */
export async function libraryPlace(
  db: Kysely<Schema>,
  name: string,
  mayRead: (workspace: string) => boolean,
): Promise<LibraryPlace | undefined> {
  const [workspaceKey, projectKey] = name.split('/');
  if (!workspaceKey || !projectKey) return undefined;
  const workspace = (await listWorkspaces(db)).find((w) => w.key === workspaceKey);
  if (!workspace || !mayRead(workspace.id)) return undefined;
  const project = (await listProjects(db, workspace.id)).find(
    (p) => p.key === projectKey && p.library,
  );
  return project ? { project, workspaceKey, name: `${workspaceKey}/${projectKey}` } : undefined;
}

/** The version a library flow file says, at the library's commit. */
const versionOf = (text: string): number => Number(parseFlow(text).doc?.flow?.version) || 1;

/** The library flow's text with another version (a replace goes one up). */
export function withVersion(text: string, version: number): string {
  // `version:` of the `flow:` block, the only one before the nodes.
  const at = text.search(/^flow:\s*$/m);
  const end = text.search(/^nodes:\s*$/m);
  if (at < 0 || end < at) throw new Error('The library flow has no flow block');
  let set = false;
  const head = text.slice(at, end).replace(/^( +version: *)\d+ *$/m, (_all, lead: string) => {
    set = true;
    return `${lead}${version}`;
  });
  if (!set) throw new Error('The library flow has no version');
  return text.slice(0, at) + head + text.slice(end);
}

/** The subflow of the draft that is saved, by its id. */
function subflowIn(doc: FlowDocument, node: string): { path: string; node: FlowNode } {
  const found = subflowsOf(doc).find((s) => s.node.id === node);
  if (!found) throw new LibrarySaveRefused('not_found', 'The flow has no such subflow');
  return found;
}

/** What a save would write, or why not: the library flow, its contract, needs and the key. */
export async function planLibrarySave(
  deps: SaveDeps,
  draft: DraftAt | SentAt,
  place: LibraryPlace,
  ask: SaveAsk,
  by: Editor,
): Promise<
  Planned & {
    text: string;
    design: string;
    source: FlowNode;
    baseCommit?: string;
    changes: FileChange[];
  }
> {
  const doc = parseFlow(draft.text).doc;
  if (!doc)
    throw new LibrarySaveRefused(
      'invalid',
      isSent(draft) ? 'The flow sent does not read as a flow' : 'The draft cannot be read',
    );
  const sub = subflowIn(doc, ask.node);
  const refusal = saveToLibraryRefusal(
    buildModel(doc),
    sub.node.id,
    errorNodes(validateFlow(doc).findings),
  );
  if (refusal) throw new LibrarySaveRefused('invalid', refusal);
  // AFS-503: a role's draft, or a flow's from before, read from a file that is not UTF-8.
  if (!isSent(draft)) {
    const lossy = await deps.drafts.lossyFiles(draft.id);
    if (isDamaged(JSON.stringify(sub.node), lossy))
      throw new LibrarySaveRefused('invalid', notUtf8(lossy));
  }
  const key = (ask.key ?? sub.node.key).trim();
  if (!SLUG.test(key) || key.length > 64)
    throw new LibrarySaveRefused(
      'invalid',
      'A key is lowercase letters, digits and dashes (backup-verify)',
    );
  const name = (ask.name ?? sub.node.title).trim() || key;
  if (name.length > 200) throw new LibrarySaveRefused('invalid', 'The name is too long');
  const file = `flows/${key}/${key}.flow.yaml`;

  const head = await branchHead(deps, place.project);
  let taken: Taken | undefined;
  let tree = new Set<string>();
  if (head.commit) {
    tree = new Set(await deps.git.files(place.project.id, head.commit));
    if (tree.has(file)) {
      const was = (await deps.git.read(place.project.id, head.commit, file))?.toString('utf8');
      const last = (
        await deps.git.fileHistory(place.project.id, head.commit, file, { limit: 1 })
      ).at(0);
      taken = {
        file,
        version: was ? versionOf(was) : 1,
        ...(last ? { by: last.author, at: last.at } : {}),
      };
    }
  }
  // AFS-313: the library lists its subflows by title: the Name given titles the subflow too, so
  // saves of one subflow under other names are told apart there (not only the library flow).
  const named = structuredClone(doc);
  const namedSub = subflowIn(named, ask.node).node;
  namedSub.title = name;
  const made = libraryFlowFromSubflow(named, sub.node.id, { key, name, owner: by.login });
  const version = taken ? taken.version + 1 : 1;
  const has = (path: string) =>
    tree.has(path) || [...tree].some((p) => p.startsWith(`${path.replace(/\/+$/, '')}/`));
  // AFS-394: what this project has of each missing need, at the commit the draft started from.
  // AFS-405: of a flow a client sends, what it sent with it.
  const plain = (path: string) => path.replace(/^\.\//, '').replace(/\/+$/, '');
  const sent = new Map<string, Buffer>();
  if (isSent(draft))
    for (const f of draft.sent) {
      const path = plain(f.path);
      if (!SAFE_PATH.test(path) || path.length > 500)
        throw new LibrarySaveRefused('invalid', `${f.path} is not a path in a repository`);
      sent.set(path, Buffer.from(f.base64, 'base64'));
    }
  const here = isSent(draft)
    ? draft.sent.map((f) => ({
        path: plain(f.path),
        size: sent.get(plain(f.path))?.length ?? 0,
        mode: f.executable ? '100755' : '100644',
      }))
    : made.needs.length > 0
      ? await deps.git.tree(draft.project.id, draft.baseCommit)
      : [];
  const filesOf = (n: LibraryNeed) => {
    const at = n.kind === 'role' ? `roles/${plain(n.path)}` : plain(n.path);
    // Links are not followed out of the folder: they stay behind.
    return here.filter(
      (f) =>
        f.mode !== '120000' && (n.kind === 'role' ? f.path.startsWith(`${at}/`) : f.path === at),
    );
  };
  const copied = new Map<string, { size: number; mode: string }>();
  const needs = made.needs.map((n) => {
    const missing = n.kind === 'role' ? !has(`roles/${n.path}`) && !has(n.path) : !has(n.path);
    const files = missing ? filesOf(n) : [];
    for (const f of files) if (!tree.has(f.path)) copied.set(f.path, f);
    return { ...n, missing, ...(files.length ? { files: files.length } : {}) };
  });
  const copy = {
    files: copied.size,
    bytes: [...copied.values()].reduce((sum, f) => sum + f.size, 0),
  };
  const changes: FileChange[] = [];
  let libraryText = made.text;
  if (ask.copy && copy.files > 0) {
    if (copy.files > COPY_MAX_FILES || copy.bytes > COPY_MAX_BYTES)
      throw new LibrarySaveRefused(
        'invalid',
        `What the steps need is ${copy.files} files, ${Math.ceil(copy.bytes / 1024 / 1024)} MB: more than a save copies (${COPY_MAX_FILES} files, ${COPY_MAX_BYTES / 1024 / 1024} MB). Push them to ${place.name} with git, then save again`,
      );
    for (const [path, f] of copied) {
      const bytes = isSent(draft)
        ? sent.get(path)
        : await deps.git.read(draft.project.id, draft.baseCommit, path);
      if (!bytes) continue;
      changes.push({
        op: 'write',
        path,
        base64: bytes.toString('base64'),
        ...(f.mode === '100755' ? { executable: true } : {}),
      });
    }
    // The steps whose files the library has now are no drafts there: as they are here (a run
    // here is no run there, so tested reads implemented).
    const kept = new Map<string, FlowNode['status']>();
    for (const n of needs) {
      if (n.missing && !n.files) continue;
      let at: FlowNode | undefined = sub.node;
      for (const key of n.step.split('/')) at = at?.subflow?.nodes?.find((x) => x?.key === key);
      if (at?.id) kept.set(at.id, at.status === 'tested' ? 'implemented' : at.status);
    }
    const settle = (n: FlowNode): void => {
      if (kept.has(n.id)) {
        const status = kept.get(n.id);
        if (status === undefined) delete n.status;
        else n.status = status;
      }
      for (const inner of n.subflow?.nodes ?? []) if (inner) settle(inner);
      if (n.type === 'subflow' && n.subflow?.nodes?.length && n.status !== undefined)
        n.status = contentStatus(n);
    };
    const withFiles = structuredClone(made.doc);
    for (const n of withFiles.nodes) if (n) settle(n);
    libraryText = flowText(withFiles);
  }
  const text = version === 1 ? libraryText : withVersion(libraryText, version);
  const flowName = doc.flow?.name ?? draft.file;
  const from = `${draft.where}/${flowName}`;
  const message = taken
    ? `Library: replace ${name}, version ${version} (from ${from})`
    : `Library: add ${name} (from ${from})`;
  const inner = subflowsOf(made.doc).find((s) => s.node.id === sub.node.id);
  return {
    library: place.name,
    workspace: place.workspaceKey,
    file,
    key,
    name,
    version,
    ...(taken ? { taken } : {}),
    subflow: { key: sub.node.key, title: sub.node.title },
    contract: {
      inputs: Object.keys(made.doc.flow?.inputs ?? {}),
      outputs: Object.keys(made.doc.flow?.outputs ?? {}),
    },
    needs,
    ...(copy.files ? { copy } : {}),
    reads: made.reads,
    message,
    changes,
    text,
    design: made.design,
    source: inner?.node ?? sub.node,
    ...(head.commit ? { baseCommit: head.commit } : {}),
  };
}

export interface SavedToLibrary {
  library: {
    project: string;
    file: string;
    commit: string;
    from: string;
    version: number;
    /** AFS-394: the files copied beside the flow. */
    copied?: number;
  };
  linked: boolean;
  /** Why the draft's step is not the library's copy, when it was asked and could not be. */
  notLinked?: string;
  /**
   * AFS-405: for a flow a client sent: what makes its own step the library's copy (the designer's
   * `adoptReference` with `library.from`, `version` and `commit`).
   */
  adopt?: { design: string; source: FlowNode };
}

/** The save: one commit in the library project, then the draft's step made the library's copy. */
export async function saveToLibrary(
  deps: SaveDeps,
  draft: DraftAt | SentAt,
  place: LibraryPlace,
  ask: SaveAsk,
  by: Editor,
): Promise<SavedToLibrary & { planned: Planned }> {
  const planned = await planLibrarySave(deps, draft, place, ask, by);
  if (planned.taken && ask.replace !== true)
    throw new LibrarySaveRefused(
      'conflict',
      `${place.name} already has ${planned.key} (version ${planned.taken.version}): replace it, or choose another key`,
      planned.taken,
    );
  const subject = ask.message?.trim() || planned.message;
  const body = isSent(draft)
    ? `From ${draft.file} in ${draft.where}, as its editor sent it.`
    : `From ${draft.file} at ${draft.baseCommit.slice(0, 12)} in ${draft.where}.`;
  const saved = await saveFiles(
    deps,
    place.project,
    {
      // AFS-593: the branch it was planned on: another one may be set while this waits its turn.
      branch: place.project.gitRef,
      ...(planned.baseCommit ? { base: planned.baseCommit } : {}),
      message: `${subject}\n\n${body}`,
      changes: [{ op: 'write', path: planned.file, text: planned.text }, ...planned.changes],
    },
    by,
    { archiveMaxBytes: 0 },
  );
  const from = `${LIBRARY_SCHEME}${place.workspaceKey}/${place.project.key}/${planned.file}#${planned.source.key}`;
  let linked = false;
  let notLinked: string | undefined;
  if (ask.link !== false && !isSent(draft)) {
    try {
      await deps.drafts.apply(draft.id, by, {
        kind: 'adoptReference',
        node: ask.node,
        ref: { from, version: planned.version, design: planned.design, commit: saved.commit },
        source: planned.source,
      });
      linked = true;
    } catch (e) {
      // Saved all the same: the library has it; the step stays as it is here, and says why.
      if (!(e instanceof DraftError)) throw e;
      notLinked = e.message;
    }
  }
  const { text: _t, design: _d, source: _s, baseCommit: _b, changes: _c, ...shown } = planned;
  return {
    library: {
      project: place.name,
      file: planned.file,
      commit: saved.commit,
      from,
      version: planned.version,
      ...(planned.changes.length ? { copied: planned.changes.length } : {}),
    },
    linked,
    ...(notLinked ? { notLinked } : {}),
    ...(isSent(draft) ? { adopt: { design: planned.design, source: planned.source } } : {}),
    planned: shown,
  };
}
