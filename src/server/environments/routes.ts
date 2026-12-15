// Execution environments over HTTP (AFS-32). The level on the workspace is checked by the catalog
// (api/catalog.ts) before a handler runs: ro reads, rw changes and builds.
//   GET|POST /api/v1/workspaces/:id/environments
//   GET|PATCH|DELETE /api/v1/environments/:id
//   GET|POST /api/v1/environments/:id/builds
//   GET /api/v1/environments/:id/builds/:build/log
//   GET /api/v1/environments/:id/execution-environment.yml
//   GET /api/v1/environments/:id/catalog, /catalog/collections/:name (AFS-396)
import { createReadStream } from 'node:fs';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { changedKeys } from '../audit/changes';
import { administrator, signedIn } from '../auth/guards';
import type { Schema } from '../db/schema';
import { getWorkspace } from '../projects/store';
import type { CatalogState } from '../runs/catalogs';
import { EnvironmentError, type Environments } from './environments';
import { environmentImage } from './image';
import { serverDefault, setServerDefault } from './serverDefault';
import type { EnvironmentInput } from './types';

const text = (max: number, min = 0) => ({ type: 'string', minLength: min, maxLength: max });
const id = text(64, 1);
const SPEC = {
  type: 'object',
  additionalProperties: false,
  properties: {
    baseImage: text(300),
    ansibleCore: text(20),
    collections: {
      type: 'array',
      maxItems: 200,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name'],
        properties: { name: text(130, 1), version: text(100) },
      },
    },
    python: { type: 'array', maxItems: 200, items: text(200) },
    system: { type: 'array', maxItems: 200, items: text(100) },
    caCertificates: text(64 * 1024),
  },
};
const FIELDS = {
  name: text(63, 1),
  description: { type: ['string', 'null'], maxLength: 1000 },
  kind: { type: 'string', enum: ['spec', 'image'] },
  image: text(300),
  spec: SPEC,
  keep: { type: 'integer', minimum: 1, maximum: 50 },
  // AFS-71: where good builds are pushed, and the registry credential that signs in there.
  registry: { type: ['string', 'null'], maxLength: 200 },
  registryCredential: { anyOf: [id, { type: 'null' }] },
};
const STATUS: Record<EnvironmentError['code'], number> = {
  invalid: 400,
  not_found: 404,
  taken: 409,
  in_use: 409,
};

export function registerEnvironments(
  app: FastifyInstance,
  deps: {
    db: Kysely<Schema>;
    environments: Environments;
    /** AFS-396: the module catalogs read from images, and the docs they were built from. */
    catalog?: {
      get(image?: string): CatalogState;
      docs?(image: string): { name: string; version: string; path: string }[] | undefined;
    };
  },
): void {
  const { environments } = deps;
  const answering =
    <R extends FastifyRequest>(handler: (request: R, reply: FastifyReply) => Promise<unknown>) =>
    async (request: R, reply: FastifyReply) => {
      try {
        return await handler(request, reply);
      } catch (e) {
        if (e instanceof EnvironmentError)
          return reply.code(STATUS[e.code]).send({
            error: e.code,
            message: e.message,
            ...(e.field ? { field: e.field } : {}),
          });
        throw e;
      }
    };
  type P = { Params: { id: string; build?: string } };
  const PARAMS = { type: 'object', properties: { id, build: id }, required: ['id'] };
  const NONE = { error: 'not_found', message: 'No such environment' };

  app.get<P>(
    '/api/v1/workspaces/:id/environments',
    { schema: { params: PARAMS } },
    async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      const ws = await getWorkspace(deps.db, request.params.id);
      if (!ws) return reply.code(404).send({ error: 'not_found', message: 'No such workspace' });
      return environments.list(ws.id);
    },
  );

  app.post<P & { Body: EnvironmentInput }>(
    '/api/v1/workspaces/:id/environments',
    {
      bodyLimit: 512 * 1024,
      schema: {
        params: PARAMS,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['name', 'kind'],
          properties: FIELDS,
        },
      },
    },
    answering(async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const ws = await getWorkspace(deps.db, request.params.id);
      if (!ws) return reply.code(404).send({ error: 'not_found', message: 'No such workspace' });
      const made = await environments.create(ws.id, request.body, me.login);
      request.log.info(
        { by: me.login, environment: made.name, kind: made.kind },
        'Environment added',
      );
      return reply.code(201).send(made);
    }),
  );

  // AFS-163: the server's default image, and the environment an administrator picks for it.
  app.get('/api/v1/default-environment', async (request, reply) => {
    if (!signedIn(request, reply)) return reply;
    return serverDefault(deps.db, environments.configuredImage);
  });

  app.put<{ Body: { environment: string | null } }>(
    '/api/v1/default-environment',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['environment'],
          properties: { environment: { anyOf: [id, { type: 'null' }] } },
        },
      },
    },
    async (request, reply) => {
      const me = administrator(request, reply);
      if (!me) return reply;
      const picked = request.body.environment;
      if (!(await setServerDefault(deps.db, picked))) return reply.code(404).send(NONE);
      const now = await serverDefault(deps.db, environments.configuredImage);
      request.auditDetail = {
        environment: now.environment?.name ?? 'none: AFS_EE_IMAGE',
        image: now.image,
      };
      request.log.info(
        { by: me.login, environment: now.environment?.name ?? null, image: now.image },
        "The server's default image changed",
      );
      return now;
    },
  );

  app.get<P>('/api/v1/environments/:id', { schema: { params: PARAMS } }, async (request, reply) => {
    if (!signedIn(request, reply)) return reply;
    return (await environments.get(request.params.id)) ?? reply.code(404).send(NONE);
  });

  app.patch<P & { Body: Partial<EnvironmentInput> }>(
    '/api/v1/environments/:id',
    {
      bodyLimit: 512 * 1024,
      schema: {
        params: PARAMS,
        body: { type: 'object', additionalProperties: false, properties: FIELDS },
      },
    },
    answering(async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const before = await environments.get(request.params.id);
      const changed = await environments.update(request.params.id, request.body);
      request.auditDetail = { changed: changedKeys(request.body, before, changed) };
      request.log.info(
        { by: me.login, environment: changed.name, changed: Object.keys(request.body).join(',') },
        'Environment changed',
      );
      return changed;
    }),
  );

  app.delete<P>(
    '/api/v1/environments/:id',
    { schema: { params: PARAMS } },
    answering(async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      await environments.remove(request.params.id);
      request.log.info({ by: me.login, environment: request.params.id }, 'Environment deleted');
      return reply.code(204).send();
    }),
  );

  app.get<P>(
    '/api/v1/environments/:id/builds',
    { schema: { params: PARAMS } },
    async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      if (!(await environments.get(request.params.id))) return reply.code(404).send(NONE);
      return environments.builds(request.params.id);
    },
  );

  app.post<P>(
    '/api/v1/environments/:id/builds',
    { schema: { params: PARAMS } },
    answering(async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const queued = await environments.queue(request.params.id, { id: me.id, login: me.login });
      request.log.info(
        { by: me.login, environment: request.params.id, build: queued.number },
        'Environment build queued',
      );
      return reply.code(201).send(queued);
    }),
  );

  app.get<P>(
    '/api/v1/environments/:id/builds/:build/log',
    { schema: { params: PARAMS } },
    async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      const build = request.params.build
        ? await environments.build(request.params.build)
        : undefined;
      if (!build || build.environment !== request.params.id)
        return reply.code(404).send({ error: 'not_found', message: 'No such build' });
      return reply.type('text/plain; charset=utf-8').send(environments.log(build.id));
    },
  );

  app.get<P>(
    '/api/v1/environments/:id/execution-environment.yml',
    { schema: { params: PARAMS } },
    answering(async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      const env = await environments.get(request.params.id);
      if (!env) return reply.code(404).send(NONE);
      return reply
        .type('application/yaml; charset=utf-8')
        .header('content-disposition', 'attachment; filename="execution-environment.yml"')
        .send(await environments.builderFile(env.id));
    }),
  );

  /**
   * AFS-396: the collections of the environment's image whose plugin docs the server has read, so
   * a designer on another machine fills its pickers and checks from them without the image. The
   * first call starts the reading (`loading`); it takes minutes for a large image.
   */
  const catalogOf = async (id: string) => {
    const env = await environmentImage(deps.db, id);
    if (!env.name) return undefined;
    if (!env.image) return { state: 'error' as const, error: env.why ?? 'It has no image' };
    if (!deps.catalog)
      return { state: 'error' as const, error: 'This server reads no module catalogs' };
    const state = deps.catalog.get(env.image);
    if (state.state === 'error')
      return { state: 'error' as const, image: env.image, error: state.error };
    const docs = state.state === 'ready' ? deps.catalog.docs?.(env.image) : undefined;
    return docs
      ? { state: 'ready' as const, image: env.image, docs }
      : { state: 'loading' as const, image: env.image };
  };

  app.get<P>(
    '/api/v1/environments/:id/catalog',
    { schema: { params: PARAMS } },
    async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      const found = await catalogOf(request.params.id);
      if (!found) return reply.code(404).send(NONE);
      if (found.state !== 'ready') return found;
      return {
        state: found.state,
        image: found.image,
        collections: found.docs.map(({ name, version }) => ({ name, version })),
      };
    },
  );

  app.get<{ Params: { id: string; name: string } }>(
    '/api/v1/environments/:id/catalog/collections/:name',
    {
      schema: {
        params: {
          type: 'object',
          properties: { id, name: { type: 'string', pattern: '^[\\w.]{1,200}$' } },
          required: ['id', 'name'],
        },
      },
    },
    async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      const found = await catalogOf(request.params.id);
      if (!found) return reply.code(404).send(NONE);
      const doc =
        found.state === 'ready'
          ? found.docs.find((d) => d.name === request.params.name)
          : undefined;
      if (!doc)
        return reply.code(404).send({
          error: 'not_found',
          message: 'No docs of that collection for this environment: read its catalog first',
        });
      return reply.type('application/json; charset=utf-8').send(createReadStream(doc.path));
    },
  );
}
