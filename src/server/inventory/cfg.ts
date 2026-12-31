// AFS-601: the inventory a project's runs use when nothing else names one, written to ansible.cfg.
// One line of the file changes; its other settings, comments and line ends stay.
import { defaultInventory } from '@ansible-flow/core/inventory/origins';
import { cfgText } from './repoFs';

export const CFG = 'ansible.cfg';

/**
 * The text of an ansible.cfg that names `inventory`, or undefined when it cannot be written so that
 * Ansible reads this one path back (a comma makes two, `$` and `~` are filled in by Ansible).
 */
export function cfgNaming(text: string, inventory: string): string | undefined {
  if (/[,$~%\r\n]|\{\{|^\s|\s$|\s[;#]/.test(inventory)) return undefined;
  const eol = /\r\n/.test(text) ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => /^\[defaults\]/.test(l));
  if (start < 0) {
    const rest = text.trim() ? `${eol}${text.replace(/^\s*\n/, '')}` : '';
    return checked(`[defaults]${eol}inventory = ${inventory}${eol}${rest}`, inventory);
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
  return checked(lines.join(eol), inventory);
}

/** Only a text that reads back as asked: a file written in a way not known here is left alone. */
const checked = (text: string, inventory: string) => {
  const named = defaultInventory(cfgText(text));
  return named.length === 1 && named[0] === inventory ? text : undefined;
};
