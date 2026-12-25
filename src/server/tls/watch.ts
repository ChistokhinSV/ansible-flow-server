// A change of the certificate made by the cert commands, or by another process, is noticed here.
// The folder is watched, not a file: the store replaces its files by renaming. A machine can have
// no watch left to give (Linux hands out a limited number for all its containers), and a watch can
// break later: neither is a reason to serve nobody, so the files are then looked at by time.
import { type FSWatcher, readdirSync, statSync, watch } from 'node:fs';
import { join } from 'node:path';
import type { Logger } from '../log';

const SETTLE_MS = 300;
const LOOK_MS = 30_000;

/** What the files of the folder are now: their names, sizes and times. */
function look(dir: string): string {
  try {
    return readdirSync(dir)
      .sort()
      .map((name) => {
        const s = statSync(join(dir, name));
        return `${name}:${s.size}:${s.mtimeMs}:${s.ino}`;
      })
      .join('\n');
  } catch (e) {
    // A file renamed between the two: the next look has it.
    return `unread ${(e as Error).message}`;
  }
}

/** Calls `changed` a moment after a file of `dir` changed, until the answer is called. */
export function watchCertificates(
  dir: string,
  changed: () => void,
  log: Logger,
  options: { watch?: typeof watch; lookMs?: number } = {},
): () => void {
  let timer: NodeJS.Timeout | undefined;
  let looking: NodeJS.Timeout | undefined;
  let watcher: FSWatcher | undefined;
  let stopped = false;
  const soon = () => {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(changed, SETTLE_MS);
    timer.unref();
  };
  const byTime = (e: unknown) => {
    watcher?.close();
    watcher = undefined;
    if (looking || stopped) return;
    const everyMs = options.lookMs ?? LOOK_MS;
    log.warn(
      { err: e, seconds: everyMs / 1000 },
      'The certificate folder cannot be watched (on Linux: raise fs.inotify.max_user_instances): it is looked at by time instead',
    );
    let last = look(dir);
    looking = setInterval(() => {
      const now = look(dir);
      if (now === last) return;
      last = now;
      soon();
    }, everyMs);
    looking.unref();
    // What changed before the first look.
    soon();
  };
  try {
    watcher = (options.watch ?? watch)(dir, soon);
    watcher.on('error', byTime);
  } catch (e) {
    byTime(e);
  }
  // The server answers before it is fully started: a change made meanwhile is looked for once.
  soon();
  return () => {
    stopped = true;
    clearTimeout(timer);
    clearInterval(looking);
    watcher?.close();
  };
}
