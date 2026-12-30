// AFS-573: the symbolic links of a commit, followed as Ansible follows them on the checkout. Git's
// list of a commit's files has a link as one file, and nothing of what is behind it: a reader of
// that list saw no `group_vars` where the run has them. A link is followed only inside the commit,
// so what was read is what runs; one that leaves it, leads nowhere or in a circle stays a link.
import type { Git, TreeEntry } from './git';
import { treeReader } from './treeReader';

export const LINK = '120000';
/** Links followed one behind another, as Linux does. */
const MAX_HOPS = 40;
/** Files behind links, all together: a link to the root in every folder would multiply them. */
const MAX_BEHIND = 20_000;

export interface Followed {
  /** The commit's files, those behind a link by the path through it too. */
  tree: TreeEntry[];
  /** Reads a file by any path of `tree`. */
  git: Pick<Git, 'read'>;
  /** Why a link of `tree` was not followed, in words that go on from "is a link that". */
  why: ReadonlyMap<string, string>;
}

export async function followLinks(
  git: Pick<Git, 'read' | 'blobs'>,
  project: string,
  tree: TreeEntry[],
): Promise<Followed> {
  const links = tree.filter((e) => e.mode === LINK);
  const readers = new Map<string, ReturnType<typeof treeReader>>();
  /** By the path in the commit, many files in one git process. */
  const read = (p: string, c: string, path: string) => {
    const reader = readers.get(c) ?? treeReader(git, p, c, tree);
    readers.set(c, reader);
    return reader(path);
  };
  if (!links.length) return { tree, git: { read }, why: new Map() };
  const blobs = await git
    .blobs(project, [...new Set(links.map((e) => e.object))])
    .catch(() => new Map<string, Buffer>());
  const to = new Map(links.map((e) => [e.path, blobs.get(e.object)?.toString('utf8') ?? '']));

  const files = new Set(tree.map((e) => e.path));
  const inside = new Map<string, TreeEntry[]>([['', tree]]);
  for (const e of tree)
    for (let i = e.path.indexOf('/'); i > 0; i = e.path.indexOf('/', i + 1)) {
      const dir = e.path.slice(0, i);
      const had = inside.get(dir);
      if (had) had.push(e);
      else inside.set(dir, [e]);
    }

  /** Where a link leads in the end, step by step: `..` is of the folder the link leads to. */
  const real = (link: string): { path: string } | { why: string } => {
    const done: string[] = [];
    const todo = link.split('/');
    for (let hops = 0; todo.length; ) {
      const part = todo.shift() as string;
      if (!part || part === '.') continue;
      if (part === '..') {
        if (done.pop() === undefined) return { why: 'leads out of the repository' };
        continue;
      }
      const here = [...done, part].join('/');
      const next = to.get(here);
      if (next === undefined) done.push(part);
      else if (!next) return { why: 'cannot be read' };
      else if (next.startsWith('/')) return { why: 'leads out of the repository' };
      else if (++hops > MAX_HOPS) return { why: 'leads in a circle' };
      else todo.unshift(...next.split('/'));
    }
    return { path: done.join('/') };
  };

  const out: TreeEntry[] = [];
  const why = new Map<string, string>();
  const from = new Map<string, string>();
  let behind = 0;
  /** `e` under the name `path`; `open`: the folders being gone through. */
  const put = (e: TreeEntry, path: string, open: readonly string[]) => {
    if (e.mode !== LINK) {
      if (path !== e.path) {
        behind++;
        from.set(path, e.path);
      }
      out.push(path === e.path ? e : { ...e, path });
      return;
    }
    const stays = (reason: string) => {
      why.set(path, reason);
      out.push({ ...e, path });
    };
    const got = real(e.path);
    if ('why' in got) return stays(got.why);
    const file = files.has(got.path) && tree.find((f) => f.path === got.path);
    if (file) return put(file, path, open);
    const within = inside.get(got.path);
    if (!within) return stays('leads to nothing in the repository');
    if (open.includes(got.path)) return stays('leads in a circle');
    if (behind + within.length > MAX_BEHIND) return stays('leads to more files than are read');
    for (const f of within)
      put(f, `${path}/${got.path ? f.path.slice(got.path.length + 1) : f.path}`, [
        ...open,
        got.path,
      ]);
  };
  for (const e of tree) put(e, e.path, []);
  return {
    tree: out,
    git: { read: (p, c, path) => read(p, c, from.get(path) ?? path) },
    why,
  };
}
