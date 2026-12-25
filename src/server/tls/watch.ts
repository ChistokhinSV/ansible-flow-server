// A change of the certificate made by the cert commands, or by another process, is noticed here.
// The folder is watched, not a file: the store replaces its files by renaming. A machine can have
// no watch left to give (Linux hands out a limited number for all its containers), a watch can
// break later, and one on a folder that was replaced goes on watching the old one without a word.
// So the files are looked at by time in any case; the watch only makes it quick (AFS-512).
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
  let watcher: FSWatcher | undefined;
  let stopped = false;
  const soon = () => {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(changed, SETTLE_MS);
    timer.unref();
  };
  const everyMs = options.lookMs ?? LOOK_MS;
  let last = look(dir);
  const looking = setInterval(() => {
    const now = look(dir);
    if (now === last) return;
    last = now;
    soon();
  }, everyMs);
  looking.unref();
  let said = false;
  const unwatched = (e: unknown) => {
    watcher?.close();
    watcher = undefined;
    if (said || stopped) return;
    said = true;
    log.warn(
      { err: e, seconds: everyMs / 1000 },
      'The certificate folder cannot be watched (on Linux: raise fs.inotify.max_user_instances): it is looked at by time instead',
    );
  };
  try {
    watcher = (options.watch ?? watch)(dir, soon);
    watcher.on('error', unwatched);
  } catch (e) {
    unwatched(e);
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
