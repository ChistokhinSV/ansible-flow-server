// AFS-499: two processes with one worker's identity (its worker.json was copied, with a disk image
// for example). Each process names itself by a random word in its heartbeat. A restart brings a new
// name and the old one is not heard again; an old name that comes back means that both go.

/** The two run side by side until neither was heard to follow the other for this long. */
const COPIED_MS = 2 * 60_000;

interface Seen {
  id: string;
  address: string;
}

export interface Instances {
  now?: Seen;
  before?: Seen;
  /** Since when two are heard in turn, and when one last followed the other. */
  copied?: { since: string; at: string };
}

/** What is known of a worker's processes after a heartbeat of `seen` (none: it did not say). */
export function heardFrom(known: Instances, seen: Seen | undefined, now: Date): Instances {
  const at = now.toISOString();
  const still =
    known.copied && now.getTime() - Date.parse(known.copied.at) < COPIED_MS
      ? { copied: known.copied }
      : {};
  if (!seen) return { ...known, copied: undefined, ...still };
  if (!known.now || known.now.id === seen.id)
    return { ...(known.before ? { before: known.before } : {}), now: seen, ...still };
  const back = known.before?.id === seen.id;
  return {
    now: seen,
    before: known.now,
    ...(back ? { copied: { since: still.copied?.since ?? at, at } } : still),
  };
}

/** Why the worker is given no job while two processes use its identity, as a sentence's end. */
export function copiedWords(i: Instances): string | undefined {
  if (!i.copied) return undefined;
  const from = [...new Set([i.now?.address, i.before?.address])].filter(Boolean).sort();
  return `two processes use its identity (a copied data folder), from ${from.join(' and ')}: stop the copy, or revoke the worker if you do not know it`;
}
