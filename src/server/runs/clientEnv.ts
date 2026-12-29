// CR-S9: a container's variables are given by name (`-e NAME`), their values in the environment of
// the engine's client, so they are in no argument. But the client reads some names itself: a
// credential's DOCKER_HOST would send the run, with its secrets, to another machine's engine.
// Those go to the container through a file of the server's user alone, and never to the client.
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * What the docker and podman clients read, and what decides how any program starts. Whole families,
 * so a setting a newer client learns is among them; one too many only takes the other way in.
 */
const CLIENT_READS = [
  /^_?(DOCKER|CONTAINERS?|PODMAN|BUILDAH|BUILDKIT|BUILDX|COMPOSE|MOBY|REGISTRY|STORAGE|NETAVARK|CRUN)_/i,
  /^(HTTPS?|ALL|FTP|NO)_PROXY$/i,
  /^(LD|DYLD|XDG|DBUS|SSL|OTEL|NOTIFY|LISTEN|SSH)_/i,
  /^(PATH|HOME|TMP|TEMP|TMPDIR|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|SYSTEMROOT|PATHEXT)$/i,
  /^GO[A-Z]/i,
];
export const steersClient = (name: string): boolean => CLIENT_READS.some((r) => r.test(name));

export interface ApartFromClient {
  args: string[];
  env: Record<string, string>;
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
  if (!names.size || run < 0) return { args, env, done: async () => undefined };
  const lines = [...names].map((name) => {
    // The file has a line for each variable and no way to write a line end.
    if (/[\r\n\0]/.test(given[name] ?? ''))
      throw new Error(
        `The variable ${name} of a credential has more than one line. The container engine's own client reads this name too, so it is given to the run in a way that takes one line only: write its value on one line`,
      );
    return `${name}=${given[name]}\n`;
  });
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `env-${randomUUID()}`);
  await writeFile(file, lines.join(''), { mode: 0o600, flag: 'wx' });
  const kept: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-e' && names.has(args[i + 1] ?? '')) i++;
    else kept.push(args[i] as string);
  }
  kept.splice(kept.indexOf('run') + 1, 0, '--env-file', file);
  return {
    args: kept,
    env: Object.fromEntries(Object.entries(env).filter(([name]) => !names.has(name))),
    done: () => rm(file, { force: true }),
  };
}
