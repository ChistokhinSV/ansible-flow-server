// AFS-569: the files of a commit as the designer's inventory code reads them. A link is what it leads
// to inside the repository, as in a run's checkout. A file that is there and is not read keeps the
// reason, so that a page never says "there is nothing" of what a run would find.
import posix from 'node:path/posix';
import type { InventoryFs } from '@ansible-flow/core/inventory/files';

export interface RepoFs extends InventoryFs {
  /** Why a file that is there was not read, in words that name it. Asked after `read`. */
  why(path: string): string | undefined;
}

export const LINK = '120000';
const HOPS = 40;
const VARS = /(^|\/)(host|group)_vars\//;
const isVault = (text: string) => /^\s*\$ANSIBLE_VAULT;/.test(text);
const size = (bytes: number) =>
  bytes >= 1024 * 1024 ? `${bytes / 1024 / 1024} MB` : `${bytes / 1024} KB`;

/** ansible.cfg without what Ansible drops of a line: a comment that begins with a blank and `;`. */
export const cfgText = (text: string): string => text.replace(/^(\s*[^\s#;].*?)[ \t]+;.*$/gm, '$1');

/** Where a path leads when a link is on its way; as given when none is; or why nowhere. */
export function linkReader(
  modeOf: (path: string) => string | undefined,
  target: (link: string) => Promise<string | undefined>,
): (path: string) => Promise<{ path: string } | { why: string }> {
  return async (given) => {
    let path = given;
    for (let hop = 0; hop <= HOPS; hop++) {
      const parts = path.split('/');
      const n = parts.findIndex((_, i) => modeOf(parts.slice(0, i + 1).join('/')) === LINK);
      if (n < 0) return { path };
      const link = parts.slice(0, n + 1).join('/');
      const to = await target(link);
      if (to === undefined) return { why: `${link} is a link that could not be read` };
      const next = posix.join(posix.dirname(link), to, ...parts.slice(n + 1));
      if (to.startsWith('/') || next === '..' || next.startsWith('../'))
        return { why: `${link} is a link that leads out of the repository` };
      path = next === '.' ? '' : next.replace(/\/+$/, '');
    }
    return { why: `${given} is a link that leads to itself` };
  };
}

export function repoFs(
  entries: Iterable<readonly [path: string, entry: { mode: string; size: number }]>,
  /** The text of a file (no link), or of a link: where it leads. */
  text: (path: string) => Promise<string | undefined>,
  most: number,
): RepoFs {
  const files = new Map(entries);
  const dirs = new Map<string, Set<string>>([['', new Set()]]);
  for (const path of files.keys()) {
    const parts = path.split('/');
    for (let i = 0; i < parts.length; i++) {
      const dir = parts.slice(0, i).join('/');
      const names = dirs.get(dir) ?? new Set();
      names.add(parts[i] as string);
      dirs.set(dir, names);
    }
  }
  const why = new Map<string, string>();
  const clean = (p: string) => p.replace(/^\.\//, '').replace(/\/+$/, '');
  const real = linkReader((p) => files.get(p)?.mode, text);
  const kind = async (path: string): Promise<'file' | 'dir' | undefined> => {
    const at = await real(clean(path));
    // A link nobody can follow here is something, not nothing.
    if ('why' in at) return 'file';
    return files.has(at.path) ? 'file' : dirs.has(at.path) ? 'dir' : undefined;
  };
  return {
    why: (path) => why.get(clean(path)),
    kind,
    async read(given) {
      const path = clean(given);
      const no = (reason: string) => void why.set(path, reason);
      const at = await real(path);
      if ('why' in at) return no(at.why);
      const file = files.get(at.path);
      if (!file)
        return at.path === path || dirs.has(at.path)
          ? undefined
          : no(`${path} is a link to ${at.path}, which is not there`);
      if (file.size > most) return no(`${path} is too large (over ${size(most)})`);
      const body = await text(at.path);
      if (body === undefined) return no(`${path} could not be read`);
      // A variables file that is encrypted is known to be one; of an inventory nothing is known.
      if (isVault(body) && !VARS.test(path)) return no(`${path} is encrypted with Ansible Vault`);
      return path === 'ansible.cfg' ? cfgText(body) : body;
    },
    async list(given) {
      const at = await real(clean(given));
      const names = 'why' in at ? undefined : dirs.get(at.path);
      if (!names || 'why' in at) return undefined;
      const out: { name: string; dir: boolean }[] = [];
      for (const name of names) {
        const path = at.path ? `${at.path}/${name}` : name;
        const link = files.get(path)?.mode === LINK;
        out.push({ name, dir: link ? (await kind(path)) === 'dir' : dirs.has(path) });
      }
      return out.sort((a, b) => a.name.localeCompare(b.name));
    },
  };
}
