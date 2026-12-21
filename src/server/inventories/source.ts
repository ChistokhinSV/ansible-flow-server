// AFS-426: what a dynamic inventory's text is: an inventory plugin's YAML configuration, or a
// script; and the file name it is read as.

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

/** What a source's text must be: a plugin's YAML configuration, or a script. */
export function sourceProblem(text: string): string | undefined {
  if (!text.trim())
    return 'Write the inventory plugin\'s configuration, or a script starting with "#!"';
  if (text.startsWith('#!')) return undefined;
  if (!/^plugin:\s*["']?[\w.]+["']?\s*$/m.test(text))
    return 'A plugin\'s configuration names its plugin on a line of its own, e.g. "plugin: netbox.netbox.nb_inventory"';
  return undefined;
}
