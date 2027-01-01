// AFS-130: the launch's limit goes to ansible-playbook as --limit. The designer's run pipeline
// has no limit of its own, so the worker adds it to the command the container runs: the last
// argument is the shell script `... ansible-playbook ... <playbook>`, which ends with the
// ansible-playbook words, so the limit is added after them.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CONTAINER, shQuote } from '@ansible-flow/core/run/command';
import { hostsOf, type InventoryNames } from '../actions/store';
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

/**
 * AFS-612: the limit as a file of the run's folder, and the lines it has with localhost beside
 * them: the check in the run's container (limitGuard) puts those in where localhost is safe to add.
 */
export async function keeperLimit(
  limit: string | undefined,
  hosts: readonly string[] | undefined,
  dir: string,
): Promise<{ limit: string; lines: string[] } | undefined> {
  const pattern = limit?.trim();
  if (!hosts?.length && !pattern) return undefined;
  const text = hosts?.length ? limitFile(hosts) : `${patternWords(pattern as string).join('\n')}\n`;
  await writeFile(join(dir, LIMIT_FILE), text);
  return {
    limit: `@${CONTAINER.run}/${LIMIT_FILE}`,
    lines: hosts?.length
      ? [...text.trimEnd().split('\n'), 'localhost']
      : patternWords(withController(pattern) as string),
  };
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
 * hosts matched") and the run never reaches its approval. Ansible puts what a limit leaves out
 * (`!`) after what it takes, wherever they stand, so localhost stays in beside `!sw-edge-01`; a
 * limit of only such parts begins with all, which another name in it would take away. What `&`
 * cuts down to leaves localhost out whatever is added: limitWithoutController says so at the
 * check, and the run's own check (limitGuard) before its first step.
 */
export function withController(limit: string | undefined): string | undefined {
  const pattern = limit?.trim();
  if (!pattern || pattern.startsWith('@')) return limit;
  // Beside a comma Ansible no longer cuts at colons or blanks: the words are said one by one.
  const words = patternWords(pattern);
  if (words.some((w) => CONTROLLER_NAMES.includes(w))) return limit;
  const takes = words.some((w) => !/^[!&]/.test(w));
  return [...(takes ? [] : ['all']), ...words, 'localhost'].join(',');
}

/** Whether a limit has parts that take hosts out again, so localhost may not stay in it. */
export const cutsDown = (limit: string | undefined): boolean =>
  !!limit && patternWords(limit).some((w) => /^[!&]/.test(w));

/**
 * AFS-571: why a run with approvals cannot keep localhost in this limit, where the inventory tells
 * it for sure; a part it cannot tell is asked of Ansible before the first step.
 */
export function limitWithoutController(
  limit: string,
  inventory: InventoryNames | undefined,
): string | undefined {
  const known = inventory && !inventory.dynamic && !inventory.cut ? inventory : undefined;
  const listed = (hosts: readonly string[]) => hosts.some((h) => CONTROLLER_NAMES.includes(h));
  const cut = patternWords(limit).find((w) => {
    const name = w.slice(1).trim();
    if (w.startsWith('!')) return name === 'localhost';
    if (!w.startsWith('&') || CONTROLLER_NAMES.includes(name) || !known) return false;
    if (!listed(known.hosts)) return true;
    const got = hostsOf(name, known);
    return !got.patterns.length && !listed(got.hosts);
  });
  return cut === undefined ? undefined : withoutController(limit, cut);
}

const withoutController = (limit: string, part: string) =>
  `The limit ${short(limit)} leaves out localhost (${short(part)}), where this run passes its devices on to its approval: ${LIMIT_WAY}`;

const short = (text: string) => (text.length > 80 ? `${text.slice(0, 77)}...` : text);

/** What to write instead, said at the check and by the run's own check. */
export const LIMIT_WAY =
  'name the devices or groups it is for, with commas between them, and leave devices out with ! only';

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
