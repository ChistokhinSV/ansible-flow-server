// AFS-573: a file of the commit that was not read is not the same as no file: a device scope names it
// and refuses. The commit is made of plumbing, so a link is one on every system.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { commitReader, readInventoryVars } from '../../src/server/launch/reading';
import { Git } from '../../src/server/projects/git';
import { followLinks } from '../../src/server/projects/links';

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
  it('a host is the one Ansible names, with a port or in quotes too (AFS-569)', async () => {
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

  it('an INI value is read with its escapes too, as Ansible reads it (AFS-573)', async () => {
    const quoted = `alt="{{ '\\\\'' ~ ip ~ '\\\\'' }}"`;
    const { project, commit, tree } = await commitOf({
      'hosts.ini': `${INI}[edge:vars]\n${quoted}\nhex="\\x7b{ ip }}"\n`,
    });
    const from = { inventory: 'hosts.ini' };
    const { defs } = await readInventoryVars(git, project, commit, tree, from, NAMES);
    expect(defs.alt?.map((d) => d.template)).toContain(`"{{ '\\'' ~ ip ~ '\\'' }}"`);
    expect(defs.hex?.map((d) => d.template)).toContain('"{{ ip }}"');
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

  it('reads those beside a playbook, and beside a role when ansible.cfg says so (AFS-573)', async () => {
    const files = {
      'hosts.ini': `${INI}\n[site:children]\nedge\n\n[site:vars]\ntz=utc\n`,
      'pb/group_vars/edge.yml': 'a: 1\n',
      'pb/host_vars/fw-01/x.yml': 'b: 1\n',
      'other/group_vars/all.yml': 'c: 1\n',
      'roles/r/tasks/group_vars/all.yml': 'd: 1\n',
    };
    const read = async (more: Record<string, string>, dirs: string[]) => {
      const { project, commit, tree } = await commitOf({ ...files, ...more });
      const from = { inventory: 'hosts.ini' };
      const got = await readInventoryVars(git, project, commit, tree, from, NAMES, dirs);
      // The same commit, asked for without them, is another reading.
      const none = await readInventoryVars(git, project, commit, tree, from, NAMES);
      return { ...got, names: Object.keys(got.defs).sort().join(), none: Object.keys(none.defs) };
    };
    const got = await read({}, ['pb', '.']);
    expect(got.names).toBe('a,b,tz');
    expect(got.none).toEqual(['tz']);
    expect(got.defs.a?.[0]?.scope).toEqual({ kind: 'group', group: 'edge' });
    expect(got.defs.tz?.[0]?.scope).toEqual({ kind: 'group', group: 'site' });
    expect(got.parents).toEqual({ edge: ['site'] });
    const root = (v: string) => ({ 'ansible.cfg': `[defaults]\nplaybook_vars_root = ${v}\n` });
    expect((await read(root('top'), ['pb'])).names).toBe('a,b,tz');
    expect((await read(root('all'), ['pb'])).names).toBe('a,b,c,d,tz');
  });

  it('a file that is there and was not read is named', async () => {
    const big = `a: ${'x'.repeat(300_000)}\n`;
    expect(await unread({ 'group_vars/all.yml': big })).toEqual([
      expect.stringMatching(/^group_vars\/all\.yml is too large/),
    ]);
    expect(await unread({ 'host_vars/fw-01.yml': big })).toEqual([
      expect.stringMatching(/^host_vars\/fw-01\.yml is too large/),
    ]);
    expect(await unread({ 'group_vars/all.yml': Buffer.from([0x61, 0x3a, 0xff, 0xfe]) })).toEqual([
      'group_vars/all.yml is not UTF-8 text',
    ]);
    expect(await unread({ 'group_vars/all.yml': 'a: [1\n' })).toEqual([
      'group_vars/all.yml is not YAML that can be read',
    ]);
  });

  it('follows a link inside the repository, wherever it stands in the path (AFS-573)', async () => {
    const evil = "ansible_host: '{{ where }}'\n";
    const prod = 'inventories/prod';
    for (const files of [
      { 'group_vars/edge.yml': 'link:../shared.yml', 'shared.yml': evil },
      { group_vars: 'link:shared', 'shared/all.yml': evil },
      { [`${prod}/group_vars`]: 'link:../../group_vars', 'group_vars/all.yml': evil },
      { [`${prod}/group_vars/all/00.yml`]: 'link:../../../../shared.yml', 'shared.yml': evil },
      { [`${prod}/host_vars/fw-01`]: 'link:../../../per/fw-01', 'per/fw-01/net.yml': evil },
      // `..` is of the folder the link leads to, not of the path as it is written.
      {
        'group_vars/all': 'link:../deep/in/side',
        'deep/in/side/x.yml': 'link:../y.yml',
        'deep/in/y.yml': evil,
      },
    ] as Record<string, string>[]) {
      const at = `${prod}/hosts.ini`;
      const { project, commit, tree } = await commitOf({ [at]: INI, ...files });
      const from = { inventory: at };
      const got = await readInventoryVars(git, project, commit, tree, from, NAMES);
      expect(got.unread, JSON.stringify(files)).toEqual([]);
      expect(got.defs.ansible_host?.[0], JSON.stringify(files)).toMatchObject({
        template: '{{ where }}',
      });
    }
    const { project, commit, tree } = await commitOf({
      'inv/hosts': 'link:../real/hosts.ini',
      'real/hosts.ini': `${INI}[edge:vars]\nsite=north\n`,
    });
    const from = { inventory: 'inv/hosts' };
    const got = await readInventoryVars(git, project, commit, tree, from, NAMES);
    expect(got).toMatchObject({ unread: [], defs: { site: [{ value: 'north' }] } });
    // Many small commits: slow where a process is.
  }, 120_000);

  it('a link that leaves the repository, or leads nowhere or in a circle, is refused', async () => {
    const is = (path: string, why: string) => [`${path} is a link that ${why}`];
    const file = 'group_vars/edge.yml';
    for (const [to, why] of [
      ['/etc/ansible/all.yml', 'leads out of the repository'],
      ['../../outside.yml', 'leads out of the repository'],
      ['../none.yml', 'leads to nothing in the repository'],
      ['edge.yml', 'leads in a circle'],
    ] as const)
      expect(await unread({ [file]: `link:${to}` })).toEqual(is(file, why));
    expect(await unread({ [file]: 'link:all.yml', 'group_vars/all.yml': 'link:edge.yml' })).toEqual(
      expect.arrayContaining(is(file, 'leads in a circle')),
    );
    expect(await unread({ group_vars: 'link:/srv/vars' })).toEqual(
      is('group_vars', 'leads out of the repository'),
    );
    expect(
      await unread({ 'group_vars/all/up': 'link:..', 'group_vars/all/a.yml': 'a: 1\n' }),
    ).toEqual(expect.arrayContaining([expect.stringMatching(/leads in a circle$/)]));
  });

  it('an inventory that is a link, too large or outside the repository is named', async () => {
    expect((await unread({ 'inv/a.ini': 'link:/srv/hosts.ini' }, 'inv/a.ini'))[0]).toMatch(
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
  const all = await followLinks(git, project, tree);
  const read = commitReader(all, project, commit);
  expect(await read('roles/backup/tasks/main.yml')).toContain('ping');
  expect(await read('roles/none/tasks/main.yml')).toBeUndefined();
  expect(await read('roles/linked/tasks/main.yml')).toContain('ping');
  expect(all.tree.map((e) => e.path)).toContain('roles/linked/tasks/main.yml');
  expect(await read('roles/away/tasks/main.yml')).toEqual({
    unread: 'roles/away is a link that leads out of the repository',
  });
});
