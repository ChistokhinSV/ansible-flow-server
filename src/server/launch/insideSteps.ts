// AFS-505: a role, a playbook or an included file runs tasks the flow does not show, and one with
// `check_mode: false` changes devices in a check run too. The designer reads those files the way
// Ansible would (@ansible-flow/node checkModeScan) and says which steps do, and which it cannot
// know of; the server only puts the commit's files where it can read them.
import { randomUUID } from 'node:crypto';
import { lstat, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { externalSteps } from '@ansible-flow/core/ai/runTools';
import { modelOf } from '@ansible-flow/core/flow/model';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import { mayKeepPlugins, scanExternal } from '@ansible-flow/node/ai/checkModeScan';
import type { Git } from '../projects/git';

export interface InsideSteps {
  /** Steps with a task inside that changes devices in a check too: `site (role base: …)`. */
  steps: string[];
  /** Steps it is not known of, with the reason; without one, it is not in the repository. */
  unknown: string[];
}

/** A commit's files never change, so what they say is read once. */
const KEPT = 200;
const answers = new WeakMap<Git, Map<string, Promise<InsideSteps>>>();

/** What the steps of a flow at a commit do inside in a check run; nothing when they hide nothing. */
export async function insideSteps(
  git: Git,
  projectId: string,
  commit: string,
  flowFile: string,
  doc: FlowDocument,
): Promise<InsideSteps | undefined> {
  const external = externalSteps(modelOf(doc));
  if (!external.length) return undefined;
  let kept = answers.get(git);
  if (!kept) {
    kept = new Map();
    answers.set(git, kept);
  }
  const key = JSON.stringify([projectId, commit, flowFile, external]);
  let answer = kept.get(key);
  if (!answer) {
    answer = read(git, projectId, commit, flowFile, external);
    kept.set(key, answer);
    const [oldest] = kept.keys();
    if (kept.size > KEPT && oldest) kept.delete(oldest);
  }
  try {
    const said = await answer;
    return said.steps.length || said.unknown.length ? said : undefined;
  } catch {
    // Not read is not safe: every such step is one nothing is known of, and the next launch
    // tries again.
    if (kept.get(key) === answer) kept.delete(key);
    return {
      steps: [],
      unknown: external.map((s) => `${s.path} (its files could not be read)`),
    };
  }
}

async function read(
  git: Git,
  projectId: string,
  commit: string,
  flowFile: string,
  external: Parameters<typeof scanExternal>[2],
): Promise<InsideSteps> {
  // A module says itself what it does in a check; only the repository's own ones have to be read
  // (AFD-506: also action plugins, collections, and folders an ansible.cfg names).
  const plain = external.every((s) => s.kind === 'task' && !s.lookups?.length);
  if (plain && !mayKeepPlugins(await git.files(projectId, commit)))
    return { steps: [], unknown: [] };
  const dir = join(tmpdir(), `afs-inside-${randomUUID()}`);
  try {
    await git.checkout(projectId, commit, dir);
    const hidden = await closeLinksOut(dir);
    const { found, unchecked } = await scanExternal(dir, join(dir, dirname(flowFile)), external);
    return { steps: found, unknown: [...unchecked, ...behindLinks(external, unchecked, hidden)] };
  } finally {
    await git.removeCheckout(projectId, dir).catch(() => rm(dir, { recursive: true, force: true }));
  }
}

/**
 * What stands in place of a link that leads out: no YAML, no Ansible module and no plugin that knows
 * check mode, so a step that uses it is not known. `import` keeps the reader from taking it for a
 * module's documentation.
 */
const CLOSED = 'import: [a link that leads out of the repository is not followed\n';

/** Folders whose files Ansible looks for without a word when they are not there. */
const LOOKED_IN =
  /(^|\/)((library|action_plugins|collections|ansible_collections)(\/[^.]*)?|tasks|handlers|meta|defaults|vars|ansible\.cfg)$/;

/**
 * A link of the repository that leads out of it would have the server read its own files: each is
 * replaced by a text that says nothing. Gives the ones the reader would pass over in silence: folders
 * it lists, and what ansible.cfg names.
 */
export async function closeLinksOut(root: string): Promise<string[]> {
  const top = await realpath(root);
  const closed: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (e.name === '.git' && dir === root) continue;
      const path = join(dir, e.name);
      if (e.isDirectory()) await walk(path);
      else if ((await lstat(path)).isSymbolicLink()) {
        const to = await realpath(path).catch(() => undefined);
        if (to && !relative(top, to).startsWith('..') && !isAbsolute(relative(top, to))) continue;
        await rm(path, { force: true });
        await writeFile(path, CLOSED);
        closed.push(relative(root, path).replaceAll('\\', '/'));
      }
    }
  };
  await walk(root);
  if (!closed.length) return closed;
  const config = await readFile(join(root, 'ansible.cfg'), 'utf8').catch(() => '');
  return closed.filter((path) => LOOKED_IN.test(path) || config.includes(path));
}

/** The steps that may use what is behind those links, unless they are not known already. */
function behindLinks(
  external: Parameters<typeof scanExternal>[2],
  unknown: string[],
  hidden: string[],
): string[] {
  if (!hidden.length) return [];
  const why = `${hidden.slice(0, 3).join(', ')}${hidden.length > 3 ? ` and ${hidden.length - 3} more` : ''} ${hidden.length === 1 ? 'is a link' : 'are links'} out of the repository`;
  return external
    .filter(
      (s) =>
        // Ansible's own modules by their full name are never the repository's.
        !(s.kind === 'task' && s.ref.startsWith('ansible.builtin.')) &&
        !unknown.some((u) => u.startsWith(`${s.path} (`)),
    )
    .map((s) => `${s.path} (${s.kind === 'task' ? s.ref : `${s.kind} ${s.ref}`.trim()}: ${why})`);
}
