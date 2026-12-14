// AFS-202 (ADR-0040 §2): Save to Library over the API. The route needs rw on the draft's flow
// (api/catalog.ts, before the handler) and checks rw on the library project's workspace itself.
// With `preview`, nothing is written: the library flow's file, version, contract and needs, and
// whether the key is taken. A save records its own audit entry (a preview is not an action).
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import { accessOf, atLeast } from '../access/grants';
import { recordOwnAudit } from '../audit/own';
import { signedIn } from '../auth/guards';
import type { Schema } from '../db/schema';
import type { Drafts } from '../drafts/drafts';
import { FilesRefused } from '../projects/files';
import type { Git } from '../projects/git';
import { GitError } from '../projects/git';
import { listWorkspaces } from '../projects/store';
import type { ProjectSync } from '../projects/sync';
import { LibrarySaveRefused, libraryPlace, planLibrarySave, saveToLibrary } from './save';

export interface LibrarySaveRouteDeps {
  db: Kysely<Schema>;
  git: Git;
  sync: ProjectSync;
  drafts: Drafts;
}

const text = (max: number, min = 0) => ({ type: 'string', minLength: min, maxLength: max });
const STATUS = { invalid: 422, not_found: 404, forbidden: 403, conflict: 409 } as const;

export function registerLibrarySave(app: FastifyInstance, deps: LibrarySaveRouteDeps): void {
  const { db, drafts } = deps;

  app.post<{
    Params: { id: string };
    Body: {
      node: string;
      library: string;
      key?: string;
      name?: string;
      message?: string;
      replace?: boolean;
      link?: boolean;
      preview?: boolean;
      copy?: boolean;
    };
  }>(
    '/api/v1/drafts/:id/save-to-library',
    {
      schema: {
        params: { type: 'object', properties: { id: text(64, 1) }, required: ['id'] },
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['node', 'library'],
          properties: {
            node: text(64, 1),
            library: text(200, 3),
            key: text(64),
            name: text(200),
            message: text(2000),
            replace: { type: 'boolean' },
            link: { type: 'boolean' },
            preview: { type: 'boolean' },
            // AFS-394: the roles and files the steps run go with it, where the library lacks them.
            copy: { type: 'boolean' },
          },
        },
      },
    },
    async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const id = request.params.id;
      const [draft, current, project] = await Promise.all([
        drafts.get(id),
        drafts.text(id),
        drafts.projectOf(id),
      ]);
      if (!draft || !current || !project)
        return reply.code(404).send({ error: 'not_found', message: 'No such draft' });
      const access = await accessOf(db, request);
      const place = await libraryPlace(db, request.body.library, (w) =>
        atLeast(access?.onWorkspace(w), 'ro'),
      );
      // Not a library, or one the person may not read: the same answer.
      if (!place)
        return reply.code(404).send({
          error: 'not_found',
          message: `There is no library project ${request.body.library}`,
        });
      if (access?.onWorkspace(place.project.workspace) !== 'rw')
        return reply.code(403).send({
          error: 'forbidden',
          message: `Saving to ${place.name} needs rw on its workspace`,
        });
      const workspaceKey =
        (await listWorkspaces(db)).find((w) => w.id === project.workspace)?.key ?? '';
      const at = {
        id,
        text: current.text,
        project,
        where: `${workspaceKey}/${project.key}`,
        file: draft.file,
        baseCommit: draft.baseCommit,
      };
      const editor = { id: me.id, login: me.login, name: me.name };
      try {
        if (request.body.preview) {
          const {
            text: _t,
            design: _d,
            source: _s,
            baseCommit: _b,
            changes: _c,
            ...planned
          } = await planLibrarySave(deps, at, place, request.body, editor);
          return planned;
        }
        const saved = await saveToLibrary(deps, at, place, request.body, editor);
        await recordOwnAudit(db, request, {
          action: 'library.save',
          object: { type: 'library', id: place.project.id, name: place.name },
          detail: {
            source: `${at.where}/${draft.file}`,
            node: saved.planned.subflow.key,
            library: place.name,
            file: saved.library.file,
            version: saved.library.version,
            commit: saved.library.commit,
            linked: saved.linked,
            ...(saved.library.copied ? { copied: saved.library.copied } : {}),
          },
        });
        request.log.info(
          {
            by: me.login,
            library: place.name,
            file: saved.library.file,
            version: saved.library.version,
            commit: saved.library.commit.slice(0, 12),
            linked: saved.linked,
          },
          'Subflow saved to the library',
        );
        const { planned: _p, ...answer } = saved;
        return reply.code(201).send(answer);
      } catch (e) {
        if (e instanceof LibrarySaveRefused)
          return reply.code(STATUS[e.code]).send({
            error: e.code,
            message: e.message,
            ...(e.taken ? { taken: e.taken } : {}),
          });
        if (e instanceof FilesRefused)
          return reply.code(e.code === 'not_found' ? 404 : e.code === 'invalid' ? 422 : 409).send({
            error: e.code,
            message: e.message,
            ...(e.files ? { files: e.files } : {}),
          });
        if (e instanceof GitError)
          return reply.code(400).send({ error: 'source_refused', message: e.message });
        throw e;
      }
    },
  );
}
