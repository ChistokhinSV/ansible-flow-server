// AFS-401 (ADR-0042 §5, §6): a configuration's launch form outside the card view: the names its
// host lists offer, the checks a value given for it must pass, and a launch by someone who may
// not change the flow held to it. One set of checks for the card, a link and the Launch tab.
import { parseInput } from '@ansible-flow/core/run/launch';
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';
import { INVENTORY_FILE, inventoryFs, inventoryTextAt } from '../inventories/store';
import { namesIndex } from '../inventory/ansibleNames';
import type { LaunchConfig } from '../launch/configs';
import { hostNames, readHostList } from '../launch/hostNames';
import type { LaunchForm } from '../launch/prepare';
import { valueText } from '../launch/values';
import type { VarIndexes } from '../projects/vars';
import {
  actionFields,
  fillAction,
  groupHosts,
  groupSizes,
  hostProblem,
  type InventoryNames,
  outsideGroup,
} from './store';
import type { Action, ActionField, ActionHosts, AtMost } from './types';

interface FormDeps {
  db?: Kysely<Schema>;
  vars?: VarIndexes;
}

/**
 * The names of the inventory a launch of this form runs with; undefined when they cannot be read
 * now. AFS-429: the operation's workspace inventory at the version (and, dynamic, the answer)
 * the form was prepared with, else the repository's file at the form's commit. The one source
 * for the host lists' names, their checks and a held launch, so what is offered is what runs.
 */
export async function inventoryOf(
  deps: FormDeps,
  config: LaunchConfig,
  form: Pick<LaunchForm, 'commit' | 'inventory' | 'workspaceInventory'> | undefined,
): Promise<InventoryNames | undefined> {
  if (!form) return undefined;
  try {
    const kept = form.workspaceInventory;
    if (kept) {
      if (!deps.db) return undefined;
      const text = await inventoryTextAt(deps.db, kept.id, kept.version, kept.read);
      if (text === undefined) return undefined;
      return await namesIndex(inventoryFs(text), {
        inventory: INVENTORY_FILE,
      });
    }
    if (!deps.vars) return undefined;
    return await deps.vars.index(config.project, form.commit, {
      inventory: form.inventory ?? config.inventory ?? '',
    });
  } catch {
    return undefined;
  }
}

/** The values given for a launch form that are not right, at their names, in the form's words. */
export function problemsOf(
  fields: readonly ActionField[],
  values: Record<string, string>,
  inventory: InventoryNames | undefined,
): { field: string; message: string }[] {
  const problems: { field: string; message: string }[] = [];
  for (const f of fields) {
    const value = values[f.name]?.trim() ?? '';
    if (!value) continue;
    const chosen = fillAction([f], { [f.name]: value });
    if ('error' in chosen) {
      problems.push({ field: f.name, message: chosen.error });
      continue;
    }
    const read =
      f.type === 'host_list' ? readHostList(value, inventory) : parseInput(f.type, value);
    if ('error' in read) {
      problems.push({ field: f.name, message: `${f.label}: ${read.error}` });
      continue;
    }
    if (f.type !== 'host_list' || !inventory) continue;
    // A group the inventory does not have offers no hosts: every name is outside it.
    const outside = f.group
      ? outsideGroup(f, value, groupHosts(inventory.groups, f.group) ?? [], inventory.unread)
      : undefined;
    const wrong = outside ?? hostProblem(f, value, inventory);
    if (wrong) problems.push(wrong);
  }
  return problems;
}

/**
 * AFS-573: the counts of these values nobody can check here: a name that is not a host of an
 * inventory only the run reads whole may be a group. Its run checks them before its first step.
 */
export function atMostOf(
  fields: readonly ActionField[],
  values: Record<string, string>,
  inventory: InventoryNames | undefined,
): AtMost[] | undefined {
  if (!inventory?.dynamic && !inventory?.cut) return undefined;
  const out = fields.flatMap((f) => {
    if (f.type !== 'host_list' || !f.max) return [];
    const names = hostNames(values[f.name] ?? '');
    const open = names.some((n) => !inventory.hosts.includes(n));
    return open ? [{ label: f.label, names, max: f.max }] : [];
  });
  return out.length ? out : undefined;
}

/**
 * The inventory's hosts and groups by name, for the host lists of a launch. `narrowOnly`: for
 * someone held to the form: when every host list it asks is narrowed to a group, the rest of the
 * inventory is not theirs to read (AFS-207).
 */
export async function hostsAnswer(
  deps: FormDeps,
  config: LaunchConfig,
  form: LaunchForm | undefined,
  action: Action | undefined,
  narrowOnly: boolean,
): Promise<ActionHosts> {
  const answer: ActionHosts = { hosts: [], groups: [] };
  const index = await inventoryOf(deps, config, form);
  if (!form || !index)
    return { ...answer, why: 'The inventory cannot be read now: type the names' };
  const groups = Object.keys(index.groups)
    .filter((g) => g !== 'all' && g !== 'ungrouped')
    .sort();
  const asked = action?.asked ?? [];
  // AFS-176: a host list narrowed to a group offers only that group's hosts.
  const narrowed = [
    ...new Set(asked.flatMap((a) => (a.group && !a.choices?.length ? [a.group] : []))),
  ];
  const picked = asked.filter((a) =>
    form.fields.some((f) => f.name === a.name && f.type === 'host_list' && !a.choices?.length),
  );
  const allNarrowed = narrowOnly && picked.length > 0 && picked.every((a) => a.group);
  const sizes = groupSizes(index.groups);
  return {
    hosts: allNarrowed ? [] : [...index.hosts],
    groups: allNarrowed ? [] : groups,
    sizes: allNarrowed ? Object.fromEntries(narrowed.map((g) => [g, sizes[g] ?? 0])) : sizes,
    ...(narrowed.length
      ? {
          inGroup: Object.fromEntries(narrowed.map((g) => [g, groupHosts(index.groups, g) ?? []])),
        }
      : {}),
    ...(index.dynamic ? { dynamic: true } : {}),
    ...(index.unread ? { unread: index.unread } : {}),
    ...(!index.dynamic && !index.unread && index.stops ? { stops: index.stops } : {}),
    ...whyNone(index, groups),
  };
}

function whyNone(index: InventoryNames, groups: string[]): { why?: string } {
  if (index.unread)
    return { why: `The inventory could not be read here: ${index.unread}. Type the names` };
  if (index.stops && !index.dynamic)
    return { why: `A run will not start: Ansible stops reading the inventory at ${index.stops}` };
  if (index.hosts.length || groups.length) return {};
  if (index.dynamic) return { why: 'The inventory finds its hosts when it runs: type the names' };
  return { why: 'The inventory names no hosts' };
}

export type Held =
  | { inputs: Record<string, string>; atMost?: AtMost[] }
  | { refused: { status: number; body: Record<string, unknown> } };

/**
 * ADR-0042 §6: a launch by someone who may not change the flow, of a configuration whose launch
 * form is on, is checked as a run from the form is. An input the form does not ask keeps the
 * configuration's start value; an asked one is one of its choices, and a host list stays inside
 * its group and count. Gives the inputs the launch goes on with, or the refusal.
 */
export async function heldToForm(
  deps: FormDeps,
  config: LaunchConfig,
  action: Action,
  form: LaunchForm,
  inputs: Record<string, unknown> | undefined,
): Promise<Held> {
  const fields = actionFields(action, form.fields);
  const asked = new Set(fields.map((f) => f.name));
  const given: Record<string, string> = {};
  const others: Record<string, string> = {};
  for (const [name, value] of Object.entries(inputs ?? {})) {
    const text = typeof value === 'string' ? value : valueText(value);
    if (asked.has(name)) {
      given[name] = text;
      continue;
    }
    const start = form.fields.find((f) => f.name === name);
    // An input the flow does not have is refused by the launch itself, in its words.
    if (!start) others[name] = text;
    else if (text.trim() !== start.text.trim())
      return {
        refused: {
          status: 403,
          body: {
            error: 'forbidden',
            field: name,
            message: `${name.slice(0, 60)} is not asked by this operation's form: changing it needs read and write on the flow`,
          },
        },
      };
  }
  const filled = fillAction(fields, given);
  if ('error' in filled)
    return {
      refused: {
        status: 400,
        body: { error: 'invalid', message: filled.error, field: filled.field },
      },
    };
  const label = (name: string) => fields.find((f) => f.name === name)?.label ?? name;
  if (filled.missing.length)
    return {
      refused: {
        status: 422,
        body: {
          error: 'not_ready',
          message: `${label(filled.missing[0] as string)} is needed`,
          problems: filled.missing.map((name) => ({
            field: name,
            message: `${label(name)} is needed`,
          })),
        },
      },
    };
  let atMost: AtMost[] | undefined;
  if (fields.some((f) => f.type === 'host_list')) {
    const inventory = await inventoryOf(deps, config, form);
    if (!inventory && fields.some((f) => f.group || f.max))
      return {
        refused: {
          status: 422,
          body: {
            error: 'not_ready',
            message: 'The inventory cannot be read now: try again in a moment',
          },
        },
      };
    const wrong = problemsOf(fields, filled.texts, inventory).filter((p) =>
      fields.some((f) => f.name === p.field && f.type === 'host_list'),
    );
    if (wrong[0])
      return { refused: { status: 400, body: { error: 'invalid', ...wrong[0], problems: wrong } } };
    atMost = atMostOf(fields, filled.texts, inventory);
  }
  return { inputs: { ...others, ...filled.texts }, ...(atMost ? { atMost } : {}) };
}
