// AFS-308: inventories that are not named like one. The designer's candidates are root files
// called hosts* or inventory* and the files of an inventory/ or inventories/ folder; a lab.ini or
// a site.yml inventory at the root was only reachable by typing its path. Root INI and YAML files
// are read, and those that read as an inventory join the choices. A playbook, a tox.ini or a
// variables file at the root does not read as one.
import type { Kysely } from 'kysely';
import { parse } from 'yaml';
import type { Schema } from '../db/schema';

/** Root files are read only up to this many, and this size each. */
const MAX_FILES = 40;
const MAX_BYTES = 256 * 1024;

/** INI and YAML files at the repository's root that may be an inventory, by their name only. */
export const rootFilesToRead = (paths: readonly string[]): string[] =>
  paths
    .filter((p) => !p.includes('/') && !p.startsWith('.') && /\.(ini|ya?ml)$/i.test(p))
    .sort((a, b) => a.localeCompare(b))
    .slice(0, MAX_FILES);

const GROUP_KEYS = ['hosts', 'children', 'vars'];
const isMap = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

/** Whether a file's text reads as an Ansible inventory (INI, YAML, or an inventory plugin's). */
export function looksLikeInventory(path: string, text: string): boolean {
  if (text.length > MAX_BYTES) return false;
  if (/\.ini$/i.test(path)) {
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.replace(/\s[#;].*$/, '');
      if (!line.trim() || /^\s*[#;]/.test(line)) continue;
      // [web:children] and [web:vars] are Ansible's own; a tox or pytest section is not.
      if (/^\[[^\]]+:(children|vars)\]\s*$/.test(line)) return true;
      if (/^\[/.test(line) || /^\s/.test(line)) continue;
      // A host line: a name first, then its variables; `key = value` is a setting of a tool.
      const first = line.split(/\s+/)[0] as string;
      if (!first.includes('=') && !/^\S+\s+=/.test(line)) return true;
    }
    return false;
  }
  let doc: unknown;
  try {
    // A warning quotes its line, a password of an `!unsafe` value too, into the server's log.
    doc = parse(text, { uniqueKeys: false, maxAliasCount: 50, logLevel: 'error' });
  } catch {
    return false;
  }
  if (!isMap(doc)) return false;
  if (typeof doc.plugin === 'string') return true;
  const groups = Object.values(doc);
  return (
    groups.length > 0 &&
    groups.every((g) => g === null || isMap(g)) &&
    groups.some((g) => isMap(g) && GROUP_KEYS.some((k) => k in g)) &&
    groups.every((g) => !isMap(g) || Object.keys(g).every((k) => GROUP_KEYS.includes(k)))
  );
}

/** The root files that read as an inventory, sorted. */
export async function rootInventories(
  paths: readonly string[],
  read: (path: string) => Promise<string | undefined>,
): Promise<string[]> {
  const out: string[] = [];
  for (const path of rootFilesToRead(paths)) {
    const text = await read(path).catch(() => undefined);
    if (text !== undefined && looksLikeInventory(path, text)) out.push(path);
  }
  return out;
}

/** The inventories the project's operations run with, by configuration name. */
export async function usedInventories(
  db: Kysely<Schema>,
  projectId: string,
): Promise<{ path: string; config: string }[]> {
  const rows = await db
    .selectFrom('launch_config')
    .select(['name', 'inventory'])
    .where('project_id', '=', projectId)
    .where('inventory', 'is not', null)
    .orderBy('name')
    .execute();
  return rows.map((r) => ({ path: r.inventory as string, config: r.name }));
}
