// AFS-568: every save leaves some small files in its project's repository for good. Now and then a
// repository that has many is packed: what its branches need goes into one pack, and only then do
// the small files that are in it go. Nothing else is ever removed (no clean-up of what no branch
// names: a run, a draft or a save of this moment may), so whoever reads or writes the repository
// meanwhile finds everything: git looks again among the packs for what is gone as a file.
import type { Logger } from '../log';
import type { Git } from './git';
import type { ProjectSync } from './sync';

/** So many small files more than after the last time make another pack worth it. */
const MANY = 2000;

export class Packer {
  /** The small files each repository had when it was last looked at. */
  private readonly left = new Map<string, number>();
  private stopped = false;

  constructor(
    private readonly git: Pick<Git, 'looseObjects' | 'pack'>,
    private readonly sync: Pick<ProjectSync, 'changing'>,
    private readonly log: Logger,
    private readonly many = MANY,
  ) {}

  /** Packs the repositories that need it, one after another; resolves with how many it packed. */
  async tidy(projects: readonly { id: string; key: string }[]): Promise<number> {
    let packed = 0;
    for (const { id, key } of projects) {
      if (this.stopped) break;
      try {
        const enough = (this.left.get(id) ?? 0) + this.many;
        if ((await this.git.looseObjects(id)) < enough) continue;
        // One that fails is not tried at every look: once more when it has as many again.
        const before = await this.sync.changing(id, async () => {
          const n = await this.git.looseObjects(id);
          this.left.set(id, n);
          await this.git.pack(id);
          return n;
        });
        const now = await this.git.looseObjects(id);
        this.left.set(id, now);
        packed++;
        this.log.info({ project: key, before, now }, "A project's repository was packed");
      } catch (e) {
        this.log.warn(
          { project: key, why: (e as Error).message },
          "A project's repository was not packed: nothing is lost, it only takes more room",
        );
      }
    }
    return packed;
  }

  /** The server stops: no other repository is begun. */
  stop(): void {
    this.stopped = true;
  }
}
