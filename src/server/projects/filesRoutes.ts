// AFS-78: a project's files over the API: the tree of a branch, a file's bytes and history, and
// Save (one commit with a change set). Reading needs ro on the project; Save rw on the workspace
// (api/catalog.ts checks both before the handler).
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import { afterSave } from '../actions/afterSave';
import { signedIn } from '../auth/guards';
import type { Schema } from '../db/schema';
import type { NotLaunched } from '../notify/notLaunched';
import { type GoneFlows, turnOffGoneFlows } from '../schedules/schedules';
import {
  type FileChange,
  FilesRefused,
  listFiles,
  MAX_CHANGES,
  readFile,
  saveFiles,
} from './files';
import { type Git, GitError } from './git';
import { getProject, ProjectError } from './store';
import type { ProjectSync } from './sync';

export interface FilesRouteDeps {
  db: Kysely<Schema>;
  git: Git;
  sync: ProjectSync;
  /** An archive unpacked into a folder: at most this (the start's limit, default 50 MB). */
  archiveMaxBytes?: number;
  /** Told of a schedule that a deleted or moved flow turned off. */
  notLaunched?: (told: NotLaunched) => void;
}

const STATUS = { invalid: 422, not_found: 404, conflict: 409, replaces: 409 } as const;
const text = (max: number, min = 0) => ({ type: 'string', minLength: min, maxLength: max });
const ID = { params: { type: 'object', properties: { id: text(64, 1) }, required: ['id'] } };
const COMMIT = { type: 'string', pattern: '^[0-9a-f]{40}$' };
const NO_PROJECT = { error: 'not_found', message: 'No such project' };

/** Text the pages show and edit; anything else is downloaded. */
const looksText = (bytes: Buffer) => !bytes.subarray(0, 8000).includes(0);

export function registerFiles(app: FastifyInstance, deps: FilesRouteDeps): void {
  const { db } = deps;
  const archiveMaxBytes = deps.archiveMaxBytes ?? 50 * 1024 * 1024;
  type WithId = { Params: { id: string } };

  app.get<WithId & { Querystring: { branch?: string } }>(
    '/api/v1/projects/:id/files',
    {
      schema: {
        ...ID,
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: { branch: text(200, 1) },
        },
      },
    },
    async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      const project = await getProject(db, request.params.id);
      if (!project) return reply.code(404).send(NO_PROJECT);
      try {
        return await listFiles(deps, project, request.query.branch);
      } catch (e) {
        if (e instanceof FilesRefused)
          return reply.code(STATUS[e.code]).send({ error: e.code, message: e.message });
        if (e instanceof GitError)
          return reply
            .code(404)
            .send({ error: 'not_found', message: 'The files cannot be read now' });
        throw e;
      }
    },
  );

  /** A file's bytes at a commit: as text for the pages, or downloaded (`download`). */
  app.get<WithId & { Querystring: { path: string; commit: string; download?: boolean } }>(
    '/api/v1/projects/:id/files/content',
    {
      schema: {
        ...ID,
        querystring: {
          type: 'object',
          additionalProperties: false,
          required: ['path', 'commit'],
          properties: { path: text(1000, 1), commit: COMMIT, download: { type: 'boolean' } },
        },
      },
    },
    async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      const project = await getProject(db, request.params.id);
      if (!project) return reply.code(404).send(NO_PROJECT);
      let bytes: Buffer;
      try {
        bytes = await readFile(deps, project, request.query.commit, request.query.path);
      } catch (e) {
        if (e instanceof FilesRefused)
          return reply.code(STATUS[e.code]).send({ error: e.code, message: e.message });
        throw e;
      }
      const name = request.query.path.split('/').pop() ?? 'file';
      // Never rendered by the browser as a page: text is plain, the rest a download.
      reply.header('x-content-type-options', 'nosniff');
      reply.header('content-security-policy', "default-src 'none'; sandbox");
      if (request.query.download || !looksText(bytes)) {
        reply.header('content-disposition', attachment(name));
        return reply.type('application/octet-stream').send(bytes);
      }
      return reply.type('text/plain; charset=utf-8').send(bytes);
    },
  );

  /** The commits that changed a file or folder, newest first, up to `commit`. */
  app.get<WithId & { Querystring: { path: string; commit: string; limit?: number } }>(
    '/api/v1/projects/:id/files/history',
    {
      schema: {
        ...ID,
        querystring: {
          type: 'object',
          additionalProperties: false,
          required: ['path', 'commit'],
          properties: {
            path: text(1000, 1),
            commit: COMMIT,
            limit: { type: 'integer', minimum: 1, maximum: 100 },
          },
        },
      },
    },
    async (request, reply) => {
      if (!signedIn(request, reply)) return reply;
      const project = await getProject(db, request.params.id);
      if (!project) return reply.code(404).send(NO_PROJECT);
      try {
        return await deps.git.fileHistory(project.id, request.query.commit, request.query.path, {
          limit: request.query.limit ?? 10,
        });
      } catch (e) {
        if (e instanceof GitError)
          return reply.code(404).send({ error: 'not_found', message: 'No such commit or file' });
        throw e;
      }
    },
  );

  /** Save: the change set as one commit on the branch. */
  app.post<
    WithId & {
      Body: {
        branch?: string;
        base?: string;
        message?: string;
        changes: FileChange[];
        repoint?: boolean;
      };
    }
  >(
    '/api/v1/projects/:id/files',
    {
      // Base64 of archives and uploads, plus room for the JSON around it.
      bodyLimit: Math.ceil(archiveMaxBytes * 1.4) + 1024 * 1024,
      schema: {
        ...ID,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['changes'],
          properties: {
            branch: text(200, 1),
            base: COMMIT,
            message: text(2000),
            // AFS-210: operations of a moved flow run it from its new file.
            repoint: { type: 'boolean' },
            changes: {
              type: 'array',
              minItems: 1,
              maxItems: MAX_CHANGES,
              items: { type: 'object' },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const me = signedIn(request, reply);
      if (!me) return reply;
      const project = await getProject(db, request.params.id);
      if (!project) return reply.code(404).send(NO_PROJECT);
      request.auditDetail = {
        branch: request.body.branch ?? project.gitRef,
        changes: String(request.body.changes.length),
      };
      try {
        // AFS-593: the branch as it was asked: another one may be set while this waits its turn.
        const branch = request.body.branch?.trim() || project.gitRef;
        const saved = await saveFiles(deps, project, { ...request.body, branch }, me, {
          archiveMaxBytes,
        });
        let gone: GoneFlows = { repointed: [], off: [] };
        if (!saved.unchanged) {
          gone = await turnOffGoneFlows(db, deps.git, project, saved, me, {
            changes: request.body.changes,
            repoint: request.body.repoint === true,
          });
          if (gone.repointed.length)
            request.log.info(
              { by: me.login, project: project.key, operations: gone.repointed.map((c) => c.name) },
              'Operations follow their moved flow',
            );
          if (gone.off.length)
            request.log.info(
              { by: me.login, project: project.key, schedules: gone.off.map((o) => o.name) },
              'Schedules turned off: their flow was moved or deleted',
            );
          for (const o of gone.off) deps.notLaunched?.({ schedule: o.id, why: o.why, off: true });
        }
        if (!saved.unchanged)
          request.log.info(
            {
              by: me.login,
              project: project.key,
              branch: saved.branch,
              files: saved.files.length,
              commit: saved.commit.slice(0, 12),
            },
            'Files saved',
          );
        // AFS-575: what it leaves behind; the save went well whatever stops this from being read.
        const left = saved.unchanged
          ? {}
          : await afterSave(db, deps.git, project, saved).catch((err) => {
              request.log.warn(
                { err, project: project.key },
                'What a save left behind is not known',
              );
              return {};
            });
        // AFS-210: what the save did to the configurations and schedules of the flows it took away.
        return reply.code(saved.unchanged ? 200 : 201).send({
          ...saved,
          ...(gone.repointed.length ? { repointed: gone.repointed } : {}),
          ...(gone.off.length ? { turnedOff: gone.off } : {}),
          ...left,
        });
      } catch (e) {
        // AFS-232: the branch moved on: the project's commit and "looked at" are read again now, so
        // its header shows the branch as the conflict does, not as it was before the save.
        if (e instanceof FilesRefused && e.head)
          await deps.sync.sync(project.id).catch(() => undefined);
        if (e instanceof ProjectError && e.code === 'not_found')
          return reply.code(404).send(NO_PROJECT);
        if (e instanceof FilesRefused)
          return reply.code(STATUS[e.code]).send({
            error: e.code,
            message: e.message,
            ...(e.files ? { files: e.files } : {}),
            ...(e.head ? { head: e.head } : {}),
          });
        // A source that refused the push: its reason, without what git said around it.
        if (e instanceof GitError && !e.code)
          return reply.code(400).send({ error: 'source_refused', message: e.message });
        throw e;
      }
    },
  );
}

/**
 * AFS-453: a download's Content-Disposition. Node refuses a header with characters outside
 * Latin-1 (a 500 for "план.md"), so `filename` is the ASCII fallback for old clients and
 * `filename*` (RFC 6266/8187) carries the real name, every byte that is not an attr-char encoded.
 */
export function attachment(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  const encoded = encodeURIComponent(name).replace(
    /['()*!]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
