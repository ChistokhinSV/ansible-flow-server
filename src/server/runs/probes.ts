// What a launch would touch, as the inventory has it (AFS-67): the designer's probe, run in the
// launch's image over the repository at the launch's commit, reads the inventory the way the run
// will (ansible-inventory with the image's plugins, the variables credentials give). The launch
// dialog asks again while someone types, so a probe stays up for a while after its last answer.

import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CONTAINER, type ProcessSpec, probeProcess } from '@ansible-flow/core/run/command';
import type { Environment } from '@ansible-flow/core/run/environment';
import { targetsOf } from '@ansible-flow/core/run/launch';
import { ProbeClient } from '@ansible-flow/node/env/probeClient';
import { inventoryGroups, launchFacts } from '@ansible-flow/node/run/facts';
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';
import type { InventoryAnswer, InventoryQuestion } from '../launch/facts';
import { itemPattern, patternWords } from '../launch/hostNames';
import type { Logger } from '../log';
import type { MasterKey } from '../secrets/masterKey';
import { SecretResolver } from '../secrets/providers/resolver';
import { hideSaid } from '../secrets/said';
import { type ApartFromClient, apartFromClient } from './clientEnv';
import { inventoryEnv, registrySignIn } from './credentials';
import type { Engine } from './executor';
import { rewriteMounts, type ToHost } from './hostPaths';
import { globbed } from './inventoryCheck';
import { pullWithSignIn, type RegistrySignIn } from './registry';
import type { Workdir, Workdirs } from './workdir';

export type { InventoryAnswer, InventoryQuestion };

/** How long the probe may take to read the hosts of a limit. */
const LIMIT_MS = 30_000;

interface Probe {
  client: ProbeClient;
  label: string;
  workdir: Workdir;
  timer?: NodeJS.Timeout;
  usedAt: number;
  /** The secrets it reads with. */
  given: string[];
  /** Removes the file of its variables. */
  done(): Promise<void>;
}

/**
 * AFS-333: where a probe gets the repository at the launch's commit and what its inventory needs
 * of the credentials (a registry sign-in, a dynamic source's variables): on the server from its
 * checkouts and the database (`serverProbeSource`), on a remote worker from the server.
 */
export interface ProbeSource {
  checkout(q: InventoryQuestion, id: string): Promise<Workdir>;
  secrets(q: InventoryQuestion): Promise<ProbeSecrets>;
}

/** What a probe needs of a launch's credentials. Never logged, never kept. */
export interface ProbeSecrets {
  signIn?: RegistrySignIn;
  vars: { options: string[]; processEnv: Record<string, string> };
}

/**
 * What a launch's inventory needs of its credentials, read now on the server (for its own probes
 * and, AFS-333, to send to a remote worker's).
 */
export function probeSecretsOf(
  db: Kysely<Schema>,
  key: MasterKey,
  log: Logger,
): (q: Pick<InventoryQuestion, 'credentials'>) => Promise<ProbeSecrets> {
  return async (q) => {
    // AFS-241: what credentials take from secret providers is read once for the probe, then the
    // sign-ins are given back (the values stay only in the probe's environment).
    const resolver = new SecretResolver(db, key, {
      log,
      purpose: 'reading the inventory of a launch',
    });
    try {
      const signIn = await registrySignIn(db, key, q.credentials, resolver);
      // A dynamic inventory may need the run's variables (a token for its source): those only.
      const vars = await inventoryEnv(db, key, q.credentials, resolver);
      return { ...(signIn ? { signIn } : {}), vars };
    } finally {
      await resolver.close();
    }
  };
}

/** The server's probe source: its own checkouts, and credentials read now. */
export function serverProbeSource(
  db: Kysely<Schema>,
  key: MasterKey,
  workdirs: Workdirs,
  log: Logger,
): ProbeSource {
  return {
    checkout: (q, id) => workdirs.checkout(q.project, q.commit, false, id),
    secrets: probeSecretsOf(db, key, log),
  };
}

export interface ProbesOptions {
  engine: () => Engine | undefined;
  /** AFS-35: a data folder path as the engine's machine has it. */
  toHost?: () => ToHost;
  /** The designer's probe files, where containers can mount them. */
  probeDir: string;
  source: ProbeSource;
  /** Every container gets it, so a stopped server's are found and removed. */
  labels: () => string[];
  /** Where a registry sign-in keeps its files for a moment. */
  secretsDir: string;
  log: Logger;
  idleMs?: number;
  max?: number;
}

/** Whether a name or pattern that takes no host is of groups the inventory has. */
function isThere(name: string, groups: readonly string[], alone: boolean): boolean {
  if (groups.includes(name)) return true;
  // `a:!b` may be empty by what it leaves out; what it starts from has to be there.
  // Between commas Ansible does not cut a name at its colons.
  const words = (alone ? patternWords(name) : [name]).filter((w) => !w.startsWith('!'));
  return (
    words.length > 0 &&
    words.every((w) => groups.some((g) => g === w.replace(/^&/, '') || globbed(w, g)))
  );
}

/**
 * The probe asked about a run's targets item by item: an item with a blank in it goes with a comma
 * after it, as the run's play reads it, and its name comes back without it.
 *
 * AFS-569: the probe calls every name that takes no host unknown, a group without hosts too. That one
 * is in the inventory: it goes to `noHosts`, as the run itself reads it.
 */
export function namedTargets<C extends { call(...args: never[]): Promise<unknown> }>(
  client: C,
  noHosts?: Set<string>,
): C {
  const call = client.call.bind(client) as (
    method: string,
    params: Record<string, unknown>,
    ...rest: unknown[]
  ) => Promise<unknown>;
  return Object.assign(Object.create(client) as C, {
    call: async (method: string, params: Record<string, unknown>, ...rest: unknown[]) => {
      const targets = params?.targets;
      if (method !== 'inventory' || !Array.isArray(targets)) return call(method, params, ...rest);
      const own = new Map(targets.map((t) => [itemPattern(String(t)), String(t)]));
      const got = (await call(method, { ...params, targets: [...own.keys()] }, ...rest)) as {
        unknown?: string[];
      };
      if (!got?.unknown) return got;
      const unknown = got.unknown.map((n) => own.get(n) ?? n);
      if (!unknown.length) return { ...got, unknown };
      const tree = (await call('inventory_tree', { inventory: params.inventory }, ...rest).catch(
        () => undefined,
      )) as { groups?: { name: string }[] } | undefined;
      const groups = tree?.groups?.map((g) => g.name) ?? [];
      const empty = unknown.filter((n) => isThere(n, groups, own.size === 1));
      for (const n of empty) noHosts?.add(n);
      return { ...got, unknown: unknown.filter((n) => !empty.includes(n)) };
    },
  });
}

/**
 * A probe whose container is given values by a file. The probe starts again by itself after it ended
 * or a call took too long, so the file is there for each start, and only until it has started: the
 * container has the values then, and an idle probe leaves none on the disk.
 */
export class FiledProbeClient extends ProbeClient {
  private readonly now: { starting: boolean; again: boolean };

  constructor(
    spec: ProcessSpec,
    private readonly apart: ApartFromClient,
    root: string,
    inside: string | undefined,
    log: (line: string) => void,
  ) {
    const now = { starting: false, again: false };
    super({ ...spec, args: apart.args, env: apart.env }, root, inside, log, async () => {
      // Asked before each call too, when nothing starts.
      if (!now.starting) return;
      now.again = true;
      await apart.again();
    });
    this.now = now;
  }

  override start(): ReturnType<ProbeClient['start']> {
    this.now.starting = true;
    this.now.again = false;
    const ready = super.start();
    this.now.starting = false;
    if (!this.now.again) return ready;
    const gone = () => this.apart.done().catch(() => undefined);
    void ready.then(gone, gone);
    return ready;
  }
}

export class InventoryProbes {
  private readonly probes = new Map<string, Promise<Probe>>();
  private next = 0;

  constructor(private readonly options: ProbesOptions) {}

  /** The facts for these inputs, and the groups when asked; never throws. */
  async ask(q: InventoryQuestion): Promise<InventoryAnswer> {
    const { given, ...answer } = await this.answer(q);
    // A dynamic inventory's script or plugin may print what it signs in with. What was typed for
    // the launch (a device's name) is said back as typed.
    const typed = `${q.limit ?? ''} ${JSON.stringify(q.inputs)}`;
    const clean = (said: string) =>
      hideSaid(
        said,
        given.filter((s) => !typed.includes(s)),
      );
    return {
      ...answer,
      ...(answer.factsError ? { factsError: clean(answer.factsError) } : {}),
      ...(answer.groupsError ? { groupsError: clean(answer.groupsError) } : {}),
    };
  }

  /** `given`: the secrets it was read with. */
  private async answer(q: InventoryQuestion): Promise<InventoryAnswer & { given: string[] }> {
    const environment = `${q.image} (${this.options.engine() ?? 'no container engine'})`;
    let probe: Probe;
    try {
      probe = await this.probeFor(q);
    } catch (e) {
      const why = `The hosts could not be read from the inventory: ${(e as Error).message}`;
      return {
        factsError: why,
        ...(q.groups ? { groups: [], groupHosts: {}, groupsError: why } : {}),
        environment,
        given: [],
      };
    }
    const noHosts = new Set<string>();
    const runProbe = { client: namedTargets(probe.client, noHosts), label: probe.label };
    try {
      const pattern = q.limit?.trim();
      const [found, groups, limitHosts] = await Promise.all([
        launchFacts(q.doc, q.inputs, runProbe, q.inventory),
        q.groups ? inventoryGroups(runProbe, q.inventory) : undefined,
        pattern
          ? (
              probe.client.call(
                'inventory',
                { inventory: q.inventory, targets: [pattern] },
                LIMIT_MS,
              ) as Promise<{ hosts?: string[] }>
            ).catch(() => undefined)
          : undefined,
      ]);
      // AFS-130: what the limit leaves of the targets' hosts; Ansible runs on those only.
      let limited: InventoryAnswer['limited'];
      if (pattern && found.ok && limitHosts?.hosts) {
        const allowed = new Set(limitHosts.hosts);
        const hosts = found.facts.hosts.filter((h) => allowed.has(h));
        limited = { pattern, hosts, count: hosts.length };
      }
      // The groups of the run's own targets, not of a step's.
      const targets = targetsOf(q.doc, q.inputs);
      const empty = targets.filter((n) => noHosts.has(n));
      const why =
        !found.ok && empty.length === targets.length && empty.length
          ? `None of the targets (${targets.join(', ')}) has a host in the inventory`
          : !found.ok
            ? found.error
            : undefined;
      return {
        ...(found.ok
          ? { facts: { ...found.facts, ...(empty.length ? { empty } : {}) } }
          : { factsError: why }),
        ...(limited ? { limited } : {}),
        ...(groups ? { groups: groups.groups, groupHosts: groups.hosts } : {}),
        environment: probe.label,
        given: probe.given,
      };
    } finally {
      this.idle(this.keyOf(q), probe);
    }
  }

  /** Ends every probe (the server stops). */
  async stop(): Promise<void> {
    const all = [...this.probes.keys()];
    await Promise.allSettled(all.map((key) => this.end(key)));
  }

  private keyOf(q: InventoryQuestion): string {
    // AFS-424: a workspace inventory's text is part of where it is read.
    const text =
      q.inventoryText !== undefined
        ? createHash('sha256').update(q.inventoryText).digest('hex')
        : '';
    return JSON.stringify([
      q.project,
      q.commit,
      q.image,
      q.inventory ?? '',
      text,
      [...q.credentials],
    ]);
  }

  private probeFor(q: InventoryQuestion): Promise<Probe> {
    const key = this.keyOf(q);
    let found = this.probes.get(key);
    if (!found) {
      found = this.open(q);
      this.probes.set(key, found);
      // A probe that did not start is not kept: the next question tries again.
      found.catch(() => this.probes.delete(key));
      void this.trim(key);
    }
    return found.then((p) => {
      clearTimeout(p.timer);
      p.usedAt = Date.now();
      return p;
    });
  }

  private async open(q: InventoryQuestion): Promise<Probe> {
    const engine = this.options.engine();
    if (!engine) throw new Error('no container engine answers on this server');
    const id = `probe-${Date.now().toString(36)}-${(this.next++).toString(36)}`;
    const { signIn, vars } = await this.options.source.secrets(q);
    const given = Object.values(vars.processEnv);
    if (signIn)
      await pullWithSignIn(
        engine,
        q.image,
        signIn,
        join(this.options.secretsDir, `${id}-registry`),
      );
    const workdir = await this.options.source.checkout(q, id);
    try {
      // AFS-424: a workspace inventory, as a file of this probe's own checkout.
      if (q.inventoryText !== undefined && q.inventory)
        await writeFile(join(workdir.dir, q.inventory), q.inventoryText, { mode: 0o644 });
      const options = this.options.labels().flatMap((l) => ['--label', l]);
      const env: Environment = {
        kind: 'container',
        engine,
        image: q.image,
        options: [...options, ...vars.options],
        mounts: [],
        source: 'afd',
        label: `${q.image} (${engine})`,
      };
      const spec = probeProcess(
        env,
        { root: workdir.dir, probe: this.options.probeDir },
        `afs-${id}`,
      );
      spec.env = { ...spec.env, ...vars.processEnv };
      if (this.options.toHost) spec.args = rewriteMounts(spec.args, this.options.toHost());
      const apart = await apartFromClient(
        spec.args,
        spec.env,
        vars.processEnv,
        this.options.secretsDir,
      );
      const client = new FiledProbeClient(spec, apart, workdir.dir, CONTAINER.root, (line) =>
        this.options.log.debug({ probe: id }, line),
      );
      const done = apart.done;
      await client.start().catch(async (e) => {
        await done();
        throw e;
      });
      return { client, label: env.label, workdir, usedAt: Date.now(), given, done };
    } catch (e) {
      await workdir.release();
      throw new Error(hideSaid((e as Error).message, given));
    }
  }

  private idle(key: string, probe: Probe): void {
    clearTimeout(probe.timer);
    probe.timer = setTimeout(() => void this.end(key), this.options.idleMs ?? 120_000);
    probe.timer.unref();
  }

  /** Keeps at most `max` probes: the one used longest ago goes. */
  private async trim(keep: string): Promise<void> {
    const max = this.options.max ?? 4;
    if (this.probes.size <= max) return;
    const ready = await Promise.all(
      [...this.probes].map(async ([key, p]) => [key, await p.catch(() => undefined)] as const),
    );
    const oldest = ready
      .filter(([key, p]) => key !== keep && p)
      .sort(([, a], [, b]) => (a?.usedAt ?? 0) - (b?.usedAt ?? 0))[0];
    if (oldest) await this.end(oldest[0]);
  }

  private async end(key: string): Promise<void> {
    const found = this.probes.get(key);
    this.probes.delete(key);
    const probe = await found?.catch(() => undefined);
    if (!probe) return;
    clearTimeout(probe.timer);
    probe.client.dispose();
    await probe.done().catch(() => undefined);
    await probe.workdir.release();
  }
}
