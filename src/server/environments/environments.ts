// Execution environments (AFS-32): per workspace, a spec the server builds into an image, or an
// image it is told about. Builds go one at a time on the server's container engine:
//   1. `latest` and ranges are settled against the collection server into a lock;
//   2. a Dockerfile is written from the lock (dockerfile.ts) and built, tagged by the lock's hash;
//   3. the image is asked what it holds: ansible-core and its collections (the catalog);
//   4. with a registry (AFS-71), the image is tagged for it and pushed; a failed push leaves the
//      build good, with the registry's answer, and launches keep the local image;
//   5. the environment's images beyond its `keep` newest builds are removed from the engine (the
//      local copies only: nothing is deleted from a registry).
// For a registered image a "build" pulls it and reads its catalog. A build's output is kept in a
// log file; a server that stops during a build marks it failed when it starts again.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { satisfies } from '@ansible-flow/core/lens/requirements';
import type { Kysely } from 'kysely';
import { isOutage } from '../db/outage';
import type { Schema } from '../db/schema';
import { getSetting, setSetting } from '../db/settings';
import type { Logger } from '../log';
import type { MetricsSink } from '../ops/metrics';
import { getWorkspace } from '../projects/store';
import { type Engine, findEngine } from '../runs/executor';
import { OutputFile } from '../runs/outputFile';
import { ACTIVE } from '../runs/queue';
import { minutesOf } from '../runs/targets';
import { getCredential, reveal } from '../secrets/credentials';
import type { MasterKey } from '../secrets/masterKey';
import {
  builderFile,
  DEFAULT_BASE,
  DEFAULT_CORE,
  dockerfile,
  type Resolved,
  specHash,
  specProblems,
} from './dockerfile';
import { exactVersion, type Galaxy, GalaxyError, resolveVersion } from './galaxy';
import { type PushSignIn, pushImage, registryProblem, signsInTo } from './push';
import { DEFAULT_EE_IMAGE, isServerDefault } from './serverDefault';
import type {
  BuildState,
  Environment,
  EnvironmentBuild,
  EnvironmentInput,
  EnvironmentKind,
  EnvironmentSpec,
  ImageCatalog,
} from './types';

type Db = Kysely<Schema>;
type Row = Schema['environment'];
type BuildRow = Schema['environment_build'];

/**
 * AFS-307: why a build failed, in its own words where its output has them: pip's or apt's last
 * error line ("No matching distribution found for ansible-core==2.99.*"), not the engine's
 * "failed to solve", which only repeats the command. The rest is in its log.
 */
export function buildFailure(code: number, output: string): string {
  const errors = output
    .split(/\r?\n/)
    // BuildKit puts its step and time before each line: "#7 3.21 ERROR: …".
    .map((line) => line.replace(/^#\d+\s+[\d.]+\s+/, '').trim())
    .map((line) => /^(?:ERROR|E):\s*(.+)$/.exec(line)?.[1]?.trim())
    .filter(
      (line): line is string =>
        !!line &&
        !/failed to solve|did not complete successfully|returned a non-zero code/.test(line),
    );
  const why = errors.at(-1);
  if (!why) return `The build failed (exit ${code}): see its log`;
  const short = why.length > 300 ? `${why.slice(0, 300)}…` : why.replace(/\.$/, '');
  return `The build failed (exit ${code}): ${short}. See its log for the rest`;
}

/** AFS-307: "1 collection", "3 collections". */
const plural = (n: number) => (n === 1 ? '1 collection' : `${n} collections`);

/** Images of deleted environments that are still on the engine, as a JSON list. */
const LEFTOVER = 'environments.leftover-images';
/** How often images that could not be removed, or that a run still needed, are tried again. */
const TIDY_MS = 10 * 60_000;

/** AFS-305: how many configurations an environment's page names (the rest are counted). */
export const USED_BY_NAMED = 20;

export class EnvironmentError extends Error {
  constructor(
    readonly code: 'invalid' | 'not_found' | 'taken' | 'in_use',
    message: string,
    readonly field?: string,
  ) {
    super(message);
    this.name = 'EnvironmentError';
  }
}

const invalid = (message: string, field?: string) =>
  new EnvironmentError('invalid', message, field);
const now = () => new Date().toISOString();
/** A build's image on the engine: its own tag, and the one of the name it was pushed under. */
const imagesOf = (b: Pick<BuildRow, 'image' | 'pushed_image'>): string[] =>
  [b.image, b.pushed_image].filter((i): i is string => !!i);
const NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const IMAGE = /^[A-Za-z0-9][\w.\-/:@]{0,299}$/;
/** A build log is read back at most this long, its end. */
const LOG_MAX = 1024 * 1024;

/**
 * Runs a command, its output going to `log`; resolves with its exit code (or a kill). `input` goes
 * to its standard input (a registry password, never an argument).
 */
export type Runner = (
  command: string,
  args: string[],
  options: { log?: (chunk: string) => void; timeoutMs: number; input?: string },
) => Promise<{ code: number; stdout: string }>;

const spawnRunner: Runner = (command, args, { log, timeoutMs, input }) =>
  new Promise((resolve) => {
    const child = spawn(command, args, { windowsHide: true });
    // AFS-568: first of all: without a free file handle the process has no pipes, and what follows
    // throws before a later line would listen; an error nobody listens to ends the server.
    child.on('error', (e) => {
      clearTimeout(timer);
      log?.(`\n${e.message}\n`);
      resolve({ code: 127, stdout });
    });
    let stdout = '';
    const timer = setTimeout(() => {
      log?.(`\nStopped after ${minutesOf(timeoutMs)}.\n`);
      child.kill('SIGKILL');
    }, timeoutMs);
    if (input !== undefined) {
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(input);
    }
    child.stdout?.on('data', (b: Buffer) => {
      const text = b.toString('utf8');
      if (stdout.length < LOG_MAX) stdout += text;
      log?.(text);
    });
    child.stderr?.on('data', (b: Buffer) => log?.(b.toString('utf8')));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 137, stdout });
    });
  });

const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 60) || 'env';

/** The spec as given, with defaults filled in and text tidied. */
function tidy(spec: Partial<EnvironmentSpec> | undefined): EnvironmentSpec {
  const lines = (list?: string[]) => (list ?? []).map((l) => l.trim()).filter(Boolean);
  return {
    baseImage: spec?.baseImage?.trim() || DEFAULT_BASE,
    ansibleCore: spec?.ansibleCore?.trim() || DEFAULT_CORE,
    collections: (spec?.collections ?? [])
      .map((c) => ({ name: c.name.trim().toLowerCase(), version: c.version?.trim() || 'latest' }))
      .filter((c) => c.name),
    python: lines(spec?.python),
    system: lines(spec?.system),
    ...(spec?.caCertificates?.trim() ? { caCertificates: spec.caCertificates.trim() } : {}),
  };
}

/** A catalog's text from the image: the ansible-core version, then `ansible-galaxy collection list` as JSON. */
export function readCatalog(output: string): ImageCatalog {
  const [first, ...rest] = output.trim().split('\n');
  const collections: Record<string, string> = {};
  try {
    const byPath = JSON.parse(rest.join('\n') || '{}') as Record<
      string,
      Record<string, { version: string }>
    >;
    // ansible-core's own internals (ansible._protomatter) are not collections a flow uses.
    for (const found of Object.values(byPath))
      for (const [name, info] of Object.entries(found))
        if (!name.startsWith('ansible._')) collections[name] ??= info.version;
  } catch {
    throw new Error('The image did not list its collections');
  }
  return { ansibleCore: (first ?? '').trim(), collections };
}

export interface EnvironmentDeps {
  db: Db;
  log: Logger;
  galaxy: Galaxy;
  /** Where build contexts and logs are kept. */
  dir: string;
  engine: Engine | 'auto' | 'off';
  timeoutMs: number;
  runner?: Runner;
  /** AFS-37: told how long each build took. */
  metrics?: MetricsSink;
  /** AFS-163: AFS_EE_IMAGE, the server's default image while no environment is picked for it. */
  defaultImage?: string;
  /** AFS-71: opens the registry credential a push signs in with. */
  key?: MasterKey;
}

export class Environments {
  private readonly run: Runner;
  private engine?: Engine;
  private again: NodeJS.Timeout | undefined;
  private tidying: NodeJS.Timeout | undefined;
  private tidied: Promise<unknown> = Promise.resolve();
  private changing: Promise<unknown> = Promise.resolve();
  private building?: Promise<void>;
  private stopped = false;

  constructor(private readonly deps: EnvironmentDeps) {
    this.run = deps.runner ?? spawnRunner;
  }

  private get db(): Db {
    return this.deps.db;
  }

  /** The collection server builds settle versions against (AFS-33 searches it too). */
  get galaxy(): Galaxy {
    return this.deps.galaxy;
  }

  /** AFS-163: AFS_EE_IMAGE. */
  get configuredImage(): string {
    return this.deps.defaultImage ?? DEFAULT_EE_IMAGE;
  }

  // --- the environments

  private async rows(where: { workspace?: string; id?: string }): Promise<Row[]> {
    let q = this.db.selectFrom('environment').selectAll();
    if (where.workspace) q = q.where('workspace_id', '=', where.workspace);
    if (where.id) q = q.where('id', '=', where.id);
    return q.orderBy('name').execute();
  }

  private buildOf(row: BuildRow): EnvironmentBuild {
    return {
      id: row.id,
      environment: row.environment_id,
      number: row.number,
      state: row.state as BuildState,
      ...(row.image ? { image: row.image } : {}),
      ...(row.lock_json ? { lock: JSON.parse(row.lock_json) } : {}),
      ...(row.catalog_json ? { catalog: JSON.parse(row.catalog_json) as ImageCatalog } : {}),
      ...(row.error ? { error: row.error } : {}),
      pruned: row.pruned === 1,
      ...(row.pushed_image ? { pushedImage: row.pushed_image } : {}),
      ...(row.pushed_digest ? { pushedDigest: row.pushed_digest } : {}),
      ...(row.push_error ? { pushError: row.push_error } : {}),
      by: row.by_login,
      createdAt: row.created_at,
      ...(row.started_at ? { startedAt: row.started_at } : {}),
      ...(row.ended_at ? { endedAt: row.ended_at } : {}),
    };
  }

  /** The newest good build whose image is still there. */
  private async usable(environmentId: string): Promise<BuildRow | undefined> {
    return this.db
      .selectFrom('environment_build')
      .selectAll()
      .where('environment_id', '=', environmentId)
      .where('state', '=', 'done')
      .where('pruned', '=', 0)
      .orderBy('number', 'desc')
      .executeTakeFirst();
  }

  private async of(row: Row): Promise<Environment> {
    const latest = await this.db
      .selectFrom('environment_build')
      .selectAll()
      .where('environment_id', '=', row.id)
      .orderBy('number', 'desc')
      .executeTakeFirst();
    const good = await this.usable(row.id);
    const used = await this.db
      .selectFrom('launch_config')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .where('environment_id', '=', row.id)
      .executeTakeFirst();
    // AFS-132: a registered image whose pulls all failed is not one runs get (as at launch).
    const imageFailed = row.kind === 'image' && !!latest && latest.state === 'failed' && !good;
    const current =
      row.kind === 'image'
        ? imageFailed
          ? undefined
          : (row.image ?? undefined)
        : (good?.pushed_image ?? good?.image ?? undefined);
    const pull =
      row.kind === 'image'
        ? current
          ? { image: current }
          : { why: 'Its image could not be pulled on the server' }
        : good?.pushed_image
          ? { image: good.pushed_image }
          : good
            ? {
                why: 'Its image was built on the server and is not pushed to a registry: set a registry on the environment',
              }
            : { why: 'It has no successful build yet' };
    return {
      id: row.id,
      workspace: row.workspace_id,
      name: row.name,
      ...(row.description ? { description: row.description } : {}),
      kind: row.kind as EnvironmentKind,
      ...(row.image ? { image: row.image } : {}),
      ...(row.spec_json ? { spec: JSON.parse(row.spec_json) as EnvironmentSpec } : {}),
      keep: row.keep,
      ...(row.registry ? { registry: row.registry } : {}),
      ...(row.registry_credential_id ? { registryCredential: row.registry_credential_id } : {}),
      ...(current ? { current } : {}),
      pull,
      ...(latest ? { latest: this.buildOf(latest) } : {}),
      ...(good?.catalog_json ? { catalog: JSON.parse(good.catalog_json) as ImageCatalog } : {}),
      usedBy: Number(used?.n ?? 0),
      createdBy: row.created_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  async list(workspaceId: string): Promise<Environment[]> {
    return Promise.all((await this.rows({ workspace: workspaceId })).map((r) => this.of(r)));
  }

  async get(id: string): Promise<Environment | undefined> {
    const [row] = await this.rows({ id });
    if (!row) return undefined;
    const env = await this.of(row);
    if (!env.usedBy) return env;
    // AFS-305: which configurations use it, so Delete's "give them another first" can be done.
    const named = await this.db
      .selectFrom('launch_config')
      .innerJoin('project', 'project.id', 'launch_config.project_id')
      .select(['launch_config.id as id', 'launch_config.name as name', 'project.key as projectKey'])
      .where('launch_config.environment_id', '=', id)
      .orderBy('launch_config.name')
      .limit(USED_BY_NAMED)
      .execute();
    return { ...env, usedByOperations: named };
  }

  /** The image a launch in this environment gets now; undefined: none yet (with why). */
  async imageFor(id: string): Promise<{ image?: string; why?: string }> {
    const [row] = await this.rows({ id });
    if (!row) return { why: 'The environment is gone' };
    if (row.kind === 'image') return { image: row.image ?? undefined };
    const good = await this.usable(id);
    // AFS-71: the pushed name, so a worker (or AWX) can pull what the server runs.
    return good?.image
      ? { image: good.pushed_image ?? good.image }
      : { why: `The environment ${row.name} has no successful build yet: build it first` };
  }

  private checked(input: EnvironmentInput, before?: Row) {
    const name = input.name.trim().toLowerCase();
    if (!NAME.test(name))
      throw invalid(
        'A name of lower-case letters, digits, dots, dashes and underscores, up to 63',
        'name',
      );
    const kind = input.kind ?? before?.kind;
    if (kind !== 'spec' && kind !== 'image')
      throw invalid('An environment is a spec or an image', 'kind');
    const keep = input.keep ?? before?.keep ?? 3;
    if (!Number.isInteger(keep) || keep < 1 || keep > 50)
      throw invalid('Keep 1 to 50 images', 'keep');
    const registry =
      (input.registry !== undefined ? input.registry : before?.registry)?.trim().toLowerCase() ||
      null;
    const credential =
      (input.registryCredential !== undefined
        ? input.registryCredential
        : before?.registry_credential_id) || null;
    if (kind === 'image') {
      const image = input.image?.trim() ?? '';
      if (!IMAGE.test(image)) throw invalid('Not the name of a container image', 'image');
      // A registered image comes from a registry already: only built images are pushed.
      if (input.registry) throw invalid('Only an image built here is pushed', 'registry');
      return { name, kind, keep, image, spec_json: null, registry: null, credential: null };
    }
    const spec = tidy(input.spec ?? (before?.spec_json ? JSON.parse(before.spec_json) : undefined));
    const problem = specProblems(spec)[0];
    if (problem) throw invalid(problem.message, problem.field);
    if (registry) {
      const bad = registryProblem(registry);
      if (bad) throw invalid(bad, 'registry');
    } else if (credential) throw invalid('Give the registry it signs in to', 'registry');
    return {
      name,
      kind,
      keep,
      image: null,
      spec_json: JSON.stringify(spec),
      registry,
      credential: registry ? credential : null,
    };
  }

  /** AFS-71: the sign-in must be a registry credential of the same workspace, for that host. */
  private async checkSignIn(
    workspaceId: string,
    registry: string | null,
    credentialId: string | null,
  ): Promise<void> {
    if (!registry || !credentialId) return;
    const c = await getCredential(this.db, credentialId);
    if (!c || c.workspace !== workspaceId || c.kind !== 'registry')
      throw invalid('The workspace has no such registry credential', 'registryCredential');
    if (!signsInTo(c.fields.host ?? '', registry))
      throw invalid(
        `The credential ${c.name} signs in to ${c.fields.host}, not to ${registry.split('/')[0]}`,
        'registryCredential',
      );
  }

  async create(workspaceId: string, input: EnvironmentInput, by: string): Promise<Environment> {
    const c = this.checked(input);
    await this.checkSignIn(workspaceId, c.registry, c.credential);
    const row: Row = {
      id: randomUUID(),
      workspace_id: workspaceId,
      name: c.name,
      description: input.description?.trim() || null,
      kind: c.kind,
      image: c.image,
      spec_json: c.spec_json,
      keep: c.keep,
      registry: c.registry,
      registry_credential_id: c.credential,
      created_by: by,
      created_at: now(),
      updated_at: now(),
    };
    try {
      await this.db.insertInto('environment').values(row).execute();
    } catch (e) {
      if (/unique|duplicate/i.test(String((e as Error).message)))
        throw new EnvironmentError(
          'taken',
          `The workspace has an environment ${c.name} already`,
          'name',
        );
      throw e;
    }
    return this.of(row);
  }

  async update(id: string, change: Partial<EnvironmentInput>): Promise<Environment> {
    const [before] = await this.rows({ id });
    if (!before) throw new EnvironmentError('not_found', 'No such environment');
    const c = this.checked(
      {
        name: change.name ?? before.name,
        kind: (change.kind ?? before.kind) as EnvironmentKind,
        ...(change.image !== undefined
          ? { image: change.image }
          : before.image
            ? { image: before.image }
            : {}),
        ...(change.spec ? { spec: change.spec } : {}),
        ...(change.keep !== undefined ? { keep: change.keep } : {}),
        ...(change.registry !== undefined ? { registry: change.registry } : {}),
        ...(change.registryCredential !== undefined
          ? { registryCredential: change.registryCredential }
          : {}),
      },
      before,
    );
    await this.checkSignIn(before.workspace_id, c.registry, c.credential);
    try {
      await this.db
        .updateTable('environment')
        .set({
          name: c.name,
          kind: c.kind,
          image: c.image,
          spec_json: c.spec_json,
          keep: c.keep,
          registry: c.registry,
          registry_credential_id: c.credential,
          ...(change.description !== undefined
            ? { description: change.description?.trim() || null }
            : {}),
          updated_at: now(),
        })
        .where('id', '=', id)
        .execute();
    } catch (e) {
      if (/unique|duplicate/i.test(String((e as Error).message)))
        throw new EnvironmentError(
          'taken',
          `The workspace has an environment ${c.name} already`,
          'name',
        );
      throw e;
    }
    return (await this.get(id)) as Environment;
  }

  /** Deletes an environment no operation uses, its builds and their images. */
  async remove(id: string): Promise<void> {
    const env = await this.get(id);
    if (!env) throw new EnvironmentError('not_found', 'No such environment');
    if (env.usedBy)
      throw new EnvironmentError(
        'in_use',
        `${env.usedBy} operation${env.usedBy === 1 ? ' runs' : 's run'} in it: give ${env.usedBy === 1 ? 'it' : 'them'} another first`,
      );
    if (await isServerDefault(this.db, id))
      throw new EnvironmentError(
        'in_use',
        "It is the server's default image: pick another one for that first",
      );
    const builds = await this.db
      .selectFrom('environment_build')
      .selectAll()
      .where('environment_id', '=', id)
      .execute();
    if (builds.some((b) => b.state === 'building' || b.state === 'queued'))
      throw new EnvironmentError('in_use', 'A build of it is going: wait for it to end');
    // A run that waits (for its turn, at an approval) starts its container later.
    const images =
      env.kind === 'spec' ? builds.filter((b) => !b.pruned).flatMap((b) => imagesOf(b)) : [];
    const runs = await this.runsIn(images);
    if (runs.length) {
      const some = runs.slice(0, 5).map((r) => `#${r.number} of ${r.flow_name}`);
      const more = runs.length > some.length ? ` and ${runs.length - some.length} more` : '';
      const one = runs.length === 1;
      throw new EnvironmentError(
        'in_use',
        `${one ? 'Run' : 'Runs'} ${some.join(', ')}${more} ${one ? 'has' : 'have'} not ended and ${one ? 'needs' : 'need'} its image: wait for ${one ? 'it' : 'them'}, or stop ${one ? 'it' : 'them'} first`,
      );
    }
    await this.db.transaction().execute(async (trx) => {
      await trx.deleteFrom('environment_build').where('environment_id', '=', id).execute();
      await trx.deleteFrom('environment').where('id', '=', id).execute();
    });
    // AFS-71: with the local tag of the pushed name; the registry keeps its copy.
    if (images.length) {
      await this.leftover((list) => [...list, ...images]);
      await this.removeLeftover();
    }
    for (const b of builds) rmSync(this.buildDir(b.id), { recursive: true, force: true });
  }

  /** The workspace an environment is in (for the catalog's access check). */
  async workspaceOf(id: string): Promise<string | undefined> {
    return (await this.rows({ id }))[0]?.workspace_id;
  }

  // --- builds

  private buildDir(id: string): string {
    return join(this.deps.dir, 'builds', id);
  }

  async builds(environmentId: string, limit = 20): Promise<EnvironmentBuild[]> {
    const rows = await this.db
      .selectFrom('environment_build')
      .selectAll()
      .where('environment_id', '=', environmentId)
      .orderBy('number', 'desc')
      .limit(limit)
      .execute();
    return rows.map((r) => this.buildOf(r));
  }

  async build(id: string): Promise<EnvironmentBuild | undefined> {
    const row = await this.db
      .selectFrom('environment_build')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    return row ? this.buildOf(row) : undefined;
  }

  /** The end of a build's log. */
  log(id: string): string {
    const file = join(this.buildDir(id), 'build.log');
    try {
      const size = statSync(file).size;
      const text = readFileSync(file, 'utf8');
      return size > LOG_MAX ? `…\n${text.slice(-LOG_MAX)}` : text;
    } catch {
      return '';
    }
  }

  /** Puts a build of the environment in the queue; it starts when the engine is free. */
  async queue(environmentId: string, by: { id: string; login: string }): Promise<EnvironmentBuild> {
    const env = await this.get(environmentId);
    if (!env) throw new EnvironmentError('not_found', 'No such environment');
    const going = await this.db
      .selectFrom('environment_build')
      .select('number')
      .where('environment_id', '=', environmentId)
      .where('state', 'in', ['queued', 'building'])
      .executeTakeFirst();
    if (going) throw new EnvironmentError('in_use', `Build ${going.number} of it is going`);
    const last = await this.db
      .selectFrom('environment_build')
      .select((eb) => eb.fn.max('number').as('n'))
      .where('environment_id', '=', environmentId)
      .executeTakeFirst();
    const row: BuildRow = {
      id: randomUUID(),
      environment_id: environmentId,
      number: Number(last?.n ?? 0) + 1,
      state: 'queued',
      image: null,
      lock_json: null,
      catalog_json: null,
      error: null,
      pruned: 0,
      pushed_image: null,
      pushed_digest: null,
      push_error: null,
      by_id: by.id,
      by_login: by.login,
      created_at: now(),
      started_at: null,
      ended_at: null,
    };
    await this.db.insertInto('environment_build').values(row).execute();
    this.kick();
    return this.buildOf(row);
  }

  /** Finds the engine, fails builds a stopped server left going, and starts the queue. */
  async start(): Promise<Engine | undefined> {
    // A runner of its own (tests) is the engine named, as it is.
    this.engine =
      this.deps.engine === 'off'
        ? undefined
        : this.deps.runner && this.deps.engine !== 'auto'
          ? this.deps.engine
          : await findEngine(this.deps.engine);
    await this.db
      .updateTable('environment_build')
      .set({ state: 'failed', error: 'The server stopped during the build', ended_at: now() })
      .where('state', '=', 'building')
      .execute();
    if (!this.engine) {
      this.deps.log.warn('No container engine answers: environments are not built');
      if (this.deps.engine !== 'off') this.askAgain();
    }
    this.kick();
    this.tidying = setInterval(() => {
      this.tidied = this.tidy().catch((e) => {
        if (!isOutage(e)) this.deps.log.warn({ err: e }, 'Old environment images are still there');
      });
    }, TIDY_MS);
    this.tidying.unref();
    return this.engine;
  }

  /** AFS-464: an engine that was away as the server started is found once it is back. */
  private askAgain(): void {
    clearTimeout(this.again);
    this.again = setTimeout(async () => {
      const found = await findEngine(this.deps.engine);
      if (this.stopped) return;
      if (!found) return this.askAgain();
      this.engine = found;
      this.deps.log.info({ engine: found }, 'Building environments');
      this.kick();
    }, 15_000);
    this.again.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.again);
    clearInterval(this.tidying);
    await this.tidied;
    await this.building?.catch(() => undefined);
  }

  /** Builds what is queued, one at a time, until nothing is. */
  private kick(): void {
    if (this.building || this.stopped || !this.engine) return;
    this.building = (async () => {
      for (;;) {
        if (this.stopped) return;
        const next = await this.db
          .selectFrom('environment_build')
          .selectAll()
          .where('state', '=', 'queued')
          .orderBy('created_at')
          .executeTakeFirst();
        if (!next) return;
        // AFS-480: the engine may have gone since the start: the build waits for it, as runs do.
        if (!this.deps.runner && !(await findEngine(this.engine as Engine))) {
          this.deps.log.warn(
            { engine: this.engine },
            'The container engine does not answer: environments wait to be built until it does',
          );
          this.engine = undefined;
          return this.askAgain();
        }
        await this.go(next).catch(async (e) => {
          this.deps.log.error({ err: e }, 'An environment build failed to end');
          // Left queued it would be taken again at once, and fail again, without end.
          await this.db
            .updateTable('environment_build')
            .set({ state: 'failed', error: (e as Error).message, ended_at: now() })
            .where('id', '=', next.id)
            .where('state', 'in', ['queued', 'building'])
            .execute();
        });
      }
    })()
      .catch((e) => {
        // AFS-479: the database does not take it either (a full disk): later, not never.
        this.deps.log.error({ err: e }, 'Building environments failed: trying again later');
        this.engine = undefined;
        if (!this.stopped && this.deps.engine !== 'off') this.askAgain();
      })
      .finally(() => {
        this.building = undefined;
      });
  }

  /** Waits for the queue to empty (for tests and a stopping server). */
  async idle(): Promise<void> {
    while (this.building) await this.building;
  }

  private async go(b: BuildRow): Promise<void> {
    const engine = this.engine as Engine;
    const [env] = await this.rows({ id: b.environment_id });
    const dir = this.buildDir(b.id);
    mkdirSync(dir, { recursive: true });
    // AFS-479: a full disk is no reason for the server to end: the build goes on, or fails by itself.
    const out = new OutputFile(join(dir, 'build.log'), {
      flags: 'w',
      mode: 0o666,
      onFailed: (e) =>
        this.deps.log.error(
          { err: e, build: b.number },
          "An environment build's log cannot be written: a part of it is lost",
        ),
    });
    const log = (text: string) => out.write(text);
    const began = Date.now();
    const end = async (state: 'done' | 'failed', set: Partial<BuildRow>) => {
      // AFS-37: how long it took, for /metrics.
      this.deps.metrics?.buildEnded(state, (Date.now() - began) / 1000);
      await this.db
        .updateTable('environment_build')
        .set({ state, ended_at: now(), ...set })
        .where('id', '=', b.id)
        .execute();
      await out.end();
      this.deps.log.info(
        { environment: env?.name, build: b.number, state },
        'Environment build ended',
      );
    };
    await this.db
      .updateTable('environment_build')
      .set({ state: 'building', started_at: now() })
      .where('id', '=', b.id)
      .execute();
    if (!env) return end('failed', { error: 'The environment is gone' });
    const timeoutMs = this.deps.timeoutMs;
    try {
      let image: string;
      let lock: Resolved | undefined;
      if (env.kind === 'image') {
        image = env.image as string;
        log(`$ ${engine} pull ${image}\n`);
        const pulled = await this.run(engine, ['pull', image], { log, timeoutMs });
        if (pulled.code !== 0) {
          // An image made on this engine has no registry to come from: the engine's copy will do.
          const here = await this.run(engine, ['image', 'inspect', '--format', '{{.Id}}', image], {
            timeoutMs: 60_000,
          });
          if (here.code !== 0)
            return end('failed', {
              error: `The image could not be pulled (exit ${pulled.code}), and the engine has no copy of it`,
            });
          log('\nNot pulled: the engine has the image already, and that copy is used.\n');
        }
      } else {
        const spec = JSON.parse(env.spec_json as string) as EnvironmentSpec;
        // One server for the versions and the install: the setting may change meanwhile.
        const galaxy = this.deps.galaxy;
        log(`Settling collection versions${galaxy.server ? ` from ${galaxy.server}` : ''}…\n`);
        const collections: Record<string, string> = {};
        for (const c of spec.collections) {
          collections[c.name] = await resolveVersion(galaxy, c.name, c.version);
          log(`  ${c.name} ${c.version} -> ${collections[c.name]}\n`);
        }
        lock = {
          baseImage: spec.baseImage,
          ansibleCore: spec.ansibleCore,
          collections,
          python: spec.python,
          system: spec.system,
          ...(spec.caCertificates ? { caCertificates: spec.caCertificates } : {}),
          ...(galaxy.server ? { galaxyServer: galaxy.server } : {}),
        };
        const ws = await getWorkspace(this.db, env.workspace_id);
        image = `afs-ee/${slug(ws?.key ?? 'ws')}-${slug(env.name)}:${specHash(lock)}`;
        const context = join(dir, 'context');
        mkdirSync(context, { recursive: true });
        writeFileSync(join(context, 'Dockerfile'), dockerfile(lock));
        if (lock.caCertificates) writeFileSync(join(context, 'ca.pem'), `${lock.caCertificates}\n`);
        log(`\n$ ${engine} build -t ${image} .\n`);
        // AFS-307: the end of the build's output, for the line that says why it failed.
        let tail = '';
        const built = await this.run(
          engine,
          [
            'build',
            '-t',
            image,
            '--label',
            `afs.environment=${env.id}`,
            '--label',
            `afs.build=${b.id}`,
            context,
          ],
          {
            log: (text: string) => {
              log(text);
              tail = (tail + text).slice(-20_000);
            },
            timeoutMs,
          },
        );
        rmSync(context, { recursive: true, force: true });
        if (built.code !== 0)
          return end('failed', {
            error: buildFailure(built.code, tail),
            lock_json: JSON.stringify({
              baseImage: lock.baseImage,
              ansibleCore: lock.ansibleCore,
              collections,
            }),
          });
      }
      log('\nReading what the image holds…\n');
      const asked = await this.run(
        engine,
        [
          'run',
          '--rm',
          '--entrypoint',
          'sh',
          image,
          '-c',
          'python3 -c "import ansible.release as r; print(r.__version__)" && ansible-galaxy collection list --format json',
        ],
        { timeoutMs: 5 * 60_000 },
      );
      if (asked.code !== 0)
        return end('failed', {
          image,
          error: 'The image did not say what it holds (no ansible-core?)',
        });
      const catalog = readCatalog(asked.stdout);
      log(
        `  ansible-core ${catalog.ansibleCore}, ${plural(Object.keys(catalog.collections).length)}\n`,
      );
      const pushed =
        env.kind === 'spec' && env.registry
          ? await this.push(env, image, b.id, log, timeoutMs)
          : undefined;
      await end('done', {
        image,
        catalog_json: JSON.stringify(catalog),
        ...(pushed
          ? 'error' in pushed
            ? { push_error: pushed.error }
            : { pushed_image: pushed.image, pushed_digest: pushed.digest ?? null }
          : {}),
        ...(lock
          ? {
              lock_json: JSON.stringify({
                baseImage: lock.baseImage,
                ansibleCore: catalog.ansibleCore,
                collections: lock.collections,
              }),
            }
          : {}),
      });
      if (env.kind === 'spec') await this.prune(env);
    } catch (e) {
      const why =
        e instanceof GalaxyError ? e.message : `The build failed: ${(e as Error).message}`;
      log(`\n${why}\n`);
      await end('failed', { error: why });
    }
  }

  /**
   * AFS-71: pushes a good build's image to the environment's registry. A failure is the push
   * step's, with the registry's answer: the build stays good and launches keep the local image.
   */
  private async push(
    env: Row,
    image: string,
    buildId: string,
    log: (text: string) => void,
    timeoutMs: number,
  ) {
    const registry = env.registry as string;
    let signIn: PushSignIn | undefined;
    if (env.registry_credential_id) {
      const failed = (why: string) => {
        log(`\nThe push failed: ${why}\n`);
        return { image, error: `The push failed: ${why}` };
      };
      if (!this.deps.key) return failed('the server cannot open credentials here');
      let c: Awaited<ReturnType<typeof reveal>>;
      try {
        c = await reveal(this.db, this.deps.key, env.registry_credential_id);
      } catch (e) {
        // A secret provider that could not be read says so without the path (AFS-241).
        return failed(`its registry credential could not be read: ${(e as Error).message}`);
      }
      if (!c || c.kind !== 'registry' || !c.fields.host || !c.fields.username)
        return failed('its registry credential is gone: pick another one');
      if (!c.secret.password) return failed(`the credential ${c.name} has no password`);
      signIn = {
        name: c.name,
        host: c.fields.host,
        username: c.fields.username,
        password: c.secret.password,
      };
    }
    return pushImage({
      run: this.run,
      engine: this.engine as Engine,
      image,
      registry,
      ...(signIn ? { signIn } : {}),
      dir: join(this.buildDir(buildId), 'registry'),
      timeoutMs,
      log,
    });
  }

  /** The runs that have not ended and are for one of these images. */
  private async runsIn(images: readonly string[]) {
    return images.length
      ? this.db
          .selectFrom('run')
          .select(['number', 'flow_name', 'ee_image'])
          .where('state', 'in', [...ACTIVE])
          .where('ee_image', 'in', [...images])
          .orderBy('number')
          .execute()
      : [];
  }

  /** Whether the image is gone from the engine. False: it is to be tried again. */
  private async removeImage(image: string): Promise<boolean> {
    if (!this.engine) return false;
    let said = '';
    const done = await this.run(this.engine, ['rmi', image], {
      timeoutMs: 120_000,
      log: (text) => {
        if (said.length < 4000) said += text;
      },
    });
    if (done.code === 0 || /no such image|image not known/i.test(said)) return true;
    // A container started in it lives on for a moment (a look at an inventory, a catalog).
    this.deps.log.info(
      { image, why: said.trim().split('\n').at(-1) },
      'An old environment image is still in use: it is removed later',
    );
    return false;
  }

  /** One change at a time to what is kept of the leftover images. */
  private leftover(change: (list: string[]) => string[]): Promise<string[]> {
    const next = this.changing.then(async () => {
      const kept = await getSetting(this.db, LEFTOVER);
      const before = kept ? (JSON.parse(kept) as string[]) : [];
      const after = [...new Set(change(before))];
      if (after.join() !== before.join())
        await setSetting(this.db, LEFTOVER, JSON.stringify(after));
      return after;
    });
    this.changing = next.catch(() => undefined);
    return next;
  }

  /** Removes the images of deleted environments, but one that is needed again. */
  private async removeLeftover(): Promise<void> {
    for (const image of await this.leftover((list) => list)) {
      // The same name and spec, made again, have the same tag.
      const again = await this.db
        .selectFrom('environment_build')
        .select('id')
        .where('pruned', '=', 0)
        .where((eb) => eb.or([eb('image', '=', image), eb('pushed_image', '=', image)]))
        .executeTakeFirst();
      if (!again && (await this.runsIn([image])).length) continue;
      if (again || (await this.removeImage(image)))
        await this.leftover((list) => list.filter((i) => i !== image));
    }
  }

  /** Tries again to remove the old images that were in use when it was their turn. */
  async tidy(): Promise<void> {
    // Not beside a build: it may make the tag that is being removed.
    if (!this.engine || this.building || this.stopped) return;
    await this.removeLeftover();
    for (const env of await this.rows({})) {
      if (this.stopped || this.building) return;
      if (env.kind === 'spec') await this.prune(env);
    }
  }

  /** Removes the images of builds beyond the environment's `keep` newest good ones. */
  private async prune(env: Row): Promise<void> {
    const good = await this.db
      .selectFrom('environment_build')
      .selectAll()
      .where('environment_id', '=', env.id)
      .where('state', '=', 'done')
      .where('pruned', '=', 0)
      .orderBy('number', 'desc')
      .execute();
    const kept = new Set(good.slice(0, env.keep).flatMap((b) => imagesOf(b)));
    const old = good.slice(env.keep);
    const needed = new Set((await this.runsIn(old.flatMap(imagesOf))).map((r) => r.ee_image));
    for (const b of old) {
      // The same spec builds the same tag: a kept build may share it.
      // AFS-71: the local copy of the pushed name only; the registry keeps its own.
      const images = imagesOf(b).filter((i) => !kept.has(i));
      // A run that has not ended starts in it later: it goes once the run has ended.
      if (images.some((i) => needed.has(i))) continue;
      let gone = true;
      for (const image of images) gone = (await this.removeImage(image)) && gone;
      if (!gone) continue;
      await this.db
        .updateTable('environment_build')
        .set({ pruned: 1 })
        .where('id', '=', b.id)
        .execute();
    }
  }

  /**
   * The environment as ansible-builder v3 reads it (AFS-93): its saved spec, never an older build's
   * list. A collection (and ansible-core) is pinned to the version the newest good build installed
   * when that version still meets the spec's wish; a collection the build did not have, or whose
   * wish changed past it, is given as the spec writes it (`latest`, a range). Collections the build
   * pulled in as dependencies are left to ansible-builder to resolve.
   */
  async builderFile(id: string): Promise<string> {
    const [row] = await this.rows({ id });
    if (!row) throw new EnvironmentError('not_found', 'No such environment');
    if (row.kind !== 'spec' || !row.spec_json)
      throw invalid('A registered image has no spec to describe', 'kind');
    const spec = JSON.parse(row.spec_json) as EnvironmentSpec;
    const good = await this.usable(id);
    const lock = good?.lock_json
      ? (JSON.parse(good.lock_json) as { collections: Record<string, string>; ansibleCore: string })
      : undefined;
    const meets = (has: string | undefined, want: string) => {
      const wish = want.trim() || 'latest';
      if (!has) return false;
      if (wish === 'latest' || wish === '*') return true;
      return exactVersion(wish) ? has === wish.replace(/^==/, '') : satisfies(has, wish);
    };
    const core = spec.ansibleCore.trim();
    const coreFits =
      !!lock && (lock.ansibleCore === core || lock.ansibleCore.startsWith(`${core}.`));
    return builderFile({
      baseImage: spec.baseImage,
      ansibleCore: coreFits && lock ? lock.ansibleCore : spec.ansibleCore,
      collections: Object.fromEntries(
        spec.collections.map((c) => {
          const has = lock?.collections[c.name];
          return [c.name, has && meets(has, c.version) ? has : c.version];
        }),
      ),
      python: spec.python,
      system: spec.system,
      ...(spec.caCertificates ? { caCertificates: spec.caCertificates } : {}),
      ...(this.deps.galaxy.server ? { galaxyServer: this.deps.galaxy.server } : {}),
    });
  }
}
