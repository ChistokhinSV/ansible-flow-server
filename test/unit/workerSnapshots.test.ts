// AFS-335: a worker's run folder (the commit's files) is mounted into the run's container, which
// runs as the image's own user, not as the worker: it must be able to enter and read it. Found by
// workerContainersDocker.test.ts (Permission denied: '/work'). File modes are POSIX only.
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import * as tar from 'tar';
import { afterAll, describe, expect, it } from 'vitest';
import { Snapshots } from '../../src/server/worker/snapshots';

describe.skipIf(process.platform === 'win32')("a worker's run folders", () => {
  const root = mkdtempSync(join(tmpdir(), 'afs-snapshots-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("are open to the run's container, inside a work folder that stays the worker's", async () => {
    const files = join(root, 'files');
    mkdirSync(join(files, 'flows'), { recursive: true });
    writeFileSync(join(files, 'flows', 'hello.flow.yaml'), 'flow: {}\n');
    const data = join(root, 'data');
    const snapshots = new Snapshots(data, 10 * 1024 * 1024);
    await snapshots.sweep();
    const work = await snapshots.workdir('p1', 'c1', 'r1', (file) =>
      tar.create({ gzip: true, file, cwd: files }, ['flows']),
    );
    expect(statSync(work.dir).mode & 0o777).toBe(0o755);
    expect(statSync(join(work.dir, 'flows', 'hello.flow.yaml')).mode & 0o004).toBe(0o004);
    expect(statSync(join(data, 'work')).mode & 0o777).toBe(0o700);
    await work.release();
  });

  it('AFS-529: hold the links of the repository as a checkout does, and write nothing through one', async () => {
    const files = join(root, 'linked');
    const outside = join(root, 'outside');
    mkdirSync(join(files, 'inventory'), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(files, 'site.yml'), '[]\n');
    symlinkSync('/etc/ansible/hosts', join(files, 'inventory', 'hosts'));
    symlinkSync('../../shared/roles', join(files, 'roles'));
    symlinkSync('site.yml', join(files, 'main.yml'));
    const snapshots = new Snapshots(join(root, 'data-links'), 10 * 1024 * 1024);
    await snapshots.sweep();
    const work = await snapshots.workdir('p1', 'c1', 'r1', (file) =>
      tar.create({ gzip: true, file, cwd: files }, ['.']),
    );
    expect(readlinkSync(join(work.dir, 'inventory', 'hosts'))).toBe('/etc/ansible/hosts');
    expect(readlinkSync(join(work.dir, 'roles'))).toBe('../../shared/roles');
    expect(statSync(join(work.dir, 'main.yml')).size).toBe(3);
    await work.release();

    // An archive that puts a file under a link's name: never outside the folder.
    const first = join(root, 'first');
    const second = join(root, 'second');
    mkdirSync(first);
    mkdirSync(join(second, 'out'), { recursive: true });
    symlinkSync(outside, join(first, 'out'));
    writeFileSync(join(second, 'out', 'planted'), 'x');
    const made = snapshots.workdir('p1', 'c2', 'r2', async (file) => {
      const plain = `${file}.tar`;
      await tar.create({ file: plain, cwd: first }, ['out']);
      await tar.update({ file: plain, cwd: second }, ['out/planted']);
      await pipeline(createReadStream(plain), createGzip(), createWriteStream(file));
    });
    await expect(made).rejects.toThrow();
    expect(readdirSync(outside)).toEqual([]);
    expect(existsSync(join(root, 'data-links', 'work', 'run-r2'))).toBe(false);

    // A broken archive is still an error.
    await expect(
      snapshots.workdir('p1', 'c3', 'r3', async (file) => writeFileSync(file, 'not an archive')),
    ).rejects.toThrow();
  });
});
