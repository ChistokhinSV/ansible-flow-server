// Two servers on one database: the work goes to one, and nobody is locked out by it. On both
// databases (PostgreSQL when AFS_TEST_POSTGRES_URL is set), and two whole servers on PostgreSQL.
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type Config, loadConfig } from '../../src/server/config';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { HOLDER, WorkHold } from '../../src/server/db/workHold';
import { createLogger } from '../../src/server/log';
import { startServer } from '../../src/server/serve';

const root = mkdtempSync(join(tmpdir(), 'afs-hold-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const postgres = process.env.AFS_TEST_POSTGRES_URL;
const folder = (name: string) => {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const logTo = (lines: string[]) =>
  createLogger({ level: 'info', format: 'text', write: (l) => lines.push(l) });

for (const [name, config] of [
  ['SQLite', { kind: 'sqlite', file: join(root, 'afs.db') }],
  ['PostgreSQL', postgres ? { kind: 'postgres', url: postgres } : undefined],
] as [string, Config['database'] | undefined][]) {
  describe.skipIf(!config)(`whose work a database is, on ${name}`, () => {
    let database: Database;
    let now = 0;
    const holds: WorkHold[] = [];
    const lines: string[] = [];
    const server = async (dir: string) => {
      const hold = new WorkHold(database.db, folder(`${name}-${dir}`), logTo(lines), {
        beatMs: 3_600_000,
        clock: () => now,
      });
      await hold.start();
      holds.push(hold);
      return hold;
    };
    const later = async (seconds: number, ...beating: WorkHold[]) => {
      for (let i = 0; i < seconds; i += 10) {
        now += 10_000;
        for (const h of beating) await h.look();
      }
    };
    beforeAll(async () => {
      if (!config) return;
      database = openDatabase(config);
      await migrate(database.db as never);
    });
    afterEach(async () => {
      for (const h of holds.splice(0)) await h.stop();
      await database.db.deleteFrom('setting').where('name', '=', HOLDER).execute();
      lines.length = 0;
    });
    afterAll(() => database?.close());

    it('AFS-568: a server without the work may change nothing, and learns so when it is asked', async () => {
      const one = await server('one');
      expect(await one.notChanging()).toBeUndefined();
      const two = await server('two');
      expect(await two.notChanging()).toMatch(/^Nothing was changed: another server works on/);
      // Cut off while a restore put the database into the hands of another: it has not looked
      // since and still thinks it has the work.
      await database.db.deleteFrom('setting').where('name', '=', HOLDER).execute();
      await two.look();
      expect([one.holds, two.holds]).toEqual([true, true]);
      expect(await one.notChanging()).toMatch(/another server works on the database/);
      expect(await two.notChanging()).toBeUndefined();
    });

    it('a second server with a folder of its own takes nothing and says so once, also as the first restarts', async () => {
      const one = await server('one');
      const two = await server('two');
      await later(300, one, two);
      expect([one.holds, two.holds]).toEqual([true, false]);
      expect(two.notTaking).toBe('takes no runs: another server works on its database');
      await one.stop();
      await later(100, two);
      expect(two.holds).toBe(false);
      const again = await server('one');
      expect(again.holds).toBe(true);
      await later(300, again, two);
      expect([again.holds, two.holds]).toEqual([true, false]);
      expect(lines.filter((l) => l.includes('Never run two servers on one database'))).toHaveLength(
        1,
      );
    });

    it('the same folder has the work at once: after a crash, and beside the one it replaces', async () => {
      const old = await server('one');
      const next = await server('one');
      expect(next.holds).toBe(true);
      await later(30, old, next);
      await old.stop();
      await later(10, next);
      expect(next.holds).toBe(true);
    });

    it('a server that is gone is replaced, and has its work back when it returns: never two at once', async () => {
      const gone = await server('one');
      const two = await server('two');
      let told = 0;
      two.onHeld = () => told++;
      await later(50, two);
      // The silent one lets go long before the other takes over.
      expect([gone.holds, two.holds]).toEqual([false, false]);
      await later(80, two);
      expect([two.holds, told]).toEqual([true, 1]);
      const back = await server('one');
      expect([back.holds, two.holds]).toEqual([false, true]);
      await two.look();
      expect([back.holds, two.holds]).toEqual([false, false]);
      await back.look();
      expect([back.holds, two.holds]).toEqual([true, false]);
      await later(300, back, two);
      expect([back.holds, two.holds]).toEqual([true, false]);
    });
  });
}

describe.skipIf(!postgres)('two servers on one PostgreSQL', () => {
  const NAME = 'afs_two_servers';
  const inside = async (sql: string) => {
    const client = new pg.Client({ connectionString: postgres });
    await client.connect();
    await client.query(sql).finally(() => client.end());
  };
  beforeAll(async () => {
    await inside(`drop database if exists ${NAME}`);
    await inside(`create database ${NAME}`);
  });
  afterAll(() => inside(`drop database if exists ${NAME} with (force)`));

  it('the second serves its pages, says that it takes no work, and the first has it again after a restart', async () => {
    const url = new URL(postgres as string);
    url.pathname = `/${NAME}`;
    const key = join(root, 'shared.key');
    writeFileSync(key, `${randomBytes(32).toString('base64')}\n`);
    const start = (dir: string, lines: string[]) =>
      startServer(
        {
          ...loadConfig({
            AFS_DATA_DIR: folder(dir),
            AFS_TLS: 'off',
            AFS_CONTAINER_ENGINE: 'off',
            AFS_DATABASE_URL: url.href,
            AFS_MASTER_KEY_FILE: key,
          }),
          host: '127.0.0.1',
          port: 0,
        },
        logTo(lines),
      );
    const said: string[] = [];
    let first = await start('first', []);
    const second = await start('second', said);
    const work = async (at: string) =>
      ((await (await fetch(`${at}/readyz`)).json()) as { checks: { work?: object } }).checks.work;
    try {
      expect(await work(first.url)).toBeUndefined();
      expect(await work(second.url)).toEqual({ state: 'warn' });
      expect(said.join('\n')).toContain('Never run two servers on one database');
      await first.stop('test');
      expect(await work(second.url)).toEqual({ state: 'warn' });
      first = await start('first', []);
      expect(await work(first.url)).toBeUndefined();
    } finally {
      await first.stop('test');
      await second.stop('test');
    }
  }, 60_000);
});
