// AFS-402: what a launch's inventory said, kept for a while, so opening the launch form again
// (or typing the same targets again) does not start a container to read the same answer.
//
// Two parts, because they change with different things. The inventory's groups depend on where
// it is read (project, commit, inventory, image, credentials); the hosts a launch would touch
// depend on the targets and the limit typed as well. A refusal is never kept: the next ask reads
// again. Kept in memory only (a restart reads again) and for a short time, since an inventory
// that finds its hosts when it runs changes without a commit.
import { createHash } from 'node:crypto';
import type { InventoryAnswer } from './facts';

/** How long an answer is kept. */
export const FACTS_KEPT_MS = 10 * 60_000;
/** How many places (and, in each, how many typed targets) are kept. */
const MOST_PLACES = 200;
const MOST_ASKS = 50;

type Groups = Pick<InventoryAnswer, 'groups' | 'groupHosts'>;
type Facts = Omit<InventoryAnswer, 'groups' | 'groupHosts' | 'groupsError'>;
interface Place {
  groups?: { at: number; value: Groups };
  asks: Map<string, { at: number; value: Facts }>;
}

const hash = (parts: unknown) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

export interface FactsAsk {
  /** Where the inventory is read: what its groups depend on. */
  place: unknown;
  /** What was typed: the inputs and the limit. Hashed, never kept as text (an input may be a secret). */
  typed: unknown;
  groups: boolean;
}

export class FactsCache {
  private readonly places = new Map<string, Place>();
  constructor(
    private readonly keptMs = FACTS_KEPT_MS,
    private readonly now: () => number = Date.now,
  ) {}

  private fresh<T>(entry: { at: number; value: T } | undefined) {
    return entry && this.now() - entry.at < this.keptMs ? entry : undefined;
  }

  /** The kept answer and when it was read (its older part), or what is missing of it. */
  get(ask: FactsAsk): { answer: InventoryAnswer; at: number } | { groups?: Groups } {
    const place = this.places.get(hash(ask.place));
    const groups = this.fresh(place?.groups);
    const facts = this.fresh(place?.asks.get(hash(ask.typed)));
    if (facts && (!ask.groups || groups))
      return {
        answer: { ...facts.value, ...(ask.groups && groups ? groups.value : {}) },
        at: ask.groups && groups ? Math.min(facts.at, groups.at) : facts.at,
      };
    return groups ? { groups: groups.value } : {};
  }

  /** Keeps what was read; a part that was refused is left out. */
  put(ask: FactsAsk, answer: InventoryAnswer): void {
    const key = hash(ask.place);
    const place: Place = this.places.get(key) ?? { asks: new Map() };
    // Newest last: the oldest place is the first to go.
    this.places.delete(key);
    this.places.set(key, place);
    const at = this.now();
    const { groups, groupHosts, groupsError, ...facts } = answer;
    if (groups && !groupsError)
      place.groups = { at, value: { groups, ...(groupHosts ? { groupHosts } : {}) } };
    if (!facts.factsError) {
      place.asks.set(hash(ask.typed), { at, value: facts });
      if (place.asks.size > MOST_ASKS) place.asks.delete(place.asks.keys().next().value as string);
    }
    if (this.places.size > MOST_PLACES)
      this.places.delete(this.places.keys().next().value as string);
  }

  /** Forgets everything read at a place: "Read again". */
  forget(place: unknown): void {
    this.places.delete(hash(place));
  }
}
