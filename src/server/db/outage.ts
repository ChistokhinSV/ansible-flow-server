// AFS-499: whether a database call failed because the database (or its disk) is not there now, so
// the same call may go through later, and not because of what was asked.

/** PostgreSQL: a connection's error (08), no room (53), stopped or starting (57P), read-only. */
const POSTGRES = /^(08|53|57P)|^25006$/;
const NETWORK =
  /^(ECONNREFUSED|ECONNRESET|EPIPE|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|ENOSPC|EIO)$/;
const SQLITE = /^SQLITE_(BUSY|LOCKED|READONLY|IOERR|FULL|CANTOPEN)/;
/** SQLite's own numbers for those: busy, locked, read-only, I/O error, full, cannot open. */
const SQLITE_CODES = new Set([5, 6, 8, 10, 13, 14]);
/** What the drivers say without a code. */
const WORDS =
  /database or disk is full|disk I\/O error|database is locked|unable to open database file|connection terminated|timeout exceeded when trying to connect|client has encountered a connection error/i;

export function isOutage(e: unknown): boolean {
  const { code, errcode, message, cause, errors } = (e ?? {}) as {
    code?: unknown;
    errcode?: unknown;
    message?: unknown;
    cause?: unknown;
    errors?: unknown;
  };
  if (typeof code === 'string' && [POSTGRES, NETWORK, SQLITE].some((r) => r.test(code)))
    return true;
  // An extended code keeps the plain one in its lowest byte.
  if (typeof errcode === 'number' && SQLITE_CODES.has(errcode & 0xff)) return true;
  if (typeof message === 'string' && WORDS.test(message)) return true;
  if (Array.isArray(errors) && errors.some(isOutage)) return true;
  return cause !== undefined && cause !== e && isOutage(cause);
}
