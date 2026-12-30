// A run's image from a private registry (AFS-66): before the run, the engine signs in with the
// run's registry credential and pulls the image, with a configuration folder of the run's own
// (docker `--config`, podman `--authfile`), removed right after. The password goes to the engine
// on its input, never as an argument; the engine's own stored sign-ins are not touched.
import { spawn } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { hideSaid } from '../secrets/said';
import type { Engine } from './executor';

export interface RegistrySignIn {
  name: string;
  host: string;
  username: string;
  password: string;
}

/** The registry an image comes from: its first part when that names a host; else Docker Hub. */
export function registryOf(image: string): string {
  const first = image.split('/')[0] ?? '';
  return image.includes('/') && (/[.:]/.test(first) || first === 'localhost') ? first : 'docker.io';
}

/** The registry host a credential names, without a scheme or a trailing slash. */
export const registryHost = (host: string) => host.replace(/^https?:\/\//, '').replace(/\/+$/, '');

/**
 * An engine command with a sign-in folder of its own: docker takes `--config <dir>` before the
 * command; podman takes `--authfile <dir>/auth.json` after it (AFS-71 pushes the same way).
 */
export function withSignInFolder(command: Engine, dir: string, args: string[]): string[] {
  const [verb, ...rest] = args;
  return command === 'podman'
    ? [verb as string, '--authfile', join(dir, 'auth.json'), ...rest]
    : ['--config', dir, ...args];
}

/** The engine's `login` arguments; the password goes on its input, never as an argument. */
export const loginArgs = (command: Engine, dir: string, username: string, host: string) =>
  withSignInFolder(command, dir, ['login', '--username', username, '--password-stdin', host]);

type EngineCall = (
  command: Engine,
  args: string[],
  input: string | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<{ code: number; said: string }>;

/** Runs the engine with `input` on its standard input; resolves with its code and what it said. */
function engine(
  command: Engine,
  args: string[],
  input: string | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ code: number; said: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { windowsHide: true, ...(signal ? { signal } : {}) });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    // AFS-568: before the pipes, which a process that could not be started may not have.
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: 127, said: e.message });
    });
    let said = '';
    const keep = (b: Buffer) => {
      if (said.length < 4000) said += b.toString('utf8');
    };
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 137, said });
    });
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(input ?? '');
  });
}

/** Words of a registry that gave no answer, or none of its own (a proxy before it that says 502). */
const NO_ANSWER =
  /connection refused|connection reset|no such host|no route to host|network is unreachable|host is (?:down|unreachable)|i\/o timeout|timeout|timed out|deadline exceeded|temporary failure|server misbehaving|\bEOF\b|broken pipe|\b50[234]\b/i;
/** Words of a registry that did answer: this sign-in, or this image for it, is refused. */
const REFUSED = /unauthori[sz]ed|denied|forbidden|incorrect username|\b40[13]\b/i;

/** The registry could not be reached: nothing is said of the sign-in or the image. */
export class RegistryAway extends Error {}

const failure = (text: string, code: number, said: string): Error =>
  !REFUSED.test(said) && (code === 137 || NO_ANSWER.test(said))
    ? new RegistryAway(text)
    : new Error(text);

/** The engine's id of an image and its digests: the same image has one of them in common. */
export async function imageIds(
  command: Engine,
  image: string,
  cli: EngineCall = engine,
): Promise<string[]> {
  const format = '{{.Id}}{{range .RepoDigests}} {{.}}{{end}}';
  const got = await cli(
    command,
    ['image', 'inspect', '--format', format, image],
    undefined,
    60_000,
  );
  if (got.code !== 0) return [];
  return got.said
    .trim()
    .split(/\s+/)
    .map((id) => /[0-9a-f]{64}$/.exec(id)?.[0])
    .filter((id): id is string => !!id);
}

/**
 * AFS-571: the image, pulled when the engine does not have it. Without this the first container made of
 * it pulls it, and what waits for that container (the user it runs as, the repository's config)
 * gives up long before a large image is there. Resolves with why it could not be pulled; an image
 * of the machine's own that the engine does not name is found by the containers themselves.
 */
export async function pullMissing(
  command: Engine,
  image: string,
  signal?: AbortSignal,
  cli: EngineCall = engine,
): Promise<string | undefined> {
  if ((await imageIds(command, image, cli)).length) return undefined;
  const pulled = await cli(command, ['pull', image], undefined, 30 * 60_000, signal);
  if (pulled.code === 0) return undefined;
  return `The image could not be pulled: ${pulled.said.trim().split('\n').at(-1) ?? ''}`;
}

/**
 * The image for one part of a run: signed in and pulled, as for the first. A part after an approval
 * goes on without the registry when that cannot be reached and the engine still has the very image
 * the part before it ran in (`ranIn`): the change is half done, and nothing else would run. A
 * registry that answers and refuses still ends the run. `line`: for the output; `ids`: for the
 * next part.
 */
export async function pullForPart(
  command: Engine,
  image: string,
  signIn: RegistrySignIn,
  dir: string,
  ranIn: readonly string[] = [],
  cli: EngineCall = engine,
): Promise<{ line: string; ids: string[] }> {
  try {
    const line = await pullWithSignIn(command, image, signIn, dir, undefined, cli);
    return { line, ids: await imageIds(command, image, cli) };
  } catch (e) {
    if (!(e instanceof RegistryAway) || !ranIn.length) throw e;
    const ids = await imageIds(command, image, cli);
    if (!ids.length)
      throw new Error(`${e.message}. The image is not on this machine any more either`);
    if (!ids.some((id) => ranIn.includes(id)))
      throw new Error(
        `${e.message}. The image on this machine is not the one the part before ran in, so it is not used`,
      );
    return {
      line: `${e.message}. The run goes on in the image its part before ran in, which is still on this machine`,
      ids,
    };
  }
}

/**
 * Signs in to the image's registry with `signIn` and pulls the image. Resolves with a line for the
 * run's log; rejects with why it could not, the password never in it.
 */
export async function pullWithSignIn(
  command: Engine,
  image: string,
  signIn: RegistrySignIn,
  dir: string,
  timeoutMs = 30 * 60_000,
  cli: EngineCall = engine,
): Promise<string> {
  const host = registryOf(image);
  const wanted = registryHost(signIn.host);
  if (wanted !== host && !(host === 'docker.io' && /(^|\.)docker\.io$/.test(wanted)))
    return `registry "${signIn.name}" is for ${wanted}; the image is from ${host}: not used`;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const clean = (text: string) => hideSaid(text, [signIn.password]).trim().split('\n').at(-1) ?? '';
  try {
    const login = loginArgs(command, dir, signIn.username, wanted);
    const signedIn = await cli(command, login, signIn.password, 120_000);
    if (signedIn.code !== 0)
      throw failure(
        `Signing in to ${wanted} as ${signIn.username} failed: ${clean(signedIn.said)}`,
        signedIn.code,
        signedIn.said,
      );
    const pull = withSignInFolder(command, dir, ['pull', image]);
    const pulled = await cli(command, pull, undefined, timeoutMs);
    if (pulled.code !== 0)
      throw failure(
        `The image could not be pulled: ${clean(pulled.said)}`,
        pulled.code,
        pulled.said,
      );
    return `registry "${signIn.name}": signed in to ${wanted} as ${signIn.username}, image pulled`;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
