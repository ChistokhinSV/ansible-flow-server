// AFS-568: a source can lose commits: its server was restored from an older copy, somebody forced a
// push, or the project was given another address whose copy is behind. The project follows its
// source, as it must (a forced push is legal), so what is gone is told, and kept: a ref of the
// server's own (refs/afs/lost/<id>: never shown to a git client, never pushed) holds the commits
// for a while, and a branch made from it brings them back.
//
// Told are the branches something here runs, and commits that were saved or pushed through this
// server or that something here waits on. A side branch rebased or merged elsewhere is nobody's
// loss: commits whose changes the branch still has do not count.
//
// A real run that nobody starts by hand (a schedule, a signed link, a service account) is held
// until somebody read it: it would put the older state back on the devices, with nobody looking.
// One that is not started is told to its owner, and is easily started later; that is not so easily
// undone. Check runs, runs by hand and runs of a commit named on purpose go on.
//
// Kept as one setting for each project, bounded: no table of its own.
import { randomUUID } from 'node:crypto';
import type { Kysely } from 'kysely';
import { recordAudit } from '../audit/store';
import type { Schema } from '../db/schema';
import { getSetting, LOST_COMMITS, lostCommitsKey, setSetting } from '../db/settings';
import type { Logger } from '../log';
import { type Git, type GitAuth, GitError } from './git';
import {
  type CommitsLost,
  KEPT_DAYS,
  type LostCommit,
  type LostWaits,
  lostWords,
  newestWords,
} from './lostTypes';
import { getWorkspace, type Project } from './store';

type Db = Kysely<Schema>;
type Refs = ReadonlyMap<string, string>;

/** At most this many of a project are kept (KEPT_DAYS: for how long). */
const MOST = 20;
/** The commits named one by one; the rest are counted. */
const NAMED = 10;
const DAY_MS = 86_400_000;

/** One loss a change of address would make, and what a yes to it is sent back as. */
type Asked = Pick<CommitsLost, 'branch' | 'count' | 'commits' | 'from' | 'to'> & { accept: string };

/** AFS-606: of this branch, these commits: two branches can stand at one commit, or move to it. */
const acceptOf = (l: Pick<CommitsLost, 'branch' | 'count' | 'from' | 'to'>): string =>
  `${l.branch}@${l.from}..${l.to ?? ''}#${l.count}`;

/** What a project's change of address would lose, asked before it is made. */
export class WouldLose extends Error {
  constructor(readonly lost: Asked[]) {
    super(
      `The repository at that address does not have all the commits this project has: ${lost
        .map(
          (l) =>
            `${l.branch} would lose ${l.count}${l.commits.length ? ` (${newestWords(l)})` : ''}`,
        )
        .join(
          '; ',
        )}. Nothing was changed. Push them there first, or send acceptLostCommits with the "accept" of each`,
    );
    this.name = 'WouldLose';
  }
}

export async function lostOf(db: Db, project: string): Promise<CommitsLost[]> {
  const kept = await getSetting(db, lostCommitsKey(project));
  return kept ? (JSON.parse(kept) as CommitsLost[]) : [];
}

/** Every project's, for the inbox. */
export async function allLost(db: Db): Promise<Map<string, CommitsLost[]>> {
  const rows = await db
    .selectFrom('setting')
    .select(['name', 'value'])
    .where('name', 'like', `${LOST_COMMITS}%`)
    .execute();
  return new Map(
    rows.map((r) => [r.name.slice(LOST_COMMITS.length), JSON.parse(r.value) as CommitsLost[]]),
  );
}

/** What nobody has read yet of a branch that runs take their commits from, the newest. */
export async function unseenOn(
  db: Db,
  project: string,
  branch: string,
): Promise<CommitsLost | undefined> {
  return (await lostOf(db, project)).filter((l) => l.branch === branch && !l.seen).at(-1);
}

/** Why a real run that nobody starts by hand does not go. */
export const heldWords = (lost: CommitsLost): string =>
  `${lostWords(lost)}, so ${lost.branch} is at an older state, and a real run would put that on the devices. Real runs that nobody starts by hand wait until somebody has read the notice on the project's page. Nothing ran`;

/** Whether a caller is a program: a service account has nobody in front of it. */
export async function isProgram(db: Db, user: { id: string }): Promise<boolean> {
  const row = await db
    .selectFrom('user_account')
    .select('service')
    .where('id', '=', user.id)
    .executeTakeFirst();
  return row?.service === 1;
}

/**
 * Whether the yes was to this loss: the same branch between the same commits. Of a branch that is
 * gone, what other branches have is counted off once they are fetched, so there can be fewer.
 */
const names = (asked: Asked, lost: CommitsLost): boolean =>
  asked.branch === lost.branch &&
  asked.from === lost.from &&
  asked.to === lost.to &&
  lost.count <= asked.count;

export class LostCommits {
  /** Told of each loss, for the notifications. Not awaited. */
  onLost?: (project: string, lost: CommitsLost, waits: LostWaits) => void;
  /** Whose change of a project's address the next look is the first after. */
  private readonly readdressed = new Map<string, { login: string; accepted: readonly Asked[] }>();
  /** AFS-593: where the branches of a project were before a look whose losses nobody was told of. */
  private readonly untold = new Map<string, Map<string, string>>();
  /** Where a branch was when it was last asked whether it has the commits again. */
  private readonly asked = new Map<string, string>();

  constructor(
    private readonly db: Db,
    private readonly git: Git,
    private readonly log: Logger,
  ) {}

  /** The project's address was changed by `login`, who was shown that `accepted` would go. */
  changedBy(project: string, login: string, accepted: readonly Asked[]): void {
    this.readdressed.set(project, { login, accepted });
  }

  /** AFS-593: a look that ended before its losses could be told: the next one looks from there. */
  later(project: string, before: Refs): void {
    this.untold.set(project, new Map([...before, ...(this.untold.get(project) ?? [])]));
  }

  /**
   * After a look at the source, by a caller that holds the project and whose the work of the
   * database is. `before`: where the branches were. A fault here never stops the project from
   * following its source.
   */
  async look(project: Project, before: Refs, from?: string): Promise<void> {
    try {
      const now = await this.git.refs(project.id);
      const kept = await this.settle(project.id, await lostOf(this.db, project.id), now);
      const by = this.readdressed.get(project.id);
      this.readdressed.delete(project.id);
      const was = new Map([...before, ...(this.untold.get(project.id) ?? [])]);
      // The branch moved in a look that was cut off before it was written down.
      if (
        from &&
        was.get(project.gitRef) === now.get(project.gitRef) &&
        (await this.git.hasCommit(project.id, from))
      )
        was.set(project.gitRef, from);
      for (const [branch, old] of was) {
        const to = now.get(branch);
        if (to === old || kept.some((l) => l.branch === branch && l.from === old && l.to === to))
          continue;
        const lost = await this.found(project, branch, old, to, now);
        if (!lost) continue;
        const { waits, ...rest } = lost;
        await this.keep(
          project,
          {
            ...rest,
            ...(by ? { readdressedBy: by.login } : {}),
            ...(by?.accepted.some((a) => names(a, rest))
              ? { seen: { by: by.login, at: rest.at } }
              : {}),
          },
          waits,
        );
      }
      this.untold.delete(project.id);
    } catch (e) {
      this.later(project.id, before);
      this.log.error({ err: e, project: project.key }, 'Commits that are gone were not looked for');
    }
  }

  /** Lets go of what is old, too much, or back on its branch. */
  private async settle(project: string, all: CommitsLost[], now: Refs): Promise<CommitsLost[]> {
    if (!all.length) return all;
    const oldest = Date.now() - KEPT_DAYS * DAY_MS;
    const stays: CommitsLost[] = [];
    for (const l of all) {
      const tip = now.get(l.branch);
      let back = false;
      if (tip && tip !== l.to && this.asked.get(l.id) !== tip) {
        back = await this.git.isAncestor(project, l.from, tip);
        this.asked.set(l.id, tip);
      }
      if (!back && Date.parse(l.at) >= oldest) stays.push(l);
    }
    if (stays.length !== all.length) await this.write(project, all, stays);
    return stays;
  }

  private async write(project: string, before: CommitsLost[], after: CommitsLost[]): Promise<void> {
    await setSetting(this.db, lostCommitsKey(project), JSON.stringify(after));
    for (const l of before)
      if (!after.some((a) => a.id === l.id)) {
        this.asked.delete(l.id);
        await this.git.dropLost(project, l.id);
      }
  }

  /** What a branch lost between two commits; undefined: nothing anybody here is to hear of. */
  private async found(
    project: Project,
    branch: string,
    old: string,
    to: string | undefined,
    now: Refs,
  ): Promise<(CommitsLost & { waits: LostWaits }) | undefined> {
    if (to && (await this.git.isAncestor(project.id, old, to))) return undefined;
    const operations = await this.operationsOn(project.id, branch);
    const own = branch === project.gitRef;
    const runs = own || operations.length > 0;
    // Of a branch nothing runs, only what no other branch has either.
    const rest = [...now.values()];
    const main = now.get(project.gitRef);
    const gone = await this.git.goneCommits(
      project.id,
      old,
      runs && to ? [to] : rest,
      // One nothing runs may have been merged, and then moved on or deleted.
      [...(to ? [to] : []), ...(main && !(runs && to) ? [main] : [])],
    );
    if (!gone.length) return undefined;
    const saved = await this.savedHere(project.id, gone);
    const waits = await this.waitsOn(project.id, gone);
    const waited = !!waits.drafts || !!waits.pinned || !!waits.runs?.some((r) => r.waiting);
    if (!runs && !saved.size && !waited) return undefined;
    return {
      id: randomUUID(),
      branch,
      at: new Date().toISOString(),
      from: old,
      ...(to ? { to } : {}),
      count: gone.length,
      commits: await this.named(project.id, gone, saved),
      ...(runs
        ? {
            runs: {
              ...(own ? { project: true as const } : {}),
              ...(operations.length ? { operations } : {}),
            },
          }
        : {}),
      waits,
    };
  }

  private async named(
    project: string,
    gone: string[],
    saved: Map<string, string>,
  ): Promise<LostCommit[]> {
    // Those saved here first in line for a place, then in the branch's order.
    const picked = new Set([...gone.filter((c) => saved.has(c)), ...gone].slice(0, NAMED));
    const out: LostCommit[] = [];
    for (const commit of gone.filter((c) => picked.has(c))) {
      const savedBy = saved.get(commit);
      out.push({
        commit,
        ...(await this.git.commitInfo(project, commit)),
        ...(savedBy ? { savedBy } : {}),
      });
    }
    return out;
  }

  private async keep(project: Project, lost: CommitsLost, waits: LostWaits): Promise<void> {
    // The commits first: written down or not, they stay.
    await this.git.keepLost(project.id, lost.id, lost.from);
    const all = [...(await lostOf(this.db, project.id)), lost];
    // Too many: the read ones go first, then the oldest.
    const over = [...all]
      .sort((a, b) => Number(!a.seen) - Number(!b.seen) || a.at.localeCompare(b.at))
      .slice(0, Math.max(0, all.length - MOST));
    await this.write(
      project.id,
      all,
      all.filter((l) => !over.includes(l)),
    );
    this.log.warn(
      {
        project: project.key,
        branch: lost.branch,
        was: lost.from.slice(0, 12),
        now: lost.to?.slice(0, 12) ?? 'gone',
        commits: lost.count,
      },
      'The source of a project no longer has commits it had: they are kept here for a while',
    );
    const ws = await getWorkspace(this.db, project.workspace);
    await recordAudit(this.db, {
      actor: null,
      source: 'server',
      action: 'project.commits-lost',
      // AFS-568: named as in every other entry, so that a look for its name finds it.
      object: { type: 'project', id: project.id, name: `${ws?.key ?? ''}/${project.key}` },
      result: 'ok',
      detail: {
        branch: lost.branch,
        was: lost.from,
        now: lost.to ?? 'the branch is gone',
        commits: lost.count,
        gone: lost.commits.map(
          (c) =>
            `${c.commit.slice(0, 12)} ${c.subject} (${c.author}${c.savedBy ? `, saved here by ${c.savedBy}` : ''})`,
        ),
        ...(lost.readdressedBy ? { addressChangedBy: lost.readdressedBy } : {}),
      },
    });
    this.onLost?.(project.id, lost, waits);
  }

  /** Marks one read. False: there is none with this id. */
  async see(project: string, id: string, by: string): Promise<CommitsLost | undefined> {
    const all = await lostOf(this.db, project);
    const lost = all.find((l) => l.id === id);
    if (!lost || lost.seen) return lost;
    lost.seen = { by, at: new Date().toISOString() };
    await setSetting(this.db, lostCommitsKey(project), JSON.stringify(all));
    return lost;
  }

  /** A project's, the newest first, with what hangs on each now. */
  async list(project: string): Promise<(CommitsLost & { waits?: LostWaits })[]> {
    const now = [...(await this.git.refs(project)).values()];
    const out: (CommitsLost & { waits?: LostWaits })[] = [];
    for (const l of (await lostOf(this.db, project)).reverse()) {
      const gone = await this.git
        .goneCommits(project, l.from, l.to ? [l.to] : now)
        .catch((e): string[] => {
          if (!(e instanceof GitError)) throw e;
          return [];
        });
      const waits = await this.waitsOn(project, gone);
      out.push({ ...l, ...(Object.keys(waits).length ? { waits } : {}) });
    }
    return out;
  }

  /**
   * What the branches would lose at another address, as far as it can be seen before anything is
   * fetched: a branch there at a commit this server has, or not there at all.
   */
  async wouldLose(
    project: Project,
    url: string,
    auth?: GitAuth,
    /** The branch the project takes from then on, when that changes too. */
    ref = project.gitRef,
  ): Promise<WouldLose['lost']> {
    if (!this.git.isThere(project.id)) return [];
    const now = await this.git.refs(project.id);
    if (!now.size) return [];
    const there = await this.git.remoteHeads(url, auth);
    const lost: WouldLose['lost'] = [];
    for (const [branch, old] of now) {
      const to = there.get(branch);
      // A commit this server does not have: newer, for all it can tell.
      if (to === old || (to && !(await this.git.hasCommit(project.id, to)))) continue;
      const found =
        (await this.found(project, branch, old, to, there)) ??
        (ref === project.gitRef
          ? undefined
          : await this.found({ ...project, gitRef: ref }, branch, old, to, there));
      if (found) {
        const { count, commits, from } = found;
        const one = { branch, count, commits, from, ...(to ? { to } : {}) };
        lost.push({ ...one, accept: acceptOf(one) });
      }
    }
    return lost;
  }

  /** The operations that name a branch, by name. */
  private async operationsOn(project: string, branch: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom('launch_config')
      .select('name')
      .where('project_id', '=', project)
      .where('git_ref', '=', branch)
      .orderBy('name')
      .execute();
    return rows.map((r) => r.name);
  }

  /** Of these commits, those saved or pushed through this server, and by whom. */
  private async savedHere(project: string, commits: string[]): Promise<Map<string, string>> {
    const rows = await this.db
      .selectFrom('git_push')
      .select(['new_commit', 'login'])
      .where('project_id', '=', project)
      .where('new_commit', 'is not', null)
      .orderBy('created_at', 'desc')
      .execute();
    const of = new Set(commits);
    return new Map(
      rows
        .filter((r) => of.has(r.new_commit as string))
        .map((r) => [r.new_commit as string, r.login] as const),
    );
  }

  private async waitsOn(project: string, commits: string[]): Promise<LostWaits> {
    if (!commits.length) return {};
    const of = new Set(commits);
    const runs = (
      await this.db
        .selectFrom('run')
        .select(['id', 'number', 'flow_name', 'state', 'commit_id'])
        .where('project_id', '=', project)
        .where('kind', '=', 'flow')
        .where('state', 'in', ['queued', 'running', 'waiting'])
        .orderBy('number')
        .execute()
    )
      .filter((r) => of.has(r.commit_id))
      .slice(0, NAMED)
      .map((r) => ({
        id: r.id,
        number: Number(r.number),
        flow: r.flow_name,
        ...(r.state === 'waiting' ? { waiting: true as const } : {}),
      }));
    const drafts = (
      await this.db
        .selectFrom('flow_draft')
        .select(['file', 'base_commit'])
        .where('project_id', '=', project)
        .orderBy('file')
        .execute()
    )
      .filter((d) => of.has(d.base_commit))
      .map((d) => d.file);
    const operations = await this.db
      .selectFrom('launch_config')
      .select(['id', 'name', 'commit_id', 'form_commit'])
      .where('project_id', '=', project)
      .orderBy('name')
      .execute();
    const names = new Map(operations.map((o) => [o.id, o.name] as const));
    const schedules = names.size
      ? await this.db
          .selectFrom('schedule')
          .innerJoin('launch_config', 'launch_config.id', 'schedule.config_id')
          .select(['schedule.name as name', 'schedule.commit_id as commit'])
          .where('launch_config.project_id', '=', project)
          .where('schedule.commit_id', 'is not', null)
          .orderBy('schedule.name')
          .execute()
      : [];
    const pinned = [
      ...operations
        .filter((o) => of.has(o.commit_id ?? '') || of.has(o.form_commit ?? ''))
        .map((o) => o.name),
      ...schedules.filter((s) => of.has(s.commit ?? '')).map((s) => `the schedule ${s.name}`),
    ];
    return {
      ...(runs.length ? { runs } : {}),
      ...(drafts.length ? { drafts } : {}),
      ...(pinned.length ? { pinned } : {}),
    };
  }
}
