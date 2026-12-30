// AFS-568: commits a project's source no longer has, as the API and the pages say them. This file
// imports nothing: the pages read it too.

/** How long the server keeps them. */
export const KEPT_DAYS = 90;

export interface LostCommit {
  commit: string;
  subject: string;
  author: string;
  at: string;
  /** Who saved or pushed it through this server (their login). */
  savedBy?: string;
}

/** One time a branch came to a commit without some that it had. */
export interface CommitsLost {
  id: string;
  branch: string;
  /** When the server noticed. */
  at: string;
  /** Where the branch was: what to make a branch from to get them back. */
  from: string;
  /** Where it is since; absent: the source has no such branch any more. */
  to?: string;
  count: number;
  /** The newest of them. */
  commits: LostCommit[];
  /** Who changed the project's address or its credential just before, when that is how. */
  readdressedBy?: string;
  /** Runs take their commits from the branch: the project's own, or the operations that name it. */
  runs?: { project?: true; operations?: string[] };
  /** Somebody read it: real runs that nobody starts by hand go on. */
  seen?: { by: string; at: string };
}

/** What still hangs on the commits that are gone. */
export interface LostWaits {
  /** Runs that go on or wait for a decision, with one of those commits. */
  runs?: { id: string; number: number; flow: string; waiting?: true }[];
  /** Flows with a draft that began from one of them. */
  drafts?: string[];
  /** Operations, publications and schedules that keep one of them on purpose: they still run it. */
  pinned?: string[];
}

const plural = (n: number) => `${n} commit${n === 1 ? '' : 's'}`;

/** "2 commits that main had are gone from the source". */
export const lostWords = (lost: Pick<CommitsLost, 'branch' | 'count'>): string =>
  `${plural(lost.count)} that ${lost.branch} had ${lost.count === 1 ? 'is' : 'are'} gone from the source`;

/** "the newest is 1a2b3c4d, Night fix, by Dana Whitfield". */
export const newestWords = (lost: Pick<CommitsLost, 'commits'>): string => {
  const c = lost.commits[0];
  return c ? `the newest is ${c.commit.slice(0, 8)}, ${c.subject}, by ${c.author}` : '';
};
