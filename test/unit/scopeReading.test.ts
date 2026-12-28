// R2T2-5: a file of the commit that was not read is not the same as no file: a device scope names it
// and refuses. The commit is made of plumbing, so a link is one on every system.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { commitReader, readInventoryVars } from '../../src/server/launch/reading';
import { Git } from '../../src/server/projects/git';

const root = mkdtempSync(join(tmpdir(), 'afs-scope-reading-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const repo = join(root, 'repo');
const sh = (args: string[], input?: string | Buffer) =>
  execFileSync('git', args, {
    cwd: repo,
    ...(input !== undefined ? { input } : {}),
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Dana Whitfield',
      GIT_AUTHOR_EMAIL: 'dana@example.com',
      GIT_COMMITTER_NAME: 'Dana Whitfield',
      GIT_COMMITTER_EMAIL: 'dana@example.com',
    },
  })
    .toString()
    .trim();

const git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
const INI = '[edge]\nfw-01\nfw-02\n';
const NAMES = { hosts: ['fw-01', 'fw-02'], groups: { edge: { parents: [], hosts: ['fw-01'] } } };

/** A commit of these files; `link:` makes one a link to the rest of its text. */
let made = 0;
const commitOf = async (files: Record<string, string | Buffer>) => {
  sh(['read-tree', '--empty']);
  for (const [path, body] of Object.entries(files)) {
    const link = typeof body === 'string' && body.startsWith('link:');
    const object = sh(['hash-object', '-w', '--stdin'], link ? body.slice(5) : body);
    sh(['update-index', '--add', '--cacheinfo', `${link ? '120000' : '100644'},${object},${path}`]);
  }
  const commit = sh(['commit-tree', sh(['write-tree']), '-m', 'Files']);
  sh(['update-ref', 'refs/heads/main', commit]);
  const project = `p${made++}`;
  await git.sync(project, repo, 'main');
  return { project, commit, tree: await git.tree(project, commit) };
};
const unread = async (files: Record<string, string | Buffer>, inventory = 'hosts.ini') => {
  const { project, commit, tree } = await commitOf({ 'hosts.ini': INI, ...files });
  return (await readInventoryVars(git, project, commit, tree, { inventory }, NAMES)).unread;
};

beforeAll(() => {
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
});

describe('the variables of an inventory, for a device scope', () => {
  it('a host is the one Ansible names, with a port or in quotes too (R2T5-4)', async () => {
    const ini = '[edge]\nlocalhost:22 ansible_host=192.0.2.7\n"fw-01" ansible_host=192.0.2.8\n';
    const yaml = 'edge:\n  hosts:\n    "[::1]:22": { ansible_host: 192.0.2.9 }\n';
    const { project, commit, tree } = await commitOf({ 'inv/a': ini, 'inv/b.yml': yaml });
    const { defs } = await readInventoryVars(
      git,
      project,
      commit,
      tree,
      { inventory: 'inv' },
      NAMES,
    );
    expect(defs.ansible_host?.map((d) => d.scope.host)).toEqual(['localhost', 'fw-01', '::1']);
  });

  it('ordinary files are read, whole, and nothing is refused', async () => {
    const { project, commit, tree } = await commitOf({
      'hosts.ini': `${INI}\n[edge:vars]\nansible_user=ops\n`,
      'group_vars/all.yml': 'site: north\n',
      'group_vars/edge/net.yml': `note: ${'x'.repeat(5000)}\nansible_host: '{{ where }}'\n`,
      'group_vars/edge/secret.yml': '$ANSIBLE_VAULT;1.1;AES256\n3132\n',
      'host_vars/fw-01.yml': 'mtu: 9000\n',
      'group_vars/README.md': '# How: to {{ write',
      'docs/big.bin': Buffer.alloc(400_000, 0xff),
    });
    const got = await readInventoryVars(
      git,
      project,
      commit,
      tree,
      { inventory: 'hosts.ini' },
      NAMES,
    );
    expect(got.unread).toEqual([]);
    expect(got.defs.ansible_host?.[0]).toMatchObject({ template: '{{ where }}' });
    expect(Object.keys(got.defs)).toEqual(expect.arrayContaining(['ansible_user', 'site', 'mtu']));
  });

  it('a file that is there and was not read is named', async () => {
    const big = `a: ${'x'.repeat(300_000)}\n`;
    expect(await unread({ 'group_vars/all.yml': big })).toEqual([
      expect.stringMatching(/^group_vars\/all\.yml is too large/),
    ]);
    expect(await unread({ 'host_vars/fw-01.yml': big })).toEqual([
      expect.stringMatching(/^host_vars\/fw-01\.yml is too large/),
    ]);
    expect(
      await unread({ 'group_vars/edge.yml': 'link:../shared.yml', 'shared.yml': 'a: 1\n' }),
    ).toEqual(['group_vars/edge.yml is a link, which is not followed']);
    expect(await unread({ group_vars: 'link:shared', 'shared/all.yml': 'a: 1\n' })).toEqual([
      'group_vars is a link, which is not followed',
    ]);
    expect(await unread({ 'group_vars/all.yml': Buffer.from([0x61, 0x3a, 0xff, 0xfe]) })).toEqual([
      'group_vars/all.yml is not UTF-8 text',
    ]);
    expect(await unread({ 'group_vars/all.yml': 'a: [1\n' })).toEqual([
      'group_vars/all.yml is not YAML that can be read',
    ]);
  });

  it('an inventory that is a link, too large or outside the repository is named', async () => {
    expect((await unread({ 'inv/a.ini': 'link:../hosts.ini' }, 'inv/a.ini'))[0]).toMatch(
      /inv\/a\.ini/,
    );
    expect((await unread({ 'big.ini': `${INI}# ${'x'.repeat(300_000)}\n` }, 'big.ini'))[0]).toMatch(
      /big\.ini is too large/,
    );
  });
});

it('a role or task file: not there, not read, or behind a link', async () => {
  const { project, commit, tree } = await commitOf({
    'roles/backup/tasks/main.yml': '- ansible.builtin.ping:\n',
    'roles/linked': 'link:backup',
    'roles/away': 'link:/srv/roles/away',
  });
  const scoped = commitReader(git, project, commit, tree);
  expect(await scoped('roles/backup/tasks/main.yml')).toContain('ping');
  expect(await scoped('roles/none/tasks/main.yml')).toBeUndefined();
  expect(await scoped('roles/linked/tasks/main.yml')).toEqual({
    unread: 'roles/linked is a link, which is not followed',
  });
  // No scope: a link inside the repository is what it leads to, as Ansible follows it.
  const open = commitReader(git, project, commit, tree, { follow: true });
  expect(await open('roles/linked/tasks/main.yml')).toContain('ping');
  expect(await open('roles/away/tasks/main.yml')).toMatchObject({ unread: expect.any(String) });
});
