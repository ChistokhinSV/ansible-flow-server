// AFS-302: the Inventory tab's change set as this browser keeps it. A change that carries a
// secret value (a secret-looking name, a secret-looking key inside a mapping, or a value typed to
// replace a masked one) is never written to browser storage: it lives in the page's memory only,
// and the page says so. Change sets are forgotten at sign-out, so the next person on the browser
// does not find them.
import type { InventoryChangeOp } from '@ansible-flow/core/inventory/plan';
import { namedSecret, secretInText, secretLooking } from '../server/inventory/secretNames';
import { isVaultText } from '../server/inventory/vaultText';

type Op = InventoryChangeOp;

/** The change set of one inventory: the ops, and the commit they began at. */
export interface ChangeSet {
  base?: string;
  ops: Op[];
}

/** Keys of the change sets kept in this browser: the inventory's and the Files tab's. */
const KEPT_PREFIXES = ['afs.inventory.', 'afs.files.'];

export const storeKey = (project: string, inventory: string) =>
  `afs.inventory.${project}.${inventory}`;

/** Ops made to replace a masked value: secret whatever their name says. */
const held = new WeakSet<object>();
export function holdInMemory<T extends Op>(op: T): T {
  held.add(op);
  return op;
}

/** A secret-looking key at any depth of a value, or vault text. */
function secretInside(value: unknown): boolean {
  if (typeof value === 'string') return secretInText(value) !== undefined;
  if (Array.isArray(value)) return value.some(secretInside);
  if (value && typeof value === 'object')
    return (
      !!namedSecret(value) ||
      Object.entries(value).some(([k, v]) => secretLooking(k) || secretInside(v))
    );
  return false;
}

/** Whether an op carries a value that must not be kept in browser storage. */
export function isSecretOp(op: Op): boolean {
  if (held.has(op)) return true;
  if (op.op !== 'set_var') return false;
  // AFS-520: encrypted, as it goes into the repository: nothing to keep off the browser.
  if (isVaultText(op.value)) return false;
  return secretLooking(op.key) || secretInside(op.value);
}

/**
 * AFS-364 (R2E2-4): the variables a Save would write with a secret in plain text (a secret-looking
 * name, or one inside a mapping, or a masked value replaced), by name, each once: the inventory's
 * files are in the repository and its history, so the page warns before Save. Vault text is not.
 */
export function plainSecrets(ops: readonly Op[]): string[] {
  const names: string[] = [];
  for (const op of ops) {
    if (op.op !== 'set_var' || !isSecretOp(op)) continue;
    if (!names.includes(op.key)) names.push(op.key);
  }
  return names;
}

/** AFS-364 (R2E2-4): the warning of `plainSecrets`, said by the change bar before Save. */
export function plainSecretWords(names: readonly string[]): string {
  const one = names.length === 1;
  const listed =
    names.length > 3
      ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more`
      : names.join(', ');
  return `${listed} ${one ? 'looks' : 'look'} like ${one ? 'a secret' : 'secrets'}: Save writes ${one ? 'its value' : 'their values'} into the inventory as plain text, kept in the repository's history. Encrypt ${one ? 'it' : 'them'} instead if ${one ? 'it is a real secret' : 'they are real secrets'}.`;
}

export function loadSet(project: string, inventory: string): ChangeSet {
  try {
    const raw = window.localStorage.getItem(storeKey(project, inventory));
    const parsed = raw ? (JSON.parse(raw) as ChangeSet) : undefined;
    if (!parsed || !Array.isArray(parsed.ops)) return { ops: [] };
    // A change set kept before secrets stayed out of storage: its secret ops are dropped, and
    // the storage is written again without them.
    const ops = parsed.ops.filter((op) => !isSecretOp(op));
    if (ops.length !== parsed.ops.length) keepSet(project, inventory, { ...parsed, ops });
    return { ...parsed, ops };
  } catch {
    return { ops: [] };
  }
}

/** Keeps the change set's ops without secret values; how many stay in memory only. */
export function keepSet(project: string, inventory: string, set: ChangeSet): number {
  const ops = set.ops.filter((op) => !isSecretOp(op));
  try {
    if (ops.length)
      window.localStorage.setItem(storeKey(project, inventory), JSON.stringify({ ...set, ops }));
    else window.localStorage.removeItem(storeKey(project, inventory));
  } catch {
    // Storage can be blocked: the change set lives as long as the page then.
  }
  return set.ops.length - ops.length;
}

/** At sign-out: every change set this browser keeps goes. */
export function forgetKeptChanges(): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (key && KEPT_PREFIXES.some((p) => key.startsWith(p))) keys.push(key);
    }
    for (const key of keys) window.localStorage.removeItem(key);
  } catch {
    // Storage blocked: nothing was kept.
  }
}

/** A change in words, for a change set the server has not previewed (it refused one). */
export function opWords(op: Op): string {
  const o = op as Op & Record<string, unknown>;
  const of = (o.host ?? o.group) as string | undefined;
  switch (op.op) {
    case 'add_host':
      return `Add ${op.host} to ${op.group}`;
    case 'remove_host':
      return `Remove ${op.host}${op.group ? ` from ${op.group}` : ''}`;
    case 'rename_host':
      return `Rename ${op.host} to ${op.to}`;
    case 'move_host':
      return `Move ${op.host} from ${op.from} to ${op.to}`;
    case 'add_group':
      return `Add the group ${op.group}${op.parent ? ` under ${op.parent}` : ''}`;
    case 'remove_group':
      return `Remove the group ${op.group}`;
    case 'rename_group':
      return `Rename the group ${op.group} to ${op.to}`;
    case 'move_group':
      return `Move the group ${op.group} under ${op.to ?? 'the top level'}`;
    case 'set_var':
      return `Set ${op.key}${of ? ` for ${of}` : ''}`;
    case 'remove_var':
      return `Remove ${op.key}${of ? ` from ${of}` : ''}`;
    default:
      return String((o as { op: unknown }).op);
  }
}

/** A name for a placeholder that is not taken: `sw-edge-03`, else the next number. */
export function freeName(start: string, taken: ReadonlySet<string>): string {
  if (!taken.has(start)) return start;
  const m = /^(.*?)(\d+)$/.exec(start);
  const stem = m ? (m[1] as string) : `${start}-`;
  const width = m ? (m[2] as string).length : 2;
  for (let n = m ? Number(m[2]) + 1 : 1; n < 10_000; n++) {
    const name = `${stem}${String(n).padStart(width, '0')}`;
    if (!taken.has(name)) return name;
  }
  return start;
}
