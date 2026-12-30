// AFS-567: on SQLite one question that reads every run with its view (72 KB each with 600 hosts)
// stops the whole server for seconds, and the pages ask again and again. So what they ask is found
// by an index, and no list reads the views.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { inboxFor } from '../../src/server/inbox/inbox';
import { createProject, createWorkspace } from '../../src/server/projects/store';
import { RunQueue } from '../../src/server/runs/queue';
import { WorkerRegistry } from '../../src/server/workers/registry';

afterEach(() => vi.restoreAllMocks());

describe('lists of runs on SQLite', () => {
  it('read no view, and sort no table', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'afs-lists-'));
    const file = join(dir, 'afs.db');
    const database = openDatabase({ kind: 'sqlite', file } as never);
    const { db } = database;
    await migrate(db as never);
    const ws = await createWorkspace(db, { key: 'net', name: 'Network' });
    const { id: project } = await createProject(db, ws.id, { key: 'edge', name: 'Edge' }, true);
    const queue = new RunQueue(db, database.kind, { id: 'k', key: Buffer.alloc(32, 1) } as never);
    const workers = Object.create(WorkerRegistry.prototype) as WorkerRegistry;
    Object.assign(workers, { db, row: async () => ({ built_in: 1 }) });
    const asked: string[] = [];
    const prepare = DatabaseSync.prototype.prepare;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (
      this: DatabaseSync,
      ...args
    ) {
      asked.push(args[0]);
      return prepare.apply(this, args);
    });
    const access = { visible: () => undefined, onFlow: () => 'rw' };
    await queue.list();
    await queue.list({ project });
    await queue.list({ project, flow: 'ping.flow.yaml' });
    await queue.list({ state: 'failed' });
    await queue.list({ visible: { workspaces: [], flows: [[project, 'ping.flow.yaml']] } });
    await queue.queueView();
    await workers.jobs('builtin');
    await inboxFor(
      { db, queue, approvals: { waiting: async () => [] } } as never,
      {} as never,
      {
        id: 'u-dana',
        login: 'dana',
        admin: true,
        access,
        granted: new Set(),
        since: new Date(0),
      } as never,
    );
    vi.restoreAllMocks();
    const plain = new DatabaseSync(file);
    const ofRuns = asked.filter((q) => /^select .* from "run"/s.test(q));
    expect(ofRuns.length).toBeGreaterThan(8);
    for (const q of ofRuns) {
      expect(q).not.toMatch(/select \*|"view_json"/);
      const plan = plain
        .prepare(`explain query plan ${q}`)
        .all(...Array.from({ length: q.split('?').length - 1 }, () => 'x'))
        .map((r) => String(r.detail));
      expect(plan.join('\n'), q).not.toMatch(/^SCAN run\b/m);
    }
    plain.close();
    await database.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
});
