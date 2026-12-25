// AFS-76: the module catalog the designer searches while a flow is edited in the pages, read from
// an image: the designer's probe runs in the image and writes each collection's plugin docs; the
// designer's own index is built from them (in a worker, beside the main thread). One index per
// image, kept in the data folder: built once, then opened.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { Manifest } from '@ansible-flow/core/catalog/types';
import type { RoleInfo } from '@ansible-flow/core/protocol';
import { CONTAINER, insidePaths, probeProcess } from '@ansible-flow/core/run/command';
import type { Environment } from '@ansible-flow/core/run/environment';
import {
  CatalogIndex,
  INDEX_SCHEMA,
  sqliteAvailable,
} from '@ansible-flow/node/catalog/catalogIndex';
import type { BuildResult } from '@ansible-flow/node/catalog/catalogWorker';
import { checkedManifest } from '@ansible-flow/node/catalog/dumpFiles';
import { ProbeClient } from '@ansible-flow/node/env/probeClient';
import type { Logger } from '../log';
import type { Engine } from './executor';
import { rewriteMounts, type ToHost } from './hostPaths';

/** Reading every collection's docs takes a while for a large image. */
const DUMP_MS = 15 * 60_000;
const INDEX_MS = 10 * 60_000;
/** Listing the roles reads folders only: seconds, plus the container's start. */
const ROLES_MS = 2 * 60_000;
/** The kept role list's format: a new one reads the image again. */
const ROLES_SCHEMA = 1;

export type CatalogState =
  | { state: 'ready'; index: CatalogIndex; image: string }
  | { state: 'loading'; image: string }
  | { state: 'error'; image: string; error: string };

export interface CatalogsOptions {
  engine: () => Engine | undefined;
  toHost?: () => ToHost;
  /** The designer's probe files, where containers can mount them. */
  probeDir: string;
  /** Where the indexes and the collections' docs are kept. */
  dir: string;
  labels: () => string[];
  log: Logger;
  /**
   * AFS-118: the Ansible collection this server mounts into every run, mounted when an image's
   * docs are read too, so the designer finds its modules; its version names the index (a new
   * version reads the docs again, the other collections' from the cache).
   */
  collection?: { version: string; dir: () => Promise<string | undefined>; dest: string };
}

export class ModuleCatalogs {
  private readonly ready = new Map<string, CatalogIndex>();
  private readonly building = new Map<string, Promise<void>>();
  private readonly failed = new Map<string, string>();
  /** AFS-393: each image's collection roles, read or being read (a failure is kept too). */
  private readonly roleLists = new Map<string, Promise<RoleInfo[]>>();

  constructor(private readonly options: CatalogsOptions) {}

  private folderOf(image: string): string {
    return join(this.options.dir, createHash('sha256').update(image).digest('hex').slice(0, 24));
  }

  /** The server's own collection is in every run, so its version is part of what an image has. */
  private ownSuffix(): string {
    const own = this.options.collection;
    return own ? `-afs-${own.version.replace(/[^\w.-]/g, '_')}` : '';
  }

  /** The image's index: ready, being built (started now if not yet), or why there is none. */
  get(image: string): CatalogState {
    const index = this.ready.get(image);
    if (index) return { state: 'ready', index, image };
    const folder = this.folderOf(image);
    const path = join(folder, `index-${INDEX_SCHEMA}${this.ownSuffix()}.sqlite`);
    if (existsSync(path)) {
      const opened = CatalogIndex.open(path);
      if (opened) {
        this.ready.set(image, opened);
        return { state: 'ready', index: opened, image };
      }
    }
    if (!this.building.has(image)) {
      if (!sqliteAvailable())
        return { state: 'error', image, error: 'This Node.js has no SQLite (22.13 or later)' };
      const failed = this.failed.get(image);
      if (failed) return { state: 'error', image, error: failed };
      const job = this.build(image, folder, path)
        .catch((e: Error) => {
          this.failed.set(image, e.message);
          this.options.log.warn({ image, err: e }, 'The module catalog could not be built');
        })
        .finally(() => this.building.delete(image));
      this.building.set(image, job);
    }
    return { state: 'loading', image };
  }

  /**
   * AFS-396: the docs each indexed collection was read from, for a designer that builds the same
   * index on another machine. Undefined until the image's index is ready.
   */
  docs(image: string): { name: string; version: string; path: string }[] | undefined {
    const index = this.ready.get(image);
    if (!index) return undefined;
    const cache = join(this.folderOf(image), 'docs');
    const folders = existsSync(cache)
      ? readdirSync(cache, { withFileTypes: true }).filter((d) => d.isDirectory())
      : [];
    const out: { name: string; version: string; path: string }[] = [];
    for (const [name, version] of Object.entries(index.collections())) {
      // Names and versions come from the image: only ones that are plain file names are served.
      if (!/^[\w.]+$/.test(name) || !/^[\w.+-]+$/.test(version)) continue;
      const path = folders
        .map((d) => join(cache, d.name, `${name}@${version}.json`))
        .find((p) => existsSync(p));
      if (path) out.push({ name, version, path });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Tries an image whose catalog failed again (Rebuild); its roles are read again too. */
  retry(image: string): void {
    this.failed.delete(image);
    this.roleLists.delete(image);
  }

  /**
   * AFS-393: the roles of the collections an image has, by full name (namespace.collection.role),
   * with their argument specs: the designer's probe lists them in the image, once; the list is kept
   * beside the image's catalog. A failure is kept until Rebuild, so an open picker does not start a
   * container each time.
   */
  collectionRoles(image: string): Promise<RoleInfo[]> {
    let list = this.roleLists.get(image);
    if (!list) {
      list = this.readRoles(image);
      list.catch((e: Error) =>
        this.options.log.warn({ image, err: e }, "The image's collection roles could not be read"),
      );
      this.roleLists.set(image, list);
    }
    return list;
  }

  private async readRoles(image: string): Promise<RoleInfo[]> {
    const folder = this.folderOf(image);
    const file = join(folder, `roles-${ROLES_SCHEMA}${this.ownSuffix()}.json`);
    if (existsSync(file)) return JSON.parse(await readFile(file, 'utf8')) as RoleInfo[];
    const cache = join(folder, 'docs');
    mkdirSync(cache, { recursive: true });
    const root = await mkdtemp(join(this.options.dir, 'root-'));
    await chmod(root, 0o755);
    let client: ProbeClient | undefined;
    try {
      ({ client } = await this.probe(image, root, cache));
      const all = await client.call<RoleInfo[]>('roles', {}, ROLES_MS);
      // The folder is empty: what it lists beside the collections is the image's own roles_path,
      // which a step cannot name with the repository's missing-role check passing. Collections only.
      const roles = (Array.isArray(all) ? all : []).filter((r) => r?.collection && r.name);
      await writeFile(file, JSON.stringify(roles));
      return roles;
    } finally {
      client?.dispose();
      await rm(root, { recursive: true, force: true });
    }
  }

  /** The designer's probe in the image, over an empty repository folder; `cache` as it sees it. */
  private async probe(
    image: string,
    root: string,
    cache: string,
  ): Promise<{ client: ProbeClient; cache: string }> {
    const engine = this.options.engine();
    if (!engine) throw new Error('No container engine answers on this server');
    const own = this.options.collection;
    const ownDir = own ? await own.dir() : undefined;
    const env: Environment = {
      kind: 'container',
      engine,
      image,
      options: this.options.labels().flatMap((l) => ['--label', l]),
      mounts: own && ownDir ? [{ src: ownDir, dest: own.dest, options: 'ro' }] : [],
      source: 'afd',
      label: `${image} (${engine})`,
    };
    const paths = { root, probe: this.options.probeDir, cache };
    const spec = probeProcess(env, paths, `afs-catalog-${Date.now().toString(36)}`);
    if (this.options.toHost) spec.args = rewriteMounts(spec.args, this.options.toHost());
    const client = new ProbeClient(spec, root, CONTAINER.root, (line) =>
      this.options.log.debug({ catalog: image }, line),
    );
    try {
      await client.start();
    } catch (e) {
      client.dispose();
      throw e;
    }
    return { client, cache: insidePaths(env, paths).cache ?? cache };
  }

  private async build(image: string, folder: string, path: string): Promise<void> {
    const cache = join(folder, 'docs');
    mkdirSync(cache, { recursive: true });
    const root = await mkdtemp(join(this.options.dir, 'root-'));
    // The probe runs as the image's own user: it enters the (empty) repository folder and writes
    // the collections' docs, whoever the server runs as.
    await chmod(root, 0o755);
    await chmod(cache, 0o777);
    let client: ProbeClient | undefined;
    try {
      const started = await this.probe(image, root, cache);
      client = started.client;
      this.options.log.info(
        { image },
        'Reading the plugin docs of an image for the module catalog',
      );
      const manifest = checkedManifest(
        await client.call<Manifest>('catalog', { cache: started.cache, jobs: 8 }, DUMP_MS),
        cache,
      );
      const files = manifest.collections
        .filter((c) => !c.error && c.file)
        .map((c) => join(cache, c.file as string));
      const built = await this.index(files, path);
      if (!built.ok) throw new Error(built.error);
      const index = CatalogIndex.open(path);
      if (!index) throw new Error('The catalog index could not be opened');
      this.ready.set(image, index);
      this.options.log.info({ image, ...index.stats() }, 'Module catalog ready');
    } finally {
      client?.dispose();
      await rm(root, { recursive: true, force: true });
    }
  }

  /** The designer's index builder, in a worker thread. */
  private index(files: string[], out: string): Promise<BuildResult> {
    const script = fileURLToPath(import.meta.resolve('@ansible-flow/node/catalog/catalogWorker'));
    return new Promise((resolve) => {
      const worker = new Worker(script, { workerData: { files, out } });
      const timer = setTimeout(() => {
        void worker.terminate();
        resolve({ ok: false, error: 'Indexing took too long: stopped' });
      }, INDEX_MS);
      worker.once('message', (r: BuildResult) => {
        clearTimeout(timer);
        resolve(r);
        void worker.terminate();
      });
      worker.once('error', (e) => {
        clearTimeout(timer);
        resolve({ ok: false, error: e.message });
      });
    });
  }

  close(): void {
    for (const index of this.ready.values()) index.close();
    this.ready.clear();
  }
}
