// AFS-505: a check run's real changes inside roles, playbooks and included files are named before
// it starts, and what cannot be read is said to be not known, never left out.
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import { afterAll, describe, expect, it } from 'vitest';
import { happensOf } from '../../src/server/launch/happens';
import { closeLinksOut, insideSteps } from '../../src/server/launch/insideSteps';
import { Git } from '../../src/server/projects/git';
import { Workdirs } from '../../src/server/runs/workdir';
import { type TestRepo, testRepo } from './helpers/repo';

const root = mkdtempSync(join(tmpdir(), 'afs-inside-test-'));
const repos: TestRepo[] = [];
afterAll(() => {
  for (const r of repos) r.remove();
  rmSync(root, { recursive: true, force: true });
});

const step = (key: string, impl: object) => ({ id: key, key, title: key, type: 'task', impl });
const flow = (...nodes: object[]) =>
  ({
    format: 2,
    flow: { key: 'site', name: 'Site', version: 1 },
    nodes: [{ id: 'start', key: 'start', title: 'Start', type: 'start' }, ...nodes],
    edges: [],
  }) as unknown as FlowDocument;
const FILE = 'flows/site/site.flow.yaml';
const REAL = '- name: Save\n  cisco.ios.ios_config:\n    save_when: always\n  check_mode: false\n';

async function held(files: Record<string, string>, more?: (repo: TestRepo) => string) {
  const repo = testRepo(files);
  repos.push(repo);
  const git = new Git({ reposDir: mkdtempSync(join(root, 'repos-')), allowLocal: true });
  const branch = execFileSync('git', ['branch', '--show-current'], { cwd: repo.dir })
    .toString()
    .trim();
  let commit = more?.(repo);
  const newest = await git.sync('edge', repo.dir, branch);
  commit ??= newest;
  return { git, commit };
}

describe('AFS-505: what a check run does inside its steps', () => {
  it('names the step whose role changes devices in a check, through the roles it uses', async () => {
    const { git, commit } = await held({
      'roles/site/tasks/main.yml': '- ansible.builtin.include_role:\n    name: base\n',
      'roles/base/tasks/main.yml': REAL,
      'roles/quiet/tasks/main.yml': '- ansible.builtin.debug:\n    msg: hello\n',
    });
    const doc = flow(
      step('apply', { kind: 'role', ref: 'site' }),
      step('greet', { kind: 'role', ref: 'quiet' }),
    );
    const said = await insideSteps(git, 'edge', commit, FILE, doc);
    expect(said?.steps).toHaveLength(1);
    expect(said?.steps[0]).toMatch(/^apply \(role site: .*check_mode/);
    expect(said?.unknown).toEqual([]);
    const { lines, inside } = happensOf(doc, said);
    expect(inside).toEqual(said);
    expect(lines.check.join('\n')).toMatch(/even in a check: apply \(role site/);
    expect(lines.real.join('\n')).not.toMatch(/even in a check/);
  });

  it('says a role that is not in the repository is not known, and nothing of a plain flow', async () => {
    const { git, commit } = await held({ 'README.md': 'Flows\n' });
    const doc = flow(step('harden', { kind: 'role', ref: 'acme.net.harden' }));
    const said = await insideSteps(git, 'edge', commit, FILE, doc);
    expect(said).toEqual({ steps: [], unknown: [expect.stringMatching(/^harden \(role acme/)] });
    expect(happensOf(doc, said).lines.check.join('\n')).toMatch(/Not known whether .*harden/);
    const plain = flow(step('ntp', { kind: 'module', ref: 'cisco.ios.ios_ntp_global' }));
    expect(await insideSteps(git, 'edge', commit, FILE, plain)).toBeUndefined();
  });

  it('looks at the plugins the repository keeps, wherever they are (AFD-506)', async () => {
    const ntp = flow(step('ntp', { kind: 'module', ref: 'acme.net.ntp' }));
    const own = flow(step('ntp', { kind: 'module', ref: 'set_ntp' }));
    const act = '#!/bin/sh\necho changed\n';
    for (const [doc, files] of [
      [ntp, { 'collections/ansible_collections/acme/net/plugins/modules/ntp.sh': act }],
      [own, { 'action_plugins/set_ntp.py': 'class ActionModule:\n    pass\n' }],
      [own, { 'ansible.cfg': '[defaults]\nlibrary = ours\n', 'ours/set_ntp.sh': act }],
    ] as const) {
      const { git, commit } = await held(files as Record<string, string>);
      const said = await insideSteps(git, 'edge', commit, FILE, doc);
      expect(said?.unknown, JSON.stringify(files)).toEqual([expect.stringMatching(/^ntp \(/)]);
    }
  });

  it('a folder that is a link out of the repository is named, and never read (AFD-506)', async () => {
    const outside = mkdtempSync(join(root, 'outside-'));
    writeFileSync(join(outside, 'set_ntp.sh'), '#!/bin/sh\n');
    const dir = mkdtempSync(join(root, 'tree-'));
    mkdirSync(join(dir, 'docs'));
    // A junction needs no right on Windows; elsewhere it is a plain link.
    symlinkSync(outside, join(dir, 'library'), 'junction');
    symlinkSync(outside, join(dir, 'docs', 'more'), 'junction');
    expect(await closeLinksOut(dir)).toEqual(['library']);
    expect(readFileSync(join(outside, 'set_ntp.sh'), 'utf8')).toBe('#!/bin/sh\n');
    expect(readFileSync(join(dir, 'library'), 'utf8')).toMatch(/not followed/);
  });

  it('AFS-510: what a killed server left of a commit it read is removed at the next start', async () => {
    const repo = testRepo({ 'README.md': 'Flows\n' });
    repos.push(repo);
    const branch = execFileSync('git', ['branch', '--show-current'], { cwd: repo.dir })
      .toString()
      .trim();
    const data = mkdtempSync(join(root, 'data-'));
    const options = {
      reposDir: join(data, 'repos'),
      workDir: join(data, 'work'),
      allowLocal: true,
    };
    const git = new Git(options);
    const commit = await git.sync('edge', repo.dir, branch);
    const worktrees = () =>
      execFileSync('git', ['--git-dir', git.mirror('edge'), 'worktree', 'list'])
        .toString()
        .trim()
        .split('\n').length;
    // The server is killed as it reads: this never ends.
    let left = '';
    await new Promise<void>((there) => {
      void git.withFiles('edge', commit, (dir) => {
        left = dir;
        there();
        return new Promise(() => undefined);
      });
    });
    expect(left.startsWith(join(data, 'work', 'edge'))).toBe(true);
    expect(worktrees()).toBe(2);
    const sync = { exclusive: (_id: string, work: () => Promise<unknown>) => work() };
    // The same server leaves what it reads; the next one removes it.
    expect(await new Workdirs(options.workDir, git, sync as never).sweep()).toBe(0);
    const next = new Git(options);
    expect(await new Workdirs(options.workDir, next, sync as never).sweep()).toBe(1);
    expect(existsSync(left)).toBe(false);
    expect(worktrees()).toBe(1);
  });

  it('files that cannot be read leave the step not known', async () => {
    const { git } = await held({ 'README.md': 'Flows\n' });
    const doc = flow(step('apply', { kind: 'role', ref: 'site' }));
    expect(await insideSteps(git, 'edge', 'f'.repeat(40), FILE, doc)).toEqual({
      steps: [],
      unknown: ['apply (its files could not be read)'],
    });
  });

  it.skipIf(process.platform === 'win32')(
    "a link out of the repository is not followed to the server's own files",
    async () => {
      const outside = join(root, 'outside.yml');
      writeFileSync(outside, REAL);
      const { git, commit } = await held({ 'README.md': 'Flows\n' }, (repo) => {
        const run = (args: string[], input?: string) =>
          execFileSync('git', args, { cwd: repo.dir, input }).toString().trim();
        const blob = run(['hash-object', '-w', '--stdin'], outside);
        run(['update-index', '--add', '--cacheinfo', `120000,${blob},roles/site/tasks/main.yml`]);
        run([
          '-c',
          'user.name=Dana Whitfield',
          '-c',
          'user.email=dana@example.net',
          'commit',
          '-qm',
          'Link',
        ]);
        return run(['rev-parse', 'HEAD']);
      });
      const doc = flow(step('apply', { kind: 'role', ref: 'site' }));
      expect(await insideSteps(git, 'edge', commit, FILE, doc)).toEqual({
        steps: [],
        unknown: [
          expect.stringMatching(/^apply \(role site: roles\/site\/tasks\/main\.yml is not/),
        ],
      });
    },
  );
});
