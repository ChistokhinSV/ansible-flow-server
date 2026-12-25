// AFS-492: the server fetches neither submodules nor Git LFS files. A run without them would find an
// empty folder where a role is, or copy a pointer's text to a device as its firmware, and end well.
// What a flow reads cannot be told from its text (a folder copied whole, a path from a variable, a
// role a role includes), so a commit with any of them is not run, and says why.
//
// The exception is said by the repository, not guessed: a path marked `export-ignore` in
// .gitattributes is no part of what git ships, and a run does not get it (git.ts checkout).
import type { Git } from './git';

const SHOWN = 5;
const listed = (paths: string[]) =>
  `${paths.slice(0, SHOWN).join(', ')}${paths.length > SHOWN ? ` and ${paths.length - SHOWN} more` : ''}`;

/** Why the commit cannot run, in words; undefined when the server has all of its files. */
export async function missingFiles(
  git: Git,
  project: string,
  commit: string,
): Promise<string | undefined> {
  const { submodules, lfs } = await git.notHeld(project, commit);
  if (!submodules.length && !lfs.length) return undefined;
  const what = [
    ...(submodules.length
      ? [`the submodule${submodules.length > 1 ? 's' : ''} ${listed(submodules)}`]
      : []),
    ...(lfs.length ? [`the Git LFS file${lfs.length > 1 ? 's' : ''} ${listed(lfs)}`] : []),
  ].join(', and ');
  return `The server does not have ${what}, and a run would go on without the content. Keep the files in the repository itself, or, if no flow uses them, mark their paths export-ignore in .gitattributes`;
}
