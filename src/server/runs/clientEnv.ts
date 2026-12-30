// AFS-574: a container's variables are given by name (`-e NAME`), their values in the environment of
// the engine's client, so they are in no argument. But the client reads some names itself: a
// credential's DOCKER_HOST would send the run, with its secrets, to another machine's engine.
// Those go to the container through a file of the server's user alone, and never to the client.
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { envValueProblem, steersClient } from '../secrets/kinds';

export interface ApartFromClient {
  args: string[];
  env: Record<string, string>;
  /** Writes the file again, for a client that starts the same container once more. */
  again(): Promise<void>;
  /** Removes the file; for when the client has started the container. */
  done(): Promise<void>;
}

/**
 * The arguments and environment of a `docker run` whose `given` variables do not steer the client:
 * those of its own names are taken out of its environment and reach the container by a file in `dir`.
 */
export async function apartFromClient(
  args: string[],
  env: Record<string, string>,
  given: Record<string, string>,
  dir: string,
): Promise<ApartFromClient> {
  const names = new Set(Object.keys(given).filter(steersClient));
  const run = args.indexOf('run');
  if (!names.size || run < 0)
    return { args, env, again: async () => undefined, done: async () => undefined };
  const lines = [...names].map((name) => {
    // The file has a line for each variable and no way to write a line end. Saving and launching
    // refuse it: this one was read from a secret provider, or is of a run queued before.
    const problem = envValueProblem(name, given[name] ?? '');
    if (problem) throw new Error(problem);
    return `${name}=${given[name]}\n`;
  });
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `env-${randomUUID()}`);
  const again = () => writeFile(file, lines.join(''), { mode: 0o600 });
  await again();
  const kept: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-e' && names.has(args[i + 1] ?? '')) i++;
    else kept.push(args[i] as string);
  }
  kept.splice(kept.indexOf('run') + 1, 0, '--env-file', file);
  return {
    args: kept,
    env: Object.fromEntries(Object.entries(env).filter(([name]) => !names.has(name))),
    again,
    done: () => rm(file, { force: true }),
  };
}
