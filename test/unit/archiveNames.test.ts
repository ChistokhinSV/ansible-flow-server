// AFS-367 (R3E2-6): the Files page reads what an archive holds when it is picked: its files are
// named in the change list, and a path outside the project is refused then, as the server would.
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { archiveNames, outsidePath, tarNames, zipNames } from '../../src/web/archiveNames';
import { zipOf } from '../fixtures/zipOf';

/** A tar of empty files and folders (a folder's name ends in /). */
function tarOf(names: string[]): Uint8Array {
  const blocks: Uint8Array[] = [];
  for (const name of names) {
    const header = new Uint8Array(512);
    header.set(new TextEncoder().encode(name), 0);
    header.set(new TextEncoder().encode('00000000000'), 124);
    header[156] = (name.endsWith('/') ? '5' : '0').charCodeAt(0);
    blocks.push(header);
  }
  blocks.push(new Uint8Array(1024));
  const all = new Uint8Array(blocks.reduce((n, b) => n + b.length, 0));
  let at = 0;
  for (const b of blocks) {
    all.set(b, at);
    at += b.length;
  }
  return all;
}

describe('the names in an archive', () => {
  it('reads a zip and a tar.gz, folders left out', async () => {
    expect(zipNames(zipOf(['roles/', 'roles/a.yml']))).toEqual(['roles/', 'roles/a.yml']);
    expect(tarNames(tarOf(['site/', 'site/play.yml']))).toEqual(['site/play.yml']);
    expect(await archiveNames(zipOf(['roles/', 'roles/a.yml', 'roles/b.yml']))).toEqual([
      'roles/a.yml',
      'roles/b.yml',
    ]);
    expect(await archiveNames(new Uint8Array(gzipSync(tarOf(['site/', 'site/play.yml']))))).toEqual(
      ['site/play.yml'],
    );
    // Not an archive the page can read: the server says at Save.
    expect(await archiveNames(new TextEncoder().encode('zip'))).toBeUndefined();
  });

  it('refuses a path outside the project, as the server does', async () => {
    await expect(archiveNames(zipOf(['ok.yml', '../evil.yml']))).rejects.toThrow(
      /path outside the project: "\.\.\/evil\.yml"/,
    );
    await expect(archiveNames(zipOf(['/etc/hosts']))).rejects.toThrow(/outside/);
    await expect(archiveNames(zipOf(['C:/x.yml']))).rejects.toThrow(/outside/);
    await expect(archiveNames(zipOf(['repo/.git/config']))).rejects.toThrow(/\.git folder/);
    expect(outsidePath('./site/play.yml')).toBeUndefined();
  });
});
