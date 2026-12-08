// AFS-71 (ADR-0041 §1.5): a good build's image pushed to the environment's registry, so remote
// workers (and AWX) can pull the same image. The image is tagged `<registry>/<repo>:<hash>` and
// pushed; with a registry credential the engine signs in first, with a sign-in folder of the
// push's own (as a run's pull does, runs/registry.ts), removed right after. The password goes to
// the engine on its input, never as an argument, and is masked in everything the push says.
import { mkdir, rm } from 'node:fs/promises';
import type { Engine } from '../runs/executor';
import { loginArgs, registryHost, withSignInFolder } from '../runs/registry';
import type { Runner } from './environments';

export interface PushSignIn {
  /** The credential's name, for the words. */
  name: string;
  host: string;
  username: string;
  password: string;
}

// host[:port], then path parts as the distribution spec allows them (lower-case).
const PART = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*';
const HOST = '[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::\\d{1,5})?';
const REGISTRY = new RegExp(`^${HOST}(?:/${PART})*$`);

/** Why a registry as typed cannot be pushed to; undefined: it can. */
export function registryProblem(registry: string): string | undefined {
  if (registry.length > 200 || !REGISTRY.test(registry))
    return 'A registry as host[:port][/path], in lower case: registry.example.com/net';
  const host = registry.split('/')[0] as string;
  // AFS-360 (R1E5-9): a port is 1 to 65535; 0 or 99999 was saved and every push then failed.
  const port = /:(\d+)$/.exec(host)?.[1];
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65_535))
    return `The registry's port is ${port}: a port is 1 to 65535`;
  // Without a dot, a port or localhost the engine reads the first part as a Docker Hub account.
  if (!/[.:]/.test(host) && host !== 'localhost')
    return "Start with the registry's host name: registry.example.com/net";
  return undefined;
}

/** The registry's host: its first part. */
export const hostOf = (registry: string) => registry.split('/')[0] as string;

/** Whether a registry credential's host is the registry's. */
export const signsInTo = (credentialHost: string, registry: string) =>
  registryHost(credentialHost).toLowerCase() === hostOf(registry);

/** The name pushed: the registry, then the local name without its `afs-ee/`. */
export const pushedName = (registry: string, image: string) =>
  `${registry}/${image.replace(/^afs-ee\//, '')}`;

/** The digest a push printed ("latest: digest: sha256:… size: 1234"). */
export const digestIn = (text: string) => /digest:\s*(sha256:[0-9a-f]{64})/.exec(text)?.[1];

/** The last line that says something, cut short: the registry's answer to a failed step. */
function answer(text: string): string {
  const line =
    text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .at(-1) ?? '';
  return line.length > 300 ? `${line.slice(0, 300)}…` : line;
}

export interface PushOptions {
  run: Runner;
  engine: Engine;
  /** The local image, as built. */
  image: string;
  registry: string;
  signIn?: PushSignIn;
  /** The push's own sign-in folder; removed when it ends. */
  dir: string;
  timeoutMs: number;
  log(text: string): void;
}

export type PushResult = { image: string; digest?: string } | { image: string; error: string };

/** Tags and pushes the image. Never throws for what the engine or registry said: the result does. */
export async function pushImage(o: PushOptions): Promise<PushResult> {
  const target = pushedName(o.registry, o.image);
  const secret = o.signIn?.password;
  const mask = (text: string) => (secret ? text.split(secret).join('***') : text);
  const log = (text: string) => o.log(mask(text));
  const failed = (why: string) => {
    const error = mask(why);
    log(`\n${error}\n`);
    return { image: target, error };
  };
  const host = hostOf(o.registry);
  log(`\nPushing to ${o.registry}…\n$ ${o.engine} tag ${o.image} ${target}\n`);
  const tagged = await o.run(o.engine, ['tag', o.image, target], { log, timeoutMs: 60_000 });
  if (tagged.code !== 0) return failed(`The push failed: the image could not be tagged ${target}`);
  try {
    if (o.signIn) {
      if (!signsInTo(o.signIn.host, o.registry))
        return failed(
          `The push failed: the credential "${o.signIn.name}" is for ${registryHost(o.signIn.host)}, not ${host}`,
        );
      await mkdir(o.dir, { recursive: true, mode: 0o700 });
      log(`$ ${o.engine} login --username ${o.signIn.username} --password-stdin ${host}\n`);
      let said = '';
      const signedIn = await o.run(o.engine, loginArgs(o.engine, o.dir, o.signIn.username, host), {
        input: o.signIn.password,
        log: (text) => {
          said += text;
          log(text);
        },
        timeoutMs: 120_000,
      });
      if (signedIn.code !== 0)
        return failed(
          `The push failed: signing in to ${host} as ${o.signIn.username} failed: ${answer(mask(said))}`,
        );
    }
    log(`$ ${o.engine} push ${target}\n`);
    let said = '';
    const push = ['push', target];
    const pushed = await o.run(
      o.engine,
      o.signIn ? withSignInFolder(o.engine, o.dir, push) : push,
      {
        log: (text) => {
          said = (said + text).slice(-20_000);
          log(text);
        },
        timeoutMs: o.timeoutMs,
      },
    );
    if (pushed.code !== 0)
      return failed(`The push to ${host} failed: ${answer(mask(said)) || `exit ${pushed.code}`}`);
    const digest = digestIn(said) ?? (await askDigest(o, target));
    log(`Pushed ${target}${digest ? ` (${digest})` : ''}\n`);
    return { image: target, ...(digest ? { digest } : {}) };
  } finally {
    await rm(o.dir, { recursive: true, force: true });
  }
}

/** Podman prints no digest on a push: the engine knows it after. */
async function askDigest(o: PushOptions, target: string): Promise<string | undefined> {
  const asked = await o.run(
    o.engine,
    ['image', 'inspect', '--format', '{{json .RepoDigests}}', target],
    { timeoutMs: 60_000 },
  );
  if (asked.code !== 0) return undefined;
  const repo = target.replace(/:[^:/]+$/, '');
  try {
    const digests = JSON.parse(asked.stdout.trim() || '[]') as string[];
    return digests.find((d) => d.startsWith(`${repo}@`))?.split('@')[1];
  } catch {
    return undefined;
  }
}
