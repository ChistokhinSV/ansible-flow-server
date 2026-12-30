// AFS-424 (ADR-0043 stage 2): a workspace's inventories over HTTP. The level on the workspace is
// checked by the catalog (api/catalog.ts) before a handler runs: ro reads, rw changes.
//   GET|POST /api/v1/workspaces/:id/inventories
//   GET|PATCH|DELETE /api/v1/inventories/:id
//   POST /api/v1/inventories/:id/changes (with `preview`: nothing written)
//   GET /api/v1/inventories/:id/versions, /versions/:version; POST /api/v1/inventories/:id/restore
//   POST /api/v1/inventories/:id/read (AFS-426: a dynamic one read now)
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { accessOf } from '../access/grants';
import { recordOwnAudit } from '../audit/own';
import { signedIn } from '../auth/guards';
import type { Schema } from '../db/schema';
import type { Gone } from '../inventory/goneNames';
import { checkedOps, INVENTORY_MAX_OPS, opNames } from '../inventory/inventory';
import { stillNamed } from '../inventory/stillNamed';
import type { Git } from '../projects/git';
import { getWorkspace } from '../projects/store';
import type { InventoryReads } from './reader';
import { type DynamicSettings, InventoryError, type WorkspaceInventories } from './store';

/** How long Read now waits for the answer before saying it is still reading. */
const READ_WAIT_MS = 25_000;

const text = (max: number, min = 0) => ({ type: 'string', minLength: min, maxLength: max });
const STATUS: Record<InventoryError['code'], number> = {
  invalid: 422,
  not_found: 404,
  taken: 409,
  in_use: 409,
  conflict: 409,
};
const BODY_LIMIT = 2 * 1024 * 1024;

/**
 * AFS-488: the text for someone who may only read. What in a script is a secret cannot be told for
 * certain, so a script goes only to who may change it.
 */
const textToRead = (text: string) =>
  text.startsWith('#!') ? '(hidden: a script is shown to those who may change it)\n' : text;

export function registerWorkspaceInventories(
  app: FastifyInstance,
  deps: {
    db: Kysely<Schema>;
    inventories: WorkspaceInventories;
    reads?: InventoryReads;
    git?: Git;
  },
): void {
  const { db, inventories, reads, git } = deps;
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

  app.post<
    P & {
      Body: {
        name: string;
        description?: string | null;
        text?: string;
        kind?: 'static' | 'dynamic';
      } & DynamicSettings;
    }
  >(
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
            kind: { type: 'string', enum: ['static', 'dynamic'] },
            environment: { type: ['string', 'null'], maxLength: 64 },
            credentials: { type: 'array', maxItems: 20, items: text(64, 1) },
            everyMinutes: { type: 'integer', minimum: 0, maximum: 10080 },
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
      const mayChange = access?.onWorkspace(read.inventory.workspace) === 'rw';
      return { ...read, text: mayChange ? read.text : textToRead(read.text), mayChange };
    }),
  );

  app.patch<
    P & {
      Body: { name?: string; description?: string | null; updatedAt?: string } & DynamicSettings;
    }
  >(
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
            environment: { type: ['string', 'null'], maxLength: 64 },
            credentials: { type: 'array', maxItems: 20, items: text(64, 1) },
            everyMinutes: { type: 'integer', minimum: 0, maximum: 10080 },
            updatedAt: text(40, 1),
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

  // AFS-426: a dynamic inventory read now. The answer when it comes within a moment, else 202:
  // it is still being read, and the inventory says how it went.
  app.post<P>(
    '/api/v1/inventories/:id/read',
    { schema: { params: PARAMS } },
    answering(async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const inv = await inventories.get(request.params.id);
      if (inv.kind !== 'dynamic')
        throw new InventoryError('invalid', 'A static inventory is not read: it is kept as saved');
      if (!reads)
        return reply
          .code(503)
          .send({ error: 'unavailable', message: 'This server reads no inventories' });
      request.log.info({ by: me.login, inventory: inv.name }, 'Inventory read asked');
      const outcome = await Promise.race([
        reads.readFresh(inv.id),
        new Promise<undefined>((r) => setTimeout(() => r(undefined), READ_WAIT_MS).unref()),
      ]);
      const now = await inventories.get(inv.id);
      return reply.code(outcome ? 200 : 202).send({
        inventory: now,
        ...(outcome ? { outcome } : { reading: true }),
      });
    }),
  );

  app.post<
    P & {
      Body: {
        base: number;
        ops?: unknown[];
        text?: string;
        begun?: number;
        note?: string;
        preview?: boolean;
      };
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
            begun: { type: 'integer', minimum: 1 },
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
        ...(body.begun !== undefined ? { begun: body.begun } : {}),
        ...(body.note ? { note: body.note } : {}),
      };
      // AFS-569: what still uses a name this change takes away. Never a reason to fail.
      const still = async (gone?: Gone[]) => {
        if (!gone || !git) return {};
        const found = await stillNamed({ db, git }, { inventory: request.params.id }, gone).catch(
          (e: unknown) => {
            request.log.warn({ err: e }, 'What uses a name was not read');
            return [];
          },
        );
        return found.length ? { stillNamed: found } : {};
      };
      if (body.preview) {
        const { next: _full, gone, ...planned } = await inventories.plan(request.params.id, change);
        return { ...planned, ...(await still(gone)) };
      }
      const { gone, ...saved } = await inventories.save(request.params.id, change, me.login);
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
      return reply.code(saved.unchanged ? 200 : 201).send({ ...saved, ...(await still(gone)) });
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
      const read = await inventories.version(request.params.id, Number(request.params.version));
      const { workspace } = await inventories.get(request.params.id);
      const access = await accessOf(db, request);
      if (access?.onWorkspace(workspace) === 'rw') return read;
      return { ...read, text: textToRead(read.text) };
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
