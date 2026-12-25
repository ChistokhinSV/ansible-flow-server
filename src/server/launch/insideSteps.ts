// AFS-505: a role, a playbook or an included file runs tasks the flow does not show, and one with
// `check_mode: false` changes devices in a check run too. The designer reads those files the way
// Ansible would (@ansible-flow/node checkModeScan) and says which steps do, and which it cannot
// know of; the server only puts the commit's files where it can read them.
import { randomUUID } from 'node:crypto';
import { lstat, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { externalSteps } from '@ansible-flow/core/ai/runTools';
import { modelOf } from '@ansible-flow/core/flow/model';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import { scanExternal } from '@ansible-flow/node/ai/checkModeScan';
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
  // A module says itself what it does in a check; only the repository's own ones have to be read.
  const plain = external.every((s) => s.kind === 'task' && !s.lookups?.length);
  if (plain && !(await git.files(projectId, commit)).some((f) => /(^|\/)library\//.test(f)))
    return { steps: [], unknown: [] };
  const dir = join(tmpdir(), `afs-inside-${randomUUID()}`);
  try {
    await git.checkout(projectId, commit, dir);
    await dropLinksOut(dir);
    const { found, unchecked } = await scanExternal(dir, join(dir, dirname(flowFile)), external);
    return { steps: found, unknown: unchecked };
  } finally {
    await git.removeCheckout(projectId, dir).catch(() => rm(dir, { recursive: true, force: true }));
  }
}

/** A link of the repository that leads out of it would have the server read its own files. */
async function dropLinksOut(root: string): Promise<void> {
  const top = await realpath(root);
  const walk = async (dir: string): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (e.name === '.git' && dir === root) continue;
      const path = join(dir, e.name);
      if (e.isDirectory()) await walk(path);
      else if ((await lstat(path)).isSymbolicLink()) {
        const to = await realpath(path).catch(() => undefined);
        if (!to || relative(top, to).startsWith('..')) await rm(path, { force: true });
      }
    }
  };
  await walk(root);
}
