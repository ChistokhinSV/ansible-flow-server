// Keeps the projects' repositories and what the server knows about them in step: when someone
// asks, when the source says it changed (a push hook), on a timer for sources that say nothing,
// and after a push through the server.
import { rm } from 'node:fs/promises';
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';
import type { Logger } from '../log';
import { bindFirst, elsewhereProblem } from '../secrets/gitBinding';
import { type Git, type GitAuth, GitError, NotKnown, NotOurs, NotOwner, RepoClosed } from './git';
import { LostCommits } from './lost';
import {
  dueProjects,
  getProject,
  listProjects,
  type Project,
  ProjectError,
  type PushedRef,
  type PushKind,
  recordCommit,
  recordPushes,
  recordSync,
} from './store';

/** How often the timer looks for projects that are due. */
const TICK_MS = 15_000;
/** How many sources the timer asks at once. */
const LOOKS = 8;
/** Of those, how many may go to sources that failed the last time: each may be silent for minutes. */
const FAILED_LOOKS = LOOKS / 2;
/** AFS-568: how often every project's commit is held against its branch. */
const MEND_MS = 5 * 60_000;

/**
 * AFS-568: a branch moved, and the database went away before that was written down. Not "nothing
 * was changed": the change is there, and the server brings the rest to it by itself.
 */
export class NotWritten extends RepoClosed {
  constructor(commit?: string) {
    super(
      `${commit ? `The change is made, as commit ${commit.slice(0, 12)}` : 'The change is made'}, but the database of this server did not answer before it was written down there. Do not make it again: as soon as the database answers, the pages and the runs follow by themselves.`,
    );
  }
}

export class ProjectSync {
  /** The newest look of each project, going on or about to. */
  private readonly going = new Map<string, Promise<Project | undefined>>();
  /** Of those, the ones that have not begun: whoever asks meanwhile shares that one. */
  private readonly waiting = new Map<string, Promise<Project | undefined>>();
  /** What is done to a project's repository is done one thing after another. */
  private readonly queue = new Map<string, Promise<unknown>>();
  private timer: NodeJS.Timeout | undefined;
  /** The projects the timer looks at now: a source that does not answer holds back no other. */
  private readonly looking = new Map<string, { failed: boolean }>();
  /** AFS-568: those it has to look at yet, the one looked at longest ago first. */
  private due: Project[] = [];
  private mending = false;
  /** AFS-568: projects whose commit may not be the one their branch is at. */
  private readonly doubted = new Set<string>();
  /** When every project was last held against its branch; none yet: at the first look. */
  private mended?: number;
  /**
   * AFS-45: told when a project's branch moved to a new commit (a fetch, a push through the
   * server, a page save), after the commit is recorded. Not awaited: a slow listener never holds
   * the repository.
   */
  onNewCommit?: (projectId: string, commit: string) => Promise<unknown>;

  /** AFS-568: tells of commits a source no longer has. */
  readonly lost: LostCommits;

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
  ) {
    this.lost = new LostCommits(db, git, log);
  }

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
   * AFS-568: `exclusive` for work that ends in a commit or moves a branch: refused before anything
   * is read while another server has the work of the database (what is read here may be old).
   */
  changing<T>(projectId: string, work: () => Promise<T>): Promise<T> {
    return this.exclusive(projectId, async () => {
      await this.git.mayChange();
      try {
        return await work();
      } catch (e) {
        // It may have moved the branch before it failed.
        this.doubted.add(projectId);
        throw e;
      }
    });
  }

  /**
   * AFS-583: `changing` with the project as it is when its turn has come. Read before, it may have
   * been moved to an external repository meanwhile: work done as for a hosted one stays here, and
   * the next look at the source throws it away.
   */
  changingNow<T>(projectId: string, work: (project: Project) => Promise<T>): Promise<T> {
    return this.changing(projectId, async () => {
      const project = await getProject(this.db, projectId);
      if (!project) throw new ProjectError('not_found', 'No such project');
      return work(project);
    });
  }

  /**
   * Looks at the project's source now (for a project the server hosts: at its own repository).
   * Resolves with the project as it stands afterwards (its commit, or why it failed); undefined
   * when there is no such project. Never rejects for a source that cannot be reached: that is
   * the project's state, not an error of the server. Nor when the database cannot say whose the
   * work is: the project is as it was then, and looked at again soon (`level` does reject).
   *
   * AFS-497: the look begins after the asking. One that goes on already may have asked the source
   * before the push this is about, so another follows it, one for all who ask meanwhile.
   */
  sync(projectId: string): Promise<Project | undefined> {
    const next = this.waiting.get(projectId);
    if (next) return next;
    const run = this.exclusive(projectId, () => {
      this.waiting.delete(projectId);
      return this.refresh(projectId).catch((e) => {
        if (!(e instanceof NotKnown)) throw e;
        this.doubted.add(projectId);
        return getProject(this.db, projectId);
      });
    }).finally(() => {
      if (this.going.get(projectId) === run) this.going.delete(projectId);
    });
    this.waiting.set(projectId, run);
    this.going.set(projectId, run);
    return run;
  }

  /**
   * What `sync` does, for a caller that already holds the project (`exclusive`). Rejects when the
   * database cannot say whose the work is.
   */
  async refresh(projectId: string): Promise<Project | undefined> {
    return (await this.look(projectId)).project;
  }

  /** `ours`: false when another server has the work, and so nothing was written down. */
  private async look(
    projectId: string,
    /** A push through the server moved it: who pushed knows what they took away. */
    pushed = false,
  ): Promise<{ project?: Project; ours: boolean }> {
    const project = await getProject(this.db, projectId);
    if (!project) return { ours: true };
    try {
      await this.git.ensure(project.id, project.gitRef);
      if (project.gitUrl) {
        const before = await this.git.refs(project.id);
        await this.git.fetch(project.id, project.gitUrl, await this.auth(project));
        await this.git.mayChange().catch((e) => {
          this.lost.later(project.id, before);
          throw e;
        });
        await this.lost.look(project, before, pushed ? undefined : project.commit);
        if (project.gitCredential) await bindFirst(this.db, project.gitCredential, project.gitUrl);
      }
      // A hosted project nobody has pushed to yet is not a failure: it has nothing to run.
      else if (!(await this.git.branches(project.id)).length) return { project, ours: true };
      const commit = await this.git.resolve(project.id, project.gitRef);
      await this.git.mayChange();
      await recordSync(this.db, project.id, { commit });
      if (commit !== project.commit) this.moved(project, commit);
    } catch (e) {
      // AFS-568: where a project is at, or why its source fails, is for the server that has the
      // work to say: the commit may be in this one's folder only. AFS-568: whose it is may also be
      // not known: that is no other server, and whoever asked hears of it.
      if (e instanceof NotOurs) return { project, ours: false };
      if (!(e instanceof GitError || e instanceof NotOwner)) throw e;
      const ours = await this.git.mayChange().then(
        () => true,
        (why) => {
          if (why instanceof NotOurs) return false;
          throw why;
        },
      );
      if (!ours) return { project, ours };
      // AFS-568: a push the source took is in the server's copy, also when the source is silent now.
      if (project.gitUrl && e instanceof GitError)
        await this.follow(project, pushed).catch((why) => {
          if (!(why instanceof RepoClosed)) throw why;
        });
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
    return { project: await getProject(this.db, projectId), ours: true };
  }

  private moved(project: Project, commit: string): void {
    this.log.info(
      { project: project.key, branch: project.gitRef, commit: commit.slice(0, 12) },
      'Project is at a new commit',
    );
    const told = this.onNewCommit?.(project.id, commit);
    void told?.catch((e) =>
      this.log.error({ err: e, project: project.key }, 'A new commit was not looked at'),
    );
  }

  /** AFS-568: writes down where the server's copy of a source is; the work must be this server's. */
  private async follow(project: Project, pushed = false): Promise<void> {
    const commit = await this.ahead(project);
    if (!commit) return;
    if (project.commit && !pushed)
      await this.lost.look(project, new Map([[project.gitRef, project.commit]]));
    await recordCommit(this.db, project, commit);
    this.moved(project, commit);
  }

  /**
   * AFS-568: the commit the project's branch is at in its repository here, when the project's row
   * should say it and does not. The branch is what the pages show. Undefined too when the row
   * names a commit this folder has not: that one is newer somewhere else, and is never replaced
   * by an older one unasked.
   */
  private async ahead(project: Project): Promise<string | undefined> {
    if (!this.git.isThere(project.id)) return undefined;
    // A source that was changed, or never read: its copy here is of what was before.
    if (project.gitUrl && !project.commit) return undefined;
    // The list of branches: git that fails is no branch that is missing.
    const tip = await this.git.refs(project.id).then(
      (refs) => refs.get(project.gitRef),
      (e) => {
        if (!(e instanceof GitError)) throw e;
        throw new RepoClosed(`The project's repository on the server cannot be read: ${e.message}`);
      },
    );
    if (!tip) return undefined;
    if (tip === project.commit)
      return !project.gitUrl && project.sync.state === 'error' ? tip : undefined;
    if (project.commit && !(await this.git.hasCommit(project.id, project.commit))) return undefined;
    return tip;
  }

  /**
   * AFS-568: the project with the commit its branch is at. Whatever stopped the server or the
   * database between a branch and the row that says where it is, it ends here: before a launch, at
   * a save, at the start and on the regular look. No source is asked. Rejects (503) when the two
   * differ and the database cannot say whose the work is; when it is another server's, the row is
   * that one's to write and stays.
   */
  async level(projectId: string): Promise<Project | undefined> {
    const project = await getProject(this.db, projectId);
    // Looked at outside the queue: a long push must not hold up a launch with nothing to mend.
    if (!project || !(await this.ahead(project))) return project;
    return this.exclusive(projectId, () => this.leveled(projectId));
  }

  /** `level`, for a caller that already holds the project (`exclusive`). */
  async leveled(projectId: string): Promise<Project | undefined> {
    const project = await getProject(this.db, projectId);
    const tip = project && (await this.ahead(project));
    if (!tip) return project;
    let now: Project | undefined;
    if (!project.gitUrl) now = await this.refresh(projectId);
    else {
      try {
        await this.git.mayChange();
      } catch (e) {
        if (e instanceof NotOurs) return project;
        throw e;
      }
      await this.follow(project);
      now = await getProject(this.db, projectId);
    }
    if (project.commit && now?.commit === tip && tip !== project.commit)
      this.log.warn(
        { project: project.key, was: project.commit.slice(0, 12), now: tip.slice(0, 12) },
        'The runs of a project were behind its branch: they follow it again',
      );
    return now;
  }

  /**
   * AFS-568: writes down what a change from the pages did to a branch, for a caller that holds the
   * project (`exclusive`) and has just moved it. Resolves only when that is written: a change is
   * never answered as made while the runs may stay behind it.
   */
  async landed(
    project: Project,
    ref: PushedRef,
    by: { id: string; login: string },
    kind: PushKind,
  ): Promise<void> {
    let ours: boolean;
    try {
      // The commit first: the runs hang on it.
      ({ ours } = await this.look(project.id, true));
      if (ours) await recordPushes(this.db, project.id, by, [ref], kind);
    } catch (e) {
      // AFS-593: deleted while this was going on: the database answers, and has no place for it.
      const gone = await getProject(this.db, project.id).then(
        (p) => !p,
        () => false,
      );
      if (gone) throw new ProjectError('not_found', 'The project was deleted meanwhile');
      this.doubt(project, e);
      throw new NotWritten(ref.to);
    }
    // The source has it, and the server with the work reads it there.
    if (ours || project.gitUrl) return;
    await this.git.takeBack(project.id, ref.ref, ref).catch((e) => {
      this.log.error({ err: e, project: project.key }, 'A branch could not be put back');
    });
    await this.git.mayChange();
    // The work came back in between: the branch is as it was before.
    throw new NotKnown('Nothing was changed: the work of the database moved. Try again.');
  }

  /**
   * AFS-568: `landed` for a push git has answered already. False: another server has the work, and
   * nothing was written down.
   */
  async pushed(
    project: Project,
    refs: PushedRef[],
    by: { id: string; login: string },
  ): Promise<boolean> {
    try {
      const { ours } = await this.look(project.id, true);
      if (ours) await recordPushes(this.db, project.id, by, refs);
      return ours;
    } catch (e) {
      this.doubt(project, e);
      throw e;
    }
  }

  private doubt(project: Project, e: unknown): void {
    this.doubted.add(project.id);
    this.log.warn(
      { err: e, project: project.key },
      'A branch moved, and the database did not answer before that was written down: looked at again until it is',
    );
  }

  /**
   * AFS-568: levels the projects in doubt, and now and then all of them. `looks` gets the ones that
   * ask a source: a silent one must not hold up the rest.
   */
  private async mend(at: Date, looks: Promise<unknown>[]): Promise<void> {
    const all = this.mended === undefined || at.getTime() - this.mended >= MEND_MS;
    const some = all
      ? await listProjects(this.db)
      : await Promise.all([...this.doubted].map((id) => getProject(this.db, id)));
    if (!all)
      for (const id of [...this.doubted])
        if (!some.some((p) => p?.id === id)) this.doubted.delete(id);
    for (const project of some) {
      if (!project) continue;
      // Before the look: a doubt that comes up during it stays.
      this.doubted.delete(project.id);
      try {
        // A source or branch just changed whose first look was cut off.
        if (project.gitUrl && project.sync.state === 'never') {
          if (this.looking.has(project.id)) continue;
          // In doubt until its look begins: the places may all be taken now.
          this.doubted.add(project.id);
          if (!this.due.some((p) => p.id === project.id)) this.due.push(project);
          looks.push(this.lookOn());
        } else await this.level(project.id);
      } catch (e) {
        this.doubted.add(project.id);
        // The database is silent: the rest later, all of them again.
        if (e instanceof NotKnown) return;
        if (!(e instanceof RepoClosed)) throw e;
      }
    }
    if (all) this.mended = at.getTime();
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

  /**
   * Looks at every project that is due, as many at once as there are places. AFS-568: a look that
   * ends takes the next one, so that many projects do not wait for the timer; a source that does
   * not answer keeps one place.
   */
  async tick(at = new Date()): Promise<number> {
    try {
      this.due = (await dueProjects(this.db, at))
        .filter(({ id }) => !this.looking.has(id))
        .sort((x, y) => Date.parse(x.sync.at ?? '0') - Date.parse(y.sync.at ?? '0'));
      const { length } = this.due;
      const places = Array.from({ length: Math.min(length, LOOKS) }, () => this.lookOn());
      const mending: Promise<unknown>[] = [];
      const done = [
        ...(await Promise.allSettled([this.mendOnce(at, mending), ...places])),
        ...(await Promise.allSettled(mending)),
      ];
      const failed = done.find((one) => one.status === 'rejected');
      if (failed) throw failed.reason;
      return length;
    } catch (e) {
      this.log.error({ err: e }, 'Looking for projects to bring up to date failed');
      return 0;
    }
  }

  /** One place of the timer's: looks at the projects that are due until none is left for it. */
  private async lookOn(): Promise<void> {
    let failure: { why: unknown } | undefined;
    while (this.looking.size < LOOKS) {
      const failing = [...this.looking.values()].filter((l) => l.failed).length;
      const next = this.due.findIndex(
        (p) => !this.looking.has(p.id) && (p.sync.state !== 'error' || failing < FAILED_LOOKS),
      );
      const [project] = next < 0 ? [] : this.due.splice(next, 1);
      if (!project) break;
      const { id } = project;
      this.doubted.delete(id);
      this.looking.set(id, { failed: project.sync.state === 'error' });
      try {
        // The timer asks for nothing new: a look that goes on is its look.
        await (this.going.get(id) ?? this.sync(id));
      } catch (why) {
        // The others still get their look.
        failure ??= { why };
      } finally {
        this.looking.delete(id);
      }
    }
    if (failure) throw failure.why;
  }

  private async mendOnce(at: Date, looks: Promise<unknown>[]): Promise<void> {
    if (this.mending) return;
    this.mending = true;
    try {
      await this.mend(at, looks);
    } finally {
      this.mending = false;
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
    this.due = [];
    await Promise.allSettled([...this.going.values(), ...this.queue.values()]);
  }
}
