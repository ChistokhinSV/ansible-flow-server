// AFS-424 (ADR-0043 stage 2): a workspace's inventories over HTTP. The level on the workspace is
// checked by the catalog (api/catalog.ts) before a handler runs: ro reads, rw changes.
//   GET|POST /api/v1/workspaces/:id/inventories
//   GET|PATCH|DELETE /api/v1/inventories/:id
//   POST /api/v1/inventories/:id/changes (with `preview`: nothing written)
//   GET /api/v1/inventories/:id/versions, /versions/:version; POST /api/v1/inventories/:id/restore
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { accessOf } from '../access/grants';
import { recordOwnAudit } from '../audit/own';
import { signedIn } from '../auth/guards';
import type { Schema } from '../db/schema';
import { checkedOps, INVENTORY_MAX_OPS, opNames } from '../inventory/inventory';
import { getWorkspace } from '../projects/store';
import { InventoryError, type WorkspaceInventories } from './store';

const text = (max: number, min = 0) => ({ type: 'string', minLength: min, maxLength: max });
const STATUS: Record<InventoryError['code'], number> = {
  invalid: 422,
  not_found: 404,
  taken: 409,
  in_use: 409,
  conflict: 409,
};
const BODY_LIMIT = 2 * 1024 * 1024;

export function registerWorkspaceInventories(
  app: FastifyInstance,
  deps: { db: Kysely<Schema>; inventories: WorkspaceInventories },
): void {
  const { db, inventories } = deps;
  const answering =
    <R extends FastifyRequest>(handler: (request: R, reply: FastifyReply) => Promise<unknown>) =>
    async (request: R, reply: FastifyReply) => {
      try {
        return await handler(request, reply);
      } catch (e) {
        if (e instanceof InventoryError)
          return reply.code(STATUS[e.code]).send({
            error: e.code,
            message: e.message,
            ...(e.field ? { field: e.field } : {}),
          });
        throw e;
      }
    };
  type P = { Params: { id: string; version?: string } };
  const PARAMS = {
    type: 'object',
    properties: { id: text(64, 1), version: { type: 'string', pattern: '^[0-9]{1,9}$' } },
    required: ['id'],
  };
  const NO_WORKSPACE = { error: 'not_found', message: 'No such workspace' };

  app.get<P>(
    '/api/v1/workspaces/:id/inventories',
    { schema: { params: PARAMS } },
    async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      const ws = await getWorkspace(db, request.params.id);
      if (!ws) return reply.code(404).send(NO_WORKSPACE);
      return inventories.list(ws.id);
    },
  );

  app.post<P & { Body: { name: string; description?: string | null; text?: string } }>(
    '/api/v1/workspaces/:id/inventories',
    {
      bodyLimit: BODY_LIMIT,
      schema: {
        params: PARAMS,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['name'],
          properties: {
            name: text(63, 1),
            description: { type: ['string', 'null'], maxLength: 1000 },
            text: text(1024 * 1024),
          },
        },
      },
    },
    answering(async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const ws = await getWorkspace(db, request.params.id);
      if (!ws) return reply.code(404).send(NO_WORKSPACE);
      const made = await inventories.create(ws.id, request.body, me.login);
      request.log.info({ by: me.login, inventory: made.name }, 'Inventory added');
      return reply.code(201).send(made);
    }),
  );

  app.get<P & { Querystring: { host?: string } }>(
    '/api/v1/inventories/:id',
    {
      schema: {
        params: PARAMS,
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: { host: text(200, 1) },
        },
      },
    },
    answering(async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      const read = await inventories.read(request.params.id, request.query.host);
      const access = await accessOf(db, request);
      return { ...read, mayChange: access?.onWorkspace(read.inventory.workspace) === 'rw' };
    }),
  );

  app.patch<P & { Body: { name?: string; description?: string | null } }>(
    '/api/v1/inventories/:id',
    {
      schema: {
        params: PARAMS,
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: text(63, 1),
            description: { type: ['string', 'null'], maxLength: 1000 },
          },
        },
      },
    },
    answering(async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      return inventories.rename(request.params.id, request.body, me.login);
    }),
  );

  app.post<
    P & {
      Body: { base: number; ops?: unknown[]; text?: string; note?: string; preview?: boolean };
    }
  >(
    '/api/v1/inventories/:id/changes',
    {
      bodyLimit: BODY_LIMIT,
      schema: {
        params: PARAMS,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['base'],
          properties: {
            base: { type: 'integer', minimum: 1 },
            ops: { type: 'array', maxItems: INVENTORY_MAX_OPS, items: { type: 'object' } },
            text: text(1024 * 1024),
            note: text(2000),
            preview: { type: 'boolean' },
          },
        },
      },
    },
    answering(async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const body = request.body;
      let ops: ReturnType<typeof checkedOps> | undefined;
      try {
        ops = body.ops ? checkedOps(body.ops) : undefined;
      } catch (e) {
        return reply.code(422).send({ error: 'invalid', message: (e as Error).message });
      }
      const change = {
        base: body.base,
        ...(ops ? { ops } : {}),
        ...(body.text !== undefined ? { text: body.text } : {}),
        ...(body.note ? { note: body.note } : {}),
      };
      if (body.preview) {
        const { next: _full, ...planned } = await inventories.plan(request.params.id, change);
        return planned;
      }
      const saved = await inventories.save(request.params.id, change, me.login);
      if (!saved.unchanged)
        await recordOwnAudit(db, request, {
          action: 'inventory.change',
          object: { type: 'inventory', id: saved.inventory.id, name: saved.inventory.name },
          detail: {
            version: saved.inventory.version,
            ...(ops ? { ops: ops.map(opNames) } : { text: true }),
          },
        });
      request.log.info(
        { by: me.login, inventory: saved.inventory.name, version: saved.inventory.version },
        saved.unchanged ? 'Inventory unchanged' : 'Inventory changed',
      );
      return reply.code(saved.unchanged ? 200 : 201).send(saved);
    }),
  );

  app.get<P>(
    '/api/v1/inventories/:id/versions',
    { schema: { params: PARAMS } },
    answering(async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      return inventories.versions(request.params.id);
    }),
  );

  app.get<P>(
    '/api/v1/inventories/:id/versions/:version',
    { schema: { params: PARAMS } },
    answering(async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      return inventories.version(request.params.id, Number(request.params.version));
    }),
  );

  app.post<P & { Body: { version: number; base: number } }>(
    '/api/v1/inventories/:id/restore',
    {
      schema: {
        params: PARAMS,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['version', 'base'],
          properties: {
            version: { type: 'integer', minimum: 1 },
            base: { type: 'integer', minimum: 1 },
          },
        },
      },
    },
    answering(async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const done = await inventories.restore(
        request.params.id,
        request.body.version,
        request.body.base,
        me.login,
      );
      return reply.code(done.unchanged ? 200 : 201).send(done);
    }),
  );

  app.delete<P>(
    '/api/v1/inventories/:id',
    { schema: { params: PARAMS } },
    answering(async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const gone = await inventories.delete(request.params.id);
      request.log.info({ by: me.login, inventory: gone.name }, 'Inventory deleted');
      return gone;
    }),
  );
}
