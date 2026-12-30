// AFS-474: a restored backup does nothing by itself. What was under way in it (runs, one-time
// schedules, messages) may have gone on after the backup was taken, so the first start holds it;
// an ordinary restart of the same server goes on with it, as before.
import { randomUUID } from 'node:crypto';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { type AddressInfo, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as tar from 'tar';
import { afterAll, describe, expect, it } from 'vitest';
import { type Config, loadConfig } from '../../src/server/config';
import { openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import type { PreparedLaunch } from '../../src/server/launch/prepare';
import { createLogger } from '../../src/server/log';
import { backup, restore } from '../../src/server/ops/backup';
import { createProject, createWorkspace } from '../../src/server/projects/store';
import { RunQueue } from '../../src/server/runs/queue';
import { loadMasterKey } from '../../src/server/secrets/masterKey';
import { startServer } from '../../src/server/serve';

const root = mkdtempSync(join(tmpdir(), 'afs-restored-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const DANA = { id: 'u-dana', login: 'dana' };
const HOUR = 3_600_000;

const configOf = (dir: string): Config => ({
  ...loadConfig({ AFS_DATA_DIR: dir, AFS_TLS: 'off', AFS_CONTAINER_ENGINE: 'off' }),
  host: '127.0.0.1',
  port: 0,
});

/** Starts the server on a data folder and stops it; what it logged. */
async function once(dir: string, atWork?: () => Promise<unknown>): Promise<string> {
  const lines: string[] = [];
  const log = createLogger({ level: 'info', format: 'text', write: (l) => lines.push(l) });
  const server = await startServer(configOf(dir), log);
  await atWork?.();
  await server.stop('test');
  return lines.join('\n');
}

async function read<T>(
  dir: string,
  ask: (db: ReturnType<typeof openDatabase>['db']) => Promise<T>,
) {
  const database = openDatabase(configOf(dir).database);
  try {
    return await ask(database.db);
  } finally {
    await database.close();
  }
}

/** A data folder of a server that was at work: runs in every state, schedules, a message. */
async function atWork(dir: string) {
  mkdirSync(dir, { recursive: true });
  const config = configOf(dir);
  const key = loadMasterKey(config);
  const database = openDatabase(config.database);
  const db = database.db;
  await migrate(db as never);
  const ws = await createWorkspace(db, { key: 'net', name: 'Network' });
  const project = (await createProject(db, ws.id, { key: 'edge', name: 'Edge' }, false)).id;
  const queue = new RunQueue(db, database.kind, key, { maxRuns: 9, perProject: 9 });
  const launch: PreparedLaunch = {
    operation: 'c-1',
    project,
    commit: 'a'.repeat(40),
    ref: 'main',
    flow: { file: 'ping.flow.yaml', key: 'ping', name: 'Ping', version: 1 },
    mode: 'real',
    inputs: {},
    targets: ['fw-edge-01'],
    credentials: [],
  };
  const make = async () => (await queue.enqueue(launch, {}, DANA, 'Nightly')).id;
  const claim = async (id: string) => {
    const job = await queue.claim('w1');
    expect(job?.run.id).toBe(id);
    return job?.token as string;
  };
  const ended = await make();
  const endedToken = await claim(ended);
  await queue.start(ended, endedToken);
  await queue.finish(ended, endedToken, 'succeeded');
  const waiting = await make();
  const waitingToken = await claim(waiting);
  await queue.start(waiting, waitingToken);
  await queue.wait(waiting, waitingToken);
  await db
    .insertInto('run_gate')
    .values({
      id: 'g1',
      run_id: waiting,
      node_id: 'n1',
      node_key: 'ok',
      title: 'Go on?',
      segment: '1',
      status: 'waiting',
      carried_json: '{}',
      deadline: new Date(Date.now() - HOUR).toISOString(),
      approval_json: null,
      decided_by: null,
      decided_at: null,
      comment: null,
      created_at: new Date().toISOString(),
      evidence_json: null,
    })
    .execute();
  const running = await make();
  await queue.start(running, await claim(running));
  // Taken by a worker that had not begun: an ordinary restart gives it again.
  const claimed = await make();
  await claim(claimed);
  const queued = await make();
  const at = new Date().toISOString();
  await db
    .insertInto('launch_config')
    .values({
      id: 'c-1',
      project_id: project,
      name: 'Nightly',
      flow_file: 'ping.flow.yaml',
      mode: 'real',
      inputs_json: '{}',
      created_at: at,
      updated_at: at,
    } as never)
    .execute();
  const schedule = async (name: string, kind: 'cron' | 'once', nextInMs: number) => {
    const next = new Date(Date.now() + nextInMs).toISOString();
    await db
      .insertInto('schedule')
      .values({
        id: name,
        config_id: 'c-1',
        name,
        kind,
        cron: kind === 'cron' ? '0 3 * * *' : null,
        timezone: 'UTC',
        once_at: kind === 'once' ? next : null,
        enabled: 1,
        mode: null,
        inputs_json: '{}',
        commit_id: null,
        missed: 'once',
        overlap: 'skip',
        owner_id: DANA.id,
        owner_login: DANA.login,
        next_at: next,
        last_at: null,
        last_result: null,
        last_detail: null,
        last_run_id: null,
        last_errors_json: null,
        off_why: null,
        firing_json: null,
        created_by: 'dana',
        created_at: at,
        updated_at: at,
      })
      .execute();
  };
  await schedule('once-passed', 'once', -HOUR);
  await schedule('once-ahead', 'once', 48 * HOUR);
  await schedule('nightly', 'cron', -HOUR);
  await db
    .insertInto('notification')
    .values({
      id: randomUUID(),
      event_id: 'e1',
      event: 'run.ended',
      channel: 'webhook',
      recipient: 'netops',
      target: 'http://127.0.0.1:1/hook',
      message_json: '{"subject":"","text":"","payload":{}}',
      run_id: null,
      dedupe: null,
      status: 'pending',
      attempts: 0,
      next_at: new Date(Date.now() + HOUR).toISOString(),
      last_error: null,
      created_at: at,
      sent_at: null,
    })
    .execute();
  await db
    .insertInto('idempotency_key')
    .values({ id: 'k1', body_hash: 'b', status: null, answer: null, created_at: at })
    .execute();
  await database.close();
  return { ended, waiting, running, claimed, queued };
}

describe('the first start after a restore (AFS-474)', () => {
  it('holds what the backup had under way, and the next restart is an ordinary one', async () => {
    const from = join(root, 'from');
    const ids = await atWork(from);
    const file = join(root, 'b.tar.gz');
    const { manifest } = await backup(configOf(from), file);
    const to = join(root, 'to');
    mkdirSync(to, { recursive: true });
    cpSync(join(from, 'master.key'), join(to, 'master.key'));
    await restore(configOf(to), file);
    // AFS-478: two more, taken to fire just as the backup was made.
    const night = new Date();
    night.setUTCHours(3, 0, 0, 0);
    // Before three o'clock UTC the next night is today.
    if (night.getTime() <= Date.now()) night.setUTCDate(night.getUTCDate() + 1);
    const nextNight = night.toISOString();
    await read(to, async (db) => {
      const row = await db
        .selectFrom('schedule')
        .selectAll()
        .where('id', '=', 'once-ahead')
        .executeTakeFirstOrThrow();
      const due = new Date(Date.now() - HOUR).toISOString();
      const firing_json = JSON.stringify({ id: 'f', due, beat: due, rev: row.updated_at });
      await db
        .insertInto('schedule')
        .values([
          { ...row, id: 'once-taken', enabled: 0, next_at: null, firing_json },
          {
            ...row,
            id: 'nightly-taken',
            kind: 'cron',
            cron: '0 3 * * *',
            next_at: nextNight,
            firing_json,
          },
        ])
        .execute();
    });
    const said = await once(to);
    expect(said).toContain('First start after a restore');

    const runs = await read(to, (db) => db.selectFrom('run').selectAll().execute());
    const run = (id: string) => runs.find((r) => r.id === id);
    // No run was made by a schedule, and the one that ended is as it was.
    expect(runs).toHaveLength(5);
    expect(run(ids.ended)).toMatchObject({ state: 'succeeded', error: null });
    const day = manifest.createdAt.slice(0, 10);
    for (const [id, was] of [
      [ids.queued, 'was waiting in the queue'],
      [ids.claimed, 'was going'],
      [ids.running, 'was going'],
      [ids.waiting, 'was waiting for an approval'],
    ] as const) {
      const r = run(id);
      expect(r).toMatchObject({ state: 'lost', lease_token: null });
      expect(r?.ended_at).toBeTruthy();
      expect(r?.error).toContain(`restored from the backup of ${day}`);
      expect(r?.error).toContain(was);
      expect(r?.error).toContain('is not known');
    }
    const gate = await read(to, (db) =>
      db.selectFrom('run_gate').select('status').executeTakeFirstOrThrow(),
    );
    expect(gate.status).toBe('cancelled');

    const schedules = await read(to, (db) => db.selectFrom('schedule').selectAll().execute());
    const s = (id: string) => schedules.find((x) => x.id === id);
    expect(s('once-passed')).toMatchObject({ enabled: 0, next_at: null, last_result: 'skipped' });
    expect(s('once-passed')?.off_why).toContain('whether it ran is not known');
    expect(s('once-taken')).toMatchObject({ enabled: 0, next_at: null, firing_json: null });
    expect(s('once-taken')?.off_why).toContain('whether it ran is not known');
    expect(s('nightly-taken')).toMatchObject({
      enabled: 1,
      next_at: nextNight,
      last_result: 'skipped',
      firing_json: null,
    });
    expect(s('once-ahead')).toMatchObject({ enabled: 1, last_result: null });
    expect(s('nightly')).toMatchObject({ enabled: 1, last_result: 'skipped', last_run_id: null });
    expect(Date.parse(s('nightly')?.next_at as string)).toBeGreaterThan(Date.now());

    const message = await read(to, (db) =>
      db.selectFrom('notification').selectAll().executeTakeFirstOrThrow(),
    );
    expect(message.status).toBe('failed');
    expect(message.last_error).toContain('may have been sent');
    const resend = await read(to, (db) =>
      db.selectFrom('idempotency_key').selectAll().executeTakeFirstOrThrow(),
    );
    expect(resend.status).toBe(409);
    const audit = await read(to, (db) =>
      db.selectFrom('audit_entry').select(['action', 'object_name']).execute(),
    );
    expect(audit).toContainEqual({ action: 'server.restore', object_name: null });
    expect(audit).toContainEqual({ action: 'schedule.change', object_name: 'once-passed' });

    // Work of after the restore goes on over a restart.
    await read(to, (db) =>
      db
        .updateTable('run')
        .set({ state: 'queued', error: null, ended_at: null })
        .where('id', '=', ids.queued)
        .execute(),
    );
    expect(await once(to)).not.toContain('First start after a restore');
    const again = await read(to, (db) =>
      db.selectFrom('run').select('state').where('id', '=', ids.queued).executeTakeFirstOrThrow(),
    );
    expect(again.state).toBe('queued');
  });

  it('AFS-512: a start that fails at the redirect port takes no run and fires no schedule', async () => {
    const dir = join(root, 'port-taken');
    const ids = await atWork(dir);
    const taken = createServer().listen(0, '127.0.0.1');
    await new Promise((done) => taken.once('listening', done));
    const { port } = taken.address() as AddressInfo;
    const lines: string[] = [];
    const log = createLogger({ level: 'info', format: 'text', write: (l) => lines.push(l) });
    const start = startServer({ ...configOf(dir), tls: 'on', httpPort: port }, log);
    await expect(start).rejects.toThrow(/EADDRINUSE/);
    taken.close();
    expect(lines.join('\n')).not.toContain('Schedule did not launch');
    const s = await read(dir, (db) =>
      db
        .selectFrom('schedule')
        .select(['enabled', 'last_detail', 'firing_json'])
        .where('id', '=', 'once-passed')
        .executeTakeFirstOrThrow(),
    );
    expect(s).toEqual({ enabled: 1, last_detail: null, firing_json: null });
    const run = await read(dir, (db) =>
      db.selectFrom('run').select('state').where('id', '=', ids.queued).executeTakeFirstOrThrow(),
    );
    expect(run.state).toBe('queued');
  });

  it('AFS-475: after a restore that was cut off the server says so, and does not start empty', async () => {
    const from = join(root, 'cut-from');
    await atWork(from);
    const file = join(root, 'cut.tar.gz');
    await backup(configOf(from), file);
    const to = join(root, 'cut-to');
    mkdirSync(to, { recursive: true });
    cpSync(join(from, 'master.key'), join(to, 'master.key'));
    // It ends in the middle of the rows, after the old data is gone.
    const parts = join(root, 'cut-parts');
    mkdirSync(parts);
    await tar.extract({ file, cwd: parts });
    appendFileSync(join(parts, '.afs-backup/database/schedule.jsonl'), '{"cut": ');
    const cut = join(root, 'cut-short.tar.gz');
    await tar.create({ gzip: true, file: cut, cwd: parts }, readdirSync(parts));
    await expect(restore(configOf(to), cut)).rejects.toThrow();
    await expect(once(to)).rejects.toThrow(/restore into this server was cut off.*--force/);
    await restore(configOf(to), file, { force: true });
    expect(await once(to)).toContain('First start after a restore');
  });

  it('an ordinary restart holds nothing', async () => {
    const dir = join(root, 'restart');
    const ids = await atWork(dir);
    // A stopping server gives back a schedule it has not fired yet (AFS-478): it is left to fire.
    const fired = () =>
      expect
        .poll(
          () =>
            read(dir, (db) =>
              db
                .selectFrom('schedule')
                .select('last_detail')
                .where('id', '=', 'once-passed')
                .executeTakeFirstOrThrow(),
            ),
          { timeout: 10_000 },
        )
        .not.toEqual({ last_detail: null });
    expect(await once(dir, fired)).not.toContain('First start after a restore');
    const runs = await read(dir, (db) => db.selectFrom('run').select(['id', 'state']).execute());
    const state = (id: string) => runs.find((r) => r.id === id)?.state;
    expect(state(ids.queued)).toBe('queued');
    expect(state(ids.running)).toBe('running');
    expect(state(ids.waiting)).toBe('waiting');
    // The one-time schedule is caught up (it fires; its owner is not there in this test).
    const s = await read(dir, (db) =>
      db
        .selectFrom('schedule')
        .select(['last_result', 'last_detail'])
        .where('id', '=', 'once-passed')
        .executeTakeFirstOrThrow(),
    );
    expect(s.last_detail).toContain('owner');
    const message = await read(dir, (db) =>
      db.selectFrom('notification').select('status').executeTakeFirstOrThrow(),
    );
    expect(message.status).toBe('pending');
  });
});
