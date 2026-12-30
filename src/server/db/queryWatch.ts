// AFS-567: a query whose connection is dead (the database moved to another machine, a firewall
// dropped the connection) gets no answer and no error for many minutes: TCP goes on sending it
// again. Whoever waits for it, a schedule's look for example, waits as long and does nothing else.
//
// Time alone does not tell such a query from one that is slow, and a slow one must not be cut. So
// one that has had no answer for LIMIT_MS is asked after, over a connection of its own: while
// PostgreSQL says that it works on it, it goes on, up to MOST_MS (work the server does at leisure,
// a migration or the clean-up, as long as it takes). One it does not know, or a database that
// cannot be reached, loses its connection: the query fails as when a connection breaks, and the
// pool makes another.
//
// What was sent over such a connection may have been done all the same. That is so whenever a
// connection breaks, and whoever writes has to look before it writes again.
import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import pg from 'pg';

const LIMIT_MS = 60_000;
const MOST_MS = 10 * 60_000;
const LOOK_MS = 15_000;
/** For the connection that asks, and for its answer. */
const ASK_MS = 5_000;
/** After this a query PostgreSQL was asked to cancel loses its connection. */
const CANCEL_MS = 10_000;
/** As much of a query as is compared (PostgreSQL shows 1,024 bytes of one, unless set). */
const TEXT = 200;

const leisure = new AsyncLocalStorage<true>();

/** Queries of `work` may take as long as PostgreSQL works on them. */
export const atLeisure = <T>(work: () => Promise<T>): Promise<T> => leisure.run(true, work);

export interface WatchOptions {
  limitMs?: number;
  mostMs?: number;
  lookMs?: number;
  askMs?: number;
  cancelMs?: number;
}

interface Going {
  client: pg.PoolClient;
  text: string;
  since: number;
  /** When it was last asked after. */
  asked: number;
  leisure: boolean;
  /** When PostgreSQL was asked to cancel it. */
  cancelled?: number;
}

interface Backend {
  pid: number;
  query: string;
}

/** The process that serves a connection, as PostgreSQL said when it was made. */
const pidOf = (client: pg.PoolClient) => (client as unknown as { processID?: number }).processID;

/** Ends a connection at once: what waits for it fails, and the pool drops it. */
function drop(client: pg.PoolClient): void {
  (
    client as unknown as { connection?: { stream?: { destroy(): void } } }
  ).connection?.stream?.destroy();
}

export class QueryWatch {
  private readonly going = new Set<Going>();
  private readonly limit: number;
  private readonly most: number;
  private readonly every: number;
  private readonly ask: number;
  private readonly cancel: number;
  private timer: NodeJS.Timeout | undefined;
  private looking = false;

  constructor(
    private readonly connection: string,
    /** The name its connections have in PostgreSQL. */
    private readonly name: string,
    options: WatchOptions = {},
  ) {
    this.limit = options.limitMs ?? LIMIT_MS;
    this.most = options.mostMs ?? MOST_MS;
    this.every = options.lookMs ?? LOOK_MS;
    this.ask = options.askMs ?? ASK_MS;
    this.cancel = options.cancelMs ?? CANCEL_MS;
  }

  /** Every query of this connection is watched from here on. */
  watch(client: pg.PoolClient): void {
    const query = client.query.bind(client) as (...args: unknown[]) => unknown;
    client.query = ((...args: unknown[]) => {
      const answer = query(...args);
      if (!(answer instanceof Promise)) return answer;
      const [first] = args;
      const text = typeof first === 'string' ? first : (first as { text?: string })?.text;
      const now = performance.now();
      const one: Going = {
        client,
        text: (text ?? '').slice(0, TEXT),
        since: now,
        asked: now,
        leisure: leisure.getStore() === true,
      };
      this.going.add(one);
      this.timer ??= setInterval(() => void this.look(), this.every).unref();
      return answer.finally(() => this.going.delete(one));
    }) as typeof client.query;
  }

  stop(): void {
    clearInterval(this.timer);
  }

  private async look(): Promise<void> {
    if (this.looking) return;
    this.looking = true;
    try {
      const now = performance.now();
      for (const one of this.going)
        if (one.cancelled !== undefined && now - one.cancelled > this.cancel) drop(one.client);
      const late = [...this.going].filter(
        (one) => one.cancelled === undefined && now - one.asked > this.limit,
      );
      if (!late.length) return;
      const known = await this.known(late.filter((one) => !one.leisure && this.tooLong(one)));
      for (const one of late) {
        if (!this.going.has(one)) continue;
        one.asked = performance.now();
        if (known === 'unreachable') drop(one.client);
        // The database is there and does not let anybody ask: its word is missing, not the query's.
        else if (known === 'refused') {
          if (this.tooLong(one) && !one.leisure) drop(one.client);
        } else {
          const same = known.filter((b) => b.query.slice(0, TEXT) === one.text);
          if (same.some((b) => b.pid === pidOf(one.client))) {
            if (this.tooLong(one) && !one.leisure) one.cancelled = performance.now();
          }
          // Behind a pooler (pgbouncer) the process is another than the connection was told.
          else if (!same.length || (this.tooLong(one) && !one.leisure)) drop(one.client);
        }
      }
    } finally {
      this.looking = false;
    }
  }

  private tooLong(one: Going): boolean {
    return performance.now() - one.since > this.most;
  }

  /**
   * The queries PostgreSQL works on for this server. Those in `cancel` are cancelled, when they
   * still are what this server asked. So are connections of this server that PostgreSQL still
   * keeps in the middle of a transaction and that nothing was heard of for as long as a query may
   * take: their other end is gone, and their locks would hold up everything after them.
   */
  private async known(cancel: Going[]): Promise<Backend[] | 'unreachable' | 'refused'> {
    const client = new pg.Client({
      connectionString: this.connection,
      application_name: `${this.name} check`,
      connectionTimeoutMillis: this.ask,
      query_timeout: this.ask,
    });
    client.on('error', () => undefined);
    try {
      await client.connect();
      await client.query(
        `select pg_terminate_backend(pid) from pg_stat_activity
         where application_name = $1 and datname = current_database() and usename = current_user
         and state in ('idle in transaction', 'idle in transaction (aborted)')
         and state_change < now() - $2::float8 * interval '1 millisecond'`,
        [this.name, this.limit],
      );
      const { rows } = await client.query<Backend>(
        `select pid, query from pg_stat_activity
         where application_name = $1 and datname = current_database() and state = 'active'`,
        [this.name],
      );
      for (const one of cancel)
        if (this.going.has(one))
          await client.query(
            `select pg_cancel_backend(pid) from pg_stat_activity
             where pid = $1 and application_name = $2 and state = 'active' and left(query, $3) = $4`,
            [pidOf(one.client), this.name, TEXT, one.text],
          );
      return rows;
    } catch (e) {
      // An SQLSTATE is PostgreSQL's own answer: too many connections, or a role that may not.
      const { code } = e as { code?: unknown };
      return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) && !/^(08|57P)/.test(code)
        ? 'refused'
        : 'unreachable';
    } finally {
      // A connection that hangs is not waited for.
      const bye = client.end().catch(() => undefined);
      const timer = setTimeout(() => drop(client as unknown as pg.PoolClient), this.ask);
      timer.unref();
      void bye.finally(() => clearTimeout(timer));
    }
  }
}
