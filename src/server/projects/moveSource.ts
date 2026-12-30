// AFS-526: moves a project the server hosts to an external repository. It stays the same project
// (id, key, Git address, operations, schedules, runs); only where its commits come from changes.
//
// From the first look at the source on, a fetch makes the server's branches exactly what the source
// has (git.ts `fetch`: pruned and forced). So the address is recorded only when every branch was
// read back there at the same commit, and never by a change of the project (`updateProject` refuses
// it). Whatever fails before leaves the project hosted; a push that went through and was not
// recorded is found again at the next try, as the target then has the same commits.
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';
import { bindFirst } from '../secrets/gitBinding';
import { type Git, GitError, gitUrlProblem } from './git';
import {
  credentialProblem,
  getProject,
  type Project,
  ProjectError,
  pollProblem,
  recordSource,
} from './store';
import type { ProjectSync } from './sync';

export interface MoveToSource {
  gitUrl: string;
  /** The credential for the source (its id). */
  gitCredential?: string;
  pollSeconds?: number;
}

export interface Moved {
  project: Project;
  /** How many branches the source has of the project. */
  branches: number;
  /** Where the copy of the repository is, as the server hosted it; none for an empty one. */
  kept?: string;
}

/** At most this many branches are named. */
const NAMED = 8;
const named = (branches: string[]) =>
  `${branches.slice(0, NAMED).join(', ')}${branches.length > NAMED ? ` and ${branches.length - NAMED} more` : ''}`;

/** What the other side said, at the address it is about, and that the project is as it was. */
const orStays = async <T>(what: string, work: Promise<T>): Promise<T> => {
  try {
    return await work;
  } catch (e) {
    // One with a code is about this server (a full disk), not about the address.
    if (!(e instanceof GitError) || e.code) throw e;
    const why = e.message.replace(/^fatal: /, '').replace(/[.\s]+$/, '');
    throw new ProjectError(
      'invalid',
      `${what}: ${why}. The project stays on this server`,
      'gitUrl',
    );
  }
};

/**
 * Whether an address is the project's own on this server, by one of the names it is reached at. All
 * its branches would be "there" already, and each look at the source would wait for itself.
 */
export function isOwnAddress(
  gitUrl: string,
  project: Pick<Project, 'gitPath'>,
  hosts: readonly (string | undefined)[],
): boolean {
  if (!/^https?:\/\//i.test(gitUrl) || !URL.canParse(gitUrl)) return false;
  const url = new URL(gitUrl);
  const plain = (path: string) => path.replace(/\/+$/, '').replace(/\.git$/, '');
  return (
    plain(url.pathname) === plain(project.gitPath) &&
    hosts.some((host) => host?.toLowerCase() === url.host)
  );
}

export async function moveToSource(
  deps: { db: Kysely<Schema>; git: Git; sync: ProjectSync; allowLocal: boolean },
  projectId: string,
  input: MoveToSource,
  /** The names this server is reached at (host and port). */
  ownHosts: readonly (string | undefined)[] = [],
): Promise<Moved> {
  const { db, git, sync } = deps;
  const gitUrl = input.gitUrl.trim();
  const { gitCredential } = input;
  const problems: [string | undefined, string][] = [
    [gitUrlProblem(gitUrl, deps.allowLocal), 'gitUrl'],
    [input.pollSeconds === undefined ? undefined : pollProblem(input.pollSeconds), 'pollSeconds'],
  ];
  const [problem, field] = problems.find(([why]) => why) ?? [];
  if (problem) throw new ProjectError('invalid', problem, field);

  return sync.changing(projectId, async () => {
    // Read here: it may have been moved or deleted while this waited for its turn.
    const project = await getProject(db, projectId);
    if (!project) throw new ProjectError('not_found', 'No such project');
    if (!project.hosted)
      throw new ProjectError(
        'invalid',
        `This project has an external repository already: ${project.gitUrl}. Its address is changed in its settings`,
      );
    if (isOwnAddress(gitUrl, project, ownHosts))
      throw new ProjectError(
        'invalid',
        "This is the project's own address on this server: give the address of the repository it moves to",
        'gitUrl',
      );
    if (gitCredential) {
      const why = await credentialProblem(db, gitCredential, project.workspace, gitUrl);
      if (why) throw new ProjectError('invalid', why, 'gitCredential');
    }

    await git.ensure(project.id, project.gitRef);
    const here = await git.refs(project.id);
    const auth = await sync.auth({
      key: project.key,
      gitUrl,
      ...(gitCredential ? { gitCredential } : {}),
    });
    const before = await orStays('The repository cannot be read', git.remoteHeads(gitUrl, auth));
    // Its first repository, as a sync's: the credential is not taken to another server from now on.
    if (gitCredential) await bindFirst(db, gitCredential, gitUrl);
    const other = [...before.keys()].filter((b) => here.get(b) !== before.get(b)).sort();
    if (other.length)
      throw new ProjectError(
        'taken',
        `The repository at that address has other content: ${named(other)} ${other.length === 1 ? 'is not' : 'are not'} the same in this project. Nothing was changed. Use an empty repository`,
        'gitUrl',
      );

    const missing = new Map([...here].filter(([branch]) => !before.has(branch)));
    if (missing.size)
      await orStays(
        'The repository did not take the branches',
        git.pushNew(project.id, gitUrl, missing, auth),
      );

    const after = await orStays(
      'The branches were pushed, but the repository cannot be read again',
      git.remoteHeads(gitUrl, auth),
    );
    const wrong = [...here.keys()].filter((b) => after.get(b) !== here.get(b)).sort();
    if (wrong.length)
      throw new ProjectError(
        'taken',
        `The branches were pushed, but the repository does not have the same commit on ${named(wrong)}. The project stays on this server. Check what else changes that repository, then try again`,
        'gitUrl',
      );

    const kept = here.size ? await git.copyAside(project.id) : undefined;
    await git.mayChange();
    await recordSource(db, project.id, {
      gitUrl,
      ...(gitCredential ? { gitCredential } : {}),
      ...(input.pollSeconds === undefined ? {} : { pollSeconds: input.pollSeconds }),
      read: here.size > 0,
    });
    return {
      project: (await getProject(db, project.id)) ?? project,
      branches: here.size,
      ...(kept ? { kept } : {}),
    };
  });
}
