// How long each going run's worker has been silent, by this process's own clock. The leases in the
// database are wall clock times, which a time correction or a machine that slept moves by hours at
// once: every lease then looks run out although each worker was heard a moment ago, or, once the
// clock is set back, a dead worker's lease lasts for hours. So the wall clock is asked once, as a
// run is first seen here; from then on only a clock that never jumps counts.

/** What a lease says of one run. */
export interface Leased {
  id: string;
  token: string | null;
  leaseUntil: string | null;
  /** When its contact limit is counted from. */
  since: string;
}

export interface Silence {
  /** How long its worker has said nothing. */
  silentMs: number;
  /** How long this attempt has gone on. */
  goingMs: number;
}

/** A step of the wall clock larger than this, against the other clock, is a jump. */
const JUMP_MS = 5_000;

interface Seen {
  token: string | null;
  lease: string | null;
  /** By the steady clock: when it was last heard, and when its attempt began. */
  heard: number;
  began: number;
}

/** Whether the wall clock jumped, as seen from one look to the next. */
export class JumpWatch {
  private last: { wall: number; steady: number } | undefined;
  private at = Number.NEGATIVE_INFINITY;

  /** True when it jumped less than `ms` ago; asked regularly, or it sees a jump late. */
  jumped(wall: number, steady: number, ms = 0): boolean {
    const { last } = this;
    this.last = { wall, steady };
    if (last && Math.abs(wall - last.wall - (steady - last.steady)) > JUMP_MS) this.at = steady;
    return steady - this.at <= ms;
  }
}

export class Silences {
  private seen = new Map<string, Seen>();
  private looked = Number.NEGATIVE_INFINITY;

  constructor(private readonly leaseMs: number) {}

  /** All the going runs, as the database has them now. `jumped`: the wall clock did since the last. */
  look(
    rows: readonly Leased[],
    wall: number,
    steady: number,
    jumped: boolean,
  ): Map<string, Silence> {
    const next = new Map<string, Seen>();
    // By the wall clock: a lease that ends later than one just given can says nothing of the past.
    const ago = (lease: string | null) =>
      lease ? Math.max(0, this.leaseMs - (Date.parse(lease) - wall)) : this.leaseMs;
    for (const row of rows) {
      const was = this.seen.get(row.id);
      const same = was?.token === row.token ? was : undefined;
      const silent = jumped ? 0 : ago(row.leaseUntil);
      const heard = !same
        ? steady - silent
        : same.lease === row.leaseUntil
          ? same.heard
          : // Heard since the last look, whatever the wall clock says of it.
            steady - Math.min(silent, Math.max(0, steady - this.looked));
      const going = jumped ? 0 : Math.max(0, wall - Date.parse(row.since));
      next.set(row.id, {
        token: row.token,
        lease: row.leaseUntil,
        heard,
        began: same ? same.began : steady - going,
      });
    }
    this.seen = next;
    this.looked = steady;
    return new Map(
      [...next].map(([id, s]) => [id, { silentMs: steady - s.heard, goingMs: steady - s.began }]),
    );
  }
}
