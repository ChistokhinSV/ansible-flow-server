// Keeps the projects' repositories and what the server knows about them in step: when someone
// asks, when the source says it changed (a push hook), on a timer for sources that say nothing,
// and after a push through the server.
import { rm } from 'node:fs/promises';
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';
import type { Logger } from '../log';
import { bindFirst, elsewhereProblem } from '../secrets/gitBinding';
import { type Git, type GitAuth, GitError, NotOurs, NotOwner } from './git';
import { dueProjects, getProject, type Project, recordSync } from './store';

/** How often the timer looks for projects that are due. */
const TICK_MS = 15_000;

export class ProjectSync {
  /** The newest look of each project, going on or about to. */
  private readonly going = new Map<string, Promise<Project | undefined>>();
  /** Of those, the ones that have not begun: whoever asks meanwhile shares that one. */
  private readonly waiting = new Map<string, Promise<Project | undefined>>();
  /** What is done to a project's repository is done one thing after another. */
  private readonly queue = new Map<string, Promise<unknown>>();
  private timer: NodeJS.Timeout | undefined;
  private ticking = false;
  /**
   * AFS-45: told when a project's branch moved to a new commit (a fetch, a push through the
   * server, a page save), after the commit is recorded. Not awaited: a slow listener never holds
   * the repository.
   */
  onNewCommit?: (projectId: string, commit: string) => Promise<unknown>;

  constructor(
    private readonly db: Kysely<Schema>,
    private readonly git: Git,
    private readonly log: Logger,
    /**
     * Gives what a project signs in to its source with. Rejects when the project names a
     * credential that cannot be used (gone, or sealed with another key).
     */
    private readonly authFor: (
      project: Pick<Project, 'gitCredential'>,
    ) => Promise<GitAuth | undefined> = async () => undefined,
  ) {}

  /** What the project signs in to its source with; a GitError says why there is none to use. */
  async auth(
    project: Pick<Project, 'key' | 'gitCredential' | 'gitUrl'>,
  ): Promise<GitAuth | undefined> {
    if (!project.gitCredential || !project.gitUrl) return undefined;
    const elsewhere = await elsewhereProblem(this.db, project.gitCredential, project.gitUrl);
    if (elsewhere) throw new GitError(elsewhere);
    try {
      return await this.authFor(project);
    } catch (e) {
      this.log.error({ project: project.key, why: (e as Error).message }, 'A credential failed');
      throw new GitError("The project's credential cannot be used");
    }
  }

  /**
   * Runs `work` when nothing else is changing the project's repository, and keeps everything
   * else out until it is done: a push and a fetch from the source never interleave.
   */
  exclusive<T>(projectId: string, work: () => Promise<T>): Promise<T> {
    const before = this.queue.get(projectId) ?? Promise.resolve();
    const run = before.catch(() => undefined).then(work);
    const tail = run.catch(() => undefined);
    this.queue.set(projectId, tail);
    void tail.then(() => {
      if (this.queue.get(projectId) === tail) this.queue.delete(projectId);
    });
    return run;
  }

  /**
   * R4T3-1: `exclusive` for work that ends in a commit or moves a branch: refused before anything
   * is read while another server has the work of the database (what is read here may be old).
   */
  changing<T>(projectId: string, work: () => Promise<T>): Promise<T> {
    return this.exclusive(projectId, async () => {
      await this.git.mayChange();
      return work();
    });
  }

  /**
   * Looks at the project's source now (for a project the server hosts: at its own repository).
   * Resolves with the project as it stands afterwards (its commit, or why it failed); undefined
   * when there is no such project. Never rejects for a source that cannot be reached: that is
   * the project's state, not an error of the server.
   *
   * AFS-497: the look begins after the asking. One that goes on already may have asked the source
   * before the push this is about, so another follows it, one for all who ask meanwhile.
   */
  sync(projectId: string): Promise<Project | undefined> {
    const next = this.waiting.get(projectId);
    if (next) return next;
    const run = this.exclusive(projectId, () => {
      this.waiting.delete(projectId);
      return this.refresh(projectId);
    }).finally(() => {
      if (this.going.get(projectId) === run) this.going.delete(projectId);
    });
    this.waiting.set(projectId, run);
    this.going.set(projectId, run);
    return run;
  }

  /** What `sync` does, for a caller that already holds the project (`exclusive`). */
  async refresh(projectId: string): Promise<Project | undefined> {
    const project = await getProject(this.db, projectId);
    if (!project) return undefined;
    try {
      await this.git.ensure(project.id, project.gitRef);
      if (project.gitUrl) {
        await this.git.fetch(project.id, project.gitUrl, await this.auth(project));
        if (project.gitCredential) await bindFirst(this.db, project.gitCredential, project.gitUrl);
      }
      // A hosted project nobody has pushed to yet is not a failure: it has nothing to run.
      else if (!(await this.git.branches(project.id)).length) return project;
      const commit = await this.git.resolve(project.id, project.gitRef);
      await this.git.mayChange();
      await recordSync(this.db, project.id, { commit });
      if (commit !== project.commit) {
        this.log.info(
          { project: project.key, branch: project.gitRef, commit: commit.slice(0, 12) },
          'Project is at a new commit',
        );
        const told = this.onNewCommit?.(project.id, commit);
        void told?.catch((e) =>
          this.log.error({ err: e, project: project.key }, 'A new commit was not looked at'),
        );
      }
    } catch (e) {
      // R4T3-1: where a project is at, or why its source fails, is for the server that has the
      // work to say: the commit may be in this one's folder only.
      if (e instanceof NotOurs) return project;
      if (!(e instanceof GitError || e instanceof NotOwner)) throw e;
      const ours = await this.git.mayChange().then(
        () => true,
        () => false,
      );
      if (!ours) return project;
      await recordSync(this.db, project.id, { error: e.message });
      // The first failure is worth a line; the same failure every few minutes is not.
      if (project.sync.error !== e.message)
        this.log.warn(
          {
            project: project.key,
            why: e.message,
            ...(e instanceof GitError ? { detail: e.detail.slice(0, 400) } : {}),
          },
          'Project source could not be read',
        );
    }
    return getProject(this.db, projectId);
  }

  /**
   * Takes a deleted project's repository away. A mirror is removed: its source has everything.
   * A hosted project's repository is the only copy, so it is put aside (`repos/deleted`), not
   * removed.
   */
  async forget(projectId: string, hosted = false): Promise<void> {
    await this.exclusive(projectId, async () => {
      try {
        if (hosted) {
          const kept = await this.git.retire(projectId);
          if (kept) this.log.info({ kept }, 'The deleted project had the only copy: kept aside');
        } else await rm(this.git.mirror(projectId), { recursive: true, force: true });
      } catch (e) {
        this.log.warn({ err: e }, 'A project repository could not be removed');
      }
    });
  }

  /** Looks at every project that is due, one after another. */
  async tick(at = new Date()): Promise<number> {
    if (this.ticking) return 0;
    this.ticking = true;
    try {
      const due = await dueProjects(this.db, at);
      // The timer asks for nothing new: a look that goes on is its look.
      for (const { id } of due) await (this.going.get(id) ?? this.sync(id));
      return due.length;
    } catch (e) {
      this.log.error({ err: e }, 'Looking for projects to bring up to date failed');
      return 0;
    } finally {
      this.ticking = false;
    }
  }

  start(): void {
    this.timer ??= setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
    void this.tick();
  }

  /** Stops the timer and waits for what is going. */
  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await Promise.allSettled([...this.going.values(), ...this.queue.values()]);
  }
}
