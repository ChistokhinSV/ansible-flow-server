// AFS-76: a flow edited in the pages. Everyone editing one flow edits one draft: the text of the
// flow at a commit of the project's branch, changed by the designer's own commands, in the order
// the server gets them. Commands name steps by their IDs, so two people's edits of different steps
// both apply; the same field twice: the later one wins. Each edit is kept (who, the text before and
// after): undo takes back a person's own last edit with the flow merge, and refuses when someone
// changed the same place since; redo (AFS-172) brings back what undo took, the same way. Save makes one commit on the branch (merged first when the branch
// moved on), by the person who saves, with everyone else who edited as co-authors.

import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { CommandError, type FlowCommand, planCommand } from '@ansible-flow/core/flow/commands';
import { parseFlow } from '@ansible-flow/core/flow/document';
import { createIdFactory } from '@ansible-flow/core/flow/ids';
import { mergeFlows } from '@ansible-flow/core/flow/merge';
import { writeMergedFlow } from '@ansible-flow/core/flow/mergeText';
import { buildModel, ROOT } from '@ansible-flow/core/flow/model';
import { isFailPort } from '@ansible-flow/core/flow/ports';
import { planSave } from '@ansible-flow/core/flow/save';
import { diffFlows } from '@ansible-flow/core/flow/semanticDiff';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import { type PasteOptions, pasteSource } from '@ansible-flow/core/import/pasteTasks';
import { applyEdits } from '@ansible-flow/core/yaml/edits';
import { mergeFlowTexts } from '@ansible-flow/node/flowMerge';
import type { Kysely, Selectable } from 'kysely';
import type { FlowDraftEditTable, FlowDraftTable, Schema } from '../db/schema';
import { notReadable } from '../flows';
import { addDevCommit, type DevBundle } from '../launch/dev';
import { layoutLevel, shownLayout, shownPositions } from '../layout/autoLayout';
import type { Logger } from '../log';
import { FLOW_FILE } from '../projects/flows';
import type { Git } from '../projects/git';
import { getProject, type Project } from '../projects/store';
import type { ProjectSync } from '../projects/sync';
import { notUtf8 } from '../projects/utf8';
import {
  commentsLeftOut,
  newErrors,
  newLostNames,
  testedAsMerged,
  wiresLeftOut,
} from './mergeCheck';
import { type OldValues, putBackOldValues, stillThere } from './oldValues';
import {
  openRoleDraft,
  type RoleDraft,
  RoleRefusal,
  readRoleFiles,
  rereadRole,
  roleCheckFlow,
  roleName,
  roleWrites,
} from './roleDraft';
import { type DraftFile, hasNoSteps, refuseDamaged, repositoryIO, startedFrom } from './startFrom';

/** AFS-403: how long a draft's commit is kept for its check run. */
const DRAFT_CHECK_HOURS = 24;

export interface Editor {
  id: string;
  login: string;
  name: string;
}

export interface Draft {
  id: string;
  project: string;
  file: string;
  baseCommit: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  /** Everyone who changed it, the first first. */
  editors: Editor[];
  /** AFS-404: a role edited as a flow: its folder (also `file`). */
  role?: string;
}

/** AFS-404: what a role draft keeps, or undefined for a flow's draft. */
function roleOf(row: { role_json: string | null }): RoleDraft | undefined {
  return row.role_json ? (JSON.parse(row.role_json) as RoleDraft) : undefined;
}

/** AFS-513: what the look at an earlier version's draft found. */
const readsOf = (row: { reads_json: string | null }): OldValues =>
  JSON.parse(row.reads_json ?? '{}') as OldValues;

export class DraftError extends Error {
  constructor(
    readonly code: 'not_found' | 'refused' | 'conflict' | 'invalid' | 'gone' | 'values',
    message: string,
    /** For a conflict on Save: the places both the draft and the branch changed. */
    readonly conflicts?: SaveConflict[],
    /** AFS-186: the draft's revision those conflicts were read at (a choice is for that one). */
    readonly revision?: number,
  ) {
    super(message);
    this.name = 'DraftError';
  }
}

/**
 * AFS-149: a place both the draft and the branch changed since the draft began, with each side's
 * value in short (null: that side removed it or has none).
 */
export interface SaveConflict {
  id: string;
  label: string;
  draft: string | null;
  branch: string | null;
}

/** AFD-561: a save whose merge would break the flow: refused, the draft stays as it is. */
const breaks = (errors: string[]) =>
  new DraftError(
    'refused',
    `Nothing is saved: together with what changed on the branch since the draft began, the flow would break: ${errors.slice(0, 5).join('; ')}${errors.length > 5 ? ` and ${errors.length - 5} more` : ''}. Your draft is kept. If you were asked whose changes to keep, choose the other side; if not, or if that breaks it too, undo your change to these steps in the draft (an Update of a shared subflow the branch has updated too, for example) and save again`,
  );

/** An undo or redo that would lose a wire someone made or moved since, or a name read since: refused, not done in part. */
/** AFS-604: an edit that only changed the format, and cannot be taken back any more. */
class FormatStays extends DraftError {}

/** The draft without an edit, whose text was `after` it and `before` it; refuses what it cannot. */
const takenBack = (edit: { before_text: string; after_text: string }, current: string): string => {
  const { before_text: before, after_text: after } = edit;
  // AFD-508: nothing else changed since: the text goes back as it was written, its format too.
  if (current === after) return before;
  const doc = (t: string) => parseFlow(t).doc as FlowDocument;
  const merged = mergeFlows(doc(after), doc(current), doc(before));
  if (merged.conflicts.length)
    throw new DraftError(
      'refused',
      `Someone changed the same place since: ${merged.conflicts.map((c) => fieldWords(c.label)).join('; ')}`,
    );
  const text = testedAsMerged([current, before], writeMergedFlow(current, merged.doc, [before]));
  refuseLost(after, current, before, text);
  // AFS-596: a merge is in the newer format of the two. Where the format is all there is to take
  // back, nothing would be, and it would be said to be.
  const format = (t: string) => doc(t).schema_version;
  if (format(before) !== format(after) && isDeepStrictEqual(doc(text), doc(current)))
    throw new FormatStays(
      'refused',
      "This changed the flow's format, and the flow was changed since: a format is taken back only right away",
    );
  return text;
};
const refuseLost = (after: string, current: string, before: string, text: string) => {
  const lost = wiresLeftOut(after, current, before, text);
  if (lost.length)
    throw new DraftError(
      'refused',
      `The steps it is about are wired or grouped in another way since: ${lost.slice(0, 5).join('; ')}`,
    );
  const names = newLostNames(current, before, text);
  if (names.length)
    throw new DraftError(
      'refused',
      `A step reads since then what this would take away: ${names.slice(0, 5).join('; ')}`,
    );
};

/** AFS-149: what one edit did, in words for the others' pages. */
export interface EditChange {
  /** A step, or the flow itself (its name, goal, inputs) when absent (and no note). */
  step?: string;
  /** AFS-186: a note, section or text on the canvas, by its first line. */
  note?: string;
  kind: 'added' | 'removed' | 'changed';
  /** The fields changed, dotted (`settings.timeout`); none for a step added, removed or moved. */
  fields: string[];
  /** AFS-310: a step renamed: its name before (`step` is the new one). */
  was?: string;
}

/** AFS-310: a step's name before the change, when the change renamed it. */
const wasOf = (n: {
  kind: string;
  title: string;
  fields: { field: string; before?: unknown }[];
}) => {
  const before =
    n.kind === 'changed' ? n.fields.find((f) => f.field === 'title')?.before : undefined;
  return typeof before === 'string' && before !== n.title ? { was: before } : {};
};

/** What happened to a draft, for the pages watching it. */
export type DraftNews =
  | {
      kind: 'edit';
      revision: number;
      by: Editor;
      nodes: string[];
      changes: EditChange[];
      wires: number;
    }
  | { kind: 'saved'; commit: string; by: Editor; coAuthors: string[] }
  /** AFS-232: `tab`: the page that discarded it, which says its own words. */
  | { kind: 'discarded'; by: Editor; tab?: string };

type Db = Kysely<Schema>;
/**
 * AFS-232: a merge's place ("Ping: intent") with the field as the designer's panel calls it
 * ("Ping: description"): people never see the file's names.
 */
const FIELD_WORDS: Record<string, string> = { intent: 'description' };
export const fieldWords = (label: string): string =>
  label.replace(/: ([a-z_]+)$/, (whole, field: string) =>
    FIELD_WORDS[field] ? `: ${FIELD_WORDS[field]}` : whole,
  );

/** AFS-186: how long a discarded draft can be brought back. */
const KEEP_DISCARDED_MS = 15 * 60_000;
const now = () => new Date().toISOString();

/** The steps an edit added, removed or changed: what the others' pages mark. */
function changedNodes(before: string, after: string): string[] {
  const a = parseFlow(before).doc;
  const b = parseFlow(after).doc;
  return a && b ? diffFlows(a, b).nodes.map((n) => n.id) : [];
}

/**
 * The steps that differ between two versions, by their titles as `now` has them (the other's for a
 * step `now` lacks). AFS-151: steps inside subflows are named too, not "a step".
 */
function stepTitles(now: string, other: string): string[] {
  const docs = [parseFlow(other).doc, parseFlow(now).doc].filter((d) => !!d);
  const titles = new Map(
    docs.flatMap((d) =>
      [...buildModel(d).nodes.values()].map(({ node }) => [node.id, node.title] as const),
    ),
  );
  return changedNodes(other, now).map((n) => titles.get(n) ?? 'a step');
}

/** AFS-149: what an edit did, step by step and to the flow's own fields. */
function changesOf(before: string, after: string): { changes: EditChange[]; wires: number } {
  const a = parseFlow(before).doc;
  const b = parseFlow(after).doc;
  if (!a || !b) return { changes: [], wires: 0 };
  const diff = diffFlows(a, b);
  const changes: EditChange[] = diff.nodes.map((n) => ({
    step: n.title,
    kind: n.kind,
    fields: n.kind === 'changed' ? n.fields.map((f) => f.field) : [],
    ...wasOf(n),
  }));
  // AFS-186: a note's text is a change too (an undo of it is not "a move on the canvas").
  for (const a of diff.annotations)
    changes.push({
      note: a.label || a.annotation,
      kind: a.kind,
      fields: a.kind === 'changed' ? a.fields.map((f) => f.field) : [],
    });
  if (diff.flow.length) changes.push({ kind: 'changed', fields: diff.flow.map((f) => f.field) });
  return { changes, wires: diff.wires.length };
}

/**
 * AFS-186: what a draft changes against the commit it began at, step by step, with who changed
 * each (the people whose edits, not taken back, touched it), for the Save dialog.
 */
export interface DraftSummary {
  /** Something to save: the flow differs from its commit, or files come with it. */
  changed: boolean;
  changes: (EditChange & { by: string[] })[];
  wires: number;
  /**
   * AFS-359 R1E4-5: of `wires`, the pairs that are one wire sent elsewhere (removed and added from
   * the same port): a rewire is one change, not "2 wires".
   */
  rewired?: number;
  /**
   * AFS-369: of `wires`, the ones taken away whose port has no wire now (a Disconnect): which
   * step's port, and whether it is a failure port, left open (a flow with one is not finished).
   */
  opened?: { step: string; port: string; fail: boolean }[];
  /** AFS-359 R1E4-5: who changed the wires. */
  wiresBy?: string[];
  /**
   * AFS-209: steps standing somewhere else than at the commit (a move is no change of a step's
   * fields), with who moved them, the most first.
   */
  moves?: { steps: number; by: string[] };
  /** AFS-209: the files Save adds with the flow (a sample's roles), by path. */
  files?: string[];
  /**
   * AFS-513: values of a draft an earlier version began: `back` went back to what the file says,
   * `ask` may be misread (`file`: what may be meant) and stay as they are until changed.
   */
  oldValues?: OldValues;
}

/**
 * AFS-359 R1E4-5: how many wire changes pair up as one wire sent elsewhere: a port whose wire was
 * removed and that has a new one.
 */
export function rewiredPairs(
  wires: readonly {
    kind: 'added' | 'removed';
    level: string;
    from: { node: string; port: string };
  }[],
): number {
  const ports = new Map<string, { added: number; removed: number }>();
  for (const w of wires) {
    const key = `${w.level} ${w.from.node} ${w.from.port}`;
    const n = ports.get(key) ?? { added: 0, removed: 0 };
    n[w.kind] += 1;
    ports.set(key, n);
  }
  let pairs = 0;
  for (const n of ports.values()) pairs += Math.min(n.added, n.removed);
  return pairs;
}

/**
 * AFS-369: the ports a draft's removed wires leave without a wire (a Disconnect, not a rewire), as
 * the draft has them, by step title.
 */
export function openedPorts(
  wires: readonly { kind: 'added' | 'removed'; from: { node: string; port: string } }[],
  doc: FlowDocument,
): { step: string; port: string; fail: boolean }[] {
  const model = buildModel(doc);
  const wired = new Set(
    [...model.edges.values()].map(({ edge }) => `${edge.from.node} ${edge.from.port}`),
  );
  const seen = new Set<string>();
  const out: { step: string; port: string; fail: boolean }[] = [];
  for (const w of wires) {
    const key = `${w.from.node} ${w.from.port}`;
    const step = model.nodes.get(w.from.node)?.node;
    // A step taken out takes its wires with it: that is its own change.
    if (w.kind !== 'removed' || !step || wired.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push({ step: step.title, port: w.from.port, fail: isFailPort(w.from.port) });
  }
  return out;
}

type At = { x: number; y: number } | undefined;

/**
 * AFS-209: where each step stands, by its id (the top level's layout, or its subflow's; undefined
 * for a step the canvas places itself).
 */
function positions(doc: FlowDocument): Map<string, At> {
  const model = buildModel(doc);
  const out = new Map<string, At>();
  for (const [id, { level }] of model.nodes) {
    const at =
      level === ROOT ? doc.layout?.[id] : model.nodes.get(level)?.node.subflow?.layout?.[id];
    out.set(id, at ? { x: at.x, y: at.y } : undefined);
  }
  return out;
}

/**
 * AFS-285: where the canvas showed each step of `doc`: its stored position, or for a step it
 * places itself (and the New Flow template's Start and Done, which it shows laid out) the
 * position it drew it at, as the server's snapshot gives it.
 */
async function shownAt(doc: FlowDocument): Promise<Map<string, At>> {
  const out = positions(doc);
  const model = buildModel(doc);
  const shown = shownLayout(model);
  const placedBySelf = [...out].filter(
    ([id, at]) => !at || (shown !== doc.layout && doc.layout?.[id] && !shown?.[id]),
  );
  if (!placedBySelf.length) return out;
  const { auto } = await shownPositions(model);
  for (const [id] of placedBySelf) out.set(id, auto[id] ?? undefined);
  return out;
}

/** Positions as the canvas writes them: within a pixel is the same place (rounding, zoom). */
const samePlace = (p: At, q: At) =>
  p === q || (!!p && !!q && Math.abs(p.x - q.x) <= 1 && Math.abs(p.y - q.y) <= 1);

/**
 * AFS-209: the steps standing somewhere else in `b` than in `a` (both have them). AFS-285: a
 * step the canvas placed itself that gets the position it was drawn at is not moved: the canvas
 * writes those for every such step on the first edit (an added step, a drag of another one).
 */
async function movedSteps(a: FlowDocument, b: FlowDocument): Promise<string[]> {
  const now = positions(b);
  const stored = positions(a);
  if ([...now].every(([id, at]) => !stored.has(id) || samePlace(stored.get(id), at))) return [];
  const was = await shownAt(a);
  return [...now]
    .filter(
      ([id, at]) => was.has(id) && !samePlace(stored.get(id), at) && !samePlace(was.get(id), at),
    )
    .map(([id]) => id);
}

/** AFS-209: an edit of a discarded draft, kept to bring back with who made it. */
interface KeptEdit {
  revision: number;
  user_id: string | null;
  kind: FlowDraftEditTable['kind'];
  before_text: string;
  after_text: string;
  files_json: string | null;
  undone: number;
  at: string;
}

/** The titles of the steps of these versions, the first one's first. */
function titlesOf(...texts: string[]): Map<string, string> {
  const docs = texts.map((t) => parseFlow(t).doc).filter((d) => !!d);
  return new Map(
    docs
      .reverse()
      .flatMap((d) =>
        [...buildModel(d).nodes.values()].map(({ node }) => [node.id, node.title] as const),
      ),
  );
}

/** AFS-149: one side's value of a clashing place, in short; steps by their titles. */
function shortValue(value: unknown, titles: Map<string, string>): string | null {
  if (value === undefined || value === null) return null;
  // A designer that asks about a wire or a level by its ids.
  if (typeof value === 'object' && 'edge' in value) {
    const { from, to } = (value.edge ?? {}) as Record<'from' | 'to', { node?: string } | undefined>;
    const [a, z] = [from, to].map((end) => titles.get(end?.node ?? '') ?? 'a step');
    return `a wire from "${a}" to "${z}"`;
  }
  if (typeof value === 'string' && titles.has(value)) return `the step "${titles.get(value)}"`;
  const cut = (text: string) => (text.length > 160 ? `${text.slice(0, 159)}…` : text);
  if (typeof value === 'string') return cut(value);
  if (typeof value === 'object' && 'title' in value && typeof value.title === 'string')
    return `the step "${value.title}"`;
  return cut(JSON.stringify(value) ?? String(value));
}

export class Drafts {
  private readonly newId = createIdFactory();
  /** One change of a draft at a time on this server; the revision guards across servers. */
  private readonly queue = new Map<string, Promise<unknown>>();
  private readonly listeners = new Map<string, Set<(news: DraftNews) => void>>();

  /** AFS-151: what git said is at a path of a commit (`probe`). */
  private readonly seen = new Map<string, Promise<boolean>>();
  /** AFS-186: the flow at a commit, for whether a draft changes anything (`changed`). */
  private readonly bases = new Map<string, Promise<string | undefined>>();
  /** AFS-186: drafts discarded a moment ago, by their id, to bring back (`restore`). */
  private readonly discarded = new Map<
    string,
    {
      project: string;
      file: string;
      baseCommit: string;
      text: string;
      files: DraftFile[];
      at: number;
      /** AFS-209: its edits, so it comes back with who made each (co-authors, Ctrl+Z). */
      revision: number;
      edits: KeptEdit[];
      /** AFS-404: a role draft's map (role_json). */
      role: string | null;
      /** AFS-513: what the look at an earlier version's draft found (reads_json). */
      reads: string | null;
    }
  >();
  /**
   * AFS-209: drafts brought back (or merged into the flow's new draft), by the discarded one's id:
   * a second Bring back (another tab, another person) opens that draft instead of failing.
   */
  private readonly restored = new Map<string, { id: string; at: number }>();

  constructor(private readonly deps: { db: Db; git: Git; sync: ProjectSync; log: Logger }) {}

  private one<T>(id: string, work: () => Promise<T>): Promise<T> {
    const before = this.queue.get(id) ?? Promise.resolve();
    const run = before.catch(() => undefined).then(work);
    const tail = run.catch(() => undefined);
    this.queue.set(id, tail);
    void tail.then(() => {
      if (this.queue.get(id) === tail) this.queue.delete(id);
    });
    return run;
  }

  /** Tells the pages watching a draft on this server (the others read the revision). */
  subscribe(id: string, listener: (news: DraftNews) => void): () => void {
    const set = this.listeners.get(id) ?? new Set();
    set.add(listener);
    this.listeners.set(id, set);
    return () => {
      set.delete(listener);
      if (!set.size) this.listeners.delete(id);
    };
  }

  private tell(id: string, news: DraftNews): void {
    for (const l of this.listeners.get(id) ?? []) {
      try {
        l(news);
      } catch (e) {
        this.deps.log.warn({ err: e }, 'A draft listener failed');
      }
    }
  }

  private async editors(id: string): Promise<Editor[]> {
    const rows = await this.deps.db
      .selectFrom('flow_draft_edit')
      .innerJoin('user_account', 'user_account.id', 'flow_draft_edit.user_id')
      .select([
        'user_account.id',
        'user_account.login',
        'user_account.name',
        'flow_draft_edit.revision',
      ])
      .where('flow_draft_edit.draft_id', '=', id)
      .orderBy('flow_draft_edit.revision')
      .execute();
    const seen = new Map<string, Editor>();
    for (const r of rows)
      if (!seen.has(r.id)) seen.set(r.id, { id: r.id, login: r.login, name: r.name });
    return [...seen.values()];
  }

  private async row(id: string) {
    const row = await this.deps.db
      .selectFrom('flow_draft')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    return row && row.reads_json === null ? this.look(row) : row;
  }

  /**
   * AFS-513: a draft an earlier version began, before anything uses it: values that version misread
   * go back to what the file says (see oldValues.ts), and what was found is kept to tell.
   */
  private async look(row: Selectable<FlowDraftTable>): Promise<Selectable<FlowDraftTable>> {
    let { text, role_json } = row;
    let found: OldValues = {};
    const role = roleOf(row);
    if (role) {
      const again = await rereadRole(this.deps.git, row.project_id, row.base_commit, role).catch(
        () => undefined,
      );
      if (again) {
        ({ text, found } = putBackOldValues(row.text, again.base, role.base));
        role_json = JSON.stringify(again);
      } else if (row.revision) found = { unchecked: true };
    } else if (row.revision) {
      const base = await this.baseText(row);
      if (base !== undefined) ({ text, found } = putBackOldValues(row.text, base));
      else found = { unchecked: true };
    }
    const next = {
      text,
      role_json,
      reads_json: JSON.stringify(found),
      revision: text === row.text ? row.revision : row.revision + 1,
    };
    const done = await this.deps.db
      .updateTable('flow_draft')
      .set(next)
      .where('id', '=', row.id)
      .where('revision', '=', row.revision)
      .where('reads_json', 'is', null)
      .executeTakeFirst();
    if (Number(done.numUpdatedRows) === 1) {
      if (found.back || found.ask || found.unchecked)
        this.deps.log.info(
          { file: row.file, back: found.back?.length ?? 0, ask: found.ask?.length ?? 0 },
          'A draft of an earlier version was compared with its commit',
        );
      return { ...row, ...next };
    }
    // Looked at or changed at the same moment: as it is now.
    const now = await this.deps.db
      .selectFrom('flow_draft')
      .selectAll()
      .where('id', '=', row.id)
      .executeTakeFirst();
    return !now || now.reads_json !== null ? (now ?? { ...row, ...next }) : this.look(now);
  }

  /** AFS-513: a save writes no value that may be misread before the person was shown it. */
  private refuseUnseen(draft: { text: string; reads_json: string | null }): void {
    const { ask, unchecked } = stillThere(readsOf(draft), draft.text);
    if (!ask && !unchecked) return;
    throw new DraftError(
      'values',
      `This draft was begun in an earlier version, which read some values another way than Ansible. ${
        ask
          ? `Look at ${ask.map((v) => `${v.field}: ${v.had}${v.step ? ` in ${v.step}` : ''} (${v.file} may be meant)`).join('; ')}`
          : 'It can no longer be compared with its commit: look at the values it changes'
      }. Nothing is saved. Correct them, or save again to keep them as they are`,
    );
  }

  private async view(row: NonNullable<Awaited<ReturnType<Drafts['row']>>>): Promise<Draft> {
    return {
      id: row.id,
      project: row.project_id,
      file: row.file,
      baseCommit: row.base_commit,
      revision: row.revision,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      editors: await this.editors(row.id),
      ...(row.role_json ? { role: row.file } : {}),
    };
  }

  async get(id: string): Promise<Draft | undefined> {
    const row = await this.row(id);
    return row ? this.view(row) : undefined;
  }

  /** The draft's text and revision. */
  async text(id: string): Promise<{ text: string; revision: number; file: string } | undefined> {
    const row = await this.row(id);
    return row ? { text: row.text, revision: row.revision, file: row.file } : undefined;
  }

  /** The drafts of a project, for its pages (a flow with unsaved edits says so). */
  async list(projectId: string): Promise<Draft[]> {
    const rows = await this.deps.db
      .selectFrom('flow_draft')
      .selectAll()
      .where('project_id', '=', projectId)
      .orderBy('file')
      .execute();
    return Promise.all(rows.map((r) => this.view(r)));
  }

  /** The flow's draft, made from the project's commit when there is none yet. */
  async open(project: Project, file: string, by: Editor): Promise<Draft> {
    if (!FLOW_FILE.test(file)) throw new DraftError('invalid', 'Not a flow file');
    const found = await this.deps.db
      .selectFrom('flow_draft')
      .selectAll()
      .where('project_id', '=', project.id)
      .where('file', '=', file)
      .executeTakeFirst();
    if (found) return this.view(found);
    if (!project.commit) throw new DraftError('refused', 'The project has no commit yet');
    const bytes = await this.deps.git.read(project.id, project.commit, file);
    if (!bytes) throw new DraftError('not_found', 'The project has no such flow at its commit');
    // AFS-503: the draft is this text, and Save writes it back.
    if (!isUtf8(bytes)) throw new DraftError('refused', notUtf8([file]));
    const text = bytes.toString('utf8');
    const parsed = parseFlow(text);
    if (!parsed.doc)
      throw new DraftError(
        'refused',
        `The flow cannot be read: ${notReadable(text, parsed.errors).replace(/\.$/, '')}. Fix it in git`,
      );
    const at = now();
    const id = randomUUID();
    try {
      await this.deps.db
        .insertInto('flow_draft')
        .values({
          id,
          project_id: project.id,
          file,
          base_commit: project.commit,
          text,
          revision: 0,
          created_by: by.id,
          created_at: at,
          updated_at: at,
          role_json: null,
          reads_json: '{}',
        })
        .execute();
    } catch {
      // Someone opened it at the same moment: theirs is the one.
      return this.open(project, file, by);
    }
    return this.view((await this.row(id)) as NonNullable<Awaited<ReturnType<Drafts['row']>>>);
  }

  /**
   * AFS-404: the role's draft (`dir`, roles/<name>), made from the project's commit when there is
   * none yet: the role read as a flow. `notes`: what the reader says of a new one.
   */
  async openRole(project: Project, dir: string, by: Editor): Promise<Draft & { notes?: string[] }> {
    const found = await this.deps.db
      .selectFrom('flow_draft')
      .selectAll()
      .where('project_id', '=', project.id)
      .where('file', '=', dir)
      .executeTakeFirst();
    if (found) return this.view(found);
    if (!project.commit) throw new DraftError('refused', 'The project has no commit yet');
    let read: Awaited<ReturnType<typeof openRoleDraft>>;
    try {
      read = await openRoleDraft(this.deps.git, project.id, project.commit, dir);
    } catch (e) {
      if (e instanceof RoleRefusal) throw new DraftError('refused', e.message);
      throw e;
    }
    const at = now();
    const id = randomUUID();
    try {
      await this.deps.db
        .insertInto('flow_draft')
        .values({
          id,
          project_id: project.id,
          file: dir,
          base_commit: project.commit,
          text: read.text,
          revision: 0,
          created_by: by.id,
          created_at: at,
          updated_at: at,
          role_json: JSON.stringify(read.role),
          reads_json: '{}',
        })
        .execute();
    } catch {
      return this.openRole(project, dir, by);
    }
    const draft = await this.view(
      (await this.row(id)) as NonNullable<Awaited<ReturnType<Drafts['row']>>>,
    );
    return read.notes.length ? { ...draft, notes: read.notes } : draft;
  }

  /** Writes a new text for a draft at `revision`, and keeps the edit. */
  private async write(
    id: string,
    by: Editor,
    kind: FlowDraftEditTable['kind'],
    before: { text: string; revision: number },
    after: string,
    files?: DraftFile[],
    /** AFS-172: a redo keeps the person's other undos to redo; any new edit of theirs ends them. */
    redoing = false,
  ): Promise<number> {
    const revision = before.revision + 1;
    const at = now();
    await this.deps.db.transaction().execute(async (trx) => {
      const done = await trx
        .updateTable('flow_draft')
        .set({ text: after, revision, updated_at: at })
        .where('id', '=', id)
        .where('revision', '=', before.revision)
        .executeTakeFirst();
      if (Number(done.numUpdatedRows) !== 1)
        throw new DraftError('refused', 'The draft changed meanwhile: try again');
      await trx
        .insertInto('flow_draft_edit')
        .values({
          id: randomUUID(),
          draft_id: id,
          revision,
          user_id: by.id,
          kind,
          before_text: before.text,
          after_text: after,
          files_json: files?.length
            ? JSON.stringify(
                files.map((f) => ({ path: f.path, base64: f.bytes.toString('base64') })),
              )
            : null,
          undone: 0,
          at,
        })
        .execute();
      if (!redoing && kind !== 'undo' && kind !== 'undo-start')
        await trx
          .updateTable('flow_draft_edit')
          .set({ undone: 1 })
          .where('draft_id', '=', id)
          .where('user_id', '=', by.id)
          .where('kind', 'in', ['undo', 'undo-start'])
          .where('undone', '=', 0)
          .execute();
    });
    this.tell(id, {
      kind: 'edit',
      revision,
      by,
      nodes: changedNodes(before.text, after),
      ...changesOf(before.text, after),
    });
    return revision;
  }

  /** One of the designer's commands, on the draft as it is now. */
  async apply(
    id: string,
    by: Editor,
    command: FlowCommand,
    /** AFS-525: full module names, as the flow's image has them, for pasted Ansible tasks. */
    resolveModule?: PasteOptions['resolveModule'],
  ): Promise<{ revision: number; created?: string; pasted?: string[]; notes?: string[] }> {
    return this.one(id, async () => {
      const current = await this.text(id);
      if (!current) throw new DraftError('not_found', 'No such draft');
      let notes: string[] = [];
      let planned: ReturnType<typeof planCommand>;
      try {
        // A decision records who made it: the person, as the server knows them.
        let cmd =
          command.kind === 'setDecision' && !command.by ? { ...command, by: by.login } : command;
        if (cmd.kind === 'pasteNodes') {
          const source = await this.pasted(id, current.text, cmd.text, resolveModule);
          notes = source.notes;
          cmd = { ...cmd, text: source.text };
        }
        planned = planCommand(current.text, cmd, { newId: this.newId });
      } catch (e) {
        if (e instanceof CommandError || e instanceof Error)
          throw new DraftError('refused', (e as Error).message);
        throw e;
      }
      const extra = {
        ...(notes.length ? { notes: notes.slice(0, 40) } : {}),
        ...(planned.created ? { created: planned.created } : {}),
        ...(planned.pasted ? { pasted: planned.pasted } : {}),
      };
      if (planned.text === current.text) return { revision: current.revision, ...extra };
      const kind = command.kind === 'tidyUp' ? 'layout' : 'command';
      return { revision: await this.write(id, by, kind, current, planned.text), ...extra };
    });
  }

  /**
   * AFS-525: what a paste holds, as flow nodes: those of a flow as they are, Ansible tasks as the
   * designer imports them, with the roles of the repository at the draft's commit.
   */
  private async pasted(
    id: string,
    flow: string,
    text: string,
    resolveModule: PasteOptions['resolveModule'],
  ): Promise<{ text: string; notes: string[] }> {
    const draft = await this.get(id);
    const project = draft && (await this.projectOf(id));
    if (!project) throw new DraftError('not_found', 'No such draft');
    const io = repositoryIO(this.deps.git, project.id, draft.baseCommit);
    const doc = parseFlow(flow).doc as FlowDocument | undefined;
    const source = await pasteSource(text, {
      newId: this.newId,
      flowInputs: doc?.flow?.inputs ?? {},
      io,
      ...(resolveModule ? { resolveModule } : {}),
      layout: (level) => layoutLevel(level),
    });
    if (source.error !== undefined) throw new DraftError('refused', source.error);
    refuseDamaged(source.text, io);
    return source;
  }

  /**
   * AFS-126: the draft's flow replaced by one made from something (a sample, a playbook, an AWX
   * template), as one edit Ctrl+Z takes back. Only while the flow has no step: it never writes
   * over someone's work.
   */
  async replace(
    id: string,
    by: Editor,
    make: (current: string) => Promise<string | { text: string; files?: DraftFile[] }>,
  ): Promise<{ revision: number }> {
    return this.one(id, async () => {
      const current = await this.text(id);
      if (!current) throw new DraftError('not_found', 'No such draft');
      if (!hasNoSteps(current.text))
        throw new DraftError(
          'refused',
          'The flow has steps already: start from something only in an empty flow',
        );
      let made: Awaited<ReturnType<typeof make>>;
      try {
        made = await make(current.text);
      } catch (e) {
        throw new DraftError('refused', (e as Error).message);
      }
      const { text, files } = typeof made === 'string' ? { text: made, files: undefined } : made;
      // AFS-151: kind 'start', so its undo says what it took back as one thing (AFS-173: and the
      // files it brings, which are kept on the edit).
      return { revision: await this.write(id, by, 'start', current, text, files) };
    });
  }

  /** Tidy Up: the level laid out again, as one edit. */
  async tidy(id: string, by: Editor, level = ROOT): Promise<{ revision: number }> {
    const current = await this.text(id);
    const doc = current ? parseFlow(current.text).doc : undefined;
    const found = doc ? buildModel(doc).levels.get(level) : undefined;
    if (!found) throw new DraftError('not_found', 'No such level');
    return this.apply(id, by, {
      kind: 'tidyUp',
      positions: await layoutLevel(found).catch((e: Error) => {
        throw new DraftError('refused', `The steps could not be arranged: ${e.message}`);
      }),
    } as FlowCommand);
  }

  /**
   * Takes back the person's own last edit that is not taken back yet: the flow merged with the
   * version before it, so what others changed since stays. Refused when they changed the same
   * place.
   */
  async undo(
    id: string,
    by: Editor,
  ): Promise<{
    revision: number;
    steps: string[];
    nothing?: true;
    message?: string;
    /** AFS-151: a start from a sample or an import was taken back: what it was, and its steps. */
    started?: { what: string; steps: number };
    changes?: EditChange[];
    wires?: number;
    /** AFS-604: a newer change of the format was passed over: it stays. */
    formatStays?: true;
  }> {
    return this.one(id, async () => {
      const current = await this.text(id);
      if (!current) throw new DraftError('not_found', 'No such draft');
      const before = (revision?: number) =>
        this.deps.db
          .selectFrom('flow_draft_edit')
          .selectAll()
          .where('draft_id', '=', id)
          .where('user_id', '=', by.id)
          .where('undone', '=', 0)
          .where('kind', 'not in', ['undo', 'undo-start'])
          .$if(revision !== undefined, (q) => q.where('revision', '<', revision as number))
          .orderBy('revision', 'desc')
          .executeTakeFirst();
      let last = await before();
      // AFS-149: nothing to take back is an answer, not a refusal.
      if (!last)
        return {
          revision: current.revision,
          steps: [],
          nothing: true,
          message: 'Nothing of yours to undo in this draft',
        };
      // AFS-604: a format that stays is not in the way of what the person did before it.
      let stays: FormatStays | undefined;
      let text: string | undefined;
      while (text === undefined)
        try {
          text = takenBack(last, current.text);
        } catch (e) {
          if (!(e instanceof FormatStays)) throw e;
          stays ??= e;
          last = await before(last.revision);
          if (!last) throw stays;
        }
      const passed = stays ? { formatStays: true as const } : {};
      // AFS-172: an undo of a start says so, for its redo.
      const kind = last.kind === 'start' ? 'undo-start' : 'undo';
      const revision = await this.write(id, by, kind, current, text);
      await this.deps.db
        .updateTable('flow_draft_edit')
        .set({ undone: 1 })
        .where('id', '=', last.id)
        .execute();
      if (last.kind === 'start')
        return { revision, steps: [], started: startedFrom(last.after_text), ...passed };
      // AFS-136: what was taken back, by the steps' titles as they are again (none: a move).
      // AFS-186: and what it was (a note's text, the flow's goal), in the activity's words.
      return {
        revision,
        steps: stepTitles(last.before_text, last.after_text),
        ...changesOf(last.after_text, last.before_text),
        ...passed,
      };
    });
  }

  /**
   * AFS-172: brings back what the person's last undo took, while they made no other edit since:
   * the flow merged with the version before that undo, so what others changed since stays.
   * Refused when they changed the same place. A redo is an edit Ctrl+Z takes back again.
   */
  async redo(
    id: string,
    by: Editor,
  ): Promise<{
    revision: number;
    steps: string[];
    nothing?: true;
    message?: string;
    started?: { what: string; steps: number };
    changes?: EditChange[];
    wires?: number;
  }> {
    return this.one(id, async () => {
      const current = await this.text(id);
      if (!current) throw new DraftError('not_found', 'No such draft');
      const last = await this.deps.db
        .selectFrom('flow_draft_edit')
        .selectAll()
        .where('draft_id', '=', id)
        .where('user_id', '=', by.id)
        .where('undone', '=', 0)
        .where('kind', 'in', ['undo', 'undo-start'])
        .orderBy('revision', 'desc')
        .executeTakeFirst();
      if (!last)
        return {
          revision: current.revision,
          steps: [],
          nothing: true,
          message: 'Nothing of yours to redo in this draft',
        };
      const text = takenBack(last, current.text);
      const started = last.kind === 'undo-start';
      // AFS-173: a start brought back brings back the sample's files of the start its undo took.
      const files = started ? await this.startFiles(id, by, last.revision) : undefined;
      const revision = await this.write(
        id,
        by,
        started ? 'start' : 'redo',
        current,
        text,
        files,
        true,
      );
      await this.deps.db
        .updateTable('flow_draft_edit')
        .set({ undone: 1 })
        .where('id', '=', last.id)
        .execute();
      if (started) return { revision, steps: [], started: startedFrom(text) };
      return {
        revision,
        steps: stepTitles(last.before_text, last.after_text),
        ...changesOf(last.after_text, last.before_text),
      };
    });
  }

  /** AFS-503: the files the draft was read from that are not UTF-8: its text lost characters. */
  async lossyFiles(id: string): Promise<ReadonlySet<string>> {
    const draft = await this.row(id);
    if (!draft) return new Set();
    const { git } = this.deps;
    const role = roleOf(draft);
    if (role)
      return (await readRoleFiles(git, draft.project_id, draft.base_commit, role.dir)).lossy;
    const bytes = await git.read(draft.project_id, draft.base_commit, draft.file);
    return new Set(bytes && !isUtf8(bytes) ? [draft.file] : []);
  }

  /** A flow's draft opened before `open` refused a file that is not UTF-8 is not written. */
  private async refuseLossy(id: string): Promise<void> {
    const lossy = await this.lossyFiles(id);
    if (lossy.size) throw new DraftError('refused', notUtf8(lossy));
  }

  /**
   * AFS-403: the draft as a commit of its own, for a check run before it is saved: the flow as
   * the draft has it (and the files a start from a sample brings) on top of the commit the draft
   * began from. It moves no branch, publishes nothing and leaves the draft as it is; whoever asks
   * keeps the commit under a ref of the server's own. Not merged with what the branch got since:
   * the check runs what is being edited.
   */
  async asCommit(id: string, by: Editor): Promise<DevBundle & { file: string; base: string }> {
    const row = await this.row(id);
    if (!row) throw new DraftError('not_found', 'No such draft');
    const { git } = this.deps;
    await git.mayChange();
    return this.one(id, async () => {
      const draft = await this.row(id);
      if (!draft) throw new DraftError('not_found', 'No such draft');
      const base = draft.base_commit;
      const role = roleOf(draft);
      if (role) return this.roleAsCommit(draft, role, by);
      await this.refuseLossy(id);
      const adds: DraftFile[] = [];
      const there = new Map<string, Promise<boolean>>();
      for (const f of await this.files(id)) {
        const at = /^roles\/[^/]+/.exec(f.path)?.[0] ?? f.path;
        if (!there.has(at)) there.set(at, git.exists(draft.project_id, base, at));
        if (!(await there.get(at))) adds.push(f);
      }
      const commit = await git.commitChanges(draft.project_id, {
        parent: base,
        writes: [
          { path: draft.file, mode: '100644', bytes: Buffer.from(draft.text, 'utf8') },
          ...adds.map((f) => ({ path: f.path, mode: '100644', bytes: f.bytes })),
        ],
        removes: [],
        author: { name: by.name, email: `${by.login}@users.ansible-flow-server` },
        message: `Draft of ${draft.file}, for a check run (not saved)\n`,
      });
      const kept = await addDevCommit(this.deps.db, git, {
        project: draft.project_id,
        commit,
        by,
        keepHours: DRAFT_CHECK_HOURS,
      });
      this.deps.log.info(
        { file: draft.file, commit: commit.slice(0, 12), by: by.login },
        'Draft kept as a commit for a check run',
      );
      return { ...kept, file: draft.file, base };
    });
  }

  /**
   * AFS-404: a role draft for a check run: its role files as Save would write them (onto the
   * commit it began from) and a flow of one step that runs the role, which the run runs in place
   * of the operation's flow.
   */
  private async roleAsCommit(
    draft: NonNullable<Awaited<ReturnType<Drafts['row']>>>,
    role: RoleDraft,
    by: Editor,
  ): Promise<DevBundle & { file: string; base: string }> {
    const { git } = this.deps;
    const base = draft.base_commit;
    let writes: { path: string; text: string }[];
    try {
      writes = await roleWrites(git, draft.project_id, base, base, role, draft.text);
    } catch (e) {
      if (e instanceof RoleRefusal) throw new DraftError('refused', e.message);
      throw e;
    }
    const flow = await roleCheckFlow(role.dir);
    const commit = await git.commitChanges(draft.project_id, {
      parent: base,
      writes: [...writes, flow].map((w) => ({
        path: w.path,
        mode: '100644',
        bytes: Buffer.from(w.text, 'utf8'),
      })),
      removes: [],
      author: { name: by.name, email: `${by.login}@users.ansible-flow-server` },
      message: `Draft of role ${roleName(role.dir)}, for a check run (not saved)\n`,
    });
    const kept = await addDevCommit(this.deps.db, git, {
      project: draft.project_id,
      commit,
      by,
      keepHours: DRAFT_CHECK_HOURS,
      flowFile: flow.path,
    });
    this.deps.log.info(
      { file: draft.file, commit: commit.slice(0, 12), by: by.login },
      'Role draft kept as a commit for a check run',
    );
    return { ...kept, file: flow.path, base };
  }

  /**
   * One commit on the project's branch with the draft's flow. When the branch moved since the
   * draft began, the draft is merged onto it first; conflicts refuse the save unless `force`
   * (the draft's side at each).
   */
  async save(
    id: string,
    by: Editor & { email?: string | null },
    options: {
      message?: string;
      force?: boolean;
      /** AFS-149: per clashing place (by its id), whose side to keep; the draft's when not given. */
      choices?: Record<string, 'draft' | 'branch'>;
      /**
       * AFS-186: the draft's revision the choices were made at. Changed since (someone edited a
       * place shown), the save is refused with the places as they are now, to choose again.
       */
      seen?: number;
      /** AFS-506: the person knows the flow is gone from the branch: the save puts it back. */
      putBack?: boolean;
      /** AFS-513: the person was shown the values an earlier version may have misread. */
      seenValues?: boolean;
    } = {},
  ): Promise<{
    commit: string;
    unchanged?: boolean;
    coAuthors?: string[];
    added?: string[];
    /** AFD-561: comments of the draft or the branch that found no place in the merged flow. */
    leftOut?: string[];
  }> {
    const row = await this.row(id);
    if (!row) throw new DraftError('not_found', 'No such draft');
    const { git, sync } = this.deps;
    return sync.changing(row.project_id, () =>
      this.one(id, async () => {
        const draft = await this.row(id);
        if (!draft) throw new DraftError('not_found', 'No such draft');
        const project = await sync.refresh(draft.project_id);
        if (!project?.commit)
          throw new DraftError('refused', 'The project has no commit to save onto');
        const head = project.commit;
        if (!options.seenValues) this.refuseUnseen(draft);
        const role = roleOf(draft);
        if (role) return this.saveRole(draft, project, head, role, by, options.message);
        const headBytes = await git.read(project.id, head, draft.file);
        // AFS-506: deleted or renamed since the draft began. The edits are not lost: the save
        // makes the file again, once the person was told that it does.
        if (!headBytes && !options.putBack)
          throw new DraftError(
            'gone',
            `${draft.file} is gone from ${project.gitRef}: it was deleted or renamed since this draft began. Nothing is saved. Save again to put it back with the draft's edits, or discard the draft`,
          );
        if (headBytes && !isUtf8(headBytes)) throw new DraftError('refused', notUtf8([draft.file]));
        await this.refuseLossy(id);
        const headText = headBytes?.toString('utf8');
        let text = draft.text;
        let leftOut: string[] = [];
        if (headText !== undefined && head !== draft.base_commit) {
          const base = (await git.read(project.id, draft.base_commit, draft.file))?.toString(
            'utf8',
          );
          const choices = Object.fromEntries(
            Object.entries(options.choices ?? {}).map(([c, side]) => [
              c,
              side === 'branch' ? ('theirs' as const) : ('ours' as const),
            ]),
          );
          const merged =
            base !== undefined ? mergeFlowTexts(base, draft.text, headText, choices) : undefined;
          if (base === undefined || merged?.kind !== 'merged')
            throw new DraftError(
              'refused',
              'The branch changed this flow in a way that cannot be merged',
            );
          // AFS-149: a place with a side chosen is settled; any other refuses unless forced.
          const open = merged.merge.conflicts.filter((c) => !options.choices?.[c.id]);
          const titles = titlesOf(draft.text, headText, base);
          const clashes = merged.merge.conflicts.map((c) => ({
            id: c.id,
            label: c.label,
            draft: shortValue(c.ours, titles),
            branch: shortValue(c.theirs, titles),
          }));
          const breaksIt = (after: string) => [
            ...newErrors(draft.text, headText, after),
            ...wiresLeftOut(base, draft.text, headText, after, merged.merge.conflicts),
          ];
          // AFD-561: no answer to the clashes makes a whole flow: nothing to ask.
          if (open.length && !options.force) {
            const answers = (['ours', 'theirs'] as const).map((side) => {
              const all = Object.fromEntries(clashes.map((c) => [c.id, side]));
              const m = mergeFlowTexts(base, draft.text, headText, all);
              return m.kind === 'merged' ? breaksIt(m.text) : [];
            });
            if (answers.every((errors) => errors.length)) throw breaks(answers[0] ?? []);
          }
          if (open.length && !options.force)
            throw new DraftError(
              'conflict',
              'The branch changed the same places since the draft began',
              clashes,
              draft.revision,
            );
          // AFS-186: the choices were made on values someone has changed since: chosen again.
          if (
            options.choices &&
            options.seen !== undefined &&
            options.seen !== draft.revision &&
            clashes.length
          )
            throw new DraftError(
              'conflict',
              'The draft changed while you chose: check the values again',
              clashes,
              draft.revision,
            );
          // AFD-561: only one side touched the file: that side, byte for byte.
          text = headText === base ? draft.text : draft.text === base ? headText : merged.text;
          leftOut = commentsLeftOut(base, draft.text, headText, text);
          // A designer that does not say `lost` keeps only the draft's comments, which are mostly
          // the base's. What someone wrote since is in the branch: written over that one instead.
          if (leftOut.length && !Object.hasOwn(merged, 'lost'))
            try {
              const over = writeMergedFlow(headText, merged.merge.doc);
              const without = commentsLeftOut(base, draft.text, headText, over);
              if (without.length < leftOut.length) [text, leftOut] = [over, without];
            } catch {
              // An anchor in the way: as merged, and what is missing is said.
            }
          text = testedAsMerged([draft.text, headText], text);
          const broken = breaksIt(text);
          if (broken.length) throw breaks(broken);
        }
        // AFS-173: what a start from a sample brings, but never over what the branch has (it may
        // have come since the start): a role there already keeps its own whole folder.
        const adds: DraftFile[] = [];
        const there = new Map<string, Promise<boolean>>();
        for (const f of await this.files(id)) {
          const at = /^roles\/[^/]+/.exec(f.path)?.[0] ?? f.path;
          if (!there.has(at)) there.set(at, git.exists(project.id, head, at));
          if (!(await there.get(at))) adds.push(f);
        }
        if (text === headText && !adds.length) {
          await this.drop(id);
          this.tell(id, { kind: 'saved', commit: head, by, coAuthors: [] });
          return { commit: head, unchanged: true, ...(leftOut.length ? { leftOut } : {}) };
        }
        // AFS-171: a save that changes the flow moves flow.version on once from the branch's, as a
        // save in VS Code does (ADR-0006): a run then names the version it ran, and the badge moves.
        const before =
          headText ??
          (await git.read(project.id, draft.base_commit, draft.file))?.toString('utf8') ??
          text;
        const bumped = planSave(text, undefined, before);
        if (bumped.edits.length) text = applyEdits(text, bumped.edits);
        const { commit, coAuthors } = await this.commitSave(draft, project, head, by, {
          message: options.message,
          named: parseFlow(text).doc?.flow?.name?.trim() || draft.file,
          writes: [
            { path: draft.file, text },
            ...adds.map((f) => ({ path: f.path, bytes: f.bytes })),
          ],
        });
        return {
          commit,
          coAuthors,
          ...(adds.length ? { added: adds.map((f) => f.path) } : {}),
          ...(leftOut.length ? { leftOut } : {}),
        };
      }),
    );
  }

  /**
   * The commit of a save: one commit on the branch by the saver, with the draft's other editors as
   * co-authors, pushed through this server; the draft is dropped.
   */
  private async commitSave(
    draft: NonNullable<Awaited<ReturnType<Drafts['row']>>>,
    project: Project,
    head: string,
    by: Editor & { email?: string | null },
    what: {
      message?: string;
      /** The flow's title (or the role's), for the default message. */
      named: string;
      writes: ({ path: string; text: string } | { path: string; bytes: Buffer })[];
    },
  ): Promise<{ commit: string; coAuthors: string[] }> {
    const { git, sync } = this.deps;
    const id = draft.id;
    const editors = await this.editors(id);
    const people = await this.deps.db
      .selectFrom('user_account')
      .select(['id', 'name', 'login', 'email'])
      .where('id', 'in', [by.id, ...editors.map((e) => e.id)])
      .execute();
    const mail = (p?: { login: string; email: string | null }) =>
      p?.email ?? `${p?.login ?? 'someone'}@users.ansible-flow-server`;
    const me = people.find((p) => p.id === by.id);
    const others = editors
      .filter((e) => e.id !== by.id)
      .map((e) => people.find((p) => p.id === e.id))
      .filter((p): p is NonNullable<typeof p> => !!p);
    const subject = what.message?.trim() || `Edit ${what.named} in Ansible Flow Server`;
    const trailers = others.map((p) => `Co-authored-by: ${p.name} <${mail(p)}>`);
    const message = `${subject}\n${trailers.length ? `\n${trailers.join('\n')}\n` : ''}`;
    const author = {
      name: me?.name ?? by.name,
      email: mail(me ?? { login: by.login, email: null }),
    };
    const only = what.writes.length === 1 ? what.writes[0] : undefined;
    const commit =
      only && 'text' in only
        ? await git.commitFile(project.id, {
            parent: head,
            path: only.path,
            text: only.text,
            author,
            message,
          })
        : await git.commitChanges(project.id, {
            parent: head,
            writes: what.writes.map((w) => ({
              path: w.path,
              mode: '100644',
              bytes: 'text' in w ? Buffer.from(w.text, 'utf8') : w.bytes,
            })),
            removes: [],
            author,
            message,
          });
    await git.publish(
      project.id,
      project.gitRef,
      head,
      commit,
      project.gitUrl ? { url: project.gitUrl, auth: await sync.auth(project) } : undefined,
    );
    // AFS-136: a save is a push through this server, listed with the others.
    await sync.landed(
      project,
      { ref: project.gitRef, from: head, to: commit },
      { id: by.id, login: by.login },
      'save',
    );
    await this.drop(id);
    const coAuthors = others.map((p) => p.name);
    this.tell(id, { kind: 'saved', commit, by, coAuthors });
    this.deps.log.info(
      { project: project.key, file: draft.file, commit: commit.slice(0, 12), by: by.login },
      'Draft saved',
    );
    return { commit, coAuthors };
  }

  /**
   * AFS-404: a role draft's save: the role's files patched where the draft changed them, merged
   * with what the branch changed in them since (see roleWrites), in one commit.
   */
  private async saveRole(
    draft: NonNullable<Awaited<ReturnType<Drafts['row']>>>,
    project: Project,
    head: string,
    role: RoleDraft,
    by: Editor & { email?: string | null },
    message?: string,
  ): Promise<{ commit: string; unchanged?: boolean; coAuthors?: string[] }> {
    let writes: { path: string; text: string }[];
    try {
      writes = await roleWrites(
        this.deps.git,
        project.id,
        draft.base_commit,
        head,
        role,
        draft.text,
      );
    } catch (e) {
      if (e instanceof RoleRefusal) throw new DraftError('refused', e.message);
      throw e;
    }
    if (!writes.length) {
      await this.drop(draft.id);
      this.tell(draft.id, { kind: 'saved', commit: head, by, coAuthors: [] });
      return { commit: head, unchanged: true };
    }
    return this.commitSave(draft, project, head, by, {
      message,
      named: `role ${roleName(role.dir)}`,
      writes,
    });
  }

  async discard(id: string, by: Editor, tab?: string): Promise<void> {
    await this.one(id, async () => {
      const row = await this.row(id);
      if (!row) throw new DraftError('not_found', 'No such draft');
      // AFS-186: what was discarded can be brought back for a while.
      const files = await this.files(id);
      const edits = await this.deps.db
        .selectFrom('flow_draft_edit')
        .select([
          'revision',
          'user_id',
          'kind',
          'before_text',
          'after_text',
          'files_json',
          'undone',
          'at',
        ])
        .where('draft_id', '=', id)
        .orderBy('revision')
        .execute();
      const at = Date.now();
      for (const [key, d] of this.discarded)
        if (at - d.at > KEEP_DISCARDED_MS) this.discarded.delete(key);
      for (const [key, d] of this.restored)
        if (at - d.at > KEEP_DISCARDED_MS) this.restored.delete(key);
      this.discarded.set(id, {
        project: row.project_id,
        file: row.file,
        baseCommit: row.base_commit,
        text: row.text,
        files,
        at,
        revision: row.revision,
        edits,
        role: row.role_json,
        reads: row.reads_json,
      });
      await this.drop(id);
    });
    this.tell(id, { kind: 'discarded', by, ...(tab ? { tab } : {}) });
  }

  /**
   * AFS-186: a draft discarded a moment ago, back as a new draft of the same flow at the same
   * commit, with the text it had. AFS-209: with its own edits (who made each: co-authors and Ctrl+Z
   * stay theirs). When the flow has a new draft already (someone discarded and began again), the
   * discarded edits are merged into it as one edit by the person bringing them back; where both
   * changed the same place the new draft's value stays, and `kept` names those places. Brought
   * back once, asked again (another tab, another person), it answers the draft it went to.
   */
  async restore(
    id: string,
    by: Editor,
    of: { project: string; file: string },
  ): Promise<Draft & { merged?: boolean; kept?: string[] }> {
    const kept = this.discarded.get(id);
    if (
      !kept ||
      kept.project !== of.project ||
      kept.file !== of.file ||
      Date.now() - kept.at > KEEP_DISCARDED_MS
    ) {
      const went = this.restored.get(id);
      const row = went ? await this.row(went.id) : undefined;
      if (row && row.project_id === of.project && row.file === of.file) return this.view(row);
      throw new DraftError(
        'not_found',
        `The discarded draft is no longer kept (it is kept for ${KEEP_DISCARDED_MS / 60_000} minutes)`,
      );
    }
    const base = await this.baseText({
      project_id: kept.project,
      base_commit: kept.baseCommit,
      file: kept.file,
      role_json: kept.role,
    });
    if (base === undefined)
      throw new DraftError('refused', 'The commit the draft began at is gone');
    const there = await this.deps.db
      .selectFrom('flow_draft')
      .select('id')
      .where('project_id', '=', kept.project)
      .where('file', '=', kept.file)
      .executeTakeFirst();
    // AFS-404: a role's new draft read the role again, with other step IDs: nothing to merge into.
    if (there && kept.role)
      throw new DraftError('refused', 'The role has a new draft already: open that one');
    if (there) return this.mergeInto(there.id, id, kept, base, by);
    const at = now();
    const fresh = randomUUID();
    await this.deps.db.transaction().execute(async (trx) => {
      await trx
        .insertInto('flow_draft')
        .values({
          id: fresh,
          project_id: kept.project,
          file: kept.file,
          base_commit: kept.baseCommit,
          text: kept.edits.length ? kept.text : base,
          revision: kept.edits.length ? kept.revision : 0,
          created_by: by.id,
          created_at: at,
          updated_at: at,
          role_json: kept.role,
          reads_json: kept.reads,
        })
        .execute();
      if (kept.edits.length)
        await trx
          .insertInto('flow_draft_edit')
          .values(kept.edits.map((e) => ({ ...e, id: randomUUID(), draft_id: fresh })))
          .execute();
    });
    this.discarded.delete(id);
    this.restored.set(id, { id: fresh, at: Date.now() });
    // Kept without edits (none were kept): its text comes back as one edit by this person.
    if (!kept.edits.length && (kept.text !== base || kept.files.length))
      await this.one(fresh, () =>
        this.write(
          fresh,
          by,
          kept.files.length ? 'start' : 'command',
          { text: base, revision: 0 },
          kept.text,
          kept.files,
        ),
      );
    return this.view((await this.row(fresh)) as NonNullable<Awaited<ReturnType<Drafts['row']>>>);
  }

  /** AFS-209: a discarded draft's edits, merged into the flow's new draft (see `restore`). */
  private async mergeInto(
    target: string,
    id: string,
    kept: { text: string; files: DraftFile[] },
    base: string,
    by: Editor,
  ): Promise<Draft & { merged: boolean; kept?: string[] }> {
    const clashes = await this.one(target, async () => {
      const current = await this.text(target);
      if (!current)
        throw new DraftError('refused', 'The flow has a new draft already: open that one');
      const [b, ours, theirs] = [base, current.text, kept.text].map((t) => parseFlow(t).doc);
      if (!b || !ours || !theirs)
        throw new DraftError('refused', 'The discarded draft cannot be merged into the new one');
      // The new draft's side at each clash: what people did since is not written over.
      const merged = mergeFlows(b, ours, theirs);
      const text = testedAsMerged(
        [current.text, kept.text],
        writeMergedFlow(current.text, merged.doc),
      );
      const broken = [
        ...newErrors(current.text, kept.text, text),
        ...wiresLeftOut(base, current.text, kept.text, text, merged.conflicts),
      ];
      if (broken.length)
        throw new DraftError(
          'refused',
          `The discarded draft cannot be brought into the new one, the two together break the flow: ${broken.slice(0, 5).join('; ')}. Save or discard the new draft first, then bring the other back (it is kept for ${KEEP_DISCARDED_MS / 60_000} minutes)`,
        );
      if (text !== current.text || kept.files.length)
        await this.write(
          target,
          by,
          kept.files.length ? 'start' : 'command',
          current,
          text,
          kept.files.length ? kept.files : undefined,
        );
      return merged.conflicts.map((c) => fieldWords(c.label));
    });
    this.discarded.delete(id);
    this.restored.set(id, { id: target, at: Date.now() });
    const row = await this.row(target);
    if (!row) throw new DraftError('not_found', 'No such draft');
    return {
      ...(await this.view(row)),
      merged: true,
      ...(clashes.length ? { kept: clashes } : {}),
    };
  }

  /** AFS-186: the flow at the draft's base commit, read once per commit and file. */
  private baseText(row: {
    project_id: string;
    base_commit: string;
    file: string;
    role_json?: string | null;
  }): Promise<string | undefined> {
    // AFS-404: a role draft's flow is no file of the commit: it is the role as first read.
    const role = row.role_json ? roleOf({ role_json: row.role_json }) : undefined;
    if (role) return Promise.resolve(role.base);
    const key = `${row.project_id}:${row.base_commit}:${row.file}`;
    let found = this.bases.get(key);
    if (!found) {
      found = this.deps.git
        .read(row.project_id, row.base_commit, row.file)
        .then((b) => b?.toString('utf8'));
      if (this.bases.size > 500) this.bases.clear();
      this.bases.set(key, found);
    }
    return found;
  }

  /**
   * AFS-186: whether the draft changes anything against the commit it began at (an edit and its
   * undo change nothing): Save has nothing to make then, and leaving it drops it.
   */
  async changed(id: string): Promise<boolean> {
    const row = await this.row(id);
    if (!row || row.revision === 0) return false;
    if ((await this.files(id)).length) return true;
    return row.text !== (await this.baseText(row));
  }

  /** AFS-186: what the draft changes, and who changed each place (see DraftSummary). */
  async summary(id: string): Promise<DraftSummary | undefined> {
    const row = await this.row(id);
    if (!row) return undefined;
    const base = await this.baseText(row);
    const added = (await this.files(id)).map((f) => f.path);
    const files = added.length > 0;
    const reads = stillThere(readsOf(row), row.text);
    const withFiles = {
      ...(files ? { files: added } : {}),
      ...(Object.keys(reads).length ? { oldValues: reads } : {}),
    };
    const a = base === undefined ? undefined : parseFlow(base).doc;
    const b = parseFlow(row.text).doc;
    if (!a || !b || row.text === base)
      return { changed: files, changes: [], wires: 0, ...withFiles };
    const diff = diffFlows(a, b);
    // Who touched each step or note: the edits not taken back (an undo is not a change of its own).
    const edits = await this.deps.db
      .selectFrom('flow_draft_edit')
      .innerJoin('user_account', 'user_account.id', 'flow_draft_edit.user_id')
      .select(['user_account.name', 'flow_draft_edit.before_text', 'flow_draft_edit.after_text'])
      .where('flow_draft_edit.draft_id', '=', id)
      .where('flow_draft_edit.undone', '=', 0)
      .where('flow_draft_edit.kind', 'not in', ['undo', 'undo-start'])
      .orderBy('flow_draft_edit.revision')
      .execute();
    const who = new Map<string, Set<string>>();
    const flowBy = new Set<string>();
    const wiresBy = new Set<string>();
    // AFS-209: the steps that stand elsewhere now, and which of them each person moved.
    const moved = new Set(await movedSteps(a, b));
    const movers = new Map<string, Set<string>>();
    for (const e of edits) {
      const x = parseFlow(e.before_text).doc;
      const y = parseFlow(e.after_text).doc;
      if (!x || !y) continue;
      for (const step of await movedSteps(x, y))
        if (moved.has(step)) movers.set(e.name, (movers.get(e.name) ?? new Set()).add(step));
      const d = diffFlows(x, y);
      for (const c of [...d.nodes, ...d.annotations]) {
        const set = who.get(c.id) ?? new Set<string>();
        set.add(e.name);
        who.set(c.id, set);
      }
      if (d.flow.length || d.wires.length) flowBy.add(e.name);
      if (d.wires.length) wiresBy.add(e.name);
    }
    const anyone = [...new Set(edits.map((e) => e.name))];
    const by = (place?: string) => {
      const found = [...(place ? (who.get(place) ?? []) : flowBy)];
      return found.length ? found : anyone;
    };
    const fields = (c: { kind: string; fields: { field: string }[] }) =>
      c.kind === 'changed' ? c.fields.map((f) => f.field) : [];
    const changes: DraftSummary['changes'] = [
      ...diff.nodes.map((n) => ({
        step: n.title,
        kind: n.kind,
        fields: fields(n),
        ...wasOf(n),
        by: by(n.id),
      })),
      ...diff.annotations.map((n) => ({
        note: n.label || n.annotation,
        kind: n.kind,
        fields: fields(n),
        by: by(n.id),
      })),
      ...(diff.flow.length
        ? [{ kind: 'changed' as const, fields: diff.flow.map((f) => f.field), by: by() }]
        : []),
    ];
    const moves = moved.size
      ? {
          steps: moved.size,
          by: [...movers].sort((p, q) => q[1].size - p[1].size).map(([name]) => name),
        }
      : undefined;
    const rewired = rewiredPairs(diff.wires);
    const opened = openedPorts(diff.wires, b);
    return {
      changed: true,
      changes,
      wires: diff.wires.length,
      ...(rewired ? { rewired } : {}),
      ...(opened.length ? { opened } : {}),
      ...(diff.wires.length ? { wiresBy: wiresBy.size ? [...wiresBy] : anyone } : {}),
      ...(moves ? { moves } : {}),
      ...withFiles,
    };
  }

  private async drop(id: string): Promise<void> {
    await this.deps.db.deleteFrom('flow_draft_edit').where('draft_id', '=', id).execute();
    await this.deps.db.deleteFrom('flow_draft').where('id', '=', id).execute();
  }

  /** AFS-173: the files of the person's last start taken back before `revision` (for its redo). */
  private async startFiles(
    id: string,
    by: Editor,
    revision: number,
  ): Promise<DraftFile[] | undefined> {
    const row = await this.deps.db
      .selectFrom('flow_draft_edit')
      .select('files_json')
      .where('draft_id', '=', id)
      .where('user_id', '=', by.id)
      .where('kind', '=', 'start')
      .where('undone', '=', 1)
      .where('revision', '<', revision)
      .orderBy('revision', 'desc')
      .executeTakeFirst();
    if (!row?.files_json) return undefined;
    return (JSON.parse(row.files_json) as { path: string; base64: string }[]).map((f) => ({
      path: f.path,
      bytes: Buffer.from(f.base64, 'base64'),
    }));
  }

  /**
   * AFS-173: the files a start from a sample brings, from its edit while it is not taken back;
   * Save commits them with the flow.
   */
  async files(id: string): Promise<DraftFile[]> {
    const rows = await this.deps.db
      .selectFrom('flow_draft_edit')
      .select('files_json')
      .where('draft_id', '=', id)
      .where('kind', '=', 'start')
      .where('undone', '=', 0)
      .where('files_json', 'is not', null)
      .orderBy('revision')
      .execute();
    const out = new Map<string, DraftFile>();
    for (const r of rows)
      for (const f of JSON.parse(r.files_json as string) as { path: string; base64: string }[])
        out.set(f.path, { path: f.path, bytes: Buffer.from(f.base64, 'base64') });
    return [...out.values()];
  }

  /**
   * AFS-151: what the draft's base commit has, for the designer's findings (roles); AFS-173: and
   * the files the draft adds on Save.
   */
  async probe(id: string): Promise<((path: string) => Promise<boolean>) | undefined> {
    const row = await this.row(id);
    if (!row) return undefined;
    const adds = (await this.files(id)).map((f) => f.path);
    const added = (path: string) => adds.some((p) => p === path || p.startsWith(`${path}/`));
    // A commit does not change: each path is asked of git once (snapshots are made per edit).
    return async (path) => {
      if (added(path)) return true;
      const key = `${row.project_id}:${row.base_commit}:${path}`;
      let found = this.seen.get(key);
      if (!found) {
        found = this.deps.git.exists(row.project_id, row.base_commit, path);
        if (this.seen.size > 5000) this.seen.clear();
        this.seen.set(key, found);
      }
      return found;
    };
  }

  /** The draft's project, for the routes' checks. */
  async projectOf(id: string): Promise<Project | undefined> {
    const row = await this.row(id);
    return row ? getProject(this.deps.db, row.project_id) : undefined;
  }
}
