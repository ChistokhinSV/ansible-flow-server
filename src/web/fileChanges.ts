// AFS-500, AFS-501, AFS-502: the changes to a project's files not saved yet, per branch. This tab
// holds them in memory; the browser's storage has a copy, for a reload and for the other tabs of
// the branch. A set that does not fit in storage is kept whole here and said to be at risk, and
// the text this tab typed stays its own until the person decides, whatever another tab does.
import type { FileChange } from './api';

export interface ChangeSet {
  /** The commit of the branch when the first change was made. */
  base?: string;
  changes: FileChange[];
  /**
   * AFS-232: the files a Save was refused over (the branch changed them since `base`) and the
   * branch's commit then. Once no change touches them, the change set begins at `head`.
   */
  conflict?: { files: string[]; head?: string };
}

const PREFIX = 'afs.files.';
/** More than any browser keeps for a site: not worth writing out to be refused. */
const NEVER_FITS = 12_000_000;

function parse(raw: string | null): ChangeSet {
  try {
    const parsed = raw ? (JSON.parse(raw) as ChangeSet) : undefined;
    return parsed && Array.isArray(parsed.changes) ? parsed : { changes: [] };
  } catch {
    return { changes: [] };
  }
}

const same = (a: FileChange, b: FileChange) => JSON.stringify(a) === JSON.stringify(b);

/** Those of `changes` that are not in `others`. */
function without(changes: readonly FileChange[], others: readonly FileChange[]): FileChange[] {
  const gone = new Set(others.map((c) => JSON.stringify(c)));
  return changes.filter((c) => !gone.has(JSON.stringify(c)));
}

/**
 * AFS-452: the change set once a save of `sent` is made: the changes another tab added meanwhile
 * stay, with the base they were made on, so Save says when they touch what this save changed.
 */
function afterSave(stored: ChangeSet, sent: readonly FileChange[]): ChangeSet {
  const changes = without(stored.changes, sent);
  return changes.length ? { ...stored, changes } : { changes: [] };
}

/** AFS-457: the text a set writes into a file (undefined when it writes none there). */
function writeText(set: ChangeSet, path: string): string | undefined {
  for (let i = set.changes.length - 1; i >= 0; i--) {
    const c = set.changes[i];
    if (c?.op === 'write' && c.path === path) return c.text;
  }
  return undefined;
}

/**
 * AFS-506: a change with the commit it is made on (`at`, the branch as the page shows it), said
 * when the change set began at another: a Save holds it against what the branch got since then only.
 */
export function madeOn(set: ChangeSet, c: FileChange, at?: string): FileChange {
  return at && set.base && at !== set.base ? { ...c, base: at } : c;
}

/** Whether a change moves, deletes or unpacks something at, above or below `path`. */
function carries(c: FileChange, path: string): boolean {
  if (c.op === 'write') return false;
  return (c.op === 'move' ? [c.from, c.to] : [c.path]).some(
    (p) => p === '' || p === path || path.startsWith(`${p}/`) || p.startsWith(`${path}/`),
  );
}

/** The set with `text` written into `path`, in place of the text it wrote there. */
function withText(set: ChangeSet, path: string, text: string, base?: string): ChangeSet {
  // AFS-506: a text written before the file was moved away is the moved file's: it stays.
  const from = set.changes.findLastIndex((c) => carries(c, path)) + 1;
  const old = (c: FileChange, i: number) =>
    i >= from && c.op === 'write' && c.path === path && c.text !== undefined;
  const was = set.changes.findLast(old);
  const start = set.base ?? base;
  const now: FileChange = { op: 'write', path, text };
  return {
    ...set,
    ...(start ? { base: start } : {}),
    changes: [
      ...set.changes.filter((c, i) => !old(c, i)),
      // Text typed on goes on from the commit the text before it was made on.
      was ? { ...now, ...(was.base ? { base: was.base } : {}) } : madeOn(set, now, base),
    ],
  };
}

/**
 * What another tab did to the stored copy (`before` to `after`), done to this tab's fuller set:
 * what it added is added, what it saved or took back goes.
 */
function merged(own: ChangeSet, before: ChangeSet, after: ChangeSet): ChangeSet {
  const added = without(without(after.changes, before.changes), own.changes);
  const texts = new Set(
    added.flatMap((c) => (c.op === 'write' && c.text !== undefined ? [c.path] : [])),
  );
  const kept = without(own.changes, without(before.changes, after.changes)).filter(
    (c) => !(c.op === 'write' && c.text !== undefined && texts.has(c.path)),
  );
  const changes = [...kept, ...added];
  if (!changes.length) return { changes: [] };
  const base = own.base ?? after.base;
  return { ...own, ...(base ? { base } : {}), changes };
}

const watchers = new Set<() => void>();
let version = 0;
const tell = () => {
  version++;
  for (const watcher of watchers) watcher();
};

/** The changes of one branch, as this tab has them. */
export class BranchChanges {
  /** The change set: the truth for this tab. */
  set: ChangeSet = { changes: [] };
  /** The changes do not fit in storage (or it is blocked): a reload would lose them. */
  onlyHere = false;
  /**
   * AFS-505: the stored copy this tab began with is older than what was typed: the last changes
   * did not fit in storage. Until all of it is saved or discarded, or the person looked at it.
   */
  older = false;
  /** How often another tab took changes away (it saved or discarded them): read the branch again. */
  taken = 0;
  /** AFS-506: while a save is under way, the changes made in this tab since it was sent. */
  private meanwhile: Set<string> | undefined;
  /** The stored copy as this tab last read or wrote it. */
  private raw: string | null = null;
  /** The text typed here, per file, until it is saved or given up. */
  private readonly typed = new Map<string, string>();
  /** Per file, how often its text changed other than by typing here (its editor is made again). */
  private readonly turns = new Map<string, number>();

  constructor(
    readonly project: string,
    private readonly key: string,
  ) {
    this.sync();
    this.older = this.marks().some((s) => s.getItem(this.olderKey) !== null);
  }

  /** Says, in storage, that the copy there is older: small enough to fit where the set does not. */
  private get olderKey(): string {
    return this.key.replace(PREFIX, `${PREFIX}older:`);
  }
  /** The tab's own storage (over a reload) and the browser's (once the tab is closed), if any. */
  private marks(): Storage[] {
    const found: Storage[] = [];
    for (const store of ['sessionStorage', 'localStorage'] as const)
      try {
        window[store].getItem(this.olderKey);
        found.push(window[store]);
      } catch {
        // Blocked: there is no copy to call old either.
      }
    return found;
  }
  private mark(older: boolean): void {
    for (const store of this.marks())
      try {
        if (older) store.setItem(this.olderKey, '1');
        else store.removeItem(this.olderKey);
      } catch {
        // Not even this fits: the other one may take it.
      }
  }
  /** The person looked at the older copy: the note goes. */
  looked(): void {
    this.older = false;
    this.mark(this.onlyHere);
    tell();
  }

  /** Takes in what another tab did to the stored copy. */
  sync(): void {
    let raw: string | null;
    try {
      raw = window.localStorage.getItem(this.key);
    } catch {
      return;
    }
    if (raw === this.raw) return;
    const before = this.set;
    const stored = parse(raw);
    const next = this.onlyHere ? merged(before, parse(this.raw), stored) : stored;
    this.raw = raw;
    if (this.onlyHere) this.put(next);
    else this.set = next;
    for (const path of new Set(
      [...before.changes, ...next.changes].flatMap((c) => (c.op === 'write' ? [c.path] : [])),
    ))
      if (!this.typed.has(path) && writeText(before, path) !== writeText(next, path))
        this.turn(path);
    if (next.changes.length < before.changes.length || next.base !== before.base) this.taken++;
  }

  /** The text this tab typed into a file, which is what it shows. */
  text(path: string): string | undefined {
    return this.typed.get(path);
  }
  turnOf(path: string): number {
    return this.turns.get(path) ?? 0;
  }
  private turn(path: string): void {
    this.turns.set(path, this.turnOf(path) + 1);
  }

  /**
   * AFS-457: the files this tab typed into whose text in the set is another now, or none (another
   * tab typed there, or saved or discarded the change): Save waits until the person chooses.
   */
  clashes(): string[] {
    return [...this.typed]
      .filter(([path, text]) => writeText(this.set, path) !== text)
      .map(([path]) => path);
  }
  /** Of those, the ones with no text left in the set: what was typed is in this tab only. */
  lost(): string[] {
    return this.clashes().filter((path) => writeText(this.set, path) === undefined);
  }

  /** A reload or closing the tab would lose something. */
  get atRisk(): boolean {
    return this.onlyHere || this.clashes().length > 0;
  }

  /**
   * Text typed in the editor. In a file where another tab's text stands in the set it stays with
   * this tab: which of the two is saved is the person's choice, not the next key's.
   */
  type(path: string, text: string, base?: string): void {
    this.sync();
    const clash = this.clashes().includes(path);
    this.typed.set(path, text);
    if (!clash) this.make(withText(this.set, path, text, base));
    tell();
  }

  /**
   * AFS-513: the text typed here is the branch's own again (undone): nothing of the file is to be
   * saved. False when more than typed text stands in the set, or another tab's text does.
   */
  untype(path: string): boolean {
    this.sync();
    const there = this.set.changes.filter(
      (c) => carries(c, path) || (c.op === 'write' && c.path === path),
    );
    const only = there[0];
    if (there.length !== 1 || only?.op !== 'write' || only.text === undefined) return false;
    if (this.clashes().includes(path)) return false;
    this.typed.delete(path);
    this.edit((set) => ({ ...set, changes: set.changes.filter((c) => c !== only) }));
    return true;
  }

  /** Any other change made in this tab, on the set as it is now. */
  edit(change: (set: ChangeSet) => ChangeSet): void {
    this.sync();
    const clash = new Set(this.clashes());
    const next = change(this.set);
    // What this tab no longer writes itself (moved, taken back) is not typed text to keep.
    for (const [path, text] of this.typed)
      if (!clash.has(path) && writeText(next, path) !== text) this.typed.delete(path);
    this.make(next);
    tell();
  }

  /** The set as this tab's own change leaves it. */
  private make(next: ChangeSet): void {
    for (const c of without(next.changes, this.set.changes)) this.meanwhile?.add(JSON.stringify(c));
    this.put(next);
  }

  /** One change taken back, by `how`, wherever it stands in the set now. */
  takeBack(c: FileChange, at: number, how: (set: ChangeSet, index: number) => ChangeSet): void {
    this.edit((set) => {
      const there = set.changes[at];
      const index = there && same(there, c) ? at : set.changes.findIndex((x) => same(x, c));
      return index < 0 ? set : how(set, index);
    });
  }

  /** A save is sent: what is changed here until it ends is made on top of it. */
  saving(): void {
    this.meanwhile = new Set();
  }
  /** The save ended without a commit. */
  notSaved(): void {
    this.meanwhile = undefined;
  }

  /**
   * A save of `sent` is made: only that goes. AFS-506: what this tab changed meanwhile in the
   * files the save wrote (`done.files`) was made on the text it sent, so on its commit; without
   * that, the next Save is refused over this one.
   */
  saved(sent: readonly FileChange[], done?: { commit: string; files: readonly string[] }): void {
    for (const [path, text] of this.typed)
      if (writeText({ changes: [...sent] }, path) === text) this.typed.delete(path);
    this.sync();
    const own = this.meanwhile;
    this.meanwhile = undefined;
    this.edit((set) => {
      const left = afterSave(set, sent);
      if (!done || !own?.size) return left;
      const wrote = new Set(done.files);
      return {
        ...left,
        changes: left.changes.map((c) =>
          own.has(JSON.stringify(c)) &&
          (c.op === 'move' ? [c.from, c.to] : [c.path]).some((p) => wrote.has(p))
            ? { ...c, base: done.commit }
            : c,
        ),
      };
    });
  }

  /** The person keeps the text typed here: the set writes it. */
  keepTyped(path: string, base?: string): void {
    const text = this.typed.get(path);
    if (text !== undefined) this.edit((set) => withText(set, path, text, base));
  }

  /** The text typed here goes: the file shows what the set, or the branch, has. */
  dropTyped(path: string): void {
    if (!this.typed.delete(path)) return;
    this.turn(path);
    tell();
  }

  /** Every change goes, with what was typed. */
  discard(): void {
    for (const path of this.typed.keys()) this.turn(path);
    this.typed.clear();
    this.edit(() => ({ changes: [] }));
  }

  /** Takes in the stored copy now, and shows it. */
  refresh(): void {
    this.sync();
    tell();
  }

  private put(set: ChangeSet): void {
    this.set = set.changes.length ? set : { changes: [] };
    try {
      if (!set.changes.length) {
        this.onlyHere = false;
        this.older = false;
        this.mark(false);
        window.localStorage.removeItem(this.key);
        this.raw = null;
        return;
      }
      const size = set.changes.reduce(
        (n, c) =>
          n +
          ('base64' in c ? (c.base64?.length ?? 0) : 0) +
          ('text' in c ? (c.text?.length ?? 0) : 0),
        0,
      );
      if (!this.onlyHere) this.mark(true);
      this.onlyHere = true;
      if (size > NEVER_FITS) return;
      const raw = JSON.stringify(set);
      window.localStorage.setItem(this.key, raw);
      this.raw = raw;
      this.onlyHere = false;
      if (!this.older) this.mark(false);
    } catch {
      // Blocked or full: `onlyHere` says so, and the page tells the person.
    }
  }
}

const all = new Map<string, BranchChanges>();

/** The changes of a branch: one per tab, so what is typed outlives another branch being shown. */
export function branchChanges(project: string, branch: string): BranchChanges {
  const key = `${PREFIX}${project}.${branch}`;
  let one = all.get(key);
  if (!one) {
    one = new BranchChanges(project, key);
    all.set(key, one);
  }
  return one;
}

/** Whether a reload would lose changes to the project's files, on any of its branches. */
export const changesAtRisk = (project: string): boolean =>
  [...all.values()].some((one) => one.project === project && one.atRisk);

/** Another number after each change to any branch's set (for useSyncExternalStore). */
export const changesVersion = (): number => version;

/** Hears every change to any branch's set, made here or in another tab. */
export function watchChanges(watcher: () => void): () => void {
  watchers.add(watcher);
  return () => {
    watchers.delete(watcher);
  };
}

/** At sign-out: nothing of it is left for the next person. */
export function forgetFileChanges(): void {
  all.clear();
  try {
    for (const key of Object.keys(window.sessionStorage))
      if (key.startsWith(PREFIX)) window.sessionStorage.removeItem(key);
  } catch {
    // Blocked: nothing was kept.
  }
  tell();
}

if (typeof window !== 'undefined')
  window.addEventListener('storage', (event) => {
    const those = [...all].filter(([key]) => event.key === key || event.key === null);
    for (const [, one] of those) one.sync();
    if (those.length) tell();
  });
