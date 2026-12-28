// AFS-520: inventory changes with vaulted values. The designer's planner writes plain data, and a
// vaulted value needs YAML's `!vault` tag, without which Ansible takes the text for the value. So
// the planner places a stand-in word, and the tagged text takes that word's place in its files.
import { randomBytes } from 'node:crypto';
import type { InventoryData } from '@ansible-flow/core/inventory/files';
import {
  type InventoryChangeOp,
  type InventoryPlan,
  type InventoryPlanError,
  planInventoryChanges,
} from '@ansible-flow/core/inventory/plan';
import { parseDocument, visit } from 'yaml';
import { isVaultText } from './vaultText';

interface StandIn {
  word: string;
  key: string;
  /** The vaulted text, its lines ending in `\n`. */
  text: string;
  /** "op 2 (set_var)", as the planner names one. */
  op: string;
}

/** The text with a stand-in's value as a `|` block, or (in `{…}`) on one quoted line. */
function written(text: string, s: StandIn, block: boolean): string {
  if (!block)
    return text.replace(
      new RegExp(`(["']?)${s.word}\\1`, 'g'),
      () => `!vault ${JSON.stringify(s.text)}`,
    );
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  return text.replace(
    new RegExp(`^([ \\t]*)(.*?)(["']?)${s.word}\\3([ \\t]*(?:#.*)?)(?=\\r?$)`, 'gm'),
    (_all, indent: string, before: string, _quote: string, after: string) =>
      [
        `${indent}${before}!vault |${after}`,
        ...s.text.split('\n').map((l) => `${indent}  ${l}`),
      ].join(eol),
  );
}

/** Whether the text reads as YAML with the vaulted value at each of its places in `before`. */
function holds(text: string, before: string, s: StandIn): boolean {
  if (text.includes(s.word)) return false;
  const doc = parseDocument(text, { uniqueKeys: false, logLevel: 'error' });
  if (doc.errors.length) return false;
  let found = 0;
  visit(doc, {
    Scalar: (_key, node) => {
      if (
        node.tag === '!vault' &&
        typeof node.value === 'string' &&
        node.value.trimEnd() === s.text
      )
        found++;
    },
  });
  return found >= before.split(s.word).length - 1;
}

/**
 * The change of one row names its file. A designer that does not know `file` is told the kind of
 * place, and a plan that would change the variable in another file is refused.
 */
function inItsFile(data: InventoryData, op: InventoryChangeOp): InventoryChangeOp {
  const { file } = op as { file?: string };
  if (op.op !== 'set_var' || file === undefined || op.where) return op;
  return { ...op, where: data.texts.some((t) => t.path === file) ? 'inventory' : 'file' };
}

function otherFile(
  ops: readonly InventoryChangeOp[],
  plan: InventoryPlan,
): InventoryPlanError | undefined {
  for (const [i, op] of ops.entries()) {
    const { file } = op as { file?: string };
    if ((op.op !== 'set_var' && op.op !== 'remove_var') || file === undefined) continue;
    const line = plan.lines[i] ?? '';
    if (!line.includes(` in ${file}.`) && !line.includes(` in ${file};`))
      return {
        error: `op ${i + 1} (${op.op}): ${op.key} is written in another file too, and the change would go there and not to ${file}: change it on the Files tab. Nothing was changed.`,
      };
  }
  return undefined;
}

/** `planInventoryChanges`, with a `set_var` whose value is a vaulted text written as `!vault`. */
export function planWithVaulted(
  data: InventoryData,
  ops: readonly InventoryChangeOp[],
): InventoryPlan | InventoryPlanError {
  const standIns: StandIn[] = [];
  const plain = ops.map((one, i) => {
    const op = inItsFile(data, one);
    if (op.op !== 'set_var' || !isVaultText(op.value)) return op;
    const word = `vaulted${randomBytes(12).toString('hex')}`;
    standIns.push({
      word,
      key: op.key,
      text: op.value.trimEnd().replace(/\r\n/g, '\n'),
      op: `op ${i + 1} (set_var)`,
    });
    return { ...op, value: word };
  });
  const plan = planInventoryChanges(data, plain);
  if ('error' in plan) return plan;
  const elsewhere = otherFile(ops, plan);
  if (elsewhere) return elsewhere;
  if (!standIns.length) return plan;
  const writes: InventoryPlan['writes'] = [];
  for (const w of plan.writes) {
    const ini = data.texts.some((t) => t.path === w.path && t.kind !== 'yaml');
    let text = w.text;
    for (const s of standIns) {
      if (!text.includes(s.word)) continue;
      if (ini)
        return {
          error: `${s.op}: An INI inventory line cannot hold an encrypted value: put ${s.key} in host_vars/ or group_vars/. Nothing was changed.`,
        };
      const before = text;
      const next = [true, false]
        .map((block) => written(before, s, block))
        .find((t) => holds(t, before, s));
      if (next === undefined)
        return {
          error: `${s.op}: ${s.key} could not be written encrypted in ${w.path}: put it there on the Files tab. Nothing was changed.`,
        };
      text = next;
    }
    writes.push({ ...w, text });
  }
  return { ...plan, writes };
}
