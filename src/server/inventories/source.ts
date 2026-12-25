// AFS-426: what a dynamic inventory's text is: an inventory plugin's YAML configuration, or a
// script; and the file name it is read as.
import { isMap, parseDocument } from 'yaml';

/** Credential kinds a read may name, for the variables they give the plugin. */
export const READ_KINDS = ['env', 'netbox'] as const;

/**
 * The file a plugin's configuration is written as: plugins only take files whose names end the
 * way they expect, which is in most cases their own short name (`nb_inventory.yml`, `aws_ec2.yml`,
 * `azure_rm.yml`, `gcp_compute.yml`, `vmware_vm_inventory.yml`).
 */
export function sourceFile(text: string): { file: string; script: boolean } {
  if (text.startsWith('#!')) return { file: 'inventory', script: true };
  const plugin = /^plugin:\s*["']?([\w.]+)["']?\s*$/m.exec(text)?.[1] ?? 'inventory';
  const short = plugin.split('.').pop() || 'inventory';
  return { file: `${short}.yml`, script: false };
}

/**
 * How Ansible reads a source. One it cannot parse is an error: otherwise it answers an empty
 * inventory with a warning and exit 0, and that would replace the last good answer. AFS-496: and
 * only as what it is. Left to try every format, Ansible ends with the last one's complaint
 * ("Invalid host pattern 'plugin:'" of the ini format) and hides why the plugin or script failed.
 */
export const readSettings = (script: boolean): Record<string, string> => ({
  ANSIBLE_INVENTORY_UNPARSED_FAILED: 'True',
  ANSIBLE_INVENTORY_ANY_UNPARSED_IS_FAILED: 'True',
  ANSIBLE_INVENTORY_ENABLED: script ? 'script' : 'auto',
});

/** AFS-496: why a read failed, out of all Ansible said: once, without its frame. */
export function readProblem(said: string, text: string): string {
  const lines = said
    .replace(/\r/g, '')
    .split('\n')
    .map((l) =>
      l
        .trim()
        .replace(
          /^(\[WARNING\]:)?\s*(\* )?Failed to parse (inventory|\S+) with '?[\w.]+'? (inventory )?plugin: /,
          '',
        ),
    )
    .filter(
      (l) =>
        l &&
        l !== '<<< caused by >>>' &&
        !/^Failed to parse inventory with '[^']*' plugin\.$/.test(l) &&
        !/^Origin: /.test(l) &&
        !/^(\[(ERROR|WARNING)\]: |ERROR! )(Completely failed to parse|Unable to parse|No inventory was parsed)/.test(
          l,
        ),
    );
  const once = lines.filter((l, i) => lines.indexOf(l) === i).slice(-10);
  const reason = once.join(' ') || said.trim();
  if (!text.startsWith('#!')) return reason;
  if (/(Failed to execute inventory script|problem running)[\s\S]*No such file/.test(reason))
    return `The script could not be started: the image has no ${text.slice(2).trim().split(/\s/)[0]}. ${reason}`;
  if (/JSON decoder|parsed as JSON|(needs to be|as) a json dict/i.test(reason))
    return `The script did not answer with JSON. ${reason}`;
  return reason;
}

/** What a source's text must be: a plugin's YAML configuration, or a script. */
export function sourceProblem(text: string): string | undefined {
  if (!text.trim())
    return 'Write the inventory plugin\'s configuration, or a script starting with "#!"';
  if (text.startsWith('#!')) return undefined;
  if (!/^plugin:\s*["']?[\w.]+["']?\s*$/m.test(text))
    return 'A plugin\'s configuration names its plugin on a line of its own, e.g. "plugin: netbox.netbox.nb_inventory"';
  // AFS-488: what does not read cannot be shown without its secrets, nor read by the plugin.
  const doc = parseDocument(text, { uniqueKeys: false, prettyErrors: false, logLevel: 'error' });
  const error = doc.errors[0];
  if (error)
    return `The configuration does not read as YAML at line ${text.slice(0, error.pos[0]).split('\n').length}`;
  if (!isMap(doc.contents)) return "A plugin's configuration is names and their values";
  return undefined;
}
