// What a save leaves behind, in words: the published operations that go on with an older commit
// (R3T6-14, R6T7-6), and the values kept for inputs a flow no longer has (R6T7-4).
import type { KeptUnused } from '../server/actions/afterSave';

/** AFS-186: "A", "A and B", "A, B and C". */
export const listWords = (names: string[]) =>
  names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : (names[0] ?? '');

/** After a save, the published operations it changes nothing for. */
export function stillOnWords(ops?: { name: string; commit: string }[]): string {
  if (!ops?.length) return '';
  const [one] = ops;
  return ops.length === 1 && one
    ? ` The published operation ${one.name} still runs ${one.commit.slice(0, 12)}, without this change, until it is updated on its Settings page.`
    : ` These published operations still run an older commit, without this change, until each is updated on its Settings page: ${listWords(ops.map((o) => o.name))}.`;
}

/** Whose value it is, in words. */
export const keptBy = (u: Pick<KeptUnused, 'schedule' | 'form' | 'stored'>) =>
  u.schedule
    ? `its schedule ${u.schedule}`
    : u.form
      ? 'its form'
      : u.stored
        ? 'a stored value'
        : 'a start value';

/** After a save, the operations that keep a value for an input the flow no longer has. */
export function unusedWords(values?: KeptUnused[]): string {
  if (!values?.length) return '';
  const byOperation = new Map<string, string[]>();
  for (const u of values)
    byOperation.set(u.operationName, [
      ...(byOperation.get(u.operationName) ?? []),
      `${u.name} (${keptBy(u)})`,
    ]);
  return [...byOperation]
    .map(
      ([name, kept]) =>
        ` The operation ${name} keeps values the flow takes no more: ${listWords(kept)}. Its runs do not start until they are removed or moved to another input on its page.`,
    )
    .join('');
}
