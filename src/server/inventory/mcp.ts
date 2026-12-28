// AFS-225 (ADR-0040 §1): the designer's `inventory` tool on the server's MCP endpoint, list only.
// Inventories change in git (or on the Inventory tab), not over MCP (product owner, 2026-11-29).
// Access is the API's: the tool asks GET …/inventory as the caller first, so a project they may
// not read is refused there; the text is the designer's own (`inventoryTool`, action list).
import { inventoryTool } from '@ansible-flow/core/ai/inventory';
import { readInventory } from '@ansible-flow/core/inventory/files';
import type { Git } from '../projects/git';
import { asShown } from './ansibleNames';
import { deepMasked, Overlay, settingOf, withoutSecret } from './inventory';
import { brokenLine, type HiddenAt, hiddenByAnchor } from './mask';
import { NAME_MASK, secretInText, secretLooking, VALUE_MASK } from './secretNames';

export const INVENTORY_TOOL = {
  name: 'inventory',
  title: 'Inventory',
  description:
    "The Ansible inventory of a project, as written in its files at the project's commit (ansible.cfg's, or another one named): its sources, groups and hosts; with host or group, that one's variables and where each is written. Read-only here: inventories change in git or on the project's Inventory tab. Hosts of a dynamic source are known only when a run starts; values that are vaulted or whose name looks like a secret are not shown",
  readOnly: true,
  inputSchema: {
    type: 'object',
    properties: {
      project: {
        type: 'string',
        description: '<workspace>/<project> (as project_list shows it), or the project id',
      },
      inventory: {
        type: 'string',
        description: 'Another inventory than ansible.cfg names: a file or folder of the repository',
      },
      host: { type: 'string', description: 'This host, with its variables' },
      group: { type: 'string', description: 'This group, with its hosts and variables' },
    },
    required: ['project'],
    additionalProperties: false,
  },
};

interface Reply {
  status: number;
  json: unknown;
  text: string;
}

/** The tool's answer: the designer's list text, for a project the caller may read. */
export async function listInventory(
  git: Git,
  get: (url: string) => Promise<Reply>,
  projectId: string,
  input: Record<string, unknown>,
): Promise<{ text: string; isError?: boolean }> {
  // AFS-319: refused as the designer's tools refuse an unknown argument; `action: edit` with
  // `ops` was ignored, and the listing came back as if it had worked.
  const takes = Object.keys(INVENTORY_TOOL.inputSchema.properties);
  const unknown = Object.keys(input).find((k) => !takes.includes(k));
  if (unknown)
    return {
      text: `Unknown argument ${unknown}: it takes ${takes.join(', ')}. Inventories change on the project's Inventory tab, or in git.`,
      isError: true,
    };
  const inventory = typeof input.inventory === 'string' && input.inventory ? input.inventory : '';
  const r = await get(
    `/api/v1/projects/${encodeURIComponent(projectId)}/inventory${inventory ? `?inventory=${encodeURIComponent(inventory)}` : ''}`,
  );
  const answer = r.json as { commit?: string; inventory?: string; message?: string } | undefined;
  if (r.status !== 200)
    return {
      text: `Refused (${r.status}): ${answer?.message ?? r.text.slice(0, 300)}`,
      isError: true,
    };
  if (!answer?.commit || !answer.inventory)
    return {
      text: 'The project has no inventory: no ansible.cfg names one, and no file looks like one',
    };
  const overlay = new Overlay(
    git,
    projectId,
    answer.commit,
    await git.tree(projectId, answer.commit),
  );
  const chosen = answer.inventory;
  let hiddenAt: HiddenAt | undefined;
  const result = await inventoryTool(
    {
      read: async () => {
        const data = asShown(await readInventory(overlay.fs(), settingOf(chosen)));
        hiddenAt = hiddenByAnchor([...data.texts, ...data.varFiles]);
        return {
          data: { ...data, problems: data.problems.map((p) => withoutSecret(p, data.texts)) },
          label: `${chosen} at ${answer.commit?.slice(0, 12)}`,
        };
      },
      write: async () => {
        throw new Error('Inventories change in git or on the Inventory tab, not here');
      },
    },
    {
      action: 'list',
      ...(typeof input.host === 'string' && input.host ? { host: input.host } : {}),
      ...(typeof input.group === 'string' && input.group ? { group: input.group } : {}),
    },
  );
  // AFS-319: the designer's text ends with how to change it there (action edit), which this
  // read-only tool does not have.
  const text = result.text.replace(
    'Details: action list with host or group. Changes: action edit with ops.',
    "Details: host or group. Changes: on the project's Inventory tab, or in git.",
  );
  return { ...result, text: maskListed(text, hiddenAt) };
}

const NOT_WHOLE = '(hidden: a long value, not shown in part)';

/**
 * AFS-225 review: the designer's list masks a variable by its own name, so a mapping or list under
 * another name (`creds = {"password": ...}`) would show the secret inside it. Each listed value is
 * read back and masked as the Inventory tab masks it; vault text never goes out.
 */
export function maskListed(text: string, hiddenAt?: HiddenAt): string {
  return text
    .split('\n')
    .map((line) => {
      if (/\$ANSIBLE_VAULT/.test(line)) return line.replace(/\$ANSIBLE_VAULT.*$/, '(vaulted)');
      const listed = /^(\s*- [^=\s]+ = )(.*?)(\s{2}\([^()]*:\d+\))?$/.exec(line);
      if (!listed) {
        // AFS-505: a broken INI line, listed as a name with spaces in it.
        const broken = /^(\s*- )(.+?) = .*?(\s{2}\([^()]*:\d+\))?$/.exec(line);
        const [, dash = '', name = '', where = ''] = broken ?? [];
        return broken && brokenLine(name, /\(([^()]*):\d+\)$/.exec(where)?.[1] ?? '')
          ? `${dash}${VALUE_MASK}${where}`
          : line;
      }
      const [, head = '', shown = '', where = ''] = listed;
      const name = head.replace(/^\s*- | = $/g, '');
      const [, file = '', at = ''] = /\(([^()]*):(\d+)\)$/.exec(where) ?? [];
      const secret = secretLooking(name) || hiddenAt?.(file, Number(at) - 1, name);
      if (secret && !/^\((vaulted|hidden)/.test(shown)) return `${head}${NAME_MASK}${where}`;
      let value: unknown = shown;
      try {
        value = JSON.parse(shown);
      } catch {
        // A long value is cut: what is left of its names cannot be trusted to say.
        const mask = /^[[{]/.test(shown) ? NOT_WHOLE : secretInText(shown);
        return mask ? `${head}${mask}${where}` : line;
      }
      const deep = deepMasked(value);
      return deep.changed ? `${head}${JSON.stringify(deep.value)}${where}` : line;
    })
    .join('\n');
}
