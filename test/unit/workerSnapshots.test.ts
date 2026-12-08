// AFS-335: a worker's run folder (the commit's files) is mounted into the run's container, which
// runs as the image's own user, not as the worker: it must be able to enter and read it. Found by
// workerContainersDocker.test.ts (Permission denied: '/work'). File modes are POSIX only.
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
});
