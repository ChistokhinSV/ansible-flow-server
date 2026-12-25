// AFS-436: what moved between the plan a person was shown and the plan a launch would run now,
// in the pages' words. The server refuses such a launch (plan_changed) and runs nothing; the
// person looks again and launches what they see.

/** Each fact of a run plan (launch/plan.ts) by the words the launch form uses for it. */
const WORDS: [string, string][] = [
  ['devices', 'the devices'],
  ['targets', 'the devices'],
  ['stepDevices', 'the devices'],
  ['limit', 'the devices'],
  ['typedHosts', 'the devices'],
  ['again', 'the devices'],
  ['inventory', 'the inventory'],
  ['commit', 'the commit'],
  ['flow', 'the flow'],
  ['mode', 'the mode'],
  ['inputs', 'the inputs'],
  ['credentials', 'the credentials'],
  ['image', 'the image'],
  ['workers', 'where it runs'],
  ['approvals', 'the approvals'],
  ['realInCheck', 'the steps that change devices in a check'],
];

/** JSON with its keys sorted, so two plans that say the same compare the same. */
const same = (a: unknown, b: unknown): boolean => {
  const text = (v: unknown): string =>
    JSON.stringify(v ?? null, (_k, x: unknown) =>
      x && typeof x === 'object' && !Array.isArray(x)
        ? Object.fromEntries(Object.entries(x).sort(([p], [q]) => p.localeCompare(q)))
        : x,
    );
  return text(a) === text(b);
};

/** The facts that differ, each named once, in the order the form shows them. */
export function changedFacts(
  before: Record<string, unknown> | undefined,
  now: Record<string, unknown> | undefined,
): string[] {
  if (!before || !now) return [];
  const words: string[] = [];
  for (const [key, word] of WORDS)
    if (!same(before[key], now[key]) && !words.includes(word)) words.push(word);
  return words;
}

/** The sentence a refused launch says. */
export function planChangedWords(
  before: Record<string, unknown> | undefined,
  now: Record<string, unknown> | undefined,
): string {
  const words = changedFacts(before, now);
  const what = words.length
    ? words.length === 1
      ? words[0]
      : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`
    : 'what it would run';
  return `Nothing ran: ${what} changed since you confirmed. Look at the form again and launch what it shows now.`;
}
