// The git layer against real repositories on this machine.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Git, GitError, gitReason, gitUrlProblem, refProblem } from '../../src/server/projects/git';
import { type TestRepo, testRepo } from './helpers/repo';

describe('which addresses the server fetches from', () => {
  it('https, ssh and git@host:path', () => {
    for (const url of [
      'https://git.example.net/network/flows.git',
      'ssh://git@git.example.net:2222/network/flows.git',
      'git@git.example.net:network/flows.git',
      // AFS-498: a path from the host's root, as git takes it.
      'git@git.example.net:/srv/git/flows.git',
    ])
      expect(gitUrlProblem(url, false), url).toBeUndefined();
  });

  it('never a password in the address, plain http, or something that reads as an option', () => {
    expect(gitUrlProblem('https://dana:s3cret@git.example.net/flows.git', false)).toMatch(
      /password/,
    );
    expect(gitUrlProblem('http://git.example.net/flows.git', false)).toMatch(/https or ssh/);
    expect(gitUrlProblem('--upload-pack=touch /tmp/x', false)).toBeTruthy();
    expect(gitUrlProblem('-oProxyCommand=x', false)).toMatch(/dash/);
    expect(gitUrlProblem('ext::sh -c whoami', false)).toBeTruthy();
    expect(gitUrlProblem('', false)).toBeTruthy();
    expect(gitUrlProblem('git.example.net/flows', false)).toBeTruthy();
  });

  it('a folder of this machine only when the settings allow it', () => {
    const folder = process.platform === 'win32' ? 'C:\\repos\\flows' : '/srv/repos/flows';
    expect(gitUrlProblem(folder, false)).toMatch(/AFS_GIT_LOCAL/);
    expect(gitUrlProblem(folder, true)).toBeUndefined();
    expect(gitUrlProblem('file:///srv/repos/flows', false)).toMatch(/AFS_GIT_LOCAL/);
    expect(gitUrlProblem('file:///srv/repos/flows', true)).toBeUndefined();
  });

  it('a branch name is a name, not an option or a range', () => {
    for (const ref of ['main', 'release/2026.11', 'feature_x-1'])
      expect(refProblem(ref)).toBeUndefined();
    for (const ref of ['', '-x', 'a..b', 'a b', 'main^{commit}', 'x.lock', 'a//b', 'a/'])
      expect(refProblem(ref), ref).toBeTruthy();
  });
});

describe('a mirror of a repository', () => {
  const reposDir = mkdtempSync(join(tmpdir(), 'afs-mirrors-'));
  const git = new Git({ reposDir, allowLocal: true });
  let repo: TestRepo;
  let first: string;

  beforeAll(() => {
    repo = testRepo({
      'README.md': 'Network automation\n',
      'flows/os-upgrade/os-upgrade.flow.yaml': 'schema_version: 2\r\nflow: {}\r\n',
      'inventory/lab.ini': '[edge]\nsw01\n',
    });
    first = repo.commit({}, 'Nothing new');
  });
  afterAll(() => {
    repo.remove();
    rmSync(reposDir, { recursive: true, force: true });
  });

  it('is made at the first look and says which commit the branch is at', async () => {
    expect(await git.sync('p1', repo.dir, 'main')).toBe(first);
    expect(existsSync(join(git.mirror('p1'), 'HEAD'))).toBe(true);
    expect(await git.branches('p1')).toEqual(['main']);
  });

  it('lists the files of a commit and reads one byte for byte', async () => {
    expect(await git.files('p1', first)).toEqual([
      'README.md',
      'flows/os-upgrade/os-upgrade.flow.yaml',
      'inventory/lab.ini',
    ]);
    const flow = await git.read('p1', first, 'flows/os-upgrade/os-upgrade.flow.yaml');
    // The line ends are the file's own.
    expect(flow?.toString('utf8')).toBe('schema_version: 2\r\nflow: {}\r\n');
    expect(await git.read('p1', first, 'no/such/file')).toBeUndefined();
    await expect(git.read('p1', first, '../outside')).rejects.toBeInstanceOf(GitError);
    await expect(git.read('p1', 'main', 'README.md')).rejects.toThrow(/Not a commit/);
    expect(await git.commitInfo('p1', first)).toMatchObject({
      author: 'Dana Whitfield',
      subject: 'Nothing new',
    });
  });

  it('follows new commits, new branches and deleted branches', async () => {
    const second = repo.commit({ 'README.md': 'Network automation, edited\n' }, 'Edit');
    expect(await git.sync('p1', repo.dir, 'main')).toBe(second);
    // The commit before is still readable: a run that pinned it can be read later.
    expect((await git.read('p1', first, 'README.md'))?.toString()).toBe('Network automation\n');
    expect((await git.read('p1', second, 'README.md'))?.toString()).toBe(
      'Network automation, edited\n',
    );

    repo.branch('staging');
    const staged = repo.commit({ 'staging.txt': 'x\n' }, 'On staging');
    repo.checkout('main');
    expect(await git.sync('p1', repo.dir, 'staging')).toBe(staged);
    expect(await git.branches('p1')).toEqual(['main', 'staging']);

    repo.deleteBranch('staging');
    await expect(git.sync('p1', repo.dir, 'staging')).rejects.toThrow(
      /no branch staging \(it has main\)/,
    );
    expect(await git.branches('p1')).toEqual(['main']);
  });

  it('says why a source cannot be read, without waiting for anyone to type', async () => {
    const missing = join(reposDir, 'not-a-repository');
    await expect(git.sync('p2', missing, 'main')).rejects.toBeInstanceOf(GitError);
    // An address the settings do not allow is refused before git is asked.
    const strict = new Git({ reposDir, allowLocal: false });
    await expect(strict.sync('p3', repo.dir, 'main')).rejects.toThrow(/AFS_GIT_LOCAL/);
    await expect(git.sync('p4', '--upload-pack=x', 'main')).rejects.toThrow(/dash/);
    await expect(git.sync('../p5', repo.dir, 'main')).rejects.toThrow(/Not a project id/);
  });

  it('goes to an https source by the proxy, and round it to a host in NO_PROXY', async () => {
    const asked: string[] = [];
    const proxy = createServer();
    proxy.on('connect', (request, socket) => {
      asked.push(String(request.url));
      socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    });
    await new Promise<void>((done) => proxy.listen(0, '127.0.0.1', done));
    // Nothing answers there: whether the proxy is asked for it is what counts.
    const url = 'https://127.0.0.1:1/net/flows.git';
    try {
      vi.stubEnv('no_proxy', '');
      vi.stubEnv('NO_PROXY', '');
      vi.stubEnv('HTTPS_PROXY', `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`);
      await expect(git.sync('p6', url, 'main')).rejects.toBeInstanceOf(GitError);
      expect(asked).toEqual(['127.0.0.1:1']);
      vi.stubEnv('NO_PROXY', '.example.com,127.0.0.1');
      await expect(git.sync('p6', url, 'main')).rejects.toBeInstanceOf(GitError);
      expect(asked).toEqual(['127.0.0.1:1']);
    } finally {
      vi.unstubAllEnvs();
      proxy.closeAllConnections();
      proxy.close();
    }
  });

  it('does not use the settings of the machine or its user', async () => {
    // The file git is pointed at instead of them is empty.
    expect(readFileSync(join(reposDir, 'gitconfig'), 'utf8')).toBe('');
  });
});

describe('a change the Git host refuses', () => {
  const root = mkdtempSync(join(tmpdir(), 'afs-refused-'));
  const git = new Git({ reposDir: join(root, 'repos'), allowLocal: true });
  const seed = testRepo();
  afterAll(() => {
    seed.remove();
    rmSync(root, { recursive: true, force: true });
  });

  it("is refused with the host's own reason, and without what the server signed in with", async () => {
    const source = join(root, 'source.git');
    execFileSync('git', ['clone', '--quiet', '--bare', seed.dir, source]);
    writeFileSync(
      join(source, 'hooks', 'pre-receive'),
      `#!/bin/sh
echo "====================" >&2
echo >&2
echo "ERROR: You are not allowed to push code to protected branches (as t0ken-of-dana)." >&2
exit 1
`,
      { mode: 0o755 },
    );
    const old = await git.sync('p1', source, 'main');
    const author = { name: 'Dana Whitfield', email: 'dana@example.net' };
    const commit = await git.commitFile('p1', {
      parent: old,
      path: 'a.txt',
      text: 'a\n',
      author,
      message: 'Add a.txt',
    });
    const auth = { username: 'dana', password: 't0ken-of-dana' };
    const why =
      'The Git host refused the change: You are not allowed to push code to protected branches (as ********).';
    const failed = await git
      .publish('p1', 'main', old, commit, { url: source, auth })
      .catch((e: GitError) => e);
    expect(failed).toBeInstanceOf(GitError);
    expect((failed as GitError).message).toBe(why);
    expect((failed as GitError).detail).not.toContain('t0ken-of-dana');
    // A new branch too, and nothing of either is kept here.
    await expect(
      git.setBranch('p1', 'try/idea', { commit: old }, { url: source, auth }),
    ).rejects.toThrow(why);
    expect(await git.branches('p1')).toEqual(['main']);
    expect(await git.resolve('p1', 'main')).toBe(old);

    // The source moved on: no refusal by a rule, and said so.
    rmSync(join(source, 'hooks', 'pre-receive'));
    const direct = join(root, 'direct');
    execFileSync('git', ['clone', '--quiet', source, direct]);
    const as = ['-c', 'user.name=Dana Whitfield', '-c', 'user.email=dana@example.net'];
    execFileSync('git', [...as, 'commit', '--quiet', '--allow-empty', '-m', 'x'], { cwd: direct });
    execFileSync('git', ['push', '--quiet', 'origin', 'main'], { cwd: direct, stdio: 'ignore' });
    await expect(git.publish('p1', 'main', old, commit, { url: source })).rejects.toThrow(
      /^The branch has moved at the Git host meanwhile/,
    );
    // AFS-597: the branch is gone there: trying again never helps.
    execFileSync('git', ['update-ref', '-d', 'refs/heads/main'], { cwd: source });
    await expect(git.publish('p1', 'main', old, commit, { url: source })).rejects.toThrow(
      /^The Git host has no branch main now/,
    );
  });

  it('AFS-584: names a branch as it is, also where the short name could be another', async () => {
    const git = new Git({ reposDir: join(root, 'ambiguous'), allowLocal: true });
    const repo = testRepo({ 'a.txt': 'a\n' });
    await git.ensure('p1', 'main');
    await git.fetch('p1', repo.dir);
    const cwd = git.mirror('p1');
    const commit = await git.resolve('p1', 'main');
    for (const ref of ['refs/heads/HEAD', 'refs/heads/x', 'refs/heads/heads/x', 'refs/tags/x'])
      execFileSync('git', ['update-ref', ref, commit], { cwd });
    expect([...(await git.refs('p1')).keys()].sort()).toEqual(['HEAD', 'heads/x', 'main', 'x']);
    repo.remove();
  });

  it('is told in the words of the hosts people use', () => {
    const refused = (remote: string[], end: string[]) =>
      gitReason([...remote.map((l) => `remote: ${l}        `), ...end].join('\n'));
    const declined = (why: string) => [
      'To ssh://git.example.net/network/flows.git',
      ` ! [remote rejected] 1f2e3d4 -> main (${why})`,
      "error: failed to push some refs to 'ssh://git.example.net/network/flows.git'",
    ];
    expect(
      refused(
        [
          'error: GH006: Protected branch update failed for refs/heads/main.',
          'error: Changes must be made through a pull request.',
        ],
        declined('protected branch hook declined'),
      ),
    ).toBe(
      'The Git host refused the change: GH006: Protected branch update failed for refs/heads/main. Changes must be made through a pull request.',
    );
    // A host that gives its reason in the refusal only.
    expect(refused([], declined('deny updating a hidden ref'))).toBe(
      'The Git host refused the change: deny updating a hidden ref',
    );
    expect(
      refused(
        ['Permission to network/flows.git denied to dana.'],
        [
          "fatal: unable to access 'https://git.example.net/network/flows.git/': The requested URL returned error: 403",
        ],
      ),
    ).toBe('The Git host refused the request: Permission to network/flows.git denied to dana.');
    // Gitea ends its reason with an empty "error:".
    expect(refused(['Gitea: Not allowed to push', 'error:'], declined('hook declined'))).toBe(
      'The Git host refused the change: Gitea: Not allowed to push',
    );
    // AFS-597: another push landed in the same second.
    expect(
      refused(
        ["error: cannot lock ref 'refs/heads/main': is at 1f2e3d4c but expected 9a8b7c6d"],
        declined('failed to update ref'),
      ),
    ).toMatch(/^The branch has moved at the Git host meanwhile/);
    // A proxy that takes no request of this size, and one that cut it off.
    const cut = (why: string) => [
      `error: RPC failed; ${why}`,
      'send-pack: unexpected disconnect while reading sideband packet',
      'fatal: the remote end hung up unexpectedly',
    ];
    expect(refused([], cut('HTTP 413 curl 22 The requested URL returned error: 413'))).toMatch(
      /refused the change because it is too large \(HTTP 413\)/,
    );
    expect(refused([], cut('curl 55 Send failure: Connection was reset'))).toBe(
      'The Git host did not take the request: RPC failed; curl 55 Send failure: Connection was reset',
    );
    // Long words are cut, and a host's colours are not shown.
    const long = refused(['\u001b[31mNo\u001b[0m', 'x'.repeat(2000)], declined('hook declined'));
    expect(long).toMatch(/^The Git host refused the change: No x+…$/);
    expect(long.length).toBeLessThan(600);
  });
});
