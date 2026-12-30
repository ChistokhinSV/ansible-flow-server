// AFS-568: the last guard. An error that nothing in the server expected (an `error` event nobody
// listens to, a throw in a timer) leaves it in a state nobody knows, so it does not go on: it says
// what happened and stops in order, as it does when it is told to. Runs that go are then ended and
// recorded, where a process that simply ends leaves them to be found at the next start. The
// service manager starts it again. It is no way to live with such an error: each one is a fault
// to be put right where it began.
import type { Logger } from './log';

/** The part of `process` this needs. */
export interface Ending {
  on(event: 'uncaughtException', heard: (e: Error) => void): unknown;
  exit(code: number): void;
}

export function lastGuard(
  proc: Ending,
  log: Pick<Logger, 'fatal' | 'error'>,
  what: string,
  /** Stops in order; undefined: it is not far enough to have anything to stop. */
  stop: () => Promise<unknown> | undefined,
  /** How long that may take before the process ends anyway. */
  withinMs: number,
): void {
  let ending = false;
  proc.on('uncaughtException', (e) => {
    if (ending) {
      log.error({ err: e }, `Another unexpected error while the ${what} stops`);
      return;
    }
    ending = true;
    log.fatal(
      { err: e },
      `An unexpected error: the ${what} stops in order, and has to be started again. Please report this, it is a fault of the ${what}`,
    );
    const timer = setTimeout(() => proc.exit(1), withinMs);
    const end = () => {
      clearTimeout(timer);
      proc.exit(1);
    };
    let going: Promise<unknown> | undefined;
    try {
      going = stop();
    } catch (again) {
      log.error({ err: again }, 'Stopping did not finish cleanly');
    }
    if (!going) return end();
    going.catch((again) => log.error({ err: again }, 'Stopping did not finish cleanly')).then(end);
  });
}
