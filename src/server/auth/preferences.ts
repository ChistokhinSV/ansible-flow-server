// AFS-409: what a person chose for themselves, kept on the server so it follows them: the page
// they land on (Inbox or Operations) and the operations they starred.
//   GET   /api/v1/session/preferences                      {home?, favourites}
//   PATCH /api/v1/session/preferences                      {home: inbox | operations | null}
//   PUT   /api/v1/operations/published/:id/favourite       star one; {favourites}
//   DELETE /api/v1/operations/published/:id/favourite      unstar it; {favourites}
//
// A home is only a choice: the pages open it when the person can (a person with no operation to
// run lands on Inbox whatever they chose), and a new grant does not change it. A starred
// operation the person can no longer run stays stored and is simply not shown: given back, it
// is a favourite again.
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';
import { signedIn } from './guards';

export const HOMES = ['inbox', 'operations'] as const;
export type Home = (typeof HOMES)[number];

/** At most this many starred operations: a list to pick from, not a second catalog. */
export const MAX_FAVOURITES = 200;

export interface Preferences {
  home?: Home;
  favourites: string[];
}

export async function preferencesOf(db: Kysely<Schema>, user: string): Promise<Preferences> {
  const row = await db
    .selectFrom('user_preference')
    .select(['home', 'favourites_json'])
    .where('user_id', '=', user)
    .executeTakeFirst();
  let favourites: string[] = [];
  try {
    const parsed = JSON.parse(row?.favourites_json ?? '[]') as unknown;
    if (Array.isArray(parsed))
      favourites = parsed.filter((f): f is string => typeof f === 'string');
  } catch {
    // A broken list is an empty one.
  }
  const home = HOMES.find((h) => h === row?.home);
  return { ...(home ? { home } : {}), favourites };
}

async function save(db: Kysely<Schema>, user: string, prefs: Preferences): Promise<void> {
  const values = {
    home: prefs.home ?? null,
    favourites_json: JSON.stringify(prefs.favourites),
    updated_at: new Date().toISOString(),
  };
  await db
    .insertInto('user_preference')
    .values({ user_id: user, ...values })
    .onConflict((oc) => oc.column('user_id').doUpdateSet(values))
    .execute();
}

const ID = {
  params: {
    type: 'object',
    properties: { id: { type: 'string', minLength: 1, maxLength: 64 } },
    required: ['id'],
  },
} as const;

export function registerPreferences(app: FastifyInstance, deps: { db: Kysely<Schema> }): void {
  const { db } = deps;

  app.get('/api/v1/session/preferences', async (request, reply) => {
    const me = signedIn(request, reply);
    if (!me) return reply;
    return preferencesOf(db, me.id);
  });

  app.patch<{ Body: { home: Home | null } }>(
    '/api/v1/session/preferences',
    {
      schema: {
        body: {
          type: 'object',
          properties: { home: { enum: [...HOMES, null] } },
          required: ['home'],
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const prefs = await preferencesOf(db, me.id);
      const home = request.body.home ?? undefined;
      const next: Preferences = { ...(home ? { home } : {}), favourites: prefs.favourites };
      await save(db, me.id, next);
      return next;
    },
  );

  const star = (on: boolean) => async (request: { params: { id: string } }, me: { id: string }) => {
    const prefs = await preferencesOf(db, me.id);
    const id = request.params.id;
    const rest = prefs.favourites.filter((f) => f !== id);
    const favourites = on ? [id, ...rest].slice(0, MAX_FAVOURITES) : rest;
    const next = { ...prefs, favourites };
    await save(db, me.id, next);
    return next;
  };
  app.put<{ Params: { id: string } }>(
    '/api/v1/operations/published/:id/favourite',
    { schema: ID },
    async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      return star(true)(request, me);
    },
  );
  app.delete<{ Params: { id: string } }>(
    '/api/v1/operations/published/:id/favourite',
    { schema: ID },
    async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      return star(false)(request, me);
    },
  );
}
