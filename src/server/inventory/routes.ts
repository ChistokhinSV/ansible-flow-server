// AFS-225 (ADR-0040 §1): a project's inventory over the API. Reading needs ro on the project (as
// Files); a change needs rw on the workspace (as Files Save): api/catalog.ts checks both before the
// handler. A change set is the designer's `inventory` tool's ops, applied here with its planner and
// saved as one commit by the person, through the Files save (the same conflict rule, the source
// first, recorded like a push). With `preview`, nothing is written: the diff per file, masked, and
// the inventory as it would be.
import { defaultInventory } from '@ansible-flow/core/inventory/origins';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import { accessOf } from '../access/grants';
import { type AfterSave, afterSave } from '../actions/afterSave';
import { recordOwnAudit } from '../audit/own';
import { signedIn } from '../auth/guards';
import type { Schema } from '../db/schema';
import { branchHead, type FileChange, FilesRefused, saveFiles } from '../projects/files';
import { type Git, GitError } from '../projects/git';
import { getProject, ProjectError } from '../projects/store';
import type { ProjectSync } from '../projects/sync';
import { usedInventories } from './found';
import { goneNames, takesNames } from './goneNames';
import {
  CFG_CHOICE,
  checkedOps,
  INVENTORY_MAX_OPS,
  Inventories,
  InventoryRefused,
  inventoryMessage,
  modelOf,
  opNames,
  planAt,
  planDiffs,
  settingOf,
} from './inventory';
import { cfgText } from './repoFs';
import { stillNamed } from './stillNamed';

export interface InventoryRouteDeps {
  db: Kysely<Schema>;
  git: Git;
  sync: ProjectSync;
  inventories?: Inventories;
}

const text = (max: number, min = 0) => ({ type: 'string', minLength: min, maxLength: max });
const ID = { params: { type: 'object', properties: { id: text(64, 1) }, required: ['id'] } };
const COMMIT = { type: 'string', pattern: '^[0-9a-f]{40}$' };
const samePath = (a: string, b: string) =>
  a.replace(/^\.\//, '').replace(/\/+$/, '') === b.replace(/^\.\//, '').replace(/\/+$/, '');
const NO_PROJECT = { error: 'not_found', message: 'No such project' };
const STATUS = {
  invalid: 422,
  refused: 422,
  not_found: 404,
  conflict: 409,
  replaces: 409,
} as const;

export function registerInventory(app: FastifyInstance, deps: InventoryRouteDeps): void {
  const { db } = deps;
  const inventories = deps.inventories ?? new Inventories(deps.git);
  type WithId = { Params: { id: string } };

  app.get<WithId & { Querystring: { inventory?: string; commit?: string; host?: string } }>(
    '/api/v1/projects/:id/inventory',
    {
      schema: {
        ...ID,
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: { inventory: text(500, 1), commit: COMMIT, host: text(200, 1) },
        },
      },
    },
    async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      const project = await getProject(db, request.params.id);
      if (!project) return reply.code(404).send(NO_PROJECT);
      try {
        const head = await branchHead(deps, project);
        const commit = request.query.commit ?? head.commit;
        if (!commit)
          return reply
            .code(404)
            .send({ error: 'not_found', message: 'The project has no commit yet' });
        if (request.query.commit && !(await deps.git.hasCommit(project.id, commit)))
          return reply
            .code(404)
            .send({ error: 'not_found', message: 'The project has no such commit' });
        // AFS-308: the inventories the project's operations run with are choices too.
        const used = await usedInventories(db, project.id);
        const view = await inventories.view(
          project.id,
          commit,
          request.query.inventory,
          request.query.host,
          used,
        );
        const access = await accessOf(db, request);
        return {
          branch: head.branch,
          commit,
          ...view,
          mayChange: access?.onWorkspace(project.workspace) === 'rw',
        };
      } catch (e) {
        if (e instanceof FilesRefused)
          return reply.code(STATUS[e.code]).send({ error: e.code, message: e.message });
        if (e instanceof GitError)
          return reply
            .code(404)
            .send({ error: 'not_found', message: 'The repository cannot be read now' });
        throw e;
      }
    },
  );

  app.post<
    WithId & {
      Body: {
        inventory: string;
        base?: string;
        ops: unknown[];
        message?: string;
        preview?: boolean;
        create?: boolean;
        makeDefault?: boolean;
      };
    }
  >(
    '/api/v1/projects/:id/inventory/changes',
    {
      schema: {
        ...ID,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['inventory', 'ops'],
          properties: {
            inventory: text(500, 1),
            base: COMMIT,
            message: text(2000),
            preview: { type: 'boolean' },
            // A new inventory (newInventoryText) at `inventory`, before the ops.
            create: { type: 'boolean' },
            // AFS-601: ansible.cfg names `inventory` after, in place of what it names now.
            makeDefault: { type: 'boolean' },
            ops: { type: 'array', maxItems: INVENTORY_MAX_OPS, items: { type: 'object' } },
          },
        },
      },
    },
    async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const project = await getProject(db, request.params.id);
      if (!project) return reply.code(404).send(NO_PROJECT);
      const body = request.body;
      try {
        const ops = checkedOps(body.ops);
        const head = await branchHead(deps, project);
        const base = body.base ?? head.commit;
        if (!base)
          return reply
            .code(404)
            .send({ error: 'not_found', message: 'The project has no commit yet' });
        if (!(await deps.git.hasCommit(project.id, base)))
          return reply.code(422).send({
            error: 'invalid',
            message: 'The change set began at a commit the project does not have',
          });
        const planned = await planAt(
          inventories,
          project.id,
          base,
          body.inventory,
          ops,
          body.create === true,
          body.makeDefault === true,
        );
        const inventory = planned.created ?? body.inventory.replace(/\\/g, '/');
        const modelAfter = async () => {
          const after = await inventories.overlay(project.id, base);
          after.apply(planned.plan);
          return modelOf(after, inventory);
        };
        // AFS-569: what still uses a name this change takes away. Never a reason to fail.
        const names = async (after: () => ReturnType<typeof modelAfter>) => {
          if (planned.created || !takesNames(ops)) return {};
          try {
            const before = await modelOf(planned.overlay, inventory);
            const named = defaultInventory(
              cfgText((await planned.overlay.text('ansible.cfg')) ?? ''),
            );
            const still = await stillNamed(
              deps,
              {
                project,
                path: settingOf(inventory),
                named: inventory === CFG_CHOICE || named.some((n) => samePath(n, inventory)),
              },
              goneNames(before.model, (await after()).model, ops),
            );
            return still.length ? { stillNamed: still } : {};
          } catch (e) {
            request.log.warn({ err: e, project: project.key }, 'What uses a name was not read');
            return {};
          }
        };
        if (body.preview) {
          const read = await modelAfter();
          const { model, hostVarsLeftOut } = read;
          return {
            base,
            lines: planned.plan.lines,
            files: await planDiffs(planned.overlay, planned.plan),
            model,
            ...(hostVarsLeftOut ? { hostVarsLeftOut: true } : {}),
            ...(await names(async () => read)),
          };
        }
        const changes: FileChange[] = [
          ...planned.plan.renames.map(([from, to]) => ({ op: 'move' as const, from, to })),
          ...planned.plan.writes.map((w) => ({ op: 'write' as const, path: w.path, text: w.text })),
        ];
        const saved = await saveFiles(
          deps,
          project,
          {
            // AFS-593: the branch that was read: another one may be set while this waits its turn.
            branch: project.gitRef,
            base,
            message: body.message?.trim() || inventoryMessage(planned.plan.lines),
            changes,
          },
          me,
          // No archive is unpacked here.
          { archiveMaxBytes: 0 },
        );
        await recordOwnAudit(db, request, {
          action: 'project.inventory-change',
          object: {
            type: 'project',
            id: project.id,
            ...(request.auditName ? { name: request.auditName } : {}),
          },
          detail: {
            branch: saved.branch,
            inventory,
            commit: saved.commit,
            ...(planned.created ? { created: planned.created } : {}),
            ...(planned.plan.writes.some((w) => w.path === CFG_CHOICE) ? { default: true } : {}),
            ops: ops.map(opNames),
          },
          status: saved.unchanged ? 200 : 201,
        });
        request.log.info(
          {
            by: me.login,
            project: project.key,
            inventory,
            ops: ops.length,
            commit: saved.commit.slice(0, 12),
          },
          'Inventory changed',
        );
        const { stillOn }: AfterSave = saved.unchanged
          ? {}
          : await afterSave(db, deps.git, project, saved).catch((): AfterSave => ({}));
        return reply.code(saved.unchanged ? 200 : 201).send({
          ...saved,
          lines: planned.plan.lines,
          ...(saved.unchanged ? {} : await names(modelAfter)),
          ...(stillOn ? { stillOn } : {}),
        });
      } catch (e) {
        if (e instanceof InventoryRefused)
          return reply.code(STATUS[e.code]).send({
            error: e.code === 'refused' ? 'invalid' : e.code,
            message: e.message,
            ...(e.choose ? { choose: e.choose } : {}),
          });
        if (e instanceof FilesRefused && e.head)
          await deps.sync.sync(project.id).catch(() => undefined);
        if (e instanceof ProjectError && e.code === 'not_found')
          return reply.code(404).send({ error: 'not_found', message: 'No such project' });
        if (e instanceof FilesRefused)
          return reply.code(STATUS[e.code]).send({
            error: e.code,
            message: e.message,
            ...(e.files ? { files: e.files } : {}),
            ...(e.head ? { head: e.head } : {}),
          });
        if (e instanceof GitError && !e.code)
          return reply.code(400).send({ error: 'source_refused', message: e.message });
        throw e;
      }
    },
  );
}
