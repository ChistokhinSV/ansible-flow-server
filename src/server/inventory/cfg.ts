// AFS-601: the inventory a project's runs use when nothing else names one, written to ansible.cfg.
// One line of the file changes; its other settings, comments and line ends stay.

export const CFG = 'ansible.cfg';

import { defaultInventory } from '@ansible-flow/core/inventory/origins';
import { cfgText } from './repoFs';

type Settings = Map<string, Map<string, string>>;

/**
 * The file as Ansible reads it, by the rules of Python's configparser with Ansible's options (`;`
 * begins a comment behind a value): a key in any case, a value that goes on over every line
 * indented deeper than its key, sections and settings that may be indented themselves. Undefined
 * for a file Ansible refuses. A reader that knows less finds no inventory where Ansible does, and
 * then names another one over it.
 */
export function cfgSettings(text: string): Settings | undefined {
  if (text.startsWith('\uFEFF')) return undefined;
  const sections: Settings = new Map();
  let section: Map<string, string> | undefined;
  let key: string | undefined;
  let level = 0;
  for (const line of text.split(/\r\n|\r|\n/)) {
    const whole = /^\s*[#;]/.test(line);
    const value = (whole ? '' : line.replace(/\s;.*$/, '')).trim();
    if (!value) {
      // An empty line is a part of the value before it; one with only a comment is nothing.
      if (line.trim()) continue;
      if (section && key !== undefined) section.set(key, `${section.get(key)}\n`);
      continue;
    }
    const indent = line.search(/\S/);
    if (section && key !== undefined && indent > level) {
      section.set(key, `${section.get(key)}\n${value}`);
      continue;
    }
    level = indent;
    const header = /^\[(.+)\]/.exec(value)?.[1];
    if (header !== undefined) {
      if (sections.has(header) && header !== 'DEFAULT') return undefined;
      section = sections.get(header) ?? new Map();
      sections.set(header, section);
      key = undefined;
      continue;
    }
    const setting = /^(.*?)\s*[=:]\s*(.*)$/.exec(value);
    if (!section || !setting?.[1]) return undefined;
    key = setting[1].toLowerCase();
    if (section.has(key)) return undefined;
    section.set(key, setting[2] as string);
  }
  for (const s of sections.values()) for (const [k, v] of s) s.set(k, v.trimEnd());
  return sections;
}

/** The inventories the file names, as Ansible finds them, however they are written there. */
export function inventoriesNamed(text: string): string[] {
  const settings = cfgSettings(text);
  // Ansible refuses the file: what a person reads in it is still worth showing.
  if (!settings) return defaultInventory(cfgText(text));
  const said = (key: string) =>
    settings.get('defaults')?.get(key) ?? settings.get('DEFAULT')?.get(key);
  return (said('inventory') || said('hostfile') || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * The text of an ansible.cfg that names `inventory`, or undefined when it cannot be written so that
 * Ansible reads this one path back (a comma makes two, `$` and `~` are filled in by Ansible) and
 * every other setting as before.
 */
export function cfgNaming(text: string, inventory: string): string | undefined {
  if (/[,$~%\r\n]|\{\{|^\s|\s$|\s[;#]/.test(inventory)) return undefined;
  const before = cfgSettings(text);
  if (!before) return undefined;
  const eol = /\r\n/.test(text) ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => /^\[defaults\]/.test(l));
  if (start < 0) {
    const rest = text.trim() ? `${eol}${text.replace(/^\s*\n/, '')}` : '';
    return checked(before, `[defaults]${eol}inventory = ${inventory}${eol}${rest}`, inventory);
  }
  const next = lines.findIndex((l, i) => i > start && /^\[/.test(l));
  const end = next < 0 ? lines.length : next;
  const at = lines.findIndex((l, i) => i > start && i < end && /^inventory\s*[=:]/i.test(l));
  if (at < 0) lines.splice(start + 1, 0, `inventory = ${inventory}`);
  else {
    // A value goes on over the indented lines below it.
    let last = at + 1;
    while (last < end && /^\s+\S/.test(lines[last] as string)) last++;
    const comment = /[ \t]+;.*$/.exec(lines[at] as string)?.[0] ?? '';
    lines.splice(at, last - at, `inventory = ${inventory}${comment}`);
  }
  return checked(before, lines.join(eol), inventory);
}

/**
 * Only a text Ansible reads as asked, and nothing else in it changed: a line put above indented
 * settings would swallow them. A file written in a way not handled above is left alone.
 */
const checked = (before: Settings, text: string, inventory: string) => {
  const after = cfgSettings(text);
  if (after?.get('defaults')?.get('inventory') !== inventory) return undefined;
  // A new [defaults] would switch on what [DEFAULT] says, which counts only beside a section.
  if (!before.has('defaults') && before.get('DEFAULT')?.size) return undefined;
  const rest = (settings: Settings) =>
    JSON.stringify(
      [...settings]
        .map(([name, s]) => [
          name,
          [...s].filter(([k]) => name !== 'defaults' || k !== 'inventory').sort(byName),
        ])
        .concat(settings.has('defaults') ? [] : [['defaults', []]])
        .sort(byName),
    );
  return rest(before) === rest(after) ? text : undefined;
};
const byName = (a: unknown[], b: unknown[]) => (String(a[0]) < String(b[0]) ? -1 : 1);
