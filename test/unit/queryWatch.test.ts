// R2T3-4: a query over a dead connection must end, and one that is only slow must not be cut. The
// PostgreSQL here is a few lines that can fall silent as a machine does that went away.
import { type AddressInfo, createServer, type Socket } from 'node:net';
import { sql } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';
import { type Database, openDatabase, unnamed } from '../../src/server/db/database';
import { databaseAway } from '../../src/server/db/outage';
import { atLeisure } from '../../src/server/db/queryWatch';

const message = (type: string, body: Buffer = Buffer.alloc(0)) => {
  const head = Buffer.alloc(5);
  head.write(type, 0);
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
};
const int = (n: number, size: 2 | 4 = 4) => {
  const b = Buffer.alloc(size);
  if (size === 2) b.writeInt16BE(n);
  else b.writeInt32BE(n);
  return b;
};
const READY = message('Z', Buffer.from('I'));
const rows = (names: string[], lines: string[][]) =>
  Buffer.concat([
    message(
      'T',
      Buffer.concat([
        int(names.length, 2),
        ...names.map((n) =>
          Buffer.concat([
            Buffer.from(`${n}\0`),
            int(0),
            int(0, 2),
            int(25),
            int(-1, 2),
            int(-1),
            int(0, 2),
          ]),
        ),
      ]),
    ),
    ...lines.map((line) =>
      message(
        'D',
        Buffer.concat([
          int(line.length, 2),
          ...line.map((v) => Buffer.concat([int(Buffer.byteLength(v)), Buffer.from(v)])),
        ]),
      ),
    ),
    message('C', Buffer.from('SELECT 1\0')),
  ]);

/** Of a query sent as text alone. */
const NO_VALUES: string[] = [];

/** What a PostgreSQL does, as far as these tests ask it. */
class Fake {
  /** Nothing is answered, not even a new connection. */
  silent = false;
  /** Whether it says that it works on the queries it has not answered. */
  works = true;
  readonly cancelled: number[] = [];
  /** The name each connection gave itself, and the settings it asked for. */
  readonly names: string[] = [];
  readonly settings: string[] = [];
  private pids = 100;
  readonly open = new Map<number, { socket: Socket; query: string }>();
  private readonly server = createServer((socket) => this.serve(socket));

  async listen(): Promise<string> {
    await new Promise<void>((done) => this.server.listen(0, '127.0.0.1', done));
    return `postgres://afs@127.0.0.1:${(this.server.address() as AddressInfo).port}/afs`;
  }

  close(): void {
    for (const { socket } of this.open.values()) socket.destroy();
    this.server.close();
  }

  /** Answers the query a connection waits for. */
  answer(pid: number): void {
    const one = this.open.get(pid);
    if (one) one.query = '';
    one?.socket.write(Buffer.concat([rows(['n'], [['1']]), READY]));
  }

  private serve(socket: Socket): void {
    const pid = ++this.pids;
    let got = Buffer.alloc(0);
    let begun = false;
    let parsed = '';
    this.open.set(pid, { socket, query: '' });
    socket.on('error', () => undefined);
    socket.on('close', () => this.open.delete(pid));
    socket.on('data', (data) => {
      got = Buffer.concat([got, data]);
      if (this.silent) return;
      while (got.length >= (begun ? 5 : 4)) {
        const size = got.readInt32BE(begun ? 1 : 0) + (begun ? 1 : 0);
        if (got.length < size) return;
        const one = got.subarray(0, size);
        got = got.subarray(size);
        if (!begun) {
          begun = true;
          const said = one.toString('utf8', 8).split('\0');
          this.names.push(said[said.indexOf('application_name') + 1] ?? '');
          socket.write(
            Buffer.concat([
              message('R', int(0)),
              message('K', Buffer.concat([int(pid), int(1)])),
              READY,
            ]),
          );
          continue;
        }
        const type = String.fromCharCode(one[0] as number);
        if (type === 'Q') this.query(pid, one.toString('utf8', 5, size - 1), NO_VALUES);
        if (type === 'P') parsed = one.toString('utf8', 6).split('\0')[0] ?? '';
        if (type === 'B') this.query(pid, parsed, this.values(one));
      }
    });
  }

  /** The parameters of a Bind message, as text. */
  private values(bind: Buffer): string[] {
    let at = bind.indexOf(0, bind.indexOf(0, 5) + 1) + 1;
    at += 2 + 2 * bind.readInt16BE(at);
    const n = bind.readInt16BE(at);
    at += 2;
    return Array.from({ length: n }, () => {
      const size = bind.readInt32BE(at);
      const value = bind.toString('utf8', at + 4, at + 4 + size);
      at += 4 + size;
      return value;
    });
  }

  private query(pid: number, text: string, values: string[]): void {
    const me = this.open.get(pid);
    if (!me) return;
    if (/^select set_config/.test(text)) {
      this.settings.push(text);
      const extended = values !== NO_VALUES;
      me.socket.write(
        Buffer.concat([
          ...(extended ? [message('1'), message('2')] : []),
          rows(['set'], [['']]),
          READY,
        ]),
      );
    } else if (/^select pid, query/.test(text)) {
      const going = [...this.open].filter(([, o]) => o.query && this.works);
      me.socket.write(
        Buffer.concat([
          message('1'),
          message('2'),
          rows(
            ['pid', 'query'],
            going.map(([p, o]) => [String(p), o.query]),
          ),
          READY,
        ]),
      );
    } else if (/^select pg_cancel/.test(text)) {
      this.cancelled.push(Number(values[0]));
      me.socket.write(Buffer.concat([message('1'), message('2'), rows(['done'], [['t']]), READY]));
    } else if (/^select pg_terminate/.test(text))
      me.socket.write(Buffer.concat([message('1'), message('2'), rows(['done'], []), READY]));
    else me.query = text;
  }
}

describe('a query that gets no answer', () => {
  let database: Database | undefined;
  let fake: Fake;
  const start = async (options: object = {}, query = '') => {
    fake = new Fake();
    database = openDatabase({ kind: 'postgres', url: (await fake.listen()) + query }, 'afs', {
      limitMs: 200,
      lookMs: 20,
      askMs: 200,
      cancelMs: 100,
      mostMs: 60_000,
      ...options,
    });
    return database.db;
  };
  afterEach(async () => {
    fake.close();
    await database?.close();
  });
  const waiting = async (not?: number) => {
    for (let i = 0; i < 200; i++) {
      const pid = [...fake.open].find(([p, o]) => o.query && p !== not)?.[0];
      if (pid) return pid;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('No query came');
  };
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** How a query ended, or that it has not after `ms`. */
  const within = (work: Promise<unknown>, ms: number) =>
    Promise.race([
      work.then(
        () => 'answered',
        (e) => e as Error,
      ),
      pause(ms).then(() => 'waits'),
    ]);

  it('ends as one whose connection broke when the machine is gone, and the next goes to the new one', async () => {
    const db = await start();
    const asked = sql`select 1 as n`.execute(db);
    await waiting();
    fake.silent = true;
    const ended = await within(asked, 3_000);
    expect(ended).toBeInstanceOf(Error);
    expect(databaseAway(ended)).toBe(true);
    fake.silent = false;
    const next = sql`select 1 as n`.execute(db);
    fake.answer(await waiting());
    expect((await next).rows).toEqual([{ n: '1' }]);
  });

  it('R3T3-4, R3T3-5: goes by the name of the server, and asks PostgreSQL to notice its end', async () => {
    const db = await start({}, '?application_name=mine&connect_timeout=5');
    const asked = sql`select 1 as n`.execute(db);
    const pid = await waiting();
    // The watch asks after it on a connection of its own.
    await within(asked, 600);
    fake.answer(pid);
    await asked;
    expect(new Set(fake.names)).toEqual(new Set(['afs', 'afs check']));
    expect(fake.settings[0]).toMatch(/tcp_keepalives_idle', '30'/);
    expect(unnamed('postgres://a@h/d?application_name=x')).toBe('postgres://a@h/d');
    expect(unnamed('postgres://a@h/d?ssl=true&application_name=x%20y&p=1')).toBe(
      'postgres://a@h/d?ssl=true&p=1',
    );
  });

  it('ends when PostgreSQL does not know of it (another one has the address now)', async () => {
    const db = await start();
    fake.works = false;
    expect(await within(sql`select 1 as n`.execute(db), 3_000)).toBeInstanceOf(Error);
  });

  it('goes on while PostgreSQL works on it, however slow', async () => {
    const db = await start();
    const asked = sql`select 1 as n`.execute(db);
    const pid = await waiting();
    expect(await within(asked, 1_000)).toBe('waits');
    expect(fake.cancelled).toEqual([]);
    fake.answer(pid);
    expect((await asked).rows).toEqual([{ n: '1' }]);
  });

  it('is cancelled past the most a query may take, except work the server does at leisure', async () => {
    const db = await start({ mostMs: 500 });
    const asked = sql`select 1 as n`.execute(db);
    const pid = await waiting();
    expect(await within(asked, 3_000)).toBeInstanceOf(Error);
    expect(fake.cancelled).toEqual([pid]);
    const slow = atLeisure(() => sql`select 2 as n`.execute(db));
    const other = await waiting(pid);
    expect(await within(slow, 1_500)).toBe('waits');
    fake.answer(other);
    await slow;
    expect(fake.cancelled).toEqual([pid]);
  });
});

const url = process.env.AFS_TEST_POSTGRES_URL;
describe.skipIf(!url)('the same on a real PostgreSQL', () => {
  const opened: Database[] = [];
  const open = (name: string, mostMs: number) => {
    const database = openDatabase({ kind: 'postgres', url: url as string }, name, {
      limitMs: 300,
      lookMs: 50,
      mostMs,
    });
    opened.push(database);
    return database.db;
  };
  afterEach(async () => {
    for (const d of opened.splice(0)) await d.close();
  });

  it('leaves a slow query alone, and cancels one past the most it may take', async () => {
    const slow = await sql<{ n: string }>`select pg_sleep(2)::text as n`.execute(
      open('afs watch slow', 60_000),
    );
    expect(slow.rows).toHaveLength(1);
    const db = open('afs watch long', 600);
    const e = await sql`select pg_sleep(20)`.execute(db).catch((x) => x);
    expect(e).toMatchObject({ code: '57014' });
    expect(databaseAway(e)).toBe(true);
    // The connection it was on is as good as before.
    expect((await sql`select 1 as n`.execute(db)).rows).toEqual([{ n: 1 }]);
  });

  it('R3T3-4, R3T3-5: has the name and the settings of the server, whatever its address says', async () => {
    const at = `${url}${url?.includes('?') ? '&' : '?'}application_name=mine`;
    const database = openDatabase({ kind: 'postgres', url: at }, 'afs watch name', {});
    opened.push(database);
    const { rows: got } = await sql`select current_setting('application_name') as name,
      current_setting('tcp_keepalives_idle') as idle,
      current_setting('tcp_keepalives_count') as count`.execute(database.db);
    expect(got).toEqual([{ name: 'afs watch name', idle: '30', count: '6' }]);
  });

  it('frees a lock that a connection cut off in a transaction still holds', async () => {
    const db = open('afs watch lock', 60_000);
    let go = () => undefined as void;
    const cut = db
      .transaction()
      .execute(async (trx) => {
        await sql`select pg_advisory_xact_lock(727272)`.execute(trx);
        await new Promise<void>((done) => {
          go = done;
        });
        await sql`select 1`.execute(trx);
      })
      .catch((e) => e);
    await new Promise((r) => setTimeout(r, 300));
    await db.transaction().execute((trx) => sql`select pg_advisory_xact_lock(727272)`.execute(trx));
    go();
    expect(await cut).toBeInstanceOf(Error);
  });
});
