// AFS-570: a commit keeps its own paths. An operation names its flow and its inventory where they
// are on its branch now; at an older commit (its published one, a schedule's, a run's) the same
// files may have another path: the one they had before the commit that moved them.
import type { Git } from '../projects/git';
import { flowAt } from './configs';

/** A file moved this often between two commits is not looked for any further. */
const HOPS = 10;

/** Where `path` of `head` was at the older `commit`, by the moves between them that `ok` takes. */
async function before(
  git: Git,
  project: string,
  path: string,
  commit: string,
  head: string,
  ok: (at: { parent: string; from: string; commit: string; to: string }) => Promise<boolean>,
): Promise<string | undefined> {
  let to = path;
  let tip = head;
  for (let hop = 0; hop < HOPS; hop++) {
    let came: { commit: string; parent: string } | undefined;
    for (const added of await git.addedIn(project, commit, tip, to))
      if (!(await git.exists(project, added.parent, to))) {
        came = added;
        break;
      }
    if (!came) return undefined;
    const from = source(await git.moves(project, came.parent, came.commit), to);
    if (!from || !(await ok({ ...came, from, to }))) return undefined;
    if (await git.exists(project, commit, from)) return from;
    to = from;
    tip = came.parent;
  }
  return undefined;
}

/** The path a file, or a folder with every file of it, was moved from. */
function source(
  moves: readonly { from: string; to: string; same: boolean }[],
  path: string,
): string | undefined {
  const file = moves.find((m) => m.to === path);
  if (file) return file.from;
  const places = new Set<string | undefined>();
  for (const m of moves)
    if (m.to.startsWith(`${path}/`)) {
      const inside = m.to.slice(path.length);
      places.add(m.same && m.from.endsWith(inside) ? m.from.slice(0, -inside.length) : undefined);
    }
  const [place] = places;
  return places.size === 1 ? place : undefined;
}

/**
 * Where the operation's flow is at `commit`, when it is there under another path: the same flow,
 * as its id says. Undefined: it is where the operation says, or nowhere.
 */
export async function flowPathAt(
  git: Git,
  project: string,
  file: string,
  commit: string,
  head: string | undefined,
): Promise<string | undefined> {
  if (!head || head === commit || (await git.exists(project, commit, file))) return undefined;
  return before(git, project, file, commit, head, async (at) => {
    const [was, is] = await Promise.all([
      flowAt(git, project, at.parent, at.from),
      flowAt(git, project, at.commit, at.to),
    ]);
    const id = was.doc?.flow.id;
    return !!id && id === is.doc?.flow.id;
  }).catch(() => undefined);
}

/**
 * Where the operation's inventory (a file or a folder) is at `commit`. Only one moved as it was
 * counts: a like one with other hosts may be another inventory, picked for the operation since.
 */
export async function inventoryPathAt(
  git: Git,
  project: string,
  path: string,
  commit: string,
  head: string | undefined,
): Promise<string | undefined> {
  if (!head || head === commit || (await git.exists(project, commit, path))) return undefined;
  return before(git, project, path.replace(/\/+$/, ''), commit, head, async (at) =>
    (await git.moves(project, at.parent, at.commit)).every(
      (m) => (m.to !== at.to && !m.to.startsWith(`${at.to}/`)) || m.same,
    ),
  ).catch(() => undefined);
}
