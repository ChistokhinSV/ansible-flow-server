// AFS-401 (ADR-0042): a database with actions becomes one with launch forms. The action's
// settings move into its launch configuration; who may run it, its signed links and the results
// it sends back keep their ids (and a link its token's hash), so nothing a person or another
// system holds stops working.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Kysely } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';
import { openDatabase } from '../../src/server/db/database';
import { migrate, migrateTo } from '../../src/server/db/migrations';

const dir = mkdtempSync(join(tmpdir(), 'afs-form-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const AT = '2026-11-02T09:00:00.000Z';

describe('actions become launch forms (0052)', () => {
  it('moves the settings into the configuration and keeps grants, links and replies', async () => {
    const database = openDatabase({ kind: 'sqlite', file: join(dir, 'afs.db') });
    const old = database.db as unknown as Kysely<Record<string, Record<string, unknown>>>;
    try {
      await migrateTo(database.db as never, '0051_worker_health');
      const config = (id: string, name: string) => ({
        id,
        project_id: 'p1',
        name,
        flow_file: 'flows/reload/reload.flow.yaml',
        mode: 'real',
        inputs_json: '{}',
        created_at: AT,
        updated_at: AT,
      });
      await old
        .insertInto('workspace')
        .values({ id: 'w1', key: 'net', name: 'Network', created_at: AT, updated_at: AT })
        .execute();
      await old
        .insertInto('project')
        .values({
          id: 'p1',
          workspace_id: 'w1',
          key: 'edge',
          name: 'Edge',
          git_url: 'https://example.com/net/edge.git',
          git_ref: 'main',
          sync_state: 'ok',
          poll_seconds: 0,
          created_at: AT,
          updated_at: AT,
        })
        .execute();
      await old
        .insertInto('launch_config')
        .values([config('c1', 'Reload edge'), config('c2', 'Plain')])
        .execute();
      await old
        .insertInto('launch_action')
        .values({
          config_id: 'c1',
          title: 'Reload a switch',
          summary: 'Reloads one edge switch',
          asked_json: JSON.stringify([{ name: 'devices', label: 'Switch', max: 1 }]),
          mode: 'check',
          confirm: 1,
          enabled: 0,
          run_on_open: 1,
          reply_json: JSON.stringify({ system: 'netbox', credential: 'cr1', when: 'ended' }),
          owner_id: 'u1',
          owner_login: 'dana',
          created_at: AT,
          updated_at: '2026-11-03T09:00:00.000Z',
        })
        .execute();
      await old
        .insertInto('action_grant')
        .values({
          id: 'g1',
          config_id: 'c1',
          principal_type: 'group',
          principal_id: 'noc',
          created_at: AT,
          created_by: 'u1',
        })
        .execute();
      await old
        .insertInto('action_token')
        .values({
          id: 't1',
          config_id: 'c1',
          name: 'Zabbix',
          token_hash: 'a'.repeat(64),
          hint: 'x9Qz',
          created_by: 'u1',
          created_login: 'dana',
          created_at: AT,
        })
        .execute();
      await old
        .insertInto('action_reply')
        .values({
          run_id: 'r1',
          config_id: 'c1',
          system: 'netbox',
          object: 'dcim.device:7',
          created_at: AT,
        })
        .execute();

      expect(await migrate(database.db as never)).toContain('0052_launch_form');

      const form = await database.db
        .selectFrom('launch_config')
        .selectAll()
        .where('id', '=', 'c1')
        .executeTakeFirstOrThrow();
      expect(form).toMatchObject({
        mode: 'real',
        form_title: 'Reload a switch',
        form_summary: 'Reloads one edge switch',
        form_mode: 'check',
        form_confirm: 1,
        form_enabled: 0,
        form_run_on_open: 1,
        form_owner_login: 'dana',
        form_created_at: AT,
        form_updated_at: '2026-11-03T09:00:00.000Z',
      });
      expect(JSON.parse(form.form_asked_json ?? '')).toEqual([
        { name: 'devices', label: 'Switch', max: 1 },
      ]);
      expect(JSON.parse(form.form_reply_json ?? '')).toMatchObject({ system: 'netbox' });
      // A configuration that was no action has no form.
      const plain = await database.db
        .selectFrom('launch_config')
        .select(['form_title', 'form_enabled'])
        .where('id', '=', 'c2')
        .executeTakeFirstOrThrow();
      expect(plain).toEqual({ form_title: null, form_enabled: 0 });

      expect(await database.db.selectFrom('launch_grant').selectAll().execute()).toEqual([
        expect.objectContaining({ id: 'g1', config_id: 'c1', principal_id: 'noc' }),
      ]);
      expect(await database.db.selectFrom('launch_token').selectAll().execute()).toEqual([
        expect.objectContaining({ id: 't1', config_id: 'c1', token_hash: 'a'.repeat(64) }),
      ]);
      expect(await database.db.selectFrom('launch_reply').selectAll().execute()).toEqual([
        expect.objectContaining({ run_id: 'r1', object: 'dcim.device:7' }),
      ]);
      await expect(old.selectFrom('launch_action').selectAll().execute()).rejects.toThrow();
    } finally {
      await database.close();
    }
  });
});
