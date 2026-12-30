// AFS-435 (ADR-0044 §2): the /api/v1 facade, frozen at 1.3.1. A 1.3 client (the Ansible
// collection 1.3, a CI script) keeps its 14 routes with their 1.3.1 meaning: the same services
// as v2 answer (the same run plan, scope and approvals), and the answer is said in 1.3.1 shapes
// (facade131.json, from the v1.3.1 tag):
//   - the names of before 1.4: launch-configs and actions in the address, `config` and `action`
//     in the answer;
//   - only the fields 1.3.1 had: what came later is left out, never renamed into an old field;
//   - `putBack` on each host, true only when it rolled back and its recovery was verified;
//   - a host the flow rolled back to an end that did not fail is `failed` and `ok`, as 1.3.1 said
//     it (AFS-566), but not when its recovery failed;
//   - what 1.3.1 cannot say (an outcome or a state it did not have) is refused, 409
//     `unrepresentable`, never answered wrongly.
// An unknown `?config=` is refused, never widened to every run.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';
import FROZEN from './facade131.json';

type Json = Record<string, unknown>;
type Shape = keyof typeof FROZEN.schemas;
type JsonSchema = {
  type?: string;
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  enum?: unknown[];
  const?: unknown;
  additionalProperties?: boolean;
};

/** How a facade route answers: a 1.3.1 shape (`[]`: a list of it), text, or a stream. */
type Answer = Shape | `${Shape}[]` | 'text' | 'run-events' | 'progress-events';

interface FacadeRoute {
  /** The route as 1.3.1 named it, under /api/v1. */
  key: string;
  method: string;
  /** Its address as 1.3.1 had it. */
  from: RegExp;
  /** The route that answers it now ($1: the id), under /api/v1. */
  to?: string;
  answer: Answer;
}

/** The facade's 14 routes (test/contract/v1-facade.json), most specific first. */
export const FACADE: FacadeRoute[] = [
  {
    key: 'POST /actions/:id/run',
    method: 'POST',
    from: /^\/api\/v1\/actions\/([^/]+)\/run$/,
    to: '/api/v1/operations/published/$1/run',
    answer: 'actionRunStarted',
  },
  {
    key: 'GET /actions/runs/:id/events',
    method: 'GET',
    from: /^\/api\/v1\/actions\/runs\/([^/]+)\/events$/,
    to: '/api/v1/operations/published/runs/$1/events',
    answer: 'progress-events',
  },
  {
    key: 'GET /actions/runs/:id',
    method: 'GET',
    from: /^\/api\/v1\/actions\/runs\/([^/]+)$/,
    to: '/api/v1/operations/published/runs/$1',
    answer: 'ActionProgress',
  },
  {
    key: 'GET /workspaces/:id/projects',
    method: 'GET',
    from: /^\/api\/v1\/workspaces\/([^/]+)\/projects$/,
    answer: 'Project[]',
  },
  {
    key: 'GET /projects/:id/launch-configs',
    method: 'GET',
    from: /^\/api\/v1\/projects\/([^/]+)\/launch-configs$/,
    to: '/api/v1/projects/$1/operations',
    answer: 'LaunchConfig[]',
  },
  {
    key: 'GET /launch-configs/:id',
    method: 'GET',
    from: /^\/api\/v1\/launch-configs\/([^/]+)$/,
    to: '/api/v1/operations/$1',
    answer: 'LaunchConfig',
  },
  {
    key: 'POST /launch-configs/:id/launch',
    method: 'POST',
    from: /^\/api\/v1\/launch-configs\/([^/]+)\/launch$/,
    to: '/api/v1/operations/$1/launch',
    answer: 'Run',
  },
  { key: 'GET /runs', method: 'GET', from: /^\/api\/v1\/runs$/, answer: 'Run[]' },
  { key: 'GET /runs/:id', method: 'GET', from: /^\/api\/v1\/runs\/([^/]+)$/, answer: 'Run' },
  {
    key: 'GET /runs/:id/view',
    method: 'GET',
    from: /^\/api\/v1\/runs\/([^/]+)\/view$/,
    answer: 'runView',
  },
  {
    key: 'GET /runs/:id/approvals',
    method: 'GET',
    from: /^\/api\/v1\/runs\/([^/]+)\/approvals$/,
    answer: 'Gate[]',
  },
  {
    key: 'GET /runs/:id/output',
    method: 'GET',
    from: /^\/api\/v1\/runs\/([^/]+)\/output$/,
    answer: 'text',
  },
  {
    key: 'GET /runs/:id/events',
    method: 'GET',
    from: /^\/api\/v1\/runs\/([^/]+)\/events$/,
    answer: 'run-events',
  },
  {
    key: 'GET /runs/:id/hosts',
    method: 'GET',
    from: /^\/api\/v1\/runs\/([^/]+)\/hosts$/,
    answer: 'runHosts',
  },
];

/** The facade route an address of 1.3.1 is (path without its query), if it is one. */
export function facadeOf(method: string, path: string): FacadeRoute | undefined {
  return FACADE.find((r) => r.method === method && r.from.test(path));
}

/**
 * The address the router looks up for a v1 address: a facade route that moved in 1.4 as the
 * route that answers it now, `?config=` as `?operation=`. Any other address as it is.
 */
export function facadeUrl(method: string, url: string): string {
  const [path = '', query] = url.split('?');
  const route = facadeOf(method, path);
  if (!route) return url;
  const to = route.to ? path.replace(route.from, route.to) : path;
  if (!query) return to;
  const params = new URLSearchParams(query);
  if (route.key === 'GET /runs' && params.has('config') && !params.has('operation')) {
    params.set('operation', params.get('config') ?? '');
    params.delete('config');
  }
  return `${to}?${params.toString()}`;
}

/** What 1.3.1 cannot say: refused, never answered wrongly. */
export class Unrepresentable extends Error {}

/** A value in a 1.3.1 shape: the fields 1.3.1 had, and only values it could say. */
function project(schema: JsonSchema, value: unknown, at: string): unknown {
  if (value === undefined || value === null) return value;
  if (schema.enum && !schema.enum.includes(value))
    throw new Unrepresentable(`${at} is ${JSON.stringify(value)}, which 1.3 cannot say`);
  if (schema.const !== undefined && value !== schema.const)
    throw new Unrepresentable(`${at} is ${JSON.stringify(value)}, which 1.3 cannot say`);
  if (schema.type === 'array' && Array.isArray(value) && schema.items) {
    const items = schema.items;
    return value.map((v, i) => project(items, v, `${at}[${i}]`));
  }
  if (schema.properties && value && typeof value === 'object' && !Array.isArray(value)) {
    const props = schema.properties;
    if (schema.additionalProperties === true && Object.keys(props).length === 0) return value;
    const out: Json = {};
    for (const [k, v] of Object.entries(value as Json))
      if (props[k]) out[k] = project(props[k], v, at ? `${at}.${k}` : k);
    return out;
  }
  return value;
}

const RELAUNCH_131 = new Set(['all', 'not-ok', 'failed', 'unreachable', 'stopped', 'chosen']);

/** A run as 1.3.1 named it: `config` and `action`; a choice 1.3.1 had no word for is `chosen`. */
function run131(run: Json): Json {
  const { operation, published, ...rest } = run;
  const out: Json = { ...rest };
  if (operation !== undefined) out.config = operation;
  if (published !== undefined) out.action = published;
  const of = out.relaunchOf as Json | undefined;
  if (of && typeof of.hosts === 'string' && !RELAUNCH_131.has(of.hosts))
    out.relaunchOf = { ...of, hosts: 'chosen' };
  return out;
}

/**
 * A host's outcome with `putBack`. AFS-566: 2.0 says `ok` of no host a rollback ran for; 1.3.1 said
 * it where the rollback took the host to an end that did not fail. A recovery known to have failed
 * is never called well.
 */
function host131(host: Json): Json {
  const end = host.end as { failed?: boolean } | undefined;
  const handled = host.rolledBack === true && end?.failed === false && host.recovery !== 'failed';
  return {
    ...host,
    ok: host.ok === true || handled,
    putBack: host.rolledBack === true && host.recovery === 'verified',
  };
}

const withHosts = (value: Json): Json =>
  Array.isArray(value.hosts)
    ? { ...value, hosts: value.hosts.map((h) => host131(h as Json)) }
    : value;

/** An answer of today in its 1.3.1 shape; throws Unrepresentable. */
export function answer131(answer: Answer, value: unknown): unknown {
  if (answer === 'text' || answer === 'run-events' || answer === 'progress-events') return value;
  const list = answer.endsWith('[]');
  const shape = (list ? answer.slice(0, -2) : answer) as Shape;
  const schema = FROZEN.schemas[shape] as JsonSchema;
  const one = (v: unknown, at: string): unknown => {
    let given = v as Json;
    if (shape === 'Run') given = run131(given);
    if (shape === 'ActionProgress') {
      const { published, ...rest } = given;
      given = withHosts(published !== undefined ? { ...rest, action: published } : rest);
    }
    if (shape === 'runHosts') given = withHosts(given);
    return project(schema, given, at);
  };
  return list && Array.isArray(value) ? value.map((v, i) => one(v, `[${i}].`)) : one(value, '');
}

/** One server-sent event in 1.3.1 terms; an event 1.3.1 cannot say ends the stream. */
function event131(answer: Answer, frame: string): string {
  const m = /^event: ([^\n]+)\ndata: (.*)\n\n$/s.exec(frame);
  if (!m) return frame;
  const [, event, data] = m as unknown as [string, string, string];
  const shape = answer === 'run-events' ? (event === 'run' ? 'Run' : undefined) : undefined;
  const progress = answer === 'progress-events' && event === 'progress';
  if (!shape && !progress) return frame;
  try {
    const said = answer131(progress ? 'ActionProgress' : 'Run', JSON.parse(data));
    return `event: ${event}\ndata: ${JSON.stringify(said)}\n\n`;
  } catch (e) {
    if (!(e instanceof Unrepresentable)) throw e;
    return `event: error\ndata: ${JSON.stringify({ error: 'unrepresentable', message: e.message })}\n\n`;
  }
}

declare module 'fastify' {
  interface FastifyRequest {
    /** AFS-435: the facade route a 1.3.1 address asked, when it is one. */
    facade?: FacadeRoute;
  }
}

/** Marks a v1 facade request (the gate calls it for an allowed one). */
export function markFacade(request: FastifyRequest, route: FacadeRoute): void {
  request.facade = route;
}

const refuse = (reply: FastifyReply, e: Unrepresentable) =>
  JSON.stringify({ error: 'unrepresentable', message: `${e.message}: ask /api/v2` });

export function registerV1Facade(app: FastifyInstance, deps: { db: Kysely<Schema> }): void {
  // An unknown `?config=` would list every run of the reach: refused, never widened.
  app.addHook('preHandler', async (request, reply) => {
    const route = request.facade;
    if (!route) return;
    if (route.key === 'GET /runs') {
      const asked = new URLSearchParams(request.originalUrl.split('?')[1] ?? '').get('config');
      if (asked !== null) {
        const found = await deps.db
          .selectFrom('launch_config')
          .select('id')
          .where('id', '=', asked)
          .executeTakeFirst();
        if (!found)
          return reply.code(400).send({
            error: 'invalid',
            message: `No launch configuration ${asked.slice(0, 64)}`,
            field: 'config',
          });
      }
    }
    // A stream writes its events itself: each is said in 1.3.1 terms as it goes.
    if (route.answer === 'run-events' || route.answer === 'progress-events') {
      const raw = reply.raw;
      const write = raw.write.bind(raw) as (chunk: unknown, ...rest: unknown[]) => boolean;
      raw.write = ((chunk: unknown, ...rest: unknown[]) =>
        write(
          typeof chunk === 'string' ? event131(route.answer, chunk) : chunk,
          ...rest,
        )) as typeof raw.write;
    }
  });

  app.addHook('onSend', async (request, reply, payload) => {
    const route = request.facade;
    if (!route || route.answer === 'text' || typeof payload !== 'string') return payload;
    if (reply.statusCode < 200 || reply.statusCode >= 300 || !payload) return payload;
    try {
      return JSON.stringify(answer131(route.answer, JSON.parse(payload)));
    } catch (e) {
      if (!(e instanceof Unrepresentable)) throw e;
      reply.code(409);
      return refuse(reply, e);
    }
  });
}
