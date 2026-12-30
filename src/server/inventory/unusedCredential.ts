// AFS-569: `afs_credential` is read in workspace inventories only. In a file of the repository it is a
// variable like any other: its hosts connect without that credential, and somebody has to say so.
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { type InventoryFs, readInventory } from '@ansible-flow/core/inventory/files';
import { CREDENTIAL_VAR } from '../inventories/credentials';
import type { Said } from './reads';

const WRITTEN = new RegExp(`(?:^|[\\s{,'"])${CREDENTIAL_VAR}['"]?\\s*[:=]`);

/** Where these files write it: a note for each file, at the first line. */
export function unusedCredentials(files: Iterable<{ path: string; text: string }>): Said[] {
  const out: Said[] = [];
  for (const { path, text } of files) {
    if (!text.includes(CREDENTIAL_VAR)) continue;
    const at = text
      .split('\n')
      .flatMap((l, i) => (/^\s*[#;]/.test(l) || !WRITTEN.test(l.replace(/\s#.*$/, '')) ? [] : [i]));
    if (!at.length) continue;
    out.push({
      file: path,
      line: at[0] as number,
      message: `${CREDENTIAL_VAR} is read in workspace inventories only: in a file of the repository it does nothing${at.length > 1 ? ` (${at.length} lines here have it)` : ''}, and the hosts connect without that credential. Give it to the operation, or use a workspace inventory`,
      goesOn: true,
    });
  }
  return out;
}

const MOST_BYTES = 1024 * 1024;

/** A run's checkout as the inventory's reader sees it; nothing a link leads out of it to. */
function checkoutFs(root: string): InventoryFs {
  const inside = async (path: string) => {
    const [base, at] = await Promise.all([realpath(root), realpath(join(root, path))]);
    return at === base || at.startsWith(base + sep) ? { at, is: await lstat(at) } : undefined;
  };
  const real = (path: string) => inside(path).catch(() => undefined);
  const kind = async (path: string) => {
    const is = (await real(path))?.is;
    return is?.isFile() ? 'file' : is?.isDirectory() ? 'dir' : undefined;
  };
  return {
    kind,
    async read(path) {
      const found = await real(path);
      if (!found?.is.isFile() || found.is.size > MOST_BYTES) return undefined;
      return readFile(found.at, 'utf8').catch(() => undefined);
    },
    async list(path) {
      const found = await real(path);
      if (!found?.is.isDirectory()) return undefined;
      const names = (await readdir(found.at)).sort();
      return Promise.all(
        names.map(async (name) => ({ name, dir: (await kind(`${path}/${name}`)) === 'dir' })),
      );
    },
  };
}

/** The same of a run's checkout, for its output; `inventory` empty: what ansible.cfg names. */
export async function unusedIn(root: string, inventory: string): Promise<string[]> {
  const read = await readInventory(checkoutFs(root), inventory);
  return unusedCredentials([...read.texts, ...read.varFiles]).map(
    (p) => `Note: ${p.file}, line ${p.line + 1}: ${p.message}`,
  );
}
