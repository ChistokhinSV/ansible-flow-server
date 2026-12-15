// AFS-408: the audit log's codes follow the words. Entries written before 1.4 are renamed with
// them, so a filter on the new code finds old entries too; the rest of an entry stays as written.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Kysely } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';
import { listAudit } from '../../src/server/audit/store';
import { openDatabase } from '../../src/server/db/database';
import { migrate, migrateTo } from '../../src/server/db/migrations';

const dir = mkdtempSync(join(tmpdir(), 'afs-audit-words-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const AT = '2026-11-02T09:00:00.000Z';

describe('audit codes say operation (0054)', () => {
  it('renames old codes and object types, and leaves other entries and details alone', async () => {
    const database = openDatabase({ kind: 'sqlite', file: join(dir, 'afs.db') });
    const old = database.db as unknown as Kysely<Record<string, Record<string, unknown>>>;
    try {
      await migrateTo(database.db as never, '0053_launch_config_input');
      const entry = (id: string, action: string, type: string, detail?: object) => ({
        id,
        at: AT,
        actor_login: 'dana',
        source: 'api',
        action,
        object_type: type,
        object_id: 'c1',
        object_name: 'Back up sw-edge-01',
        result: 'ok',
        detail_json: detail ? JSON.stringify(detail) : null,
      });
      await old
        .insertInto('audit_entry')
        .values([
          entry('a1', 'launch-config.create', 'launch-config'),
          entry('a2', 'action.run', 'action'),
          entry('a3', 'action.grant-remove', 'action'),
          entry('a4', 'run.launch', 'run', { 'launch-config': 'c1' }),
          entry('a5', 'project.create', 'project'),
        ])
        .execute();

      await migrate(database.db as never);

      const rows = await old
        .selectFrom('audit_entry')
        .select(['id', 'action', 'object_type', 'detail_json'])
        .orderBy('id')
        .execute();
      expect(rows.map((r) => [r.id, r.action, r.object_type])).toEqual([
        ['a1', 'operation.create', 'operation'],
        ['a2', 'published-operation.run', 'published-operation'],
        ['a3', 'published-operation.grant-remove', 'published-operation'],
        ['a4', 'run.launch', 'run'],
        ['a5', 'project.create', 'project'],
      ]);
      expect(JSON.parse(String(rows[3]?.detail_json))).toEqual({ 'launch-config': 'c1' });
      const found = await listAudit(database.db, { action: 'published-operation' });
      expect(found.entries.map((e) => e.id).sort()).toEqual(['a2', 'a3']);
    } finally {
      await database.close();
    }
  });
});
