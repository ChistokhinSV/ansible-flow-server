// AFS-393: an image's collection roles are read in the image once and kept beside its catalog; a
// failure is kept until Rebuild, so an open role picker does not start a container each time.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createLogger } from '../../src/server/log';
import { ModuleCatalogs } from '../../src/server/runs/catalogs';
import type { Engine } from '../../src/server/runs/executor';

const IMAGE = 'registry.example.com/afd-ee:2.19';
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function catalogs(engine: () => Engine | undefined) {
  const dir = mkdtempSync(join(tmpdir(), 'afs-roles-'));
  dirs.push(dir);
  const log = createLogger({ level: 'error', format: 'json', write: () => undefined });
  return { dir, c: new ModuleCatalogs({ engine, probeDir: dir, dir, labels: () => [], log }) };
}

describe("an image's collection roles", () => {
  it('are read from the kept list without a container', async () => {
    const { dir, c } = catalogs(() => undefined);
    const folder = join(dir, createHash('sha256').update(IMAGE).digest('hex').slice(0, 24));
    mkdirSync(folder, { recursive: true });
    const role = { name: 'acme.network.baseline', path: '/x', entry_points: {}, tasks: ['main'] };
    writeFileSync(join(folder, 'roles-1.json'), JSON.stringify([role]));
    expect(await c.collectionRoles(IMAGE)).toEqual([role]);
  });

  it('a failure is kept until Rebuild', async () => {
    let asked = 0;
    const { c } = catalogs(() => {
      asked += 1;
      return undefined;
    });
    await expect(c.collectionRoles(IMAGE)).rejects.toThrow('No container engine');
    await expect(c.collectionRoles(IMAGE)).rejects.toThrow('No container engine');
    expect(asked).toBe(1);
    c.retry(IMAGE);
    await expect(c.collectionRoles(IMAGE)).rejects.toThrow('No container engine');
    expect(asked).toBe(2);
  });
});
