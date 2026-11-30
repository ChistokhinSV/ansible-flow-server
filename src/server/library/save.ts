// AFS-202 (ADR-0040 §2): a subflow of a flow being edited, saved to a library project as a flow of
// its own. The designer makes the library flow (`libraryFlowFromSubflow`: Start, the subflow and
// End, the subflow's contract as the flow's inputs and outputs, steps that run this repository's
// files as drafts there); the server writes it as one commit in the library project, by the person,
// through the Files save (the source first, recorded like a push). Then, when asked, the draft's
// subflow becomes the library's copy with the designer's `adoptReference`, an edit of the draft
// that Ctrl+Z takes back and the draft's own Save commits. The playbooks and roles the steps run
// stay where they are (product owner, 2026-11-29).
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
import type { FlowDocument, FlowNode } from '@ansible-flow/core/flow/types';
import { validateFlow } from '@ansible-flow/core/flow/validate';
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';
import { DraftError, type Drafts, type Editor } from '../drafts/drafts';
import { branchHead, type FilesDeps, saveFiles } from '../projects/files';
import { LIBRARY_SCHEME } from '../projects/library';
import { listProjects, listWorkspaces, type Project } from '../projects/store';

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
}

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
  /** Files of this repository the steps run; `missing`: the library project does not have it. */
  needs: (LibraryNeed & { missing: boolean })[];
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
  draft: DraftAt,
  place: LibraryPlace,
  ask: SaveAsk,
  by: Editor,
): Promise<Planned & { text: string; design: string; source: FlowNode; baseCommit?: string }> {
  const doc = parseFlow(draft.text).doc;
  if (!doc) throw new LibrarySaveRefused('invalid', 'The draft cannot be read');
  const sub = subflowIn(doc, ask.node);
  const refusal = saveToLibraryRefusal(
    buildModel(doc),
    sub.node.id,
    errorNodes(validateFlow(doc).findings),
  );
  if (refusal) throw new LibrarySaveRefused('invalid', refusal);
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
  const text = version === 1 ? made.text : withVersion(made.text, version);
  const has = (path: string) =>
    tree.has(path) || [...tree].some((p) => p.startsWith(`${path.replace(/\/+$/, '')}/`));
  const needs = made.needs.map((n) => ({
    ...n,
    missing: n.kind === 'role' ? !has(`roles/${n.path}`) && !has(n.path) : !has(n.path),
  }));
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
    reads: made.reads,
    message,
    text,
    design: made.design,
    source: inner?.node ?? sub.node,
    ...(head.commit ? { baseCommit: head.commit } : {}),
  };
}

export interface SavedToLibrary {
  library: { project: string; file: string; commit: string; from: string; version: number };
  linked: boolean;
  /** Why the draft's step is not the library's copy, when it was asked and could not be. */
  notLinked?: string;
}

/** The save: one commit in the library project, then the draft's step made the library's copy. */
export async function saveToLibrary(
  deps: SaveDeps,
  draft: DraftAt,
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
  const body = `From ${draft.file} at ${draft.baseCommit.slice(0, 12)} in ${draft.where}.`;
  const saved = await saveFiles(
    deps,
    place.project,
    {
      ...(planned.baseCommit ? { base: planned.baseCommit } : {}),
      message: `${subject}\n\n${body}`,
      changes: [{ op: 'write', path: planned.file, text: planned.text }],
    },
    by,
    { archiveMaxBytes: 0 },
  );
  const from = `${LIBRARY_SCHEME}${place.workspaceKey}/${place.project.key}/${planned.file}#${planned.source.key}`;
  let linked = false;
  let notLinked: string | undefined;
  if (ask.link !== false) {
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
  const { text: _t, design: _d, source: _s, baseCommit: _b, ...shown } = planned;
  return {
    library: {
      project: place.name,
      file: planned.file,
      commit: saved.commit,
      from,
      version: planned.version,
    },
    linked,
    ...(notLinked ? { notLinked } : {}),
    planned: shown,
  };
}
