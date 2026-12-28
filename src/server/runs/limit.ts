// AFS-130: the launch's limit goes to ansible-playbook as --limit. The designer's run pipeline
// has no limit of its own, so the worker adds it to the command the container runs: the last
// argument is the shell script `... ansible-playbook ... <playbook>`, which ends with the
// ansible-playbook words, so the limit is added after them.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CONTAINER, shQuote } from '@ansible-flow/core/run/command';
import { patternWords } from '../launch/hostNames';
import { limitFile } from './hostSets';

/** AFS-240: a run again of some hosts: the file in its folder that limits it to them. */
export const LIMIT_FILE = 'limit.txt';

/**
 * AFS-240: the limit a run's ansible-playbook gets. A run again of some hosts is limited by a file
 * written now in its folder (`dir`, which the container sees at /afd-run): `--limit @file`, one
 * host per line, never split on commas, special names as anchored patterns. It takes the place of
 * the old run's limit; `@file` cannot be combined with another pattern.
 */
export async function runLimit(
  limit: string | undefined,
  hosts: readonly string[] | undefined,
  dir: string,
  options: { controller?: boolean } = {},
): Promise<string | undefined> {
  if (!hosts?.length) return options.controller ? withController(limit) : limit;
  const file =
    options.controller && !hosts.some((h) => CONTROLLER_NAMES.includes(h))
      ? [...hosts, 'localhost']
      : hosts;
  await writeFile(join(dir, LIMIT_FILE), limitFile(file));
  return `@${CONTAINER.run}/${LIMIT_FILE}`;
}

/** AFS-466: whether localhost is in the limit a run got only because the server put it there. */
export const addsController = (limit: string | undefined, hosts: readonly string[] | undefined) =>
  hosts?.length
    ? !hosts.some((h) => CONTROLLER_NAMES.includes(h))
    : withController(limit) !== limit;

const CONTROLLER_NAMES = ['localhost', '127.0.0.1', '::1'];

/**
 * AFS-444: a limit pattern that also lets the controller in. A run with approvals carries its host
 * sets from one segment to the next in plays on localhost; a limit without it skips them ("no
 * hosts matched") and the run never reaches its approval. Localhost is added only to a plain list
 * of names and groups: in a pattern with `&` or `!` parts, Ansible applies those to the whole list,
 * localhost included, so adding it there would change nothing it can promise.
 */
export function withController(limit: string | undefined): string | undefined {
  const pattern = limit?.trim();
  if (!pattern || pattern.startsWith('@')) return limit;
  const parts = pattern.split(/[,:]/).map((p) => p.trim());
  if (parts.some((p) => p.startsWith('&') || p.startsWith('!'))) return limit;
  if (parts.some((p) => CONTROLLER_NAMES.includes(p))) return limit;
  // Beside a comma Ansible no longer cuts at colons or blanks: the words are said one by one.
  return [...patternWords(pattern), 'localhost'].join(',');
}

/** The arguments of a container run with `--limit <limit>` added to its ansible-playbook. */
export function withLimit(args: readonly string[], limit: string | undefined): string[] {
  const out = [...args];
  const pattern = limit?.trim();
  if (!pattern) return out;
  const at = out.length - 1;
  const script = out[at];
  if (out[at - 2] !== 'sh' || out[at - 1] !== '-c' || !script?.includes('ansible-playbook'))
    throw new Error('The run command has no ansible-playbook to limit');
  out[at] = `${script} --limit ${shQuote(pattern)}`;
  return out;
}
