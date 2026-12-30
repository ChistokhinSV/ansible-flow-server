// AFS-80: what a run keeps of the repository's Ansible config, read as the run will see it: the
// designer's probe runs for a moment in the run's image over the run's checkout and says which
// callbacks the config enables and which module, module_utils and plugin paths it gives (its
// `run_config`). The run then adds the repository's own library/, module_utils/ and plugin folders
// after those, and loads the root's group_vars/host_vars (designer AFD-291), as a run from VS Code
// does. AFS-571: without an answer, after a few tries, the run goes on only when the repository has
// nothing of these (`needsConfig`): other variables or modules than its own would reach devices.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RepositoryConfig } from '@ansible-flow/core/run/command';
import { CONTAINER, probeProcess } from '@ansible-flow/core/run/command';
import type { Environment } from '@ansible-flow/core/run/environment';
import { ProbeClient } from '@ansible-flow/node/env/probeClient';
import { repositoryCallbacks } from '@ansible-flow/node/run/facts';
import type { Logger } from '../log';
import type { Engine } from './executor';
import { rewriteMounts, type ToHost } from './hostPaths';

export interface RepoConfigOptions {
  engine: Engine;
  image: string;
  /** The run's checkout on this machine. */
  root: string;
  probeDir: string;
  /** Labels every container of the server gets, so a stopped server's are found. */
  options: string[];
  toHost?: ToHost;
  log: Logger;
  name: string;
  /** The run is being stopped: nothing more is tried. */
  signal?: AbortSignal;
}

const TRIES = 3;
/** No new try after this long: each waits up to three minutes for the container by itself. */
const TRY_FOR_MS = 5 * 60_000;

/**
 * The repository's config as the run's image reads it. An engine that is busy may fail one
 * container and start the next: it is asked again. Rejects with why when no try gave an answer.
 */
export async function repositoryConfig(
  o: RepoConfigOptions,
  ask: (o: RepoConfigOptions) => Promise<RepositoryConfig> = askOnce,
  againMs = 2_000,
): Promise<RepositoryConfig> {
  const began = Date.now();
  for (let n = 1; ; n++) {
    try {
      return await ask({ ...o, name: `${o.name}-${n}` });
    } catch (e) {
      o.log.warn(
        { image: o.image, attempt: n, why: (e as Error).message },
        "The repository's Ansible config could not be read",
      );
      if (n >= TRIES || o.signal?.aborted || Date.now() - began > TRY_FOR_MS) throw e;
      await new Promise((r) => setTimeout(r, againMs * n));
    }
  }
}

async function askOnce(o: RepoConfigOptions): Promise<RepositoryConfig> {
  const env: Environment = {
    kind: 'container',
    engine: o.engine,
    image: o.image,
    // No credential reaches it: the config is read, nothing is run against hosts.
    options: o.options,
    mounts: [],
    source: 'afd',
    label: `${o.image} (${o.engine})`,
  };
  const spec = probeProcess(env, { root: o.root, probe: o.probeDir }, o.name);
  if (o.toHost) spec.args = rewriteMounts(spec.args, o.toHost);
  const client = new ProbeClient(spec, o.root, CONTAINER.root, (line) =>
    o.log.debug({ probe: o.name }, line),
  );
  try {
    await client.start();
    const config = await repositoryCallbacks({ client, label: env.label });
    if (!config) throw new Error('The Ansible probe started and did not answer');
    return config;
  } finally {
    client.dispose();
  }
}

/** Folders at the repository's root that a run gets only through its config (designer AFD-291). */
const FOLDERS = [
  'group_vars',
  'host_vars',
  'library',
  'module_utils',
  'action_plugins',
  'filter_plugins',
  'lookup_plugins',
  'test_plugins',
  'strategy_plugins',
];
/** What the run's own variables take the place of in an ansible.cfg that was not read. */
const REPLACED =
  /^\s*(callbacks_enabled|callback_whitelist|callback_plugins|strategy_plugins)\s*[=:]/gm;

/** What of a repository a run would silently do without when its config is not known. */
export async function needsConfig(root: string): Promise<string[]> {
  const entries = async (folder: string) =>
    (await readdir(join(root, folder), { withFileTypes: true }).catch(() => [])).filter(
      (e) => !e.name.startsWith('.'),
    );
  const found: string[] = [];
  for (const folder of FOLDERS) if ((await entries(folder)).length) found.push(`${folder}/`);
  // A requirements.yml alone is nothing a run looks for there.
  if ((await entries('roles')).some((e) => !e.isFile())) found.push('roles/');
  if ((await entries(join('collections', 'ansible_collections'))).length)
    found.push('collections/');
  const cfg = await readFile(join(root, 'ansible.cfg'), 'utf8').catch(() => '');
  for (const [, key] of cfg.matchAll(REPLACED)) found.push(`${key} in ansible.cfg`);
  return found;
}
