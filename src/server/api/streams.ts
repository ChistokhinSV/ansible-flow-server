// AFS-461: who may still follow. A stream of events is one request that goes on for as long as the
// page is open: its sign-in and access were read once, when it opened, so a person whose access,
// token or account was taken away went on receiving it. They are read again here while it goes.
import type { ServerResponse } from 'node:http';
import type { FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import type { Access } from '../access/grants';
import { type SessionUser, sessionUser } from '../auth/sessions';
import { tokenOfHeader, tokenUser } from '../auth/tokens';
import type { Schema } from '../db/schema';

/** How long after access was taken away a stream may still go, at most. */
export const CHECK_MS = 1000;

/** How often a stream says that it is there. */
export const KEEP_ALIVE_MS = 15_000;

/**
 * AFS-575: a page cannot tell a silent line from a quiet run, so it is told: `alive`. Not when what
 * the stream looks at could not be read since the last one (`looked`, the time of the last look
 * that went well): the line is there then, but what the page shows may be old.
 */
export function sayAlive(raw: ServerResponse, looked = Date.now()): void {
  const fresh = Date.now() - looked < KEEP_ALIVE_MS;
  raw.write(fresh ? 'event: alive\ndata: null\n\n' : ': still here\n\n');
}

/** What a person may do by who they are: a change of it needs a stream opened anew. */
const rights = (u: SessionUser) => {
  const { name: _name, ...token } = u.token ?? { name: '' };
  return JSON.stringify([u.id, u.admin, token]);
};

/**
 * The request as it would be if it came now: the same address, with the sign-in and the access read
 * again. Undefined when its session or token is no longer good (signed out, revoked, expired, the
 * account disabled), or gives other rights than when it came.
 */
export async function asNow(
  db: Kysely<Schema>,
  request: FastifyRequest,
): Promise<FastifyRequest | undefined> {
  const was = request.user;
  if (!was) return undefined;
  const bearer = tokenOfHeader(request.headers.authorization);
  const user = request.sessionToken
    ? await sessionUser(db, request.sessionToken, new Date(), true)
    : bearer
      ? await tokenUser(db, bearer, new Date(), true)
      : undefined;
  if (!user || rights(user) !== rights(was)) return undefined;
  return Object.create(request, {
    user: { value: user, writable: true },
    access: { value: undefined as Access | undefined, writable: true },
  }) as FastifyRequest;
}

/**
 * Ends the stream once the person may no longer follow it. `may` asks the route's rules of the
 * request as it is now. A check that cannot be made ends it too: the page connects again, and is
 * answered as any new request is.
 */
export function watchStream(
  db: Kysely<Schema>,
  request: FastifyRequest,
  raw: ServerResponse,
  may: (now: FastifyRequest) => Promise<boolean>,
): void {
  // AFS-568: something written just after the stream ended (the server closing, a page going away)
  // is an error of the stream; one nobody listens to ends the server.
  raw.on('error', () => undefined);
  if (!request.user) return;
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  const look = async () => {
    const now = await asNow(db, request).catch(() => undefined);
    const ok = !!now && (await may(now).catch(() => false));
    if (closed) return;
    if (ok) {
      timer = setTimeout(look, CHECK_MS);
      return;
    }
    // A route that has not begun its stream yet answers on its own.
    if (raw.headersSent) endRefused(raw, !!now);
  };
  timer = setTimeout(look, CHECK_MS);
  raw.on('close', () => {
    closed = true;
    clearTimeout(timer);
  });
}

/** Says why, then ends it. What the route still writes until it hears of the end goes nowhere. */
export function endRefused(raw: ServerResponse, signedIn: boolean): void {
  if (raw.writableEnded || raw.destroyed) return;
  raw.on('error', () => undefined);
  const said = signedIn
    ? {
        error: 'forbidden',
        message:
          'Your access to this was taken away or changed, so you no longer follow it here. What runs goes on. Reload the page to see what you may see now',
      }
    : {
        error: 'unauthorized',
        message:
          'Your sign-in ended or changed (signed out, revoked, expired or disabled), so you no longer follow this here. What runs goes on. Reload the page to sign in again',
      };
  raw.write(`event: refused\ndata: ${JSON.stringify(said)}\n\n`);
  raw.end();
}
