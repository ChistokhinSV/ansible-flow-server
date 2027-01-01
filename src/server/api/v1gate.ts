// AFS-435 (ADR-0044 §2): /api/v1 shrinks to what 1.x clients outside the server still need. The
// web app, the designer and MCP speak /api/v2; at /api/v1 only these answer:
//   - the protocols that carry their own version (workers, git push hooks, the identity
//     provider's callback registered with it, the sign-in methods), and v1's own meta;
//   - the facade: the routes ADR-0044 keeps for 1.3.1 clients, in their 1.3.1 shapes
//     (api/v1facade.ts).
// Every other v1 route answers 410 with its /api/v2 address: a 1.x client learns where to go
// instead of reading a meaning that changed under it. Every v1 answer says it is deprecated, and
// each call is counted by route and caller (never a body or a secret), so an administrator sees
// who still calls it before 2.1 removes it.
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { type Kysely, sql } from 'kysely';
import type { Schema } from '../db/schema';
import { viaMcp } from '../mcp/mark';
import { fromPage, reloadReply } from './moved';
import { facadeOf, markFacade } from './v1facade';
import { versionOf } from './versions';

/** Routes of the protocols with their own version, and v1's meta: never gone at v1. */
const PROTOCOL = [
  /^\/api\/v1\/meta$/,
  /^\/api\/v1\/worker\//,
  /^\/api\/v1\/workers\/register$/,
  /^\/api\/v1\/hooks\/projects\/:id\/push$/,
  /^\/api\/v1\/auth\/methods$/,
  /^\/api\/v1\/auth\/oidc\/:key\/(start|callback)$/,
];

/** Whether a route (method and pattern, as 1.3.1 named it) still answers at /api/v1. */
export function servedAtV1(method: string, route: string): boolean {
  return PROTOCOL.some((p) => p.test(route)) || !!facadeOf(method, route.replace(/:\w+/g, 'x'));
}

/** What a 1.x client on a route that left v1 is told. */
export function goneReply(path: string) {
  const now = path.replace(/^\/api\/v1(?=\/|$)/, '/api/v2');
  return {
    error: 'gone',
    message: `/api/v1 keeps only the routes 1.3 clients need since Ansible Flow Server 2.0: ${path} is now ${now}. A client made for the old address needs its newer version or the new address`,
    movedTo: now,
  };
}

/** Who called, as the idempotency keys say it: a token, a person, a signed link (by hash). */
function callerOf(request: FastifyRequest): string {
  const user = request.user;
  if (user?.token) return `token:${user.token.id}`;
  if (user) return `user:${user.id}`;
  const bearer = request.headers.authorization?.match(/^Bearer (afsl_\S+)$/)?.[1];
  if (bearer) return `link:${createHash('sha256').update(bearer).digest('hex').slice(0, 16)}`;
  return 'anonymous';
}

/** How often calls are written: counted in memory between. */
const FLUSH_MS = 60_000;

export function registerV1Gate(app: FastifyInstance, deps: { db: Kysely<Schema> }): void {
  const { db } = deps;
  const counts = new Map<string, { route: string; caller: string; count: number; at: string }>();

  const flush = async () => {
    const rows = [...counts.values()];
    counts.clear();
    for (const r of rows)
      await db
        .insertInto('api_v1_use')
        .values({ route: r.route, caller: r.caller, count: r.count, last_at: r.at })
        .onConflict((oc) =>
          oc.columns(['route', 'caller']).doUpdateSet({
            count: sql`api_v1_use.count + ${r.count}`,
            last_at: r.at,
          }),
        )
        .execute()
        .catch((e) => app.log.warn({ err: e }, 'v1 use counts could not be written'));
  };
  const timer = setInterval(() => void flush(), FLUSH_MS);
  timer.unref();
  app.addHook('onClose', async () => {
    clearInterval(timer);
    await flush();
  });
  // Tests and the report read what is counted now, not a minute late.
  app.decorate('flushV1Use', flush);

  // preValidation: after sign-in (onRequest), before a body is checked or a route answers.
  app.addHook('preValidation', async (request, reply) => {
    if (versionOf(request.originalUrl) !== 'v1' || viaMcp(request)) return;
    const route = request.routeOptions.url;
    if (!route) return;
    reply.header('deprecation', 'true');
    // A stream writes its own head: it carries the header too.
    reply.raw.setHeader('deprecation', 'true');
    const facade = facadeOf(request.method, request.originalUrl.split('?')[0] ?? '');
    // AFS-588: these stay at v1, so whoever calls them has nothing to move: not in the report.
    if (!facade && PROTOCOL.some((p) => p.test(route))) return;
    if (facade) markFacade(request, facade);
    // Counted by the address 1.3.1 asked, not the route that answers it now.
    const key = facade
      ? `${facade.method} /api/v1${facade.key.slice(facade.method.length + 1)}`
      : `${request.method} ${route}`;
    const caller = callerOf(request);
    const at = new Date().toISOString();
    const counted = counts.get(`${key}\0${caller}`);
    if (counted) {
      counted.count += 1;
      counted.at = at;
    } else counts.set(`${key}\0${caller}`, { route: key, caller, count: 1, at });
    if (facade) return;
    const gone = goneReply(request.originalUrl.split('?')[0] ?? '');
    return reply.code(410).send(fromPage(request) ? reloadReply(gone.movedTo) : gone);
  });
}

declare module 'fastify' {
  interface FastifyInstance {
    /** Writes the v1 calls counted so far. */
    flushV1Use(): Promise<void>;
  }
}
