// Git, as the server uses it: a repository per project in the data folder (a mirror of an
// external source, or the source itself for a project the server hosts), brought up to date,
// read at a commit, and served to git clients. The git program does the work; this file is
// about calling it safely: no shell, no prompts, no settings of the machine or its user, a time
// limit on every call, and only addresses the server is willing to fetch from.
import {
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
  execFile,
  spawn,
} from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { PassThrough } from 'node:stream';
import {
  type Commit,
  commitMatches,
  LOG_FORMAT,
  parseLog,
} from '@ansible-flow/node/history/gitLog';
import { endTree } from '@ansible-flow/node/run/exec';
import * as tar from 'tar';
import { sshUserProblem } from '../secrets/kinds';
import { hideSaid } from '../secrets/said';
import { refProblem } from './refName';

/** How long a fetch may take. */
export const FETCH_TIMEOUT_MS = 120_000;
/** How long reading from the mirror may take. */
const READ_TIMEOUT_MS = 20_000;
/** The most a single file read from a repository may be. */
export const MAX_FILE_BYTES = 5 * 1024 * 1024;
/** The most one push may bring. */
export const MAX_PUSH_BYTES = 512 * 1024 * 1024;

/** AFS-59: a branch with its newest commit. */
export interface BranchInfo {
  name: string;
  commit: string;
  author: string;
  /** When its newest commit was made (committer date, ISO). */
  at: string;
  subject: string;
  /** Commits on it that are not on the project's branch. */
  ahead: number;
}

/** AFS-78: a file of a commit. */
export interface TreeEntry {
  path: string;
  /** 100644, or 100755 for a program, 120000 for a link. */
  mode: string;
  object: string;
  size: number;
}

/**
 * AFS-492: what a commit names but does not hold: its submodules (their files are in another
 * repository) and its Git LFS files (git has a short pointer in place of each). `leftOut`: those of
 * them the repository itself marks `export-ignore`, so they are no part of what a run gets.
 */
export interface NotHeld {
  submodules: string[];
  lfs: string[];
  leftOut: string[];
}

/** An LFS pointer is smaller than this, and never shorter than one with its shortest lines. */
const POINTER_BYTES = { min: 120, max: 1024 };
const POINTER =
  /^version https:\/\/(?:git-lfs|hawser)\.github\.com\/spec\/v1\n(?:ext-\d[^\n]*\n)*oid sha256:[0-9a-f]{64}\nsize \d+\n?$/;
/** Commits whose answer is remembered (a commit never changes). */
const NOT_HELD_KEPT = 500;

/** AFS-568: commits a branch lost: counted up to this many, their changes compared up to this. */
const GONE_MOST = 5000;
const GONE_COMPARED = 1000;

export class GitError extends Error {
  /**
   * As a file's error says it: the disk of the server is full. A route does not answer it as a
   * refusal of the source: app.ts says it, with 503 (db/outage.ts knows it by this).
   */
  code?: 'ENOSPC';

  constructor(
    message: string,
    /** What git said, for the log; may name paths of this machine. */
    readonly detail = '',
    /** AFS-60: the source's SSH host key is not the one the server trusts. */
    readonly hostKeyChanged = false,
  ) {
    super(message);
    this.name = 'GitError';
  }
}

/** What git could not do on a disk without room, in the server's words. */
export const DISK_FULL =
  "The disk of the server is full, so this was not done. An administrator has to make room; the server's log says more.";
/** Less than this is no room: a commit of a small file takes about as much. */
const NO_ROOM_BYTES = 64 * 1024;
/** What git says of a file it could not write: with the reason, and without. */
const NO_SPACE = /No space left on device|Disk quota exceeded/i;
const NOT_WRITTEN = /couldn't (close|write)|unable to (write|create|append)|write error|\.lock'/i;

/** AFS-60: what an SSH error from git means, in the server's words. */
function sshReason(said: string): { message: string; hostKeyChanged?: boolean } | undefined {
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/.test(said))
    return {
      message:
        "The source's SSH host key is not the one the server trusts: if the change is expected, an administrator accepts the new key on the project's page",
      hostKeyChanged: true,
    };
  if (/incorrect passphrase|invalid format|error in libcrypto|Load key .*: /i.test(said))
    return {
      message: "The credential's SSH key cannot be read: a wrong passphrase, or not a private key",
    };
  if (/Permission denied \(publickey/.test(said))
    return { message: 'The source refused the SSH key (Permission denied)' };
  return undefined;
}

/** What git adds after the reason it could not read a source, and ssh's note of a new host. */
const GIT_TRAILER =
  /^(fatal: Could not read from remote repository\.?|Please make sure you have the correct access rights|and the repository exists\.|Warning: Permanently added .*)$/;

/** AFS-498: git's words when the source wants a name or a password nobody gave, or refused them. */
const SIGN_IN_WANTED = /could not read (Username|Password) for|Authentication failed for/;
const SIGN_IN_REFUSED =
  "The source refused the sign-in: the project's credential is wrong, has expired or does not reach this repository. Give the project a token or a login that works";
const SIGN_IN_NEEDED =
  'The source asks for a sign-in and the project has no credential (some hosts say so of a repository that does not exist too). Choose a git token or a login for the project';

/** Git's words for an answer that is a redirect it was told not to follow (`authEnv`). */
const REDIRECTED = /(returned error:|RPC failed; HTTP) 30\d\b/;
/** How many redirects in a row are followed on the source's own host. */
const MAX_REDIRECTS = 5;
/** What a git client asks a repository first: the end of every address a host redirects. */
const INFO_REFS = /\/info\/refs$/;

/** The most of a Git host's own words that is shown. */
const HOST_WORDS = 500;

/** What the Git host itself said (git marks it `remote:`), without its frames, as one text. */
function hostWords(lines: string[]): string {
  const text = lines
    .flatMap((l) => /^remote:(.*)$/.exec(l)?.[1] ?? [])
    .map((l) =>
      l
        // A host's colours and other control characters.
        // biome-ignore lint/suspicious/noControlCharactersInRegex: they are what is taken out
        .replace(/\u001b\[[0-9;]*[A-Za-z]|[\u0000-\u001f\u007f]/g, '')
        .trim()
        .replace(/^(error|fatal):\s*/i, ''),
    )
    .filter((l) => /[\p{L}\p{N}]/u.test(l))
    .join(' ');
  return text.length > HOST_WORDS ? `${text.slice(0, HOST_WORDS)}…` : text;
}

/** AFS-597: a push that came second: git says so in several ways, by where it is noticed. */
const MOVED_ON = 'The branch has moved at the Git host meanwhile, so nothing was pushed: try again';
/** The host's own git, when another push landed between the lease's check and the write. */
const LANDED_FIRST = /cannot lock ref .*(is at [0-9a-f]+ but expected|incorrect old value)/;
/** A proxy, or the host, that takes no request of this size. */
const TOO_LARGE = /(RPC failed; HTTP|returned error:) 413\b/;

/** Why a push was refused; undefined when these are not the words of one that was. */
function pushReason(lines: string[]): string | undefined {
  const refused = lines
    .map((l) => /^! \[(remote )?rejected\] .*\((.+)\)$/.exec(l))
    .find((m) => m !== null);
  const words = hostWords(lines);
  if (refused?.[1] && lines.some((l) => LANDED_FIRST.test(l))) return MOVED_ON;
  if (refused?.[1]) return `The Git host refused the change: ${words || refused[2]}`;
  if (refused)
    return /stale info|fetch first|non-fast-forward/.test(refused[2] ?? '')
      ? MOVED_ON
      : `The change was not pushed: ${refused[2]}`;
  // Over HTTPS a host can refuse the whole push, or the repository, before any branch is named.
  if (words && /^fatal: unable to access .*error: 403$/.test(lines.at(-1) ?? ''))
    return `The Git host refused the request: ${words}`;
  return undefined;
}

/**
 * Why git failed, from what it said. AFS-510: the end of git's words on an unreadable source is
 * advice in three lines ("... and the repository exists."): the reason stands before it.
 */
export function gitReason(said: string): string {
  const lines = said
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const push = pushReason(lines);
  if (push) return push;
  // Git's last line of a request cut off is only that "the remote end hung up unexpectedly".
  if (lines.some((l) => TOO_LARGE.test(l)))
    return 'The Git host, or a proxy in front of it, refused the change because it is too large (HTTP 413). Save fewer or smaller files at once, or have the limit for a request raised there';
  const failed = lines.find((l) => /^error: RPC failed; /.test(l));
  if (failed) return `The Git host did not take the request: ${failed.slice('error: '.length)}`;
  const own = lines.filter((l) => !GIT_TRAILER.test(l));
  if (own.length === lines.length) return lines.at(-1) ?? 'Git failed';
  const why = own.at(-1)?.replace(/^(fatal|ssh): /, '');
  return why
    ? `The source could not be read: ${why}`
    : 'The source could not be read, and it did not say why: check the address, and that the credential reaches the repository';
}

/**
 * A repository this server may not use now: nothing is known of what is in it, so it must not read
 * as empty or as one that lacks something. Its message says why, for whoever asked.
 */
export class RepoClosed extends Error {
  readonly statusCode = 503;
}

/** AFS-568: the work of the database is another server's: no repository is changed here. */
export class NotOurs extends RepoClosed {}

/** AFS-568: whose the work is cannot be known now (the database does not answer). */
export class NotKnown extends RepoClosed {}

/** AFS-568: git takes no repository of another account than the one it runs as. */
export class NotOwner extends RepoClosed {
  constructor() {
    super(
      "The server cannot read this project's repository: its files belong to another account than the one the server runs as, and git refuses them. Nothing is lost. An administrator gives the folder repos in the server's data folder, with all that is in it, to the server's account (chown -R)",
    );
  }
}

/** `otherwise` for a git that failed, unless the repository may not be used at all. */
export const unlessClosed =
  <T>(otherwise: T) =>
  (e: unknown): T => {
    if (e instanceof RepoClosed) throw e;
    return otherwise;
  };

export interface GitOptions {
  /** Where the mirrors are kept (`<data folder>/repos`). */
  reposDir: string;
  /**
   * AFS-510: where a commit's files are put to be read (the folder of the run checkouts, swept at
   * each start: `Workdirs.sweep`). Default: the system's temporary folder.
   */
  workDir?: string;
  /** Allow a repository that is a folder on this machine (tests, a single-machine install). */
  allowLocal: boolean;
  /**
   * Every certificate authority the server trusts when it connects out, as PEM: the usual ones
   * and those of AFS_CA_FILE. Given, git trusts exactly these; not given, git trusts what the
   * machine does.
   */
  caBundle?: string;
  /** AFS-60: told when the server trusts an SSH host it had not seen (trust on first use). */
  onTrusted?: (host: string, fingerprints: string[]) => void;
  /** AFS-568: why no repository may be changed now (another server has the work); undefined: it may. */
  notChanging?: () => Promise<string | { unknown: string } | undefined>;
}

/**
 * Why an address is not one the server fetches from; undefined when it is.
 * - `https://host/path` and `ssh://host/path`, and `git@host:path` (`git@host:/path` too)
 * - never a password in the address: it would be kept, logged and shown
 * - a folder of this machine only when the settings allow it
 */
export function gitUrlProblem(url: string, allowLocal: boolean): string | undefined {
  if (!url || /[\s\0]/.test(url)) return 'The repository address is empty or has spaces';
  // An address must never read as an option of the git program.
  if (url.startsWith('-')) return 'The repository address cannot start with a dash';
  // AFS-498: `git@host:/srv/git/flows.git`, a path from the host's root, is git's own form too.
  if (/^[\w.-]+@[\w.-]+:[^\\].*$/.test(url)) return undefined;
  if (/^(https|ssh):\/\//i.test(url)) {
    try {
      const u = new URL(url);
      if (u.password) return 'The address holds a password: give a credential instead';
      if (!u.hostname) return 'The repository address has no host';
      return undefined;
    } catch {
      return 'The repository address is not a URL';
    }
  }
  if (/^http:\/\//i.test(url)) {
    // Plain http only to this machine itself, and only where folders of it are allowed too.
    let host = '';
    try {
      host = new URL(url).hostname;
    } catch {
      return 'The repository address is not a URL';
    }
    if (allowLocal && ['127.0.0.1', 'localhost', '[::1]'].includes(host)) return undefined;
    return 'A repository is fetched over https or ssh, not plain http';
  }
  if (/^file:\/\//i.test(url) || isAbsolute(url))
    return allowLocal
      ? undefined
      : 'A folder of this machine is not allowed as a repository (AFS_GIT_LOCAL=on allows it)';
  return 'Use an https:// or ssh:// address, or git@host:path';
}

export { refProblem };

const COMMIT = /^[0-9a-f]{40}$/;
/** AFS-526: a whole repository's first push, as long as one a client makes (gitHttp.ts). */
const PUSH_ALL_TIMEOUT_MS = 600_000;
/** AFS-510: a folder a commit's files are read in. */
export const INSIDE = 'inside-';

/** Takes what could be a secret out of git's words before they are shown or logged. */
export const scrub = (text: string) => text.replace(/\/\/[^/\s@]+@/g, '//***@').trim();

/** What the server signs in to a source with: over HTTPS, or (AFS-60) an SSH key. */
export type GitAuth =
  | { username: string; password: string }
  | { privateKey: string; passphrase?: string; username?: string };

const isKey = (auth: GitAuth | undefined): auth is Extract<GitAuth, { privateKey: string }> =>
  !!auth && 'privateKey' in auth;

/** AFS-60: the host of an ssh address as known_hosts names it (`[host]:port` off port 22). */
export function sshHost(url: string): string | undefined {
  const scp = /^[\w.-]+@([\w.-]+):[^\\]/.exec(url);
  if (scp && !/^ssh:/i.test(url)) return scp[1];
  if (!/^ssh:\/\//i.test(url)) return undefined;
  try {
    const u = new URL(url);
    return u.port && u.port !== '22' ? `[${u.hostname}]:${u.port}` : u.hostname;
  } catch {
    return undefined;
  }
}

/** The host's own words are shown: what the server signed in with is taken out of them. */
function withoutAuth(e: unknown, auth: GitAuth | undefined): unknown {
  if (!(e instanceof GitError) || !auth) return e;
  const secrets = isKey(auth) ? [auth.passphrase, auth.privateKey] : [auth.password];
  const clean = (text: string) => hideSaid(text, secrets);
  return new GitError(clean(e.message), clean(e.detail), e.hostKeyChanged);
}

/** A word of the shell line git runs ssh with, as it is. */
const shellWord = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/** A path for the shell line git runs ssh with (forward slashes, quoted). */
const shellPath = (path: string) => `"${path.replace(/\\/g, '/').replace(/"/g, '')}"`;

/**
 * How a sign-in reaches git for one call: as a setting in the call's own environment, for the
 * source's own address only. It is in no file, no argument list and no address.
 *
 * AFS-574: git keeps such a header for the whole call. By itself it follows a redirect of its first
 * request, takes the new address for all others and sends them the header too, whatever host that
 * is (seen with 2.47 and 2.49). So a call that signs in follows none: `follow` looks where the
 * source points, and goes there only on the same origin. Both settings are named for the source's
 * origin: where one does not apply, neither does the other.
 */
export function authEnv(url: string, auth: GitAuth | undefined): Record<string, string> {
  if (!auth || isKey(auth) || !/^https?:\/\//i.test(url)) return {};
  const basic = Buffer.from(`${auth.username}:${auth.password}`, 'utf8').toString('base64');
  const { origin } = new URL(url);
  return {
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: `http.${origin}/.extraheader`,
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
    GIT_CONFIG_KEY_1: `http.${origin}/.followRedirects`,
    GIT_CONFIG_VALUE_1: 'false',
  };
}

/**
 * AFS-574: the repository a source's redirect names, when it is on the source's own origin (a
 * renamed repository, an address typed without `.git`). Anything else is refused with where it
 * goes: the project's credential was given for the origin of the project's address only.
 */
export function redirectedTo(url: string, location: string): string {
  const from = new URL(url);
  let to: URL;
  try {
    to = new URL(location, from);
  } catch {
    throw new GitError('The source answers with a redirect to what is no address');
  }
  // The source's own words: nothing of a sign-in or a query is shown or kept.
  to.username = '';
  to.password = '';
  to.search = '';
  to.hash = '';
  const repository = INFO_REFS.test(to.pathname);
  to.pathname = to.pathname.replace(INFO_REFS, '') || '/';
  const said = to.href.length > 300 ? `${to.href.slice(0, 300)}…` : to.href;
  if (to.origin !== from.origin && !repository)
    throw new GitError(
      `The source redirects git to another host or port, ${said}, which is not a repository (it may be a sign-in page). The project's credential is not sent there, so nothing was read or pushed. Check the project's repository address, and that its credential reaches the repository`,
    );
  if (to.origin !== from.origin)
    throw new GitError(
      to.protocol === 'https:' || from.protocol === 'http:'
        ? `The source redirects to another host or port, ${said}. The project's credential is not sent there, so nothing was read or pushed. If that is where the repository is now and you trust it, set the project's repository address to it, with a credential made for that server`
        : `The source redirects to ${said}, which is not https. The project's credential is not sent there, so nothing was read or pushed. Set the project's repository address to the one the repository has over https`,
    );
  if (!repository)
    throw new GitError(
      `The source redirects git to ${said}, which is not a repository: check the project's repository address, and that its credential reaches the repository`,
    );
  to.username = from.username;
  return to.href;
}

/**
 * AFS-568: ends a git with all it started: its hook, the hook's own `git push`, the program that
 * talks to the source. Ending git alone left those at work, and what was said to have failed
 * arrived at the source minutes later. Resolves when they are gone. `group`: it leads one.
 */
export async function endGit(child: ChildProcess, group = false): Promise<void> {
  if (child.pid && child.exitCode === null && child.signalCode === null)
    await endTree(child.pid, { group: group && GROUPS, graceMs: 2_000 });
}
/** Windows has no process groups; there the tree is ended by who started whom. */
const GROUPS = process.platform !== 'win32';

/** What a git client asks the server to run. */
export type GitService = 'upload-pack' | 'receive-pack';

export interface ServeOptions {
  /** The client's `Git-Protocol` header, when it is one git knows. */
  protocol?: string;
  /** For a push: the branch whose history is kept (no delete, no rewrite). */
  protectedRef?: string;
  /** For a push to a project with an external source: where the push is passed on to. */
  upstream?: string;
  /** The sign-in for that source. */
  auth?: GitAuth;
  /** AFS-574: why the push cannot be passed on (`pushTarget`): it is refused with these words. */
  refused?: string;
  /** AFS-568: where the hook asks before the branches move (`pushGuard`). */
  ask?: string;
}

/**
 * The one hook the server's repositories have, run by git before it accepts a push. It is the
 * server's own file, outside every repository: nothing a repository holds is ever run.
 * - only branches are pushed (the mirror holds nothing else)
 * - the branch that runs is not deleted and its history is not rewritten
 * - for a project with an external source the push is passed on first, with the old commits as
 *   the condition: what the source refuses, the mirror never holds
 * - AFS-568: the server is asked last whether the work of the database is still its own; without
 *   an answer in some 30 seconds nothing moves
 */
const PRE_RECEIVE = `#!/bin/sh
# Written by Ansible Flow Server at every start. Do not edit: changes are lost.
zero=0000000000000000000000000000000000000000
specs=""
leases=""
while read old new ref; do
  case "$ref" in
    refs/heads/*) ;;
    *) echo "afs: only branches are pushed here, not $ref" >&2; exit 1 ;;
  esac
  if [ "$ref" = "refs/heads/$AFS_PROTECTED" ]; then
    if [ "$new" = "$zero" ]; then
      echo "afs: $AFS_PROTECTED is the branch that runs: it is not deleted" >&2; exit 1
    fi
    if [ "$old" != "$zero" ] && ! git merge-base --is-ancestor "$old" "$new"; then
      echo "afs: $AFS_PROTECTED is the branch that runs: its history is not rewritten" >&2; exit 1
    fi
  fi
  if [ "$new" = "$zero" ]; then specs="$specs :$ref"; else specs="$specs $new:$ref"; fi
  if [ "$old" = "$zero" ]; then leases="$leases --force-with-lease=$ref:"
  else leases="$leases --force-with-lease=$ref:$old"; fi
done
if [ -n "$AFS_REFUSED" ]; then printf 'afs: %s\\n' "$AFS_REFUSED" >&2; exit 1; fi
if [ -n "$AFS_ASK" ]; then
  : > "$AFS_ASK/ask"
  n=0
  while [ ! -e "$AFS_ASK/yes" ]; do
    if [ -e "$AFS_ASK/no" ]; then printf 'afs: %s\\n' "$(cat "$AFS_ASK/no")" >&2; exit 1; fi
    n=$((n + 1))
    if [ "$n" -gt 300 ] || [ ! -d "$AFS_ASK" ]; then
      echo "afs: Nothing was changed: the server did not say that it may take this push" >&2; exit 1
    fi
    sleep 0.1 || sleep 1
  done
fi
if [ -n "$AFS_UPSTREAM" ] && [ -n "$specs" ]; then
  # The new commits are readable here (git keeps them apart until the push is accepted), but
  # the mark that says so must not travel to a source on this machine: it would refuse.
  said=$( (unset GIT_QUARANTINE_PATH; git push --quiet --atomic $leases -- "$AFS_UPSTREAM" $specs) 2>&1 )
  code=$?
  if [ $code -ne 0 ]; then
    # Reading went well before (the server looks), so the source redirects only a push.
    case "$said" in
      *"returned error: 30"[12378]*|*"; HTTP 30"[12378]*)
        echo "afs: the project's source answers a push with a redirect, which is not followed, so nothing was pushed: check the project's repository address, or push to the source itself" >&2
        exit 1 ;;
    esac
  fi
  if [ -n "$said" ]; then printf '%s\\n' "$said" >&2; fi
  if [ $code -ne 0 ]; then
    echo "afs: the project's repository did not accept the push" >&2; exit 1
  fi
fi
exit 0
`;

/** How a refusal of a branch that is not there begins (launch/prepare.ts tells it by this). */
export const NO_BRANCH = 'The repository has no branch ';

export class Git {
  private readonly emptyConfig: string;
  private readonly hooksDir: string;
  private readonly caFile: string | undefined;
  private readonly knownHosts: string;

  private readonly notHeldOf = new Map<string, Promise<NotHeld>>();

  constructor(private readonly options: GitOptions) {
    mkdirSync(options.reposDir, { recursive: true });
    // Git reads the settings of the machine and of the account it runs as. The server's git
    // must not: this empty file stands in for both.
    this.emptyConfig = join(options.reposDir, 'gitconfig');
    if (!existsSync(this.emptyConfig)) writeFileSync(this.emptyConfig, '');
    if (options.caBundle) {
      // Git reads authorities from a file. It is written at every start, from what the server
      // itself trusts, so git and the server never disagree about a source's certificate.
      this.caFile = join(options.reposDir, 'ca-bundle.pem');
      writeFileSync(this.caFile, options.caBundle);
    }
    // AFS-60: the SSH hosts the server trusts, kept with the repositories (trust on first use).
    this.knownHosts = join(options.reposDir, 'known_hosts');
    this.hooksDir = join(options.reposDir, 'hooks');
    mkdirSync(this.hooksDir, { recursive: true });
    const hook = join(this.hooksDir, 'pre-receive');
    writeFileSync(hook, PRE_RECEIVE);
    chmodSync(hook, 0o755);
  }

  /** AFS-568: git refused one of the server's own repositories for its owner (not a source's). */
  private othersRepo(said: string): boolean {
    const at = /detected dubious ownership in repository at '([^']+)'/.exec(said)?.[1];
    const plain = (p: string) => p.replaceAll('\\', '/').toLowerCase();
    return !!at && plain(at).startsWith(plain(this.options.reposDir));
  }

  /** Whether a project has a repository here at all. */
  isThere(projectId: string): boolean {
    return existsSync(join(this.mirror(projectId), 'HEAD'));
  }

  /** AFS-568: refuses a change while the work of the database is another server's. */
  async mayChange(): Promise<void> {
    const why = await this.options.notChanging?.();
    if (typeof why === 'object') throw new NotKnown(why.unknown);
    if (why) throw new NotOurs(why);
  }

  /**
   * AFS-568: lets the hook of a push ask, right before the branches move, whether this server may
   * still change them: files in a folder of the push's own, as a hook has no other way back that
   * works on every system. Undefined when no other server can have the work.
   */
  pushGuard(): { dir: string; refuse: () => void; end: () => void } | undefined {
    if (!this.options.notChanging) return undefined;
    const dir = mkdtempSync(join(tmpdir(), 'afs-push-'));
    let asked = false;
    const answer = (why?: string) => {
      asked = true;
      try {
        writeFileSync(join(dir, 'answer'), why ? `${why}\n` : '');
        // Whole before it is seen.
        renameSync(join(dir, 'answer'), join(dir, why ? 'no' : 'yes'));
      } catch {
        // The folder is gone, or the disk is full: the hook refuses by itself.
      }
    };
    const timer = setInterval(() => {
      if (asked || !existsSync(join(dir, 'ask'))) return;
      asked = true;
      this.mayChange().then(
        () => answer(),
        (e: Error) => answer(e.message),
      );
    }, 50);
    return {
      dir,
      refuse: () => answer('The push was given up'),
      end: () => {
        clearInterval(timer);
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }

  /** AFS-568: puts a branch back that moved here after the work had gone to another server. */
  async takeBack(
    projectId: string,
    branch: string,
    moved: { from?: string; to?: string },
  ): Promise<void> {
    const ref = `refs/heads/${branch}`;
    const { from, to } = moved;
    await this.run(
      from
        ? ['update-ref', ref, from, to ?? '0'.repeat(40)]
        : ['update-ref', '-d', ref, to as string],
      { cwd: this.mirror(projectId), timeoutMs: READ_TIMEOUT_MS },
    );
  }

  /** Where a project's mirror is. */
  mirror(projectId: string): string {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(projectId)) throw new GitError('Not a project id');
    return join(this.options.reposDir, `${projectId}.git`);
  }

  /** The settings every call starts with; hooks only where the caller names the folder. */
  private base(hooks = ''): string[] {
    return [
      // No helper that runs a program, no pager; hooks only the server's own, and only for a push.
      '-c',
      'protocol.ext.allow=never',
      '-c',
      `core.hooksPath=${hooks.replaceAll('\\', '/')}`,
      '-c',
      'core.fsmonitor=false',
      '-c',
      'gc.auto=0',
      // AFS-26: dev runs' commits live under refs/afs: never shown to a client, never taken from one.
      '-c',
      'transfer.hideRefs=refs/afs',
      // On Windows git asks the system's own store unless told to use the file it is given.
      ...(this.caFile ? ['-c', 'http.schannelUseSSLCAInfo=true'] : []),
    ];
  }

  /**
   * AFS-60: how git runs ssh. Host keys: the server's own known_hosts (data folder) first, where a
   * host seen for the first time is added (trust on first use), then the account's, read too; a
   * key that differs from a trusted one stops the call. With a key from a credential: only that
   * key. A key with a passphrase is unlocked by a helper that reads it from a private file (ssh
   * asks no one: no password or keyboard sign-in either).
   */
  private sshCommand(key?: { file: string; user?: string; askpass?: boolean }): string {
    return [
      'ssh',
      // BatchMode would refuse even the helper; without a key there is nothing to ask for.
      ...(key?.askpass ? [] : ['-o', 'BatchMode=yes']),
      '-o',
      'ConnectTimeout=20',
      '-o',
      'PasswordAuthentication=no',
      '-o',
      'KbdInteractiveAuthentication=no',
      '-o',
      'StrictHostKeyChecking=accept-new',
      '-o',
      `"UserKnownHostsFile=${this.knownHosts.replace(/\\/g, '/')} ~/.ssh/known_hosts"`,
      ...(key
        ? [
            '-i',
            shellPath(key.file),
            '-o',
            'IdentitiesOnly=yes',
            '-o',
            'IdentityAgent=none',
            ...(key.user ? ['-o', shellWord(`User=${key.user}`)] : []),
          ]
        : []),
    ].join(' ');
  }

  /**
   * AFS-60: what one git call needs to sign in to `url`: the HTTPS header, or for an SSH key the
   * key in a private folder of its own for this call only (and the passphrase helper), removed by
   * `dispose` as soon as the call ends.
   */
  private signIn(
    url: string,
    auth: GitAuth | undefined,
  ): { env: Record<string, string>; dispose(): void } {
    if (!isKey(auth) || !sshHost(url)) return { env: authEnv(url, auth), dispose: () => undefined };
    // A user in the address wins; otherwise the credential's.
    const inUrl = /^[\w.-]+@/.test(url) || /^ssh:\/\/[^/@]+@/i.test(url);
    const user = inUrl ? undefined : auth.username;
    // One saved by an earlier version was not checked.
    const wrong = user ? sshUserProblem(user) : undefined;
    if (wrong)
      throw new GitError(`The project's credential cannot be used for its repository. ${wrong}`);
    const dir = mkdtempSync(join(tmpdir(), 'afs-ssh-'));
    try {
      chmodSync(dir, 0o700);
      const file = join(dir, 'key');
      const text = auth.privateKey.replace(/\r\n/g, '\n');
      writeFileSync(file, text.endsWith('\n') ? text : `${text}\n`, { mode: 0o600 });
      const env: Record<string, string> = {};
      if (auth.passphrase) {
        const pass = join(dir, 'passphrase');
        writeFileSync(pass, auth.passphrase, { mode: 0o600 });
        const helper = join(dir, 'askpass');
        writeFileSync(helper, `#!/bin/sh\ncat ${shellPath(pass)}\n`, { mode: 0o700 });
        env.SSH_ASKPASS = helper.replace(/\\/g, '/');
        env.SSH_ASKPASS_REQUIRE = 'force';
        env.DISPLAY = env.DISPLAY ?? 'none';
      }
      env.GIT_SSH_COMMAND = this.sshCommand({
        file,
        ...(user ? { user } : {}),
        askpass: !!auth.passphrase,
      });
      return { env, dispose: () => rmSync(dir, { recursive: true, force: true }) };
    } catch (e) {
      rmSync(dir, { recursive: true, force: true });
      throw e;
    }
  }

  /**
   * AFS-574: `call` at the source's address, and at the one it redirects to on the same origin. Git
   * itself follows no redirect of a call that signs in; one without a sign-in has nothing to give
   * away and goes as git does it.
   */
  private async follow<T>(
    url: string,
    env: Record<string, string>,
    call: (env: Record<string, string>, url: string) => Promise<T>,
  ): Promise<T> {
    let at = url;
    for (let hops = 0; ; hops++)
      try {
        return await call(env, at);
      } catch (e) {
        if (!env.GIT_CONFIG_COUNT || !(e instanceof GitError) || !REDIRECTED.test(e.detail))
          throw e;
        if (hops >= MAX_REDIRECTS)
          throw new GitError(
            "The source redirects again and again: check the project's repository address",
            e.detail,
          );
        const location = await this.locationOf(at, env);
        if (!location)
          throw new GitError(
            "The source answers git with a redirect that is not followed with a credential: check the project's repository address",
            e.detail,
          );
        at = redirectedTo(at, location);
      }
  }

  /**
   * Where a source redirects a git client to. Git says only that it was redirected, so it is asked
   * once more to write down the answer's headers: by git, so with the same proxy, certificates and
   * sign-in. What it writes is read here and goes nowhere else.
   */
  private async locationOf(url: string, env: Record<string, string>): Promise<string | undefined> {
    const said = await this.run(['ls-remote', '--heads', '--', url], {
      timeoutMs: READ_TIMEOUT_MS,
      env: { ...env, GIT_TRACE_CURL: '1', GIT_TRACE_CURL_NO_DATA: '1' },
    }).then(
      () => '',
      (e: unknown) => (e instanceof GitError ? e.detail : ''),
    );
    return [...said.matchAll(/<= Recv header: location:[ \t]*(\S[^\r\n]*)/gi)].at(-1)?.[1]?.trim();
  }

  /**
   * AFS-574: where a push to a project is passed on to. The hook runs git once and cannot look where
   * a source points, so that is done before. A source that cannot be read now is the hook's to
   * tell.
   */
  async pushTarget(
    url: string,
    auth?: GitAuth,
  ): Promise<Pick<ServeOptions, 'upstream' | 'refused'>> {
    if (isKey(auth))
      try {
        this.signIn(url, auth).dispose();
      } catch (e) {
        if (e instanceof GitError) return { upstream: url, refused: e.message };
        throw e;
      }
    if (!authEnv(url, auth).GIT_CONFIG_COUNT) return { upstream: url };
    let at = url;
    let redirected = false;
    try {
      await this.withSource(url, auth, async (env, to) => {
        redirected ||= to !== url;
        at = to;
        await this.run(['ls-remote', '--heads', '--', to], {
          timeoutMs: READ_TIMEOUT_MS,
          env,
        }).catch((e: unknown) => {
          if (e instanceof GitError && REDIRECTED.test(e.detail)) redirected = true;
          throw e;
        });
      });
    } catch (e) {
      if (redirected && e instanceof GitError) return { upstream: url, refused: e.message };
    }
    return { upstream: at };
  }

  /** A call to a source with its sign-in, and a note when a host is trusted for the first time. */
  private async withSource<T>(
    url: string,
    auth: GitAuth | undefined,
    call: (env: Record<string, string>, url: string) => Promise<T>,
  ): Promise<T> {
    const host = sshHost(url);
    const before = host ? this.knownHostsSize() : 0;
    const sign = this.signIn(url, auth);
    try {
      return await this.follow(url, sign.env, call);
    } catch (cause) {
      const e = withoutAuth(cause, auth);
      // ssh on Linux says a wrong passphrase as a refused key.
      if (
        e instanceof GitError &&
        isKey(auth) &&
        auth.passphrase &&
        e.message === 'The source refused the SSH key (Permission denied)'
      )
        throw new GitError(
          "The source refused the SSH key (Permission denied), or the key's passphrase is wrong",
          e.detail,
        );
      // AFS-498: "could not read Username ... terminal prompts disabled" is what git says of a wrong
      // token too.
      if (e instanceof GitError && !e.hostKeyChanged && SIGN_IN_WANTED.test(e.detail))
        throw new GitError(auth ? SIGN_IN_REFUSED : SIGN_IN_NEEDED, e.detail);
      throw e;
    } finally {
      sign.dispose();
      if (host && this.knownHostsSize() !== before && this.options.onTrusted) {
        const keys = await this.hostKeys(url).catch(() => []);
        this.options.onTrusted(host, keys);
      }
    }
  }

  private knownHostsSize(): number {
    try {
      return statSync(this.knownHosts).size;
    } catch {
      return 0;
    }
  }

  /** AFS-60: the fingerprints of the host keys the server trusts for an ssh address. */
  async hostKeys(url: string): Promise<string[]> {
    const host = sshHost(url);
    if (!host || !existsSync(this.knownHosts)) return [];
    const out = await new Promise<string>((resolve) =>
      execFile(
        'ssh-keygen',
        ['-l', '-F', host, '-f', this.knownHosts],
        { timeout: READ_TIMEOUT_MS, windowsHide: true },
        (error, stdout) => resolve(error ? '' : String(stdout)),
      ),
    );
    // "<host> <type> SHA256:…" per key; comment lines start with #.
    return out
      .split('\n')
      .filter((l) => l.trim() && !l.startsWith('#'))
      .map((l) => l.trim().split(/\s+/).slice(1).join(' '));
  }

  /** AFS-60: forgets the host keys trusted for an address; the next call trusts what it finds. */
  async forgetHostKeys(url: string): Promise<void> {
    const host = sshHost(url);
    if (!host || !existsSync(this.knownHosts)) return;
    await new Promise<void>((resolve, reject) =>
      execFile(
        'ssh-keygen',
        ['-R', host, '-f', this.knownHosts],
        { timeout: READ_TIMEOUT_MS, windowsHide: true },
        (error) =>
          error ? reject(new GitError('The host key could not be forgotten')) : resolve(),
      ),
    );
    rmSync(`${this.knownHosts}.old`, { force: true });
  }

  private env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    return {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      // The server's own outgoing trust (AFS_CA_FILE) and proxy, when it has them.
      ...(this.caFile
        ? { GIT_SSL_CAINFO: this.caFile }
        : process.env.GIT_SSL_CAINFO
          ? { GIT_SSL_CAINFO: process.env.GIT_SSL_CAINFO }
          : {}),
      // Which hosts go round the proxy with it, in both spellings: the proxy alone sent an internal
      // git server's address to it.
      ...Object.fromEntries(
        ['HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy'].flatMap((name) =>
          process.env[name] ? [[name, process.env[name]]] : [],
        ),
      ),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: this.emptyConfig,
      // Never wait for someone to type: a fetch that needs a password fails at once.
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '',
      SSH_ASKPASS: '',
      GCM_INTERACTIVE: 'never',
      GIT_SSH_COMMAND: this.sshCommand(),
      GIT_ALLOW_PROTOCOL: this.options.allowLocal ? 'https:ssh:file:http' : 'https:ssh',
      LC_ALL: 'C',
      ...extra,
    } as NodeJS.ProcessEnv;
  }

  /**
   * AFS-404: a three-way merge of one text file (`git merge-file`): `ours` and `theirs` both
   * changed `base`. Clean: the merged text; otherwise undefined (the texts clash).
   */
  async mergeText(base: string, ours: string, theirs: string): Promise<string | undefined> {
    const dir = await mkdtemp(join(tmpdir(), 'afs-merge-'));
    try {
      const paths = ['ours', 'base', 'theirs'].map((n) => join(dir, n));
      await Promise.all(
        [ours, base, theirs].map((text, i) => writeFile(paths[i] as string, text, 'utf8')),
      );
      return await new Promise((resolve, reject) => {
        execFile(
          'git',
          ['merge-file', '-p', ...paths],
          { timeout: 30_000, encoding: 'utf8', windowsHide: true, env: this.env() },
          (error, stdout) => {
            if (!error) return resolve(stdout);
            // A positive exit code counts the clashes; anything else is git failing.
            const code = (error as { code?: unknown }).code;
            if (typeof code === 'number' && code > 0) return resolve(undefined);
            reject(new GitError('The files could not be merged'));
          },
        );
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** Whether the folder of the repositories has no room for another commit. */
  isFull(): boolean {
    try {
      const { bavail, bsize } = statfsSync(this.options.reposDir);
      return bavail * bsize < NO_ROOM_BYTES;
    } catch {
      // Not every file system says it.
      return false;
    }
  }

  private noSpace(said: string): boolean {
    // `remote:` is the Git host, and its disk.
    const own = said.replace(/^remote:.*$/gm, '');
    return NO_SPACE.test(own) || (NOT_WRITTEN.test(own) && this.isFull());
  }

  private full(said = ''): GitError {
    const e = new GitError(DISK_FULL, said);
    e.code = 'ENOSPC';
    return e;
  }

  /** Refuses what is going to write when there is no room for it. */
  needRoom(): void {
    if (this.isFull()) throw this.full();
  }

  private run(
    args: string[],
    options: {
      cwd?: string;
      timeoutMs: number;
      maxBytes?: number;
      env?: Record<string, string>;
      input?: string;
    },
  ): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      let ending: Promise<void> | undefined;
      const timer = setTimeout(() => {
        ending = endGit(child);
      }, options.timeoutMs);
      const child = execFile(
        'git',
        [...this.base(), ...args],
        {
          cwd: options.cwd,
          maxBuffer: options.maxBytes ?? 16 * 1024 * 1024,
          encoding: 'buffer',
          windowsHide: true,
          env: this.env(options.env),
        },
        async (error, stdout, stderr) => {
          clearTimeout(timer);
          if (!error) return resolve(stdout);
          await ending;
          if ((error as { code?: string }).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
            return reject(new GitError('Git gave more than was asked for', 'maxBuffer'));
          const said = scrub(stderr.toString('utf8'));
          if (this.othersRepo(said)) return reject(new NotOwner());
          if (this.noSpace(said)) return reject(this.full(said));
          const timedOut = ending !== undefined;
          const ssh = timedOut ? undefined : sshReason(said);
          reject(
            new GitError(
              timedOut
                ? `Git did not finish in ${Math.round(options.timeoutMs / 1000)} seconds`
                : (ssh?.message ?? gitReason(said)),
              said,
              ssh?.hostKeyChanged,
            ),
          );
        },
      );
      if (options.input !== undefined) {
        // A git that ended early says why itself: writing to it then is no error of its own.
        child.stdin?.on('error', () => undefined);
        child.stdin?.end(options.input);
      }
    });
  }

  /**
   * Makes sure the project's repository exists, and that a clone of it starts on `ref`.
   * A repository that has no commit yet is a repository all the same.
   */
  async ensure(projectId: string, ref: string): Promise<void> {
    const problem = refProblem(ref);
    if (problem) throw new GitError(problem);
    const dir = this.mirror(projectId);
    if (!existsSync(join(dir, 'HEAD')))
      await this.run(['init', '--bare', '--quiet', dir], { timeoutMs: READ_TIMEOUT_MS });
    // Written only when it changes: a clone of a repository on a full disk writes nothing.
    if (readFileSync(join(dir, 'HEAD'), 'utf8').trim() === `ref: refs/heads/${ref}`) return;
    await this.run(['symbolic-ref', 'HEAD', `refs/heads/${ref}`], {
      cwd: dir,
      timeoutMs: READ_TIMEOUT_MS,
    });
  }

  /** How many objects of a repository are files of their own; 0 for one that is not there. */
  async looseObjects(projectId: string): Promise<number> {
    const cwd = this.mirror(projectId);
    if (!existsSync(cwd)) return 0;
    const out = await this.run(['count-objects'], { cwd, timeoutMs: READ_TIMEOUT_MS });
    return Number.parseInt(out.toString('utf8'), 10) || 0;
  }

  /**
   * Puts what the refs need into a pack, and removes the single files that are in one (pack.ts).
   * Never `gc` nor `repack -a`: those remove objects or packs somebody may be using.
   */
  async pack(projectId: string): Promise<void> {
    await this.run(['repack', '-d', '-l', '-n', '--quiet'], {
      cwd: this.mirror(projectId),
      timeoutMs: FETCH_TIMEOUT_MS,
    });
  }

  /** Brings the mirror up to date with every branch of `url`, signed in with `auth` if given. */
  async fetch(projectId: string, url: string, auth?: GitAuth): Promise<void> {
    const problem = gitUrlProblem(url, this.options.allowLocal);
    if (problem) throw new GitError(problem);
    // Branches only, exactly as the source has them: one deleted there is deleted here.
    await this.withSource(url, auth, (env, at) =>
      this.run(
        [
          'fetch',
          '--prune',
          '--no-tags',
          '--force',
          '--quiet',
          '--',
          at,
          '+refs/heads/*:refs/heads/*',
        ],
        { cwd: this.mirror(projectId), timeoutMs: FETCH_TIMEOUT_MS, env },
      ),
    );
  }

  /** The commit a branch is at. Rejects with a GitError that names the branches there are. */
  async resolve(projectId: string, ref: string): Promise<string> {
    const problem = refProblem(ref);
    if (problem) throw new GitError(problem);
    try {
      const out = await this.run(
        ['rev-parse', '--verify', '--quiet', `refs/heads/${ref}^{commit}`],
        { cwd: this.mirror(projectId), timeoutMs: READ_TIMEOUT_MS },
      );
      const commit = out.toString('utf8').trim();
      if (!COMMIT.test(commit)) throw new Error('not a commit');
      return commit;
    } catch (e) {
      if (e instanceof RepoClosed) throw e;
      const branches = await this.branches(projectId).catch(unlessClosed([] as string[]));
      throw new GitError(
        `${NO_BRANCH}${ref}${branches.length ? ` (it has ${branches.slice(0, 8).join(', ')})` : ''}`,
      );
    }
  }

  /**
   * Brings a project's mirror up to date with every branch of `url`, and resolves with the
   * commit `ref` is at. Rejects with a GitError that says why, in words fit for the project's
   * page: the repository cannot be reached, the branch is not there.
   */
  async sync(projectId: string, url: string, ref: string): Promise<string> {
    const problem = gitUrlProblem(url, this.options.allowLocal) ?? refProblem(ref);
    if (problem) throw new GitError(problem);
    await this.ensure(projectId, ref);
    await this.fetch(projectId, url);
    return this.resolve(projectId, ref);
  }

  /**
   * AFS-171: the branches a source has, read without keeping anything (a project's address checked
   * before the project is made). Rejects with a GitError that says why it cannot be read.
   */
  async remoteBranches(url: string, auth?: GitAuth): Promise<string[]> {
    return [...(await this.remoteHeads(url, auth)).keys()].sort();
  }

  /** AFS-568: as `remoteBranches`, with the commit each is at there. */
  async remoteHeads(url: string, auth?: GitAuth): Promise<Map<string, string>> {
    const problem = gitUrlProblem(url, this.options.allowLocal);
    if (problem) throw new GitError(problem);
    const out = await this.withSource(url, auth, (env, at) =>
      this.run(['ls-remote', '--heads', '--', at], { timeoutMs: READ_TIMEOUT_MS, env }),
    );
    const heads = new Map<string, string>();
    for (const line of out.toString('utf8').split(/\r?\n/)) {
      const [commit, ref] = line.split(/\s+/);
      if (commit && ref?.startsWith('refs/heads/'))
        heads.set(ref.slice('refs/heads/'.length), commit);
    }
    return heads;
  }

  /** The branches the mirror has. */
  async branches(projectId: string): Promise<string[]> {
    return [...(await this.refs(projectId)).keys()].sort();
  }

  /**
   * AFS-59: every branch with its newest commit (author, time, subject) and how many of its
   * commits are not on `base` (the project's branch), newest commit first.
   */
  async branchDetails(projectId: string, base: string): Promise<BranchInfo[]> {
    const cwd = this.mirror(projectId);
    const out = await this.run(
      [
        'for-each-ref',
        '--sort=-committerdate',
        '--format=%(refname:lstrip=2)%00%(objectname)%00%(authorname)%00%(committerdate:iso-strict)%00%(subject)',
        'refs/heads',
      ],
      { cwd, timeoutMs: READ_TIMEOUT_MS },
    );
    const baseCommit = (await this.refs(projectId)).get(base);
    const branches: BranchInfo[] = [];
    for (const line of out.toString('utf8').split('\n')) {
      const [name, commit, author, at, subject] = line.split('\0');
      if (!name || !commit || !COMMIT.test(commit)) continue;
      let ahead = 0;
      if (baseCommit && commit !== baseCommit)
        ahead = Number(
          (
            await this.run(['rev-list', '--count', commit, `^${baseCommit}`], {
              cwd,
              timeoutMs: READ_TIMEOUT_MS,
            })
          )
            .toString('utf8')
            .trim(),
        );
      else if (!baseCommit)
        ahead = Number(
          (await this.run(['rev-list', '--count', commit], { cwd, timeoutMs: READ_TIMEOUT_MS }))
            .toString('utf8')
            .trim(),
        );
      branches.push({
        name,
        commit,
        author: author ?? '',
        at: at ?? '',
        subject: subject ?? '',
        ahead,
      });
    }
    return branches;
  }

  /** A branch name or a commit (full or abbreviated) of the mirror, as a commit. */
  async commitOf(projectId: string, from: string): Promise<string> {
    if (/^[0-9a-f]{7,40}$/.test(from)) {
      try {
        const out = await this.run(['rev-parse', '--verify', '--quiet', `${from}^{commit}`], {
          cwd: this.mirror(projectId),
          timeoutMs: READ_TIMEOUT_MS,
        });
        const commit = out.toString('utf8').trim();
        if (COMMIT.test(commit)) return commit;
      } catch (e) {
        if (e instanceof RepoClosed) throw e;
        // Not a commit: perhaps a branch named like one.
      }
    }
    return this.resolve(projectId, from);
  }

  /**
   * AFS-59: makes `branch` at `commit` (it must not exist), or deletes it (`commit` undefined)
   * from `old`: at the source first when the project has one, so the mirror changes only when the
   * source took it; then in the mirror, only if the branch there is still as expected.
   */
  async setBranch(
    projectId: string,
    branch: string,
    change: { old?: string; commit?: string },
    upstream?: { url: string; auth?: GitAuth },
  ): Promise<void> {
    const problem = refProblem(branch);
    if (problem) throw new GitError(problem);
    await this.mayChange();
    const { old, commit } = change;
    if ((old && !COMMIT.test(old)) || (commit && !COMMIT.test(commit)) || (!old && !commit))
      throw new GitError('Not a commit');
    const cwd = this.mirror(projectId);
    const ref = `refs/heads/${branch}`;
    if (upstream) {
      const urlProblem = gitUrlProblem(upstream.url, this.options.allowLocal);
      if (urlProblem) throw new GitError(urlProblem);
      await this.withSource(upstream.url, upstream.auth, (env, at) =>
        this.run(
          [
            'push',
            '--quiet',
            '--atomic',
            `--force-with-lease=${ref}:${old ?? ''}`,
            '--',
            at,
            commit ? `${commit}:${ref}` : `:${ref}`,
          ],
          { cwd, timeoutMs: FETCH_TIMEOUT_MS, env },
        ),
      );
    }
    if (commit)
      await this.run(['update-ref', ref, commit, old ?? '0'.repeat(40)], {
        cwd,
        timeoutMs: READ_TIMEOUT_MS,
      });
    else
      await this.run(['update-ref', '-d', ref, old as string], { cwd, timeoutMs: READ_TIMEOUT_MS });
  }

  /**
   * AFS-526: pushes branches to a repository that has none of these names, all or none. The lease
   * says "not there": a branch somebody made there meanwhile refuses the push and is not touched.
   */
  async pushNew(
    projectId: string,
    url: string,
    branches: ReadonlyMap<string, string>,
    auth?: GitAuth,
  ): Promise<void> {
    const problem = gitUrlProblem(url, this.options.allowLocal);
    if (problem) throw new GitError(problem);
    const refs = [...branches].map(([branch, commit]) => [`refs/heads/${branch}`, commit]);
    await this.withSource(url, auth, (env, at) =>
      this.run(
        [
          'push',
          '--quiet',
          '--atomic',
          ...refs.map(([ref]) => `--force-with-lease=${ref}:`),
          '--',
          at,
          ...refs.map(([ref, commit]) => `${commit}:${ref}`),
        ],
        { cwd: this.mirror(projectId), timeoutMs: PUSH_ALL_TIMEOUT_MS, env },
      ),
    );
  }

  /** Every branch of the mirror with the commit it is at. */
  async refs(projectId: string): Promise<Map<string, string>> {
    const out = await this.run(
      ['for-each-ref', '--format=%(objectname) %(refname:lstrip=2)', 'refs/heads'],
      { cwd: this.mirror(projectId), timeoutMs: READ_TIMEOUT_MS },
    );
    const refs = new Map<string, string>();
    for (const line of out.toString('utf8').split('\n')) {
      const at = line.indexOf(' ');
      if (at > 0) refs.set(line.slice(at + 1), line.slice(0, at));
    }
    return refs;
  }

  /** The paths of every file at a commit, with forward slashes. */
  async files(projectId: string, commit: string): Promise<string[]> {
    if (!COMMIT.test(commit)) throw new GitError('Not a commit');
    const out = await this.run(['ls-tree', '-r', '-z', '--name-only', commit], {
      cwd: this.mirror(projectId),
      timeoutMs: READ_TIMEOUT_MS,
      maxBytes: 64 * 1024 * 1024,
    });
    return out.toString('utf8').split('\0').filter(Boolean);
  }

  /** A file's bytes at a commit; undefined when the commit has no such file. */
  async read(projectId: string, commit: string, path: string): Promise<Buffer | undefined> {
    if (!COMMIT.test(commit)) throw new GitError('Not a commit');
    // A path names a file inside the repository: nothing that leaves it or reads as a revision.
    if (!path || path.startsWith('/') || path.includes('\0') || path.split('/').includes('..'))
      throw new GitError('Not a path inside the repository');
    try {
      return await this.run(['cat-file', 'blob', `${commit}:${path}`], {
        cwd: this.mirror(projectId),
        timeoutMs: READ_TIMEOUT_MS,
        maxBytes: MAX_FILE_BYTES,
      });
    } catch (e) {
      if (e instanceof GitError && /maxBuffer/i.test(e.detail + e.message))
        throw new GitError(`The file is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB`);
      return unlessClosed(undefined)(e);
    }
  }

  /** The bytes of these blobs by their object, read in one go: a process per file takes seconds. */
  async blobs(projectId: string, objects: readonly string[]): Promise<Map<string, Buffer>> {
    const found = new Map<string, Buffer>();
    if (!objects.length) return found;
    const batch = await this.run(['cat-file', '--batch'], {
      cwd: this.mirror(projectId),
      timeoutMs: FETCH_TIMEOUT_MS,
      maxBytes: 64 * 1024 * 1024,
      input: `${objects.join('\n')}\n`,
    });
    // Each: "<object> blob <size>", the bytes, a line end.
    for (let at = 0; at < batch.length; ) {
      const end = batch.indexOf(10, at);
      const head = /^([0-9a-f]+) blob (\d+)$/.exec(batch.toString('latin1', at, end));
      if (end < 0 || !head) throw new GitError('The files of the commit cannot be read');
      const till = end + 1 + Number(head[2]);
      found.set(head[1] as string, batch.subarray(end + 1, till));
      at = till + 1;
    }
    return found;
  }

  /** AFS-492: the submodules and Git LFS files of a commit, whose content the server has not. */
  notHeld(projectId: string, commit: string): Promise<NotHeld> {
    const key = `${projectId} ${commit}`;
    let known = this.notHeldOf.get(key);
    if (!known) {
      known = this.lookNotHeld(projectId, commit);
      this.notHeldOf.set(key, known);
      known.catch(() => this.notHeldOf.delete(key));
      if (this.notHeldOf.size > NOT_HELD_KEPT)
        this.notHeldOf.delete(this.notHeldOf.keys().next().value as string);
    }
    return known;
  }

  private async lookNotHeld(projectId: string, commit: string): Promise<NotHeld> {
    if (!COMMIT.test(commit)) throw new GitError('Not a commit');
    const opts = {
      cwd: this.mirror(projectId),
      timeoutMs: FETCH_TIMEOUT_MS,
      maxBytes: 64 * 1024 * 1024,
    };
    const out = await this.run(['ls-tree', '-r', '-l', '-z', commit], opts);
    const submodules: string[] = [];
    /** Files as small as a pointer, by object. */
    const small = new Map<string, string[]>();
    for (const line of out.toString('utf8').split('\0')) {
      const m = /^(\d{6}) (\w+) ([0-9a-f]{40,64}) +(-|\d+)\t(.+)$/s.exec(line);
      if (!m) continue;
      const [, mode, type, object, size, path] = m as unknown as string[];
      if (type === 'commit') submodules.push(path as string);
      else if (
        mode !== '120000' &&
        Number(size) >= POINTER_BYTES.min &&
        Number(size) < POINTER_BYTES.max
      )
        small.set(object as string, [...(small.get(object as string) ?? []), path as string]);
    }
    const lfs: string[] = [];
    const objects = [...small.keys()];
    for (let i = 0; i < objects.length; i += 5000) {
      for (const [object, bytes] of await this.blobs(projectId, objects.slice(i, i + 5000)))
        if (POINTER.test(bytes.toString('utf8'))) lfs.push(...(small.get(object) ?? []));
    }
    lfs.sort();
    // Which of them git leaves out of an archive of the commit: what a remote worker gets is one.
    const inArchive = new Set<string>();
    const all = [...submodules, ...lfs];
    for (let i = 0; i < all.length; i += 100) {
      const archive = await this.run(
        ['--literal-pathspecs', 'archive', '--format=tar', commit, '--', ...all.slice(i, i + 100)],
        opts,
      );
      await tar.list({
        input: archive,
        onEntry: (e) => {
          inArchive.add(e.path.replace(/\/$/, ''));
        },
      });
    }
    const there = (path: string) => inArchive.has(path);
    return {
      submodules: submodules.filter(there),
      lfs: lfs.filter(there),
      leftOut: all.filter((p) => !there(p)),
    };
  }

  /**
   * Puts `dir` exactly at `commit`: the repository's files and nothing else. A folder that
   * is a checkout already is reset and cleaned; otherwise one is made (a git worktree of the
   * mirror, so the objects are not copied).
   */
  async checkout(projectId: string, commit: string, dir: string): Promise<void> {
    await this.put(projectId, commit, dir);
    // AFS-492: a submodule or LFS file the repository leaves out of what it ships is not there at
    // all, as on a remote worker: a step that does use it fails, where an empty folder or a
    // pointer would pass for the real thing.
    for (const path of (await this.notHeld(projectId, commit)).leftOut)
      await rm(join(dir, ...path.split('/')), { recursive: true, force: true });
  }

  private async put(projectId: string, commit: string, dir: string): Promise<void> {
    if (!COMMIT.test(commit)) throw new GitError('Not a commit');
    const mirror = this.mirror(projectId);
    const opts = { timeoutMs: FETCH_TIMEOUT_MS };
    await this.run(['--git-dir', mirror, 'worktree', 'prune'], opts);
    if (existsSync(join(dir, '.git'))) {
      await this.run(['-C', dir, 'reset', '--hard', '--quiet', commit], opts);
      await this.run(['-C', dir, 'clean', '-ffdxq'], opts);
      return;
    }
    await this.run(
      ['--git-dir', mirror, 'worktree', 'add', '--force', '--detach', '--quiet', dir, commit],
      opts,
    );
  }

  /**
   * AFS-331 (ADR-0041 §1.5): the repository's files at `commit` as a tar.gz (`git archive`), for
   * a remote worker's job: it never clones, so it needs no git credential. A stream: a large
   * repository is not held in memory. Fails (an error on the stream) when the commit is missing.
   */
  archive(projectId: string, commit: string): NodeJS.ReadableStream {
    if (!COMMIT.test(commit)) throw new GitError('Not a commit');
    const child = spawn(
      'git',
      [...this.base(), '--git-dir', this.mirror(projectId), 'archive', '--format=tar.gz', commit],
      { windowsHide: true, env: this.env() },
    );
    // AFS-568: git's own output has ended by the time git says that it failed: what is handed out
    // ends only after that, or an archive cut short passes for a whole one.
    const out = new PassThrough();
    const timer = setTimeout(() => child.kill(), FETCH_TIMEOUT_MS);
    const failed = (why: string) => {
      clearTimeout(timer);
      out.destroy(new GitError(why));
    };
    // Whoever reads it hears of it; before anybody does, it must not end the server.
    out.on('error', () => undefined);
    out.on('close', () => child.kill());
    child.on('error', (e) => failed(`Git could not be started: ${e.message}`));
    let said = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      if (said.length < 4000) said += chunk.toString('utf8');
    });
    child.on('close', (code) => {
      if (code !== 0)
        return failed(scrub(said).split(/\r?\n/).filter(Boolean).at(-1) ?? 'Git failed');
      clearTimeout(timer);
      out.end();
    });
    child.stdout?.pipe(out, { end: false });
    return out;
  }

  /** AFS-510: folders this process reads a commit in now: a sweep leaves them. */
  readonly reading = new Set<string>();

  /** A commit's files for as long as `use` reads them, in a folder of their own. */
  async withFiles<T>(
    projectId: string,
    commit: string,
    use: (dir: string) => Promise<T>,
  ): Promise<T> {
    const base = this.options.workDir ? join(this.options.workDir, projectId) : tmpdir();
    const dir = join(base, `${INSIDE}${randomUUID()}`);
    this.reading.add(dir);
    try {
      await mkdir(base, { recursive: true });
      await this.checkout(projectId, commit, dir);
      return await use(dir);
    } finally {
      await this.removeCheckout(projectId, dir).catch(() =>
        rm(dir, { recursive: true, force: true }),
      );
      this.reading.delete(dir);
    }
  }

  /** Removes a working folder made by `checkout`. */
  async removeCheckout(projectId: string, dir: string): Promise<void> {
    const mirror = this.mirror(projectId);
    await this.run(['--git-dir', mirror, 'worktree', 'remove', '--force', dir], {
      timeoutMs: READ_TIMEOUT_MS,
    }).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
    await this.run(['--git-dir', mirror, 'worktree', 'prune'], {
      timeoutMs: READ_TIMEOUT_MS,
    }).catch(() => undefined);
  }

  /**
   * AFS-26: takes a git bundle of someone's work (one ref) into the repository under
   * refs/afs/dev/<id>, without touching any branch or reaching anything outside: the bundle is
   * checked against what the repository has, its objects are unpacked, the ref points at its one
   * head. Resolves with that commit.
   */
  async devBundle(projectId: string, file: string, id: string): Promise<string> {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(id)) throw new GitError('Not a bundle id');
    await this.mayChange();
    const cwd = this.mirror(projectId);
    try {
      await this.run(['bundle', 'verify', '--quiet', file], { cwd, timeoutMs: FETCH_TIMEOUT_MS });
    } catch (e) {
      const said = (e as GitError).message;
      throw new GitError(
        /prerequisite|lacks/i.test(said)
          ? 'The bundle starts from a commit the server does not have: bundle from a commit the server has, or the whole history'
          : `Not a git bundle the server can read: ${said}`,
      );
    }
    const heads = (
      await this.run(['bundle', 'list-heads', file], { cwd, timeoutMs: READ_TIMEOUT_MS })
    )
      .toString('utf8')
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => line.split(' ')[0] as string);
    if (heads.length !== 1 || !COMMIT.test(heads[0] ?? ''))
      throw new GitError('A dev run takes a bundle of one ref (the work to run)');
    const commit = heads[0] as string;
    await this.run(['bundle', 'unbundle', file], { cwd, timeoutMs: FETCH_TIMEOUT_MS });
    if (!(await this.hasCommit(projectId, commit)))
      throw new GitError('The bundle does not hold the commit it names');
    await this.run(['update-ref', `refs/afs/dev/${id}`, commit], {
      cwd,
      timeoutMs: READ_TIMEOUT_MS,
    });
    return commit;
  }

  /**
   * AFS-403: keeps a commit the server made itself (a draft as a commit) under refs/afs/dev/<id>,
   * as a bundle's commit is kept: on no branch, never shown to who clones.
   */
  async keepDev(projectId: string, id: string, commit: string): Promise<void> {
    await this.mayChange();
    if (!/^[A-Za-z0-9-]{1,64}$/.test(id)) throw new GitError('Not a bundle id');
    if (!COMMIT.test(commit) || !(await this.hasCommit(projectId, commit)))
      throw new GitError('Not a commit of this repository');
    await this.run(['update-ref', `refs/afs/dev/${id}`, commit], {
      cwd: this.mirror(projectId),
      timeoutMs: READ_TIMEOUT_MS,
    });
  }

  /** AFS-26: lets go of a dev run's commit (its objects stay until the repository is cleaned). */
  async dropDev(projectId: string, id: string): Promise<void> {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(id)) return;
    await this.run(['update-ref', '-d', `refs/afs/dev/${id}`], {
      cwd: this.mirror(projectId),
      timeoutMs: READ_TIMEOUT_MS,
    }).catch(() => undefined);
  }

  /** True when the repository has this commit. */
  async hasCommit(projectId: string, commit: string): Promise<boolean> {
    if (!COMMIT.test(commit)) return false;
    return this.run(['cat-file', '-e', `${commit}^{commit}`], {
      cwd: this.mirror(projectId),
      timeoutMs: READ_TIMEOUT_MS,
    }).then(() => true, unlessClosed(false));
  }

  /** AFS-357: true when `ancestor` is `commit` or in its history. */
  async isAncestor(projectId: string, ancestor: string, commit: string): Promise<boolean> {
    if (!COMMIT.test(ancestor) || !COMMIT.test(commit)) return false;
    if (ancestor === commit) return true;
    // Exit 1 (not an ancestor) and any failure alike: no.
    return this.run(['merge-base', '--is-ancestor', ancestor, commit], {
      cwd: this.mirror(projectId),
      timeoutMs: READ_TIMEOUT_MS,
    }).then(
      () => true,
      () => false,
    );
  }

  /**
   * AFS-568: the commits `old` has and none of `still` has, the newest first. Empty too when one of
   * `like` has their changes in other commits: rebased, squashed into one, or written again with
   * the same files. Merges are not counted where others are: they change nothing of their own.
   */
  async goneCommits(
    projectId: string,
    old: string,
    still: readonly string[],
    like: readonly string[] = [],
  ): Promise<string[]> {
    if (!COMMIT.test(old)) throw new GitError('Not a commit');
    const cwd = this.mirror(projectId);
    const lines = async (args: string[], input?: string) =>
      (
        await this.run(args, {
          cwd,
          timeoutMs: READ_TIMEOUT_MS,
          ...(input !== undefined ? { input } : {}),
        })
      )
        .toString('utf8')
        .split('\n')
        .filter((l) => COMMIT.test(l));
    const has = async (commits: readonly string[]) => {
      const out: string[] = [];
      for (const c of new Set(commits)) if (await this.hasCommit(projectId, c)) out.push(c);
      return out;
    };
    const tips = [old, ...(await has(still)).map((c) => `^${c}`)].join('\n');
    const all = await lines(['rev-list', `--max-count=${GONE_MOST}`, '--stdin'], `${tips}\n`);
    if (!all.length) return [];
    let left = all;
    for (const other of await has(like)) {
      const trees = await lines(['rev-parse', `${old}^{tree}`, `${other}^{tree}`]);
      if (trees.length === 2 && trees[0] === trees[1]) return [];
      const [base] = await lines(['merge-base', other, old]).catch(() => []);
      if (!base) continue;
      // Each commit on both sides is read for its changes: not of a whole long history.
      const [mine = 0, theirs = 0] = (
        await this.run(['rev-list', '--count', '--left-right', `${old}...${other}`], {
          cwd,
          timeoutMs: READ_TIMEOUT_MS,
        })
      )
        .toString('utf8')
        .split(/\s+/)
        .map(Number);
      if (mine > GONE_COMPARED || theirs > GONE_COMPARED) continue;
      const without = (tip: string) =>
        lines(['rev-list', '--right-only', '--cherry-pick', '--no-merges', `${other}...${tip}`]);
      const changes = new Set(await without(old));
      left = left.filter((c) => changes.has(c));
      if (!left.length) return [];
      // All of them as one commit: how a merge with "squash" leaves them.
      const one = (
        await this.run(['commit-tree', `${old}^{tree}`, '-p', base, '-m', 'As one'], {
          cwd,
          timeoutMs: READ_TIMEOUT_MS,
          env: {
            GIT_AUTHOR_NAME: 'Ansible Flow Server',
            GIT_AUTHOR_EMAIL: 'ansible-flow-server@localhost',
            GIT_COMMITTER_NAME: 'Ansible Flow Server',
            GIT_COMMITTER_EMAIL: 'ansible-flow-server@localhost',
          },
        })
      )
        .toString('utf8')
        .trim();
      if (!(await without(one)).length) return [];
    }
    return left;
  }

  /** AFS-568: keeps commits a branch lost, under refs/afs/lost/<id>: on no branch, shown to nobody. */
  async keepLost(projectId: string, id: string, commit: string): Promise<void> {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(id) || !COMMIT.test(commit))
      throw new GitError('Not a commit');
    await this.run(['update-ref', `refs/afs/lost/${id}`, commit], {
      cwd: this.mirror(projectId),
      timeoutMs: READ_TIMEOUT_MS,
    });
  }

  /** Lets go of them (their objects stay until the repository is cleaned). */
  async dropLost(projectId: string, id: string): Promise<void> {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(id)) return;
    await this.run(['update-ref', '-d', `refs/afs/lost/${id}`], {
      cwd: this.mirror(projectId),
      timeoutMs: READ_TIMEOUT_MS,
    }).catch(() => undefined);
  }

  /**
   * AFS-190: the commit an id names: a full id, or the start of one (7 characters at least, as
   * the pages and git show them). `ambiguous`: the start of more than one commit.
   */
  async findCommit(
    projectId: string,
    id: string,
  ): Promise<{ commit: string } | { none: true } | { ambiguous: true }> {
    if (!/^[0-9a-f]{7,40}$/.test(id)) return { none: true };
    if (COMMIT.test(id))
      return (await this.hasCommit(projectId, id)) ? { commit: id } : { none: true };
    // Every object whose id starts so; only commits count (a tree or a file may share the start).
    const out = await this.run(['rev-parse', `--disambiguate=${id}`], {
      cwd: this.mirror(projectId),
      timeoutMs: READ_TIMEOUT_MS,
    }).catch(() => Buffer.alloc(0));
    const commits: string[] = [];
    for (const name of out.toString('utf8').split('\n')) {
      const hash = name.trim();
      if (!COMMIT.test(hash) || !(await this.hasCommit(projectId, hash))) continue;
      commits.push(hash);
      if (commits.length > 1) return { ambiguous: true };
    }
    return commits[0] ? { commit: commits[0] } : { none: true };
  }

  /** AFS-190: the branches that have a commit (at their tip or behind it), by name. */
  async branchesWith(projectId: string, commit: string): Promise<string[]> {
    if (!COMMIT.test(commit)) return [];
    const out = await this.run(
      ['for-each-ref', '--contains', commit, '--format=%(refname:lstrip=2)', 'refs/heads'],
      { cwd: this.mirror(projectId), timeoutMs: READ_TIMEOUT_MS },
    );
    return out
      .toString('utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .sort();
  }

  /**
   * AFS-190: the files a commit changed, for its list in History: as changedFiles, but a file
   * moved (perhaps changed a little too) is one entry, `renamed`, with the path it had (`from`).
   */
  async commitFiles(
    projectId: string,
    from: string,
    to: string,
  ): Promise<
    { file: string; change: 'added' | 'changed' | 'removed' | 'renamed'; from?: string }[]
  > {
    if (!COMMIT.test(from) || !COMMIT.test(to)) throw new GitError('Not a commit');
    const out = await this.run(['diff', '--name-status', '--find-renames', '-z', from, to, '--'], {
      cwd: this.mirror(projectId),
      timeoutMs: READ_TIMEOUT_MS,
      maxBytes: 16 * 1024 * 1024,
    });
    const parts = out.toString('utf8').split('\0');
    const files: {
      file: string;
      change: 'added' | 'changed' | 'removed' | 'renamed';
      from?: string;
    }[] = [];
    for (let i = 0; i + 1 < parts.length; ) {
      const status = parts[i] ?? '';
      // A rename names two paths: the one it had, then the new one.
      if (status.startsWith('R')) {
        const old = parts[i + 1] ?? '';
        const file = parts[i + 2] ?? '';
        i += 3;
        if (file) files.push({ file, change: 'renamed', from: old });
        continue;
      }
      const file = parts[i + 1] ?? '';
      i += 2;
      if (!file) continue;
      files.push({
        file,
        change: status.startsWith('A') ? 'added' : status.startsWith('D') ? 'removed' : 'changed',
      });
    }
    return files;
  }

  /**
   * AFS-570: the commits between two that added something at a path (a file or a folder), newest
   * first, each with the commit before it on its branch.
   */
  async addedIn(
    projectId: string,
    from: string,
    to: string,
    path: string,
  ): Promise<{ commit: string; parent: string }[]> {
    if (!COMMIT.test(from) || !COMMIT.test(to)) throw new GitError('Not a commit');
    if (!path || path.startsWith('/') || path.includes('\0') || path.split('/').includes('..'))
      throw new GitError('Not a path inside the repository');
    const out = await this.run(
      [
        'log',
        '--first-parent',
        '-m',
        '--no-renames',
        '--diff-filter=A',
        '--max-count=50',
        '--format=%H %P',
        `${from}..${to}`,
        '--',
        path,
      ],
      { cwd: this.mirror(projectId), timeoutMs: READ_TIMEOUT_MS },
    );
    return out
      .toString('utf8')
      .split('\n')
      .flatMap((line) => {
        const [commit = '', parent = ''] = line.trim().split(' ');
        return commit && parent ? [{ commit, parent }] : [];
      });
  }

  /** AFS-570: the files moved between two commits; `same`: without a change of a byte. */
  async moves(
    projectId: string,
    from: string,
    to: string,
  ): Promise<{ from: string; to: string; same: boolean }[]> {
    if (!COMMIT.test(from) || !COMMIT.test(to)) throw new GitError('Not a commit');
    const out = await this.run(
      ['diff', '--name-status', '--find-renames', '--diff-filter=R', '-z', from, to, '--'],
      {
        cwd: this.mirror(projectId),
        timeoutMs: READ_TIMEOUT_MS,
        maxBytes: 16 * 1024 * 1024,
      },
    );
    const parts = out.toString('utf8').split('\0');
    const moves: { from: string; to: string; same: boolean }[] = [];
    for (let i = 0; i + 2 < parts.length; i += 3)
      moves.push({
        same: parts[i] === 'R100',
        from: parts[i + 1] as string,
        to: parts[i + 2] as string,
      });
    return moves;
  }

  /**
   * AFS-75: the files that differ between two commits, each added, changed or removed (a rename
   * is a removal and an addition: a flow is known by its path).
   */
  async changedFiles(
    projectId: string,
    from: string,
    to: string,
  ): Promise<{ file: string; change: 'added' | 'changed' | 'removed' }[]> {
    if (!COMMIT.test(from) || !COMMIT.test(to)) throw new GitError('Not a commit');
    const out = await this.run(['diff', '--name-status', '--no-renames', '-z', from, to, '--'], {
      cwd: this.mirror(projectId),
      timeoutMs: READ_TIMEOUT_MS,
      maxBytes: 16 * 1024 * 1024,
    });
    const parts = out.toString('utf8').split('\0');
    const files: { file: string; change: 'added' | 'changed' | 'removed' }[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const status = parts[i] ?? '';
      const file = parts[i + 1] ?? '';
      if (!file) continue;
      files.push({
        file,
        change: status.startsWith('A') ? 'added' : status.startsWith('D') ? 'removed' : 'changed',
      });
    }
    return files;
  }

  /**
   * AFS-75: the commits that changed a file, newest first: up to `commit`, and after `since`
   * when given (who changed it between two commits).
   */
  async fileHistory(
    projectId: string,
    commit: string,
    path: string,
    options: { since?: string; limit?: number } = {},
  ): Promise<{ commit: string; author: string; at: string; subject: string }[]> {
    if (!COMMIT.test(commit) || (options.since && !COMMIT.test(options.since)))
      throw new GitError('Not a commit');
    if (!path || path.startsWith('/') || path.includes('\0') || path.split('/').includes('..'))
      throw new GitError('Not a path inside the repository');
    const range = options.since ? `${options.since}..${commit}` : commit;
    const out = await this.run(
      [
        'log',
        '-z',
        `--max-count=${options.limit ?? 30}`,
        '--format=%H%x1f%an%x1f%aI%x1f%s',
        range,
        '--',
        path,
      ],
      { cwd: this.mirror(projectId), timeoutMs: READ_TIMEOUT_MS },
    );
    return out
      .toString('utf8')
      .split('\0')
      .filter(Boolean)
      .map((line) => {
        const [hash = '', author = '', at = '', subject = ''] = line.trim().split('\x1f');
        return { commit: hash, author, at, subject };
      });
  }

  /**
   * AFS-123: a page of the history up to `tip`, newest first, read as the designer reads it (AFD-320:
   * its log format, parser and filter). `skip` commits of the walk are passed over first; `paths`
   * keeps the commits that changed one of them. With a `filter` (words in the message, author,
   * hash or a changed file's path) the walk goes on in batches until `limit` commits match, the
   * history ends, or `budget` commits were read; `next` is where the walk goes on from, when there
   * is more to read.
   */
  async log(
    projectId: string,
    tip: string,
    options: {
      skip?: number;
      limit?: number;
      paths?: string[];
      filter?: string;
      budget?: number;
    } = {},
  ): Promise<{ commits: Commit[]; next?: number }> {
    if (!COMMIT.test(tip)) throw new GitError('Not a commit');
    for (const path of options.paths ?? [])
      if (!path || path.startsWith('/') || path.includes('\0') || path.split('/').includes('..'))
        throw new GitError('Not a path inside the repository');
    const limit = options.limit ?? 50;
    const filter = options.filter?.trim() ?? '';
    const read = async (skip: number, count: number) =>
      parseLog(
        (
          await this.run(
            [
              '-c',
              'core.quotePath=false',
              'log',
              '-z',
              '--name-status',
              `--format=${LOG_FORMAT}`,
              `--max-count=${count}`,
              ...(skip ? [`--skip=${skip}`] : []),
              tip,
              '--',
              ...(options.paths ?? []),
            ],
            { cwd: this.mirror(projectId), timeoutMs: READ_TIMEOUT_MS, maxBytes: 64 * 1024 * 1024 },
          )
        ).toString('utf8'),
      );
    let at = options.skip ?? 0;
    if (!filter) {
      const page = await read(at, limit + 1);
      return {
        commits: page.slice(0, limit),
        ...(page.length > limit ? { next: at + limit } : {}),
      };
    }
    // Filtered: read in batches and keep what matches; a long history is read a budget at a time.
    const budget = options.budget ?? 5000;
    const found: Commit[] = [];
    let readSoFar = 0;
    while (readSoFar < budget) {
      const want = Math.min(500, budget - readSoFar);
      const batch = await read(at, want);
      for (const [i, commit] of batch.entries()) {
        if (!commitMatches(commit, filter)) continue;
        if (found.length === limit) return { commits: found, next: at + i };
        found.push(commit);
      }
      at += batch.length;
      readSoFar += batch.length;
      if (batch.length < want) return { commits: found };
    }
    // The budget is spent: the walk goes on from here, if the history does.
    return (await read(at, 1)).length ? { commits: found, next: at } : { commits: found };
  }

  /**
   * AFS-76: a commit on top of `parent` that changes one file to `text`, made in the mirror with
   * git's plumbing (no working folder): the blob, a tree from the parent's with the file in it,
   * the commit by `author`. Nothing points at it until `publish` moves the branch.
   */
  async commitFile(
    projectId: string,
    change: {
      parent: string;
      path: string;
      text: string;
      author: { name: string; email: string };
      message: string;
    },
  ): Promise<string> {
    const { parent, path } = change;
    if (!COMMIT.test(parent)) throw new GitError('Not a commit');
    if (!path || path.startsWith('/') || path.includes('\0') || path.split('/').includes('..'))
      throw new GitError('Not a path inside the repository');
    const cwd = this.mirror(projectId);
    const work = await mkdtemp(join(tmpdir(), 'afs-commit-'));
    try {
      const file = join(work, 'blob');
      const message = join(work, 'message');
      await writeFile(file, change.text);
      await writeFile(message, change.message);
      const blob = (
        await this.run(['hash-object', '-w', '--', file], { cwd, timeoutMs: READ_TIMEOUT_MS })
      )
        .toString('utf8')
        .trim();
      // The file keeps its mode (an executable stays one).
      const listed = (
        await this.run(['ls-tree', parent, '--', path], { cwd, timeoutMs: READ_TIMEOUT_MS })
      ).toString('utf8');
      const mode = /^(\d{6}) blob /.exec(listed)?.[1] ?? '100644';
      const index = { GIT_INDEX_FILE: join(work, 'index') };
      await this.run(['read-tree', parent], { cwd, timeoutMs: READ_TIMEOUT_MS, env: index });
      await this.run(['update-index', '--add', '--cacheinfo', `${mode},${blob},${path}`], {
        cwd,
        timeoutMs: READ_TIMEOUT_MS,
        env: index,
      });
      const tree = (await this.run(['write-tree'], { cwd, timeoutMs: READ_TIMEOUT_MS, env: index }))
        .toString('utf8')
        .trim();
      const who = {
        GIT_AUTHOR_NAME: change.author.name,
        GIT_AUTHOR_EMAIL: change.author.email,
        GIT_COMMITTER_NAME: 'Ansible Flow Server',
        GIT_COMMITTER_EMAIL: 'ansible-flow-server@localhost',
      };
      const commit = (
        await this.run(['commit-tree', tree, '-p', parent, '-F', message], {
          cwd,
          timeoutMs: READ_TIMEOUT_MS,
          env: who,
        })
      )
        .toString('utf8')
        .trim();
      if (!COMMIT.test(commit)) throw new GitError('Git made no commit');
      return commit;
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  /**
   * AFS-78: the files of a commit with their mode, object and size (in bytes), paths with forward
   * slashes.
   */
  async tree(projectId: string, commit: string): Promise<TreeEntry[]> {
    if (!COMMIT.test(commit)) throw new GitError('Not a commit');
    const out = await this.run(['ls-tree', '-r', '-l', '-z', commit], {
      cwd: this.mirror(projectId),
      timeoutMs: READ_TIMEOUT_MS,
      maxBytes: 64 * 1024 * 1024,
    });
    const entries: TreeEntry[] = [];
    for (const line of out.toString('utf8').split('\0')) {
      const m = /^(\d{6}) (\w+) ([0-9a-f]{40,64}) +(-|\d+)\t(.+)$/s.exec(line);
      // Submodules (commit entries) are not files of this repository.
      if (m?.[2] !== 'blob') continue;
      if (!m) continue;
      entries.push({
        mode: m[1] as string,
        object: m[3] as string,
        size: Number(m[4]),
        path: m[5] as string,
      });
    }
    return entries;
  }

  /**
   * AFS-78: a commit on top of `parent` with files written (new bytes, or an object the
   * repository has, for a move) and files removed, made with git's plumbing as commitFile is.
   * Paths are checked by the caller.
   */
  async commitChanges(
    projectId: string,
    change: {
      parent: string;
      writes: { path: string; mode: string; bytes?: Buffer; object?: string }[];
      removes: string[];
      author: { name: string; email: string };
      message: string;
    },
  ): Promise<string> {
    if (!COMMIT.test(change.parent)) throw new GitError('Not a commit');
    const cwd = this.mirror(projectId);
    const work = await mkdtemp(join(tmpdir(), 'afs-files-'));
    try {
      // An empty work tree: some index changes ask for one, and none reads from it.
      const tree0 = join(work, 'tree');
      await mkdir(tree0);
      const env = { GIT_INDEX_FILE: join(work, 'index'), GIT_WORK_TREE: tree0 };
      const opts = { cwd, timeoutMs: FETCH_TIMEOUT_MS, env };
      await this.run(['read-tree', change.parent], opts);
      const fresh = change.writes.filter((w) => w.bytes);
      const objects = new Map<string, string>();
      for (let at = 0; at < fresh.length; at += 200) {
        const batch = fresh.slice(at, at + 200);
        const files = await Promise.all(
          batch.map(async (w, i) => {
            const file = join(work, `blob-${at + i}`);
            await writeFile(file, w.bytes as Buffer);
            return file;
          }),
        );
        const out = (await this.run(['hash-object', '-w', '--', ...files], opts))
          .toString('utf8')
          .trim()
          .split('\n');
        batch.forEach((w, i) => {
          const object = out[i]?.trim();
          if (!object) throw new GitError('Git stored no file');
          objects.set(w.path, object);
        });
      }
      // Removes first: a file may take the place of a folder that goes, and the other way round.
      for (let at = 0; at < change.removes.length; at += 200)
        await this.run(
          ['update-index', '--force-remove', '--', ...change.removes.slice(at, at + 200)],
          opts,
        );
      for (let at = 0; at < change.writes.length; at += 100) {
        const args = change.writes.slice(at, at + 100).flatMap((w) => {
          const object = w.object ?? objects.get(w.path);
          if (!object) throw new GitError('A file has no content');
          return ['--cacheinfo', `${w.mode},${object},${w.path}`];
        });
        await this.run(['update-index', '--add', ...args], opts);
      }
      const tree = (await this.run(['write-tree'], opts)).toString('utf8').trim();
      const message = join(work, 'message');
      await writeFile(message, change.message);
      const commit = (
        await this.run(['commit-tree', tree, '-p', change.parent, '-F', message], {
          ...opts,
          env: {
            ...env,
            GIT_AUTHOR_NAME: change.author.name,
            GIT_AUTHOR_EMAIL: change.author.email,
            GIT_COMMITTER_NAME: 'Ansible Flow Server',
            GIT_COMMITTER_EMAIL: 'ansible-flow-server@localhost',
          },
        })
      )
        .toString('utf8')
        .trim();
      if (!COMMIT.test(commit)) throw new GitError('Git made no commit');
      return commit;
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  /**
   * AFS-76: moves `branch` from `old` to `commit`: first in the project's source when it has one
   * (only if the branch there is still at `old`), then in the mirror, also only from `old`.
   */
  async publish(
    projectId: string,
    branch: string,
    old: string,
    commit: string,
    upstream?: { url: string; auth?: GitAuth },
  ): Promise<void> {
    const problem = refProblem(branch);
    if (problem) throw new GitError(problem);
    if (!COMMIT.test(old) || !COMMIT.test(commit)) throw new GitError('Not a commit');
    await this.mayChange();
    const cwd = this.mirror(projectId);
    const ref = `refs/heads/${branch}`;
    if (upstream) {
      const urlProblem = gitUrlProblem(upstream.url, this.options.allowLocal);
      if (urlProblem) throw new GitError(urlProblem);
      await this.withSource(upstream.url, upstream.auth, async (env, at) => {
        try {
          return await this.run(
            [
              'push',
              '--quiet',
              '--atomic',
              `--force-with-lease=${ref}:${old}`,
              '--',
              at,
              `${commit}:${ref}`,
            ],
            { cwd, timeoutMs: FETCH_TIMEOUT_MS, env },
          );
        } catch (e) {
          if (!(e instanceof GitError) || e.message !== MOVED_ON) throw e;
          // AFS-597: a branch that is gone there reads as one that moved, and trying again never helps.
          const there = await this.run(['ls-remote', '--', at, ref], {
            cwd,
            timeoutMs: READ_TIMEOUT_MS,
            env,
          }).catch(() => undefined);
          if (!there || there.length) throw e;
          throw new GitError(
            `The Git host has no branch ${branch} now, so nothing was pushed: it was deleted or renamed there, or is hidden from the project's credential. Put the branch back there, or choose another branch in the project's settings`,
            e.detail,
          );
        }
      });
    }
    await this.run(['update-ref', ref, commit, old], { cwd, timeoutMs: READ_TIMEOUT_MS });
  }

  /**
   * AFS-58: the first commit of an empty repository, with these files (paths checked by the
   * caller), on `branch`, which must not exist yet. The files are written to a scratch folder and
   * added with a scratch index, so the mirror never has a working folder.
   */
  async commitFirst(
    projectId: string,
    branch: string,
    files: Map<string, { bytes: Buffer; executable?: boolean }>,
    change: { author: { name: string; email: string }; message: string },
  ): Promise<string> {
    const problem = refProblem(branch);
    if (problem) throw new GitError(problem);
    const cwd = this.mirror(projectId);
    const work = await mkdtemp(join(tmpdir(), 'afs-start-'));
    try {
      const tree = join(work, 'tree');
      for (const [path, file] of files) {
        const at = join(tree, ...path.split('/'));
        await mkdir(dirname(at), { recursive: true });
        await writeFile(at, file.bytes);
      }
      const message = join(work, 'message');
      await writeFile(message, change.message);
      const env = { GIT_INDEX_FILE: join(work, 'index') };
      const opts = { cwd, timeoutMs: FETCH_TIMEOUT_MS, env };
      // -f: what was sent is committed, whatever a .gitignore in it says.
      await this.run(['--work-tree', tree, 'add', '-A', '-f', '--', '.'], opts);
      const programs = [...files].filter(([, f]) => f.executable).map(([p]) => p);
      for (let at = 0; at < programs.length; at += 200)
        await this.run(
          [
            '--work-tree',
            tree,
            'update-index',
            '--chmod=+x',
            '--',
            ...programs.slice(at, at + 200),
          ],
          opts,
        );
      const written = (await this.run(['write-tree'], opts)).toString('utf8').trim();
      const commit = (
        await this.run(['commit-tree', written, '-F', message], {
          ...opts,
          env: {
            ...env,
            GIT_AUTHOR_NAME: change.author.name,
            GIT_AUTHOR_EMAIL: change.author.email,
            GIT_COMMITTER_NAME: 'Ansible Flow Server',
            GIT_COMMITTER_EMAIL: 'ansible-flow-server@localhost',
          },
        })
      )
        .toString('utf8')
        .trim();
      if (!COMMIT.test(commit)) throw new GitError('Git made no commit');
      await this.mayChange();
      // The zero commit as the old value: only if the branch is still not there.
      await this.run(['update-ref', `refs/heads/${branch}`, commit, '0'.repeat(40)], {
        cwd,
        timeoutMs: READ_TIMEOUT_MS,
      });
      return commit;
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  /** True when a commit has a file or a folder at this path. */
  async exists(projectId: string, commit: string, path: string): Promise<boolean> {
    if (!COMMIT.test(commit)) throw new GitError('Not a commit');
    if (!path || path.startsWith('/') || path.includes('\0') || path.split('/').includes('..'))
      throw new GitError('Not a path inside the repository');
    const out = await this.run(
      ['ls-tree', '-z', '--name-only', commit, '--', path.replace(/\/+$/, '')],
      { cwd: this.mirror(projectId), timeoutMs: READ_TIMEOUT_MS },
    ).catch(unlessClosed(Buffer.alloc(0)));
    return out.length > 0;
  }

  /** A commit's author, time and first line. */
  async commitInfo(
    projectId: string,
    commit: string,
  ): Promise<{ author: string; at: string; subject: string }> {
    if (!COMMIT.test(commit)) throw new GitError('Not a commit');
    const out = await this.run(['show', '--no-patch', '--format=%an%x00%aI%x00%s', commit], {
      cwd: this.mirror(projectId),
      timeoutMs: READ_TIMEOUT_MS,
    });
    const [author = '', at = '', subject = ''] = out.toString('utf8').trim().split('\0');
    return { author, at, subject };
  }

  // --- serving git clients (projects/gitHttp.ts)

  /** What the repository tells a client first: its branches and what the server can do. */
  advertise(projectId: string, service: GitService, protocol?: string): Promise<Buffer> {
    return this.run([service, '--stateless-rpc', '--advertise-refs', this.mirror(projectId)], {
      timeoutMs: READ_TIMEOUT_MS,
      maxBytes: 64 * 1024 * 1024,
      ...(protocol ? { env: { GIT_PROTOCOL: protocol } } : {}),
    });
  }

  /**
   * Starts git's side of a fetch or a push: the client's request goes to its input, its output
   * is the answer. The caller ends it (`endGit`, as a group) when the client goes away or it takes
   * too long.
   */
  serve(
    projectId: string,
    service: GitService,
    options: ServeOptions = {},
  ): ChildProcessWithoutNullStreams {
    const push = service === 'receive-pack';
    if (options.protectedRef && refProblem(options.protectedRef))
      throw new GitError('Not a branch name');
    if (options.upstream && gitUrlProblem(options.upstream, this.options.allowLocal))
      throw new GitError('Not a repository address');
    // The hook's own push to the source runs in this environment and so signs in too; an SSH
    // key's file stays until git ends.
    const sign =
      push && options.upstream && !options.refused
        ? this.signIn(options.upstream, options.auth)
        : { env: {}, dispose: () => undefined };
    const child = spawn(
      'git',
      [
        ...this.base(push ? this.hooksDir : ''),
        ...(push
          ? ['-c', `receive.maxInputSize=${MAX_PUSH_BYTES}`, '-c', 'receive.autogc=false']
          : []),
        service,
        '--stateless-rpc',
        this.mirror(projectId),
      ],
      {
        windowsHide: true,
        detached: GROUPS,
        env: this.env({
          ...(options.protocol ? { GIT_PROTOCOL: options.protocol } : {}),
          ...(push
            ? {
                AFS_PROTECTED: options.protectedRef ?? '',
                AFS_UPSTREAM: options.upstream ?? '',
                AFS_REFUSED: options.refused ?? '',
                AFS_ASK: (options.ask ?? '').replaceAll('\\', '/'),
              }
            : {}),
          ...sign.env,
        }),
      },
    );
    child.once('close', () => sign.dispose());
    child.once('error', () => sign.dispose());
    return child;
  }

  /**
   * Puts a deleted project's repository aside instead of removing it: for a project the server
   * hosts it is the only copy. Resolves with where it is now.
   */
  async retire(projectId: string): Promise<string | undefined> {
    const dir = this.mirror(projectId);
    if (!existsSync(dir)) return undefined;
    const to = this.asidePath(projectId);
    await rename(dir, to);
    return to;
  }

  private asidePath(projectId: string): string {
    const aside = join(this.options.reposDir, 'deleted');
    mkdirSync(aside, { recursive: true });
    return join(aside, `${projectId}-${new Date().toISOString().replace(/[:.]/g, '-')}.git`);
  }

  /**
   * AFS-526: a copy of a project's branches put where `retire` puts a repository, for one that is
   * no longer the only copy and follows a source from now on. Its objects are linked, not copied,
   * where the file system can. Resolves with where it is.
   */
  async copyAside(projectId: string): Promise<string> {
    const to = this.asidePath(projectId);
    // Under its own name only when it is whole: a backup takes what ends in .git.
    const part = `${to}.part`;
    try {
      await this.run(['clone', '--mirror', '--quiet', '--', this.mirror(projectId), part], {
        timeoutMs: FETCH_TIMEOUT_MS,
        env: { GIT_ALLOW_PROTOCOL: 'file' },
      });
      await rename(part, to);
      return to;
    } catch (e) {
      await rm(part, { recursive: true, force: true });
      throw e;
    }
  }
}
