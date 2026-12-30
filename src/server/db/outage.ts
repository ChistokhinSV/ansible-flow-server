// AFS-499: whether a database call failed because the database (or its disk) is not there now, so
// the same call may go through later, and not because of what was asked.

/**
 * PostgreSQL: a connection's error (08), no room (53), stopped or starting (57P), read-only, or a
 * query it took too long for and that was cancelled (57014: nothing of it was done).
 */
const POSTGRES = /^(08|53|57P)|^(25006|57014)$/;
const NETWORK =
  /^(ECONNREFUSED|ECONNRESET|EPIPE|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|ENOSPC|EIO)$/;
const SQLITE = /^SQLITE_(BUSY|LOCKED|READONLY|IOERR|FULL|CANTOPEN)/;
/** SQLite's own numbers for those: busy, locked, read-only, I/O error, full, cannot open. */
const SQLITE_CODES = new Set([5, 6, 8, 10, 13, 14]);
/** How long the database may take to say that it is there. */
const PING_MS = 2_000;
/** What the drivers say without a code. */
const WORDS =
  /database or disk is full|disk I\/O error|database is locked|unable to open database file|connection terminated|timeout exceeded when trying to connect|client has encountered a connection error/i;

const FULL = /^(53100|ENOSPC|SQLITE_FULL)$/;

/** Whether `test` holds for an error or for one it was caused by. */
function anyOf(e: unknown, test: (e: Failure) => boolean): boolean {
  const one = (e ?? {}) as Failure;
  if (test(one)) return true;
  if (Array.isArray(one.errors) && one.errors.some((x) => anyOf(x, test))) return true;
  return one.cause !== undefined && one.cause !== e && anyOf(one.cause, test);
}

interface Failure {
  code?: unknown;
  errcode?: unknown;
  message?: unknown;
  cause?: unknown;
  errors?: unknown;
}

/**
 * AFS-523: what a person reads when a request failed because the disk is full or the database is
 * away; undefined for any other failure. A connection that failed may be one to Git or a
 * directory: `ping` tells whether it is the database's.
 */
export async function outageWords(
  e: unknown,
  ping: () => Promise<void>,
): Promise<string | undefined> {
  const full = anyOf(
    e,
    ({ code, errcode, message }) =>
      (typeof code === 'string' && FULL.test(code)) ||
      (typeof errcode === 'number' && (errcode & 0xff) === 13) ||
      (typeof message === 'string' && /database or disk is full/i.test(message)),
  );
  if (full)
    return "The disk of the server, or of its database, is full, so this was not done. An administrator has to make room; the server's log says more.";
  if (!isOutage(e)) return undefined;
  if (anyOf(e, ({ code }) => typeof code === 'string' && NETWORK.test(code))) {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<boolean>((done) => {
      timer = setTimeout(() => done(true), PING_MS);
    });
    const away = await Promise.race([
      ping().then(
        () => false,
        () => true,
      ),
      late,
    ]);
    clearTimeout(timer);
    if (!away) return undefined;
  }
  return "The server's database does not answer just now. Try again in a minute. If you were changing something, look first whether it was done.";
}

/** Whether it is the database itself that went away, and not a disk that is full or fails. */
export const databaseAway = (e: unknown): boolean =>
  isOutage(e) &&
  !anyOf(
    e,
    ({ code, errcode, message }) =>
      (typeof code === 'string' && /^(ENOSPC|EIO|53100|SQLITE_(FULL|IOERR|READONLY))/.test(code)) ||
      (typeof errcode === 'number' && [8, 10, 13].includes(errcode & 0xff)) ||
      (typeof message === 'string' && /disk is full|disk I\/O/i.test(message)),
  );

/** Its words may be those of another program that is away: a secret store, a Git server. */
export const maybeAnother = (e: unknown): boolean =>
  anyOf(e, ({ code }) => typeof code === 'string' && NETWORK.test(code));

export function isOutage(e: unknown): boolean {
  return anyOf(
    e,
    ({ code, errcode, message }) =>
      (typeof code === 'string' && [POSTGRES, NETWORK, SQLITE].some((r) => r.test(code))) ||
      // An extended code keeps the plain one in its lowest byte.
      (typeof errcode === 'number' && SQLITE_CODES.has(errcode & 0xff)) ||
      (typeof message === 'string' && WORDS.test(message)),
  );
}
