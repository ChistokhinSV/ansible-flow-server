// The database's changes, in order. They only go forward: a change that was released is never
// edited, a mistake in one is corrected by the next. They run at every start; the ones a database
// already has are skipped.
//
// Written with the schema builder and types both databases have (ADR-0005). A name sorts by its
// number, which is the order they run in.
import { type Kysely, sql } from 'kysely';
import { type Migration, type MigrationProvider, Migrator } from 'kysely/migration';
import { hostCounts } from '../runs/hostCounts';

const MIGRATIONS: Record<string, Migration> = {
  // AFS-567: what the pages ask of the runs again and again, without reading every run for it (in
  // SQLite each with its view, which stands before the newer columns in the row): the newest runs,
  // of all and of a project, and the counts of a day by state; the runs of a worker; the few runs
  // with a report that came late.
  '0074_run_lists': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createIndex('run_newest')
        .on('run')
        .columns(['kind', 'created_at', 'state', 'mode', 'project_id', 'config_id', 'flow_file'])
        .execute();
      await db.schema
        .createIndex('run_project_newest')
        .on('run')
        .columns(['project_id', 'kind', 'created_at', 'flow_file', 'state'])
        .execute();
      await db.schema
        .createIndex('run_worker')
        .on('run')
        .columns(['worker_id', 'state', 'ended_at'])
        .execute();
      await db.schema
        .createIndex('run_late_report')
        .on('run')
        .columns(['updated_at'])
        .where(sql.ref('late_report_json'), 'is not', null)
        .execute();
    },
  },
  // AFS-571: from when a queued run's wait for a worker counts (schema.ts `worker_wait_from`): the
  // time it waited for its project's place alone is not that wait.
  '0073_run_worker_wait': {
    async up(db: Kysely<unknown>) {
      await db.schema.alterTable('run').addColumn('worker_wait_from', 'text').execute();
    },
  },
  // AFS-478: a fire that was taken and has not ended (JSON: when it was due, and a sign of life of
  // the server that has it), so one that a stopping server cut off is found and not lost.
  '0070_schedule_firing': {
    async up(db: Kysely<unknown>) {
      await db.schema.alterTable('schedule').addColumn('firing_json', 'text').execute();
    },
  },
  // AFS-493: who last changed each setting of a schedule or an operation that decides what runs,
  // and on a run, who was behind it besides its launcher (they do not decide its approvals).
  '0071_who_changed_what_runs': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('setting_change')
        .addColumn('kind', 'text', (c) => c.notNull())
        .addColumn('object_id', 'text', (c) => c.notNull())
        .addColumn('setting', 'text', (c) => c.notNull())
        .addColumn('user_id', 'text', (c) => c.notNull())
        .addColumn('login', 'text', (c) => c.notNull())
        .addColumn('at', 'text', (c) => c.notNull())
        .addPrimaryKeyConstraint('setting_change_pk', ['kind', 'object_id', 'setting'])
        .execute();
      await db.schema.alterTable('run').addColumn('shaped_by_json', 'text').execute();
      // What was changed before is known from the audit log only, setting by setting.
      const old = db as Kysely<{
        schedule: { id: string; created_by: string; created_at: string; inputs_json: string };
        launch_config: { id: string; inputs_json: string };
        user_account: { id: string; login: string };
        audit_entry: {
          id: string;
          at: string;
          action: string;
          object_id: string | null;
          actor_id: string | null;
          actor_login: string | null;
          result: string;
          detail_json: string | null;
        };
        setting_change: {
          kind: string;
          object_id: string;
          setting: string;
          user_id: string;
          login: string;
          at: string;
        };
      }>;
      const keep = async (row: {
        kind: string;
        object_id: string;
        setting: string;
        user_id: string;
        login: string;
        at: string;
      }) =>
        old
          .insertInto('setting_change')
          .values(row)
          .onConflict((c) =>
            c
              .columns(['kind', 'object_id', 'setting'])
              .doUpdateSet({ user_id: row.user_id, login: row.login, at: row.at }),
          )
          .execute();
      const users = new Map(
        (await old.selectFrom('user_account').select(['id', 'login']).execute()).map((u) => [
          u.login,
          u.id,
        ]),
      );
      const inputs = new Map<string, string>();
      for (const s of await old
        .selectFrom('schedule')
        .select(['id', 'created_by', 'created_at', 'inputs_json'])
        .execute()) {
        inputs.set(`schedule ${s.id}`, s.inputs_json);
        const maker = users.get(s.created_by);
        if (maker)
          await keep({
            kind: 'schedule',
            object_id: s.id,
            setting: 'made',
            user_id: maker,
            login: s.created_by,
            at: s.created_at,
          });
      }
      for (const c of await old.selectFrom('launch_config').select(['id', 'inputs_json']).execute())
        inputs.set(`operation ${c.id}`, c.inputs_json);
      const names = (json: string): string[] => {
        try {
          return Object.keys(JSON.parse(json || '{}') as object);
        } catch {
          return [];
        }
      };
      // Settings that do not decide what runs.
      const words = new Set(['name', 'description', 'notify']);
      for (const e of await old
        .selectFrom('audit_entry')
        .select(['at', 'action', 'object_id', 'actor_id', 'actor_login', 'detail_json'])
        .where('action', 'in', [
          'schedule.change',
          'operation.change',
          'published-operation.set',
          'published-operation.update',
        ])
        .where('result', '=', 'ok')
        .orderBy('at')
        .orderBy('id')
        .execute()) {
        const kind = e.action.startsWith('schedule') ? 'schedule' : 'operation';
        const had = inputs.get(`${kind} ${e.object_id}`);
        if (had === undefined || !e.object_id || !e.actor_id) continue;
        let changed: unknown;
        try {
          const detail = JSON.parse(e.detail_json ?? '{}') as { changed?: unknown; why?: unknown };
          // The server turning a schedule off (its flow is gone) chose nothing that runs.
          if (kind === 'schedule' && detail.why !== undefined) continue;
          changed = detail.changed;
        } catch {
          // Not known what: kept as a change.
        }
        const what = Array.isArray(changed)
          ? changed.map(String).filter((c) => !words.has(c))
          : ['something'];
        const published = e.action.startsWith('published') ? 'publication.' : '';
        for (const c of what)
          for (const setting of c === 'inputs' ? names(had).map((n) => `inputs.${n}`) : [c])
            await keep({
              kind,
              object_id: e.object_id,
              setting: `${published}${setting}`,
              user_id: e.actor_id,
              login: e.actor_login ?? e.actor_id,
              at: e.at,
            });
      }
    },
  },
  // AFS-435 (ADR-0044 §2): calls to /api/v1, counted by route and caller (a token, a person, a
  // signed link by hash), so an administrator sees who still calls it before 2.1 removes it.
  '0067_api_v1_use': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('api_v1_use')
        .addColumn('route', 'text', (c) => c.notNull())
        .addColumn('caller', 'text', (c) => c.notNull())
        .addColumn('count', 'integer', (c) => c.notNull())
        .addColumn('last_at', 'text', (c) => c.notNull())
        .addPrimaryKeyConstraint('api_v1_use_pk', ['route', 'caller'])
        .execute();
    },
  },
  // AFS-437: a publication's hard scope (JSON: allowed groups, hosts or patterns, and the most
  // devices); null: none. Checked on every path that starts a run of the operation.
  '0066_publication_scope': {
    async up(db: Kysely<unknown>) {
      await db.schema.alterTable('launch_config').addColumn('form_scope', 'text').execute();
    },
  },
  // AFS-436: the commit a published operation runs (null: its operation's), and 1 when following
  // the branch was chosen. Publications made before keep following until someone chooses.
  '0065_publication_pin': {
    async up(db: Kysely<unknown>) {
      await db.schema.alterTable('launch_config').addColumn('form_commit', 'text').execute();
      await db.schema
        .alterTable('launch_config')
        .addColumn('form_follow', 'integer', (c) => c.notNull().defaultTo(0))
        .execute();
    },
  },
  // AFS-436: the run plan a run was launched with: the facts it runs with, kept with it.
  '0064_run_plan': {
    async up(db: Kysely<unknown>) {
      await db.schema.alterTable('run').addColumn('plan_json', 'text').execute();
    },
  },
  // AFS-435: a run start's Idempotency-Key, by caller, endpoint and key (hashed together), with
  // its body's hash and, once answered, the answer a resend gets. Kept a day.
  '0063_idempotency_key': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('idempotency_key')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('body_hash', 'text', (c) => c.notNull())
        .addColumn('status', 'integer')
        .addColumn('answer', 'text')
        .addColumn('created_at', 'text', (c) => c.notNull())
        .execute();
      await db.schema
        .createIndex('idempotency_key_created')
        .on('idempotency_key')
        .column('created_at')
        .execute();
    },
  },
  // AFS-431: the evidence an approval was decided on, kept when its gate opens.
  '0062_gate_evidence': {
    async up(db: Kysely<unknown>) {
      await db.schema.alterTable('run_gate').addColumn('evidence_json', 'text').execute();
    },
  },
  // AFS-427 (ADR-0043 stage 3): hosts a person with rw typed at launch, for one check run: added
  // to its inventory in a group of it, kept on the run (JSON: hosts and the group).
  '0061_typed_hosts': {
    async up(db: Kysely<unknown>) {
      await db.schema.alterTable('run').addColumn('typed_hosts', 'text').execute();
    },
  },
  // AFS-426 (ADR-0043 stage 2): a dynamic workspace inventory, an inventory plugin's configuration
  // read on a schedule in an environment's image; each different answer is kept, and a run keeps
  // the one it ran with.
  '0060_dynamic_inventory': {
    async up(db: Kysely<unknown>) {
      for (const [name, type] of [
        ['environment_id', 'text'],
        ['credentials_json', 'text'],
        ['every_minutes', 'integer'],
        ['next_read_at', 'text'],
        ['last_read', 'integer'],
        ['failed_at', 'text'],
        ['read_error', 'text'],
      ] as const)
        await db.schema.alterTable('workspace_inventory').addColumn(name, type).execute();
      await db.schema
        .createTable('workspace_inventory_read')
        .addColumn('inventory_id', 'text', (c) => c.notNull())
        .addColumn('number', 'integer', (c) => c.notNull())
        .addColumn('text', 'text', (c) => c.notNull())
        .addColumn('hosts', 'integer', (c) => c.notNull())
        .addColumn('groups', 'integer', (c) => c.notNull())
        .addColumn('version', 'integer', (c) => c.notNull())
        .addColumn('first_at', 'text', (c) => c.notNull())
        .addColumn('last_at', 'text', (c) => c.notNull())
        .addPrimaryKeyConstraint('workspace_inventory_read_pk', ['inventory_id', 'number'])
        .execute();
      await db.schema.alterTable('run').addColumn('inventory_read', 'integer').execute();
    },
  },
  // AFS-424 (ADR-0043 stage 2): a workspace's own inventories, kept on the server. Each save is
  // a version, kept with who made it; an operation names one in place of a file of its project,
  // and a run keeps the one it ran with (its id, name and version).
  '0059_workspace_inventory': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('workspace_inventory')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('workspace_id', 'text', (c) => c.notNull())
        .addColumn('name', 'text', (c) => c.notNull())
        .addColumn('description', 'text')
        .addColumn('kind', 'text', (c) => c.notNull())
        .addColumn('text', 'text', (c) => c.notNull())
        .addColumn('version', 'integer', (c) => c.notNull())
        .addColumn('created_by', 'text', (c) => c.notNull())
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('updated_by', 'text', (c) => c.notNull())
        .addColumn('updated_at', 'text', (c) => c.notNull())
        .addUniqueConstraint('workspace_inventory_name', ['workspace_id', 'name'])
        .execute();
      await db.schema
        .createTable('workspace_inventory_version')
        .addColumn('inventory_id', 'text', (c) => c.notNull())
        .addColumn('version', 'integer', (c) => c.notNull())
        .addColumn('text', 'text', (c) => c.notNull())
        .addColumn('note', 'text', (c) => c.notNull())
        .addColumn('by_login', 'text', (c) => c.notNull())
        .addColumn('at', 'text', (c) => c.notNull())
        .addPrimaryKeyConstraint('workspace_inventory_version_pk', ['inventory_id', 'version'])
        .execute();
      await db.schema.alterTable('launch_config').addColumn('inventory_id', 'text').execute();
      await db.schema.alterTable('run').addColumn('inventory_id', 'text').execute();
      await db.schema.alterTable('run').addColumn('inventory_name', 'text').execute();
      await db.schema.alterTable('run').addColumn('inventory_version', 'integer').execute();
    },
  },
  // AFS-422: an operation whose wrapped playbook may run plays on the controller (localhost).
  // Off: such a play refuses its launches.
  // AFS-404: a draft of a role edited as a flow keeps its folder and step map (JSON); a check run
  // of it runs a flow of its own (the dev bundle names it).
  '0058_role_draft': {
    async up(db: Kysely<unknown>) {
      await db.schema.alterTable('flow_draft').addColumn('role_json', 'text').execute();
      await db.schema.alterTable('dev_bundle').addColumn('flow_file', 'text').execute();
    },
  },
  // AFS-513: whether a draft's values were compared with its commit since the server reads YAML as
  // Ansible does. Null for the drafts there are: they are looked at when they are next used.
  '0072_draft_reads': {
    async up(db: Kysely<unknown>) {
      await db.schema.alterTable('flow_draft').addColumn('reads_json', 'text').execute();
    },
  },
  '0057_controller_plays': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .alterTable('launch_config')
        .addColumn('controller_plays', 'integer', (c) => c.notNull().defaultTo(0))
        .execute();
    },
  },
  // AFS-409: what a person chose for themselves: the page they land on (null: as their rights
  // suggest) and the operations they starred, by id. Kept on the server, so it follows them from
  // device to device; gone with the person.
  '0056_user_preference': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('user_preference')
        .addColumn('user_id', 'text', (c) =>
          c.primaryKey().references('user_account.id').onDelete('cascade'),
        )
        .addColumn('home', 'text')
        .addColumn('favourites_json', 'text', (c) => c.notNull().defaultTo('[]'))
        .addColumn('updated_at', 'text', (c) => c.notNull())
        .execute();
    },
  },
  // AFS-407: a run's hosts counted by where they ended ([{key, label, count, failed?}], as JSON),
  // kept when it ends so lists and notifications say them without reading its flow. Null until
  // then, and again when its view changes: the next read counts it.
  '0055_run_outcome_counts': {
    async up(db: Kysely<unknown>) {
      await db.schema.alterTable('run').addColumn('outcome_counts_json', 'text').execute();
    },
  },
  // AFS-408: the audit log's codes follow the words: launch configurations and actions are
  // operations and published operations. Entries already written are renamed with them, so one
  // filter finds old and new. What an entry keeps in its detail is left as it was written.
  '0054_audit_operation_words': {
    async up(db: Kysely<unknown>) {
      const audit = db as Kysely<{ audit_entry: { action: string; object_type: string } }>;
      const codes: [string, string][] = [
        ['launch-config.create', 'operation.create'],
        ['launch-config.change', 'operation.change'],
        ['launch-config.delete', 'operation.delete'],
        ['action.set', 'published-operation.set'],
        ['action.remove', 'published-operation.remove'],
        ['action.run', 'published-operation.run'],
        ['action.grant', 'published-operation.grant'],
        ['action.grant-remove', 'published-operation.grant-remove'],
        ['action.link-create', 'published-operation.link-create'],
        ['action.link-revoke', 'published-operation.link-revoke'],
      ];
      for (const [old, now] of codes)
        await audit
          .updateTable('audit_entry')
          .set({ action: now })
          .where('action', '=', old)
          .execute();
      for (const [old, now] of [
        ['launch-config', 'operation'],
        ['action', 'published-operation'],
      ] as const)
        await audit
          .updateTable('audit_entry')
          .set({ object_type: now })
          .where('object_type', '=', old)
          .execute();
    },
  },
  // AFS-401 (ADR-0042): one launch template. An action was a launch configuration with a row of
  // its own; its settings are the configuration's launch form now, in `form_*` columns
  // (`form_title` null: it has no form). Who may run it, its signed links and the results it
  // sends back keep their rows, ids and token hashes: only the tables are named after the
  // configuration they hang on.
  '0052_launch_form': {
    async up(db: Kysely<unknown>) {
      const text = (name: string) =>
        db.schema.alterTable('launch_config').addColumn(name, 'text').execute();
      const flag = (name: string) =>
        db.schema
          .alterTable('launch_config')
          .addColumn(name, 'integer', (c) => c.notNull().defaultTo(0))
          .execute();
      await text('form_title');
      await text('form_summary');
      await text('form_asked_json');
      await text('form_mode');
      await flag('form_confirm');
      await flag('form_enabled');
      await flag('form_run_on_open');
      await text('form_reply_json');
      await text('form_owner_id');
      await text('form_owner_login');
      await text('form_created_at');
      await text('form_updated_at');
      const any = db as Kysely<Record<string, Record<string, unknown>>>;
      for (const a of await any.selectFrom('launch_action').selectAll().execute())
        await any
          .updateTable('launch_config')
          .set({
            form_title: a.title,
            form_summary: a.summary,
            form_asked_json: a.asked_json,
            form_mode: a.mode,
            form_confirm: a.confirm,
            form_enabled: a.enabled,
            form_run_on_open: a.run_on_open,
            form_reply_json: a.reply_json,
            form_owner_id: a.owner_id,
            form_owner_login: a.owner_login,
            form_created_at: a.created_at,
            form_updated_at: a.updated_at,
          })
          .where('id', '=', a.config_id)
          .execute();
      await db.schema.dropTable('launch_action').execute();
      await db.schema.alterTable('action_grant').renameTo('launch_grant').execute();
      await db.schema.alterTable('action_token').renameTo('launch_token').execute();
      await db.schema.alterTable('action_reply').renameTo('launch_reply').execute();
    },
  },
  // AFS-45 (ADR-0041 §5): scenario checks of a flow at a commit: the simulation's results, the
  // Ansible job's (a run of kind `scenarios`) as each scenario ends, the scenario key a later
  // commit reuses the verdict by, the image, and why it ran. A launch configuration may refuse
  // real runs whose commit's scenarios did not pass in Ansible; a workspace may make that the
  // default for new configurations. Numbered before 0050 and 0051, which were merged first: the
  // migrator applies a change a database lacks even when later ones ran (`allowUnorderedMigrations`).
  '0049_scenario_check': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('scenario_check')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('project_id', 'text', (c) => c.notNull())
        .addColumn('commit_id', 'text', (c) => c.notNull())
        .addColumn('git_ref', 'text')
        .addColumn('flow_file', 'text', (c) => c.notNull())
        .addColumn('scenario_key', 'text', (c) => c.notNull())
        .addColumn('state', 'text', (c) => c.notNull())
        .addColumn('total', 'integer', (c) => c.notNull().defaultTo(0))
        .addColumn('simulated_json', 'text')
        .addColumn('results_json', 'text')
        .addColumn('job_id', 'text')
        .addColumn('image', 'text')
        .addColumn('same_as', 'text')
        .addColumn('reason', 'text', (c) => c.notNull())
        .addColumn('requested_by', 'text')
        .addColumn('requested_login', 'text')
        .addColumn('error', 'text')
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('updated_at', 'text', (c) => c.notNull())
        .addColumn('ended_at', 'text')
        .execute();
      await db.schema
        .createIndex('scenario_check_flow')
        .on('scenario_check')
        .columns(['project_id', 'flow_file', 'commit_id', 'created_at'])
        .execute();
      await db.schema
        .createIndex('scenario_check_key')
        .on('scenario_check')
        .columns(['scenario_key', 'state'])
        .execute();
      await db.schema
        .createIndex('scenario_check_job')
        .on('scenario_check')
        .columns(['job_id'])
        .execute();
      await db.schema
        .alterTable('launch_config')
        .addColumn('require_scenarios', 'integer', (c) => c.notNull().defaultTo(0))
        .execute();
      await db.schema
        .alterTable('workspace')
        .addColumn('require_scenarios', 'integer', (c) => c.notNull().defaultTo(0))
        .execute();
    },
  },
  // AFS-400: a launch configuration's stored secret inputs: one sealed value per input name,
  // gone with the configuration.
  '0053_launch_config_input': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('launch_config_input')
        .addColumn('config_id', 'text', (c) =>
          c.notNull().references('launch_config.id').onDelete('cascade'),
        )
        .addColumn('name', 'text', (c) => c.notNull())
        .addColumn('sealed', 'text', (c) => c.notNull())
        .addColumn('updated_at', 'text', (c) => c.notNull())
        .addPrimaryKeyConstraint('launch_config_input_pk', ['config_id', 'name'])
        .execute();
    },
  },
  // AFS-338 (ADR-0041 §1.7, mock-up `worker`): what a worker says of its spool (reports waiting
  // to be sent, and its room) and of its snapshot cache, with each heartbeat, as JSON.
  '0051_worker_health': {
    async up(db: Kysely<unknown>) {
      await db.schema.alterTable('worker').addColumn('health_json', 'text').execute();
    },
  },
  // AFS-330 (ADR-0041 §2, migrations): where runs go. A run keeps the worker targets it was
  // launched with (`worker_targets_json`: `targets_json` holds the hosts it starts on since 0008),
  // how far along them it is and since when, its moves, and the worker that took it (its name
  // too: a removed worker's runs keep it). A launch configuration keeps its targets and whether
  // it has a last resort. The columns of the job protocol (kind, events, contact, the lost and
  // late reports) come here too, as the ADR numbers them, for the tickets that use them.
  '0048_run_worker': {
    async up(db: Kysely<unknown>) {
      const run = (name: string, type: 'text' | 'integer') =>
        db.schema.alterTable('run').addColumn(name, type).execute();
      await db.schema
        .alterTable('run')
        .addColumn('kind', 'text', (c) => c.notNull().defaultTo('flow'))
        .execute();
      await run('worker_targets_json', 'text');
      await run('target_reached', 'integer');
      await run('target_since', 'text');
      await run('target_held_since', 'text');
      await run('queued_at', 'text');
      await run('moves_json', 'text');
      await run('worker_id', 'text');
      await run('worker_name', 'text');
      await run('events_seq', 'integer');
      await run('contact_lost_at', 'text');
      await run('lost_reason', 'text');
      await run('late_report_json', 'text');
      await db.schema.alterTable('launch_config').addColumn('targets_json', 'text').execute();
      await db.schema.alterTable('launch_config').addColumn('last_resort', 'text').execute();
    },
  },
  // AFS-71 (ADR-0041 §1.5): an environment may push its built images to a registry, signing in
  // with a workspace credential of kind registry; each build records the name and digest it
  // pushed, or the registry's answer when the push failed (the build's image stays usable).
  '0050_environment_registry': {
    async up(db: Kysely<unknown>) {
      await db.schema.alterTable('environment').addColumn('registry', 'text').execute();
      await db.schema
        .alterTable('environment')
        .addColumn('registry_credential_id', 'text')
        .execute();
      await db.schema.alterTable('environment_build').addColumn('pushed_image', 'text').execute();
      await db.schema.alterTable('environment_build').addColumn('pushed_digest', 'text').execute();
      await db.schema.alterTable('environment_build').addColumn('push_error', 'text').execute();
    },
  },
  // AFS-328 (ADR-0041 §1.3, §1.6, migrations): the workers that run jobs. Tokens are kept only as
  // hashes. `worker_command` holds what the server asks of a worker's jobs (stop, step, inspect),
  // in the database so any server node answers (used from the job protocol on). The built-in
  // worker's row (`server`) is made at start (workers/registry.ts), not here: a restore loads its
  // rows into a database made by these changes, and would find the row there already.
  '0047_worker': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('worker')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('name', 'text', (c) => c.notNull().unique())
        .addColumn('built_in', 'integer', (c) => c.notNull().defaultTo(0))
        .addColumn('tags_json', 'text', (c) => c.notNull())
        .addColumn('workspaces_json', 'text')
        .addColumn('slots', 'integer')
        .addColumn('state', 'text', (c) => c.notNull())
        .addColumn('token_hash', 'text')
        .addColumn('prev_token_hash', 'text')
        .addColumn('prev_until', 'text')
        .addColumn('rotated_at', 'text')
        .addColumn('rotate_due', 'integer', (c) => c.notNull().defaultTo(0))
        .addColumn('version', 'text')
        .addColumn('engine', 'text')
        .addColumn('os', 'text')
        .addColumn('address', 'text')
        .addColumn('registered_at', 'text')
        .addColumn('last_seen_at', 'text')
        .addColumn('free_slots', 'integer')
        .addColumn('disk_free_mb', 'integer')
        .addColumn('images_json', 'text')
        .addColumn('offline_told_at', 'text')
        .addColumn('created_by', 'text')
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('updated_at', 'text', (c) => c.notNull())
        .execute();
      await db.schema.createIndex('worker_token').on('worker').columns(['token_hash']).execute();
      await db.schema
        .createIndex('worker_prev_token')
        .on('worker')
        .columns(['prev_token_hash'])
        .execute();
      await db.schema
        .createTable('worker_registration')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('token_hash', 'text', (c) => c.notNull().unique())
        .addColumn('worker_id', 'text', (c) => c.notNull())
        .addColumn('expires_at', 'text', (c) => c.notNull())
        .addColumn('used_at', 'text')
        .addColumn('created_by', 'text')
        .addColumn('created_at', 'text', (c) => c.notNull())
        .execute();
      await db.schema
        .createIndex('worker_registration_worker')
        .on('worker_registration')
        .columns(['worker_id'])
        .execute();
      await db.schema
        .createTable('worker_command')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('worker_id', 'text', (c) => c.notNull())
        .addColumn('run_id', 'text')
        .addColumn('kind', 'text', (c) => c.notNull())
        .addColumn('body_json', 'text')
        .addColumn('at', 'text', (c) => c.notNull())
        .addColumn('answered_at', 'text')
        .execute();
      await db.schema
        .createIndex('worker_command_open')
        .on('worker_command')
        .columns(['worker_id', 'answered_at'])
        .execute();
    },
  },
  // AFS-200 (ADR-0041 §4): settings given in the Settings page, one row each: the value in use,
  // a value waiting for a restart, and why such a value was refused at the last start. The
  // `setting` table stays for what the server remembers about itself.
  '0046_server_setting': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('server_setting')
        .addColumn('name', 'text', (c) => c.primaryKey())
        .addColumn('value_json', 'text')
        .addColumn('pending', 'text')
        .addColumn('refused', 'text')
        .addColumn('changed_by', 'text')
        .addColumn('changed_at', 'text')
        .execute();
    },
  },
  // AFS-310: a debug run paused where a step failed waits after that step, not before it: the
  // record says which (1), so the API and MCP clients say "paused after" as the pages do.
  '0045_step_paused_after': {
    async up(db: Kysely<unknown>) {
      await db.schema.alterTable('run').addColumn('step_paused_after', 'integer').execute();
    },
  },
  // AFS-46 (ADR-0040 §3): AWX imports, one row each: a kept preview (what AWX was read as, and
  // the mappings to choose), then what the import made (the branch, its commit, the flows, the
  // launch configurations and schedules). No secret is kept: AWX gives none, and the token stays
  // in its credential. Previews older than a day are removed by the retention job.
  '0044_awx_import': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('awx_import')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('project_id', 'text', (c) => c.notNull())
        .addColumn('workspace_id', 'text', (c) => c.notNull())
        .addColumn('by_id', 'text', (c) => c.notNull())
        .addColumn('by_login', 'text', (c) => c.notNull())
        .addColumn('at', 'text', (c) => c.notNull())
        .addColumn('state', 'text', (c) => c.notNull())
        .addColumn('source_kind', 'text', (c) => c.notNull())
        .addColumn('source_label', 'text', (c) => c.notNull())
        .addColumn('awx_host', 'text')
        .addColumn('branch', 'text')
        .addColumn('commit_id', 'text')
        .addColumn('items_json', 'text', (c) => c.notNull())
        .execute();
      await db.schema
        .createIndex('awx_import_project_at')
        .on('awx_import')
        .columns(['project_id', 'at'])
        .execute();
    },
  },
  // AFS-299 (ADR-0040 §8): the inbox items a person marked read (a failed or lost run, a draft,
  // the certificate notice), one row each, so that "Needs you" and its count go down. Kept on the
  // server, so it holds on every device. The retention job removes a row a while after its item
  // would have left the inbox anyway.
  '0043_inbox_read': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('inbox_read')
        .addColumn('user_id', 'text', (c) => c.notNull())
        .addColumn('kind', 'text', (c) => c.notNull())
        .addColumn('item_id', 'text', (c) => c.notNull())
        .addColumn('read_at', 'text', (c) => c.notNull())
        .addPrimaryKeyConstraint('inbox_read_pk', ['user_id', 'kind', 'item_id'])
        .execute();
      await db.schema.createIndex('inbox_read_at').on('inbox_read').columns(['read_at']).execute();
    },
  },
  // AFS-271: an approval that waits names the last check run of its run's launch configuration
  // (approvals/gates.ts evidenceOf), on every read of the approvals: by configuration, mode and
  // when it was launched, not a scan of every run.
  '0042_run_config_mode': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createIndex('run_config_mode_created')
        .on('run')
        .columns(['config_id', 'mode', 'created_at'])
        .execute();
    },
  },
  // AFS-250: a person's watches on a flow, kept by the server (they ran in the name of whoever
  // signed in next on the same browser when the browser kept them).
  '0041_debug_watch': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('debug_watch')
        .addColumn('user_id', 'text', (c) => c.notNull())
        .addColumn('project_id', 'text', (c) => c.notNull())
        .addColumn('flow_file', 'text', (c) => c.notNull())
        .addColumn('exprs_json', 'text', (c) => c.notNull())
        .addColumn('updated_at', 'text', (c) => c.notNull())
        .addPrimaryKeyConstraint('debug_watch_pk', ['user_id', 'project_id', 'flow_file'])
        .execute();
    },
  },
  // AFS-248: event streaming waits per destination, not per row: when a destination fails, the
  // next try of the whole destination (and how many tries failed in a row), so that what waits
  // goes oldest first, all at once, as soon as the destination works again or is changed.
  '0040_stream_retry': {
    async up(db: Kysely<unknown>) {
      await db.schema.alterTable('stream_sink').addColumn('retry_at', 'text').execute();
      await db.schema
        .alterTable('stream_sink')
        .addColumn('retries', 'integer', (c) => c.notNull().defaultTo(0))
        .execute();
    },
  },
  // AFS-179 (ADR-0038 §1): the web debugger. What a debug run's pauses showed (scopes and watches,
  // masked), kept with the run; a person's failure filters beside their pause points (which may now
  // carry settings: a condition, a hit count, a log message); and the workspace setting that lets
  // operators start debug runs.
  '0039_run_debug': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('run_debug')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('run_id', 'text', (c) => c.notNull())
        .addColumn('pause_id', 'text', (c) => c.notNull())
        .addColumn('node', 'text', (c) => c.notNull())
        .addColumn('play', 'text')
        .addColumn('entry_key', 'text', (c) => c.notNull())
        .addColumn('op', 'text', (c) => c.notNull())
        .addColumn('host', 'text')
        .addColumn('exprs_json', 'text')
        .addColumn('answer_json', 'text', (c) => c.notNull())
        .addColumn('size', 'integer', (c) => c.notNull())
        .addColumn('created_at', 'text', (c) => c.notNull())
        .execute();
      await db.schema.createIndex('run_debug_run').on('run_debug').columns(['run_id']).execute();
      await db.schema.alterTable('pause_point').addColumn('failures_json', 'text').execute();
      await db.schema
        .alterTable('workspace')
        .addColumn('operators_debug', 'integer', (c) => c.notNull().defaultTo(0))
        .execute();
    },
  },
  // AFS-214, AFS-240: a run that is another run again: which run, which of its hosts (the set and
  // how many), and the hosts themselves, which the run's limit file is written from. AFS-239: the
  // count of hosts that did not go well takes unreachable hosts in, for runs kept from before.
  '0037_run_relaunch': {
    async up(db: Kysely<unknown>) {
      await db.schema.alterTable('run').addColumn('relaunch_of_json', 'text').execute();
      await db.schema.alterTable('run').addColumn('limit_hosts_json', 'text').execute();
      const k = db as unknown as Kysely<{
        run: { id: string; view_json: string | null; failed_count: number | null };
      }>;
      const rows = await k
        .selectFrom('run')
        .select(['id', 'view_json'])
        .where('view_json', 'like', '%"unreachable":["%')
        .execute();
      for (const row of rows) {
        const counts = hostCounts(row.view_json);
        if ('failed_count' in counts)
          await k
            .updateTable('run')
            .set({ failed_count: counts.failed_count })
            .where('id', '=', row.id)
            .execute();
      }
    },
  },
  // AFS-53 (AFS-243, AFS-244): event streaming: its destinations, and an outbox with one row per
  // destination, kind and audit entry or run.
  '0036_event_streaming': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('stream_sink')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('name', 'text', (c) => c.notNull())
        .addColumn('type', 'text', (c) => c.notNull())
        .addColumn('enabled', 'integer', (c) => c.notNull().defaultTo(1))
        .addColumn('audit', 'integer', (c) => c.notNull().defaultTo(1))
        .addColumn('runs', 'integer', (c) => c.notNull().defaultTo(1))
        .addColumn('config_json', 'text', (c) => c.notNull())
        .addColumn('headers_enc', 'text')
        .addColumn('max_backlog', 'integer', (c) => c.notNull())
        .addColumn('max_age_days', 'integer', (c) => c.notNull())
        .addColumn('last_success_at', 'text')
        .addColumn('last_error', 'text')
        .addColumn('last_error_at', 'text')
        .addColumn('failing_since', 'text')
        .addColumn('failing_told', 'integer', (c) => c.notNull().defaultTo(0))
        .addColumn('dropped', 'bigint', (c) => c.notNull().defaultTo(0))
        .addColumn('dropped_told_at', 'text')
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('updated_at', 'text', (c) => c.notNull())
        .execute();
      await db.schema
        .createTable('stream_delivery')
        .addColumn('sink_id', 'text', (c) => c.notNull())
        .addColumn('kind', 'text', (c) => c.notNull())
        .addColumn('ref_id', 'text', (c) => c.notNull())
        .addColumn('status', 'text', (c) => c.notNull())
        .addColumn('attempts', 'integer', (c) => c.notNull().defaultTo(0))
        .addColumn('next_at', 'text', (c) => c.notNull())
        .addColumn('taken_by', 'text')
        .addColumn('last_error', 'text')
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('sent_at', 'text')
        .addPrimaryKeyConstraint('stream_delivery_pk', ['sink_id', 'kind', 'ref_id'])
        .execute();
      await db.schema
        .createIndex('stream_delivery_due')
        .on('stream_delivery')
        .columns(['sink_id', 'status', 'next_at'])
        .execute();
      await db.schema
        .createIndex('stream_delivery_taken')
        .on('stream_delivery')
        .columns(['sink_id', 'taken_by'])
        .execute();
      await db.schema
        .createIndex('stream_delivery_age')
        .on('stream_delivery')
        .columns(['status', 'created_at'])
        .execute();
    },
  },
  // AFS-241: secret providers (HashiCorp Vault, CyberArk Conjur and CCP, AWS Secrets Manager): open
  // settings, a sealed secret part and the workspaces that may use each; a credential's secret
  // fields taken from one (`credential.refs_json`).
  '0035_secret_providers': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('secret_provider')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('key', 'text', (c) => c.notNull().unique())
        .addColumn('name', 'text', (c) => c.notNull())
        .addColumn('kind', 'text', (c) => c.notNull())
        .addColumn('settings_json', 'text', (c) => c.notNull())
        .addColumn('has_json', 'text', (c) => c.notNull())
        .addColumn('secret_enc', 'text')
        .addColumn('workspaces_json', 'text', (c) => c.notNull())
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('updated_at', 'text', (c) => c.notNull())
        .execute();
      await db.schema.alterTable('credential').addColumn('refs_json', 'text').execute();
    },
  },
  // AFS-210: why a schedule was turned off by the server (its flow moved or deleted), for its page.
  // Cleared when someone turns it on or off again.
  '0034_schedule_off_why': {
    async up(db: Kysely<unknown>) {
      await db.schema.alterTable('schedule').addColumn('off_why', 'text').execute();
    },
  },
  // AFS-177: step-by-step runs: what a run was asked for (every step, pause points, how long a
  // pause waits) and the step it is paused before now, so a server that restarts ends it as
  // stopped; tokens that let an agent drive them (run_step); each person's pause points per flow.
  '0033_step_runs': {
    async up(db: Kysely<unknown>) {
      await db.schema.alterTable('run').addColumn('step_json', 'text').execute();
      await db.schema.alterTable('run').addColumn('step_paused', 'text').execute();
      await db.schema
        .alterTable('api_token')
        .addColumn('mcp_run_control', 'integer', (c) => c.notNull().defaultTo(0))
        .execute();
      await db.schema
        .createTable('pause_point')
        .addColumn('user_id', 'text', (c) => c.notNull())
        .addColumn('project_id', 'text', (c) => c.notNull())
        .addColumn('flow_file', 'text', (c) => c.notNull())
        .addColumn('points_json', 'text', (c) => c.notNull())
        .addColumn('updated_at', 'text', (c) => c.notNull())
        .addPrimaryKeyConstraint('pause_point_pk', ['user_id', 'project_id', 'flow_file'])
        .execute();
    },
  },
  // AFS-176: links to actions from other systems: an action that runs as its link opens, where a
  // run's result goes back, the tokens of signed links, and the runs that tell a system.
  '0032_action_links': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .alterTable('launch_action')
        .addColumn('run_on_open', 'integer', (c) => c.notNull().defaultTo(0))
        .execute();
      await db.schema.alterTable('launch_action').addColumn('reply_json', 'text').execute();
      await db.schema
        .createTable('action_token')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('config_id', 'text', (c) => c.notNull())
        .addColumn('name', 'text', (c) => c.notNull())
        .addColumn('token_hash', 'text', (c) => c.notNull().unique())
        .addColumn('hint', 'text', (c) => c.notNull())
        .addColumn('created_by', 'text', (c) => c.notNull())
        .addColumn('created_login', 'text', (c) => c.notNull())
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('last_used_at', 'text')
        .execute();
      await db.schema
        .createIndex('action_token_config')
        .on('action_token')
        .columns(['config_id'])
        .execute();
      await db.schema
        .createTable('action_reply')
        .addColumn('run_id', 'text', (c) => c.primaryKey())
        .addColumn('config_id', 'text', (c) => c.notNull())
        .addColumn('system', 'text', (c) => c.notNull())
        .addColumn('object', 'text', (c) => c.notNull())
        .addColumn('created_at', 'text', (c) => c.notNull())
        .execute();
    },
  },
  // AFS-173: the repository files a start from a sample brings (its roles), saved with the flow.
  // AFS-175: actions: a launch configuration marked as one, who may run it, and the runs it started.
  '0031_actions': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('launch_action')
        .addColumn('config_id', 'text', (c) => c.primaryKey())
        .addColumn('title', 'text', (c) => c.notNull())
        .addColumn('summary', 'text', (c) => c.notNull())
        .addColumn('asked_json', 'text', (c) => c.notNull())
        .addColumn('mode', 'text', (c) => c.notNull())
        .addColumn('confirm', 'integer', (c) => c.notNull().defaultTo(0))
        .addColumn('enabled', 'integer', (c) => c.notNull().defaultTo(1))
        .addColumn('owner_id', 'text')
        .addColumn('owner_login', 'text')
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('updated_at', 'text', (c) => c.notNull())
        .execute();
      await db.schema
        .createTable('action_grant')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('config_id', 'text', (c) => c.notNull())
        .addColumn('principal_type', 'text', (c) => c.notNull())
        .addColumn('principal_id', 'text', (c) => c.notNull())
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('created_by', 'text', (c) => c.notNull())
        .execute();
      await db.schema
        .createIndex('action_grant_config')
        .on('action_grant')
        .columns(['config_id'])
        .execute();
      await db.schema
        .createIndex('action_grant_principal')
        .on('action_grant')
        .columns(['principal_type', 'principal_id'])
        .execute();
      await db.schema.alterTable('run').addColumn('action_title', 'text').execute();
    },
  },
  '0030_draft_edit_files': {
    async up(db: Kysely<unknown>) {
      await db.schema.alterTable('flow_draft_edit').addColumn('files_json', 'text').execute();
    },
  },
  // AFS-170: whether a run's image was the server's default when it ran (1), its own (0), or not
  // known (null: runs from before, and runs not started yet). A schedule's last fire keeps the
  // errors of a flow that could not run, so its page links each to its step.
  '0029_run_ee_default': {
    async up(db: Kysely<unknown>) {
      await db.schema.alterTable('run').addColumn('ee_default', 'integer').execute();
      await db.schema.alterTable('schedule').addColumn('last_errors_json', 'text').execute();
    },
  },
  // AFS-149: how a push came (a git client, a draft saved in the pages, …), for the Pushes list.
  '0028_push_kind': {
    async up(db: Kysely<unknown>) {
      await db.schema.alterTable('git_push').addColumn('kind', 'varchar(16)').execute();
    },
  },
  // AFS-150: a project's description, changed in its Settings as its name is.
  '0027_project_description': {
    async up(db: Kysely<unknown>) {
      await db.schema.alterTable('project').addColumn('description', 'text').execute();
    },
  },
  // AFS-105: a run's host counts beside its view, so a list of runs says them without the views.
  '0026_run_host_counts': {
    async up(db: Kysely<unknown>) {
      await db.schema.alterTable('run').addColumn('host_count', 'integer').execute();
      await db.schema.alterTable('run').addColumn('failed_count', 'integer').execute();
      const k = db as unknown as Kysely<{
        run: {
          id: string;
          view_json: string | null;
          host_count: number | null;
          failed_count: number | null;
        };
      }>;
      const rows = await k
        .selectFrom('run')
        .select(['id', 'view_json'])
        .where('view_json', 'is not', null)
        .execute();
      for (const row of rows) {
        const counts = hostCounts(row.view_json);
        if (counts)
          await k
            .updateTable('run')
            .set({ host_count: counts.host_count, failed_count: counts.failed_count })
            .where('id', '=', row.id)
            .execute();
      }
    },
  },
  // AFS-116: a run's own token (the Ansible collection in the run calls the server as its launcher).
  '0025_run_token': {
    async up(db: Kysely<unknown>) {
      await db.schema.alterTable('api_token').addColumn('run_id', 'text').execute();
    },
  },
  // AFS-79: a library project offers its flows' subflows to every project on the server.
  '0024_project_library': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .alterTable('project')
        .addColumn('library', 'integer', (c) => c.notNull().defaultTo(0))
        .execute();
    },
  },
  // AFS-61: a push hook's secret, sealed with the master key, so the server can check GitHub's
  // signature of a hook's body (the hash alone checks a token sent in a header).
  '0023_project_hook_secret': {
    async up(db: Kysely<unknown>) {
      await db.schema.alterTable('project').addColumn('hook_secret_enc', 'text').execute();
    },
  },
  // AFS-76: a flow edited in the pages: one shared draft per project and flow, from a commit of
  // the project's branch, and each edit made to it (who, before and after) for undo and marks.
  '0022_flow_draft': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('flow_draft')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('project_id', 'text', (c) =>
          c.notNull().references('project.id').onDelete('cascade'),
        )
        .addColumn('file', 'text', (c) => c.notNull())
        .addColumn('base_commit', 'text', (c) => c.notNull())
        .addColumn('text', 'text', (c) => c.notNull())
        .addColumn('revision', 'integer', (c) => c.notNull())
        .addColumn('created_by', 'text', (c) =>
          c.references('user_account.id').onDelete('set null'),
        )
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('updated_at', 'text', (c) => c.notNull())
        .addUniqueConstraint('flow_draft_project_file', ['project_id', 'file'])
        .execute();
      await db.schema
        .createTable('flow_draft_edit')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('draft_id', 'text', (c) =>
          c.notNull().references('flow_draft.id').onDelete('cascade'),
        )
        .addColumn('revision', 'integer', (c) => c.notNull())
        .addColumn('user_id', 'text', (c) => c.references('user_account.id').onDelete('set null'))
        // command, undo, layout: what made the edit.
        .addColumn('kind', 'text', (c) => c.notNull())
        .addColumn('before_text', 'text', (c) => c.notNull())
        .addColumn('after_text', 'text', (c) => c.notNull())
        .addColumn('undone', 'integer', (c) => c.notNull())
        .addColumn('at', 'text', (c) => c.notNull())
        .execute();
      await db.schema
        .createIndex('flow_draft_edit_draft')
        .on('flow_draft_edit')
        .columns(['draft_id', 'revision'])
        .execute();
    },
  },
  // AFS-31: sign-in with LDAP and Active Directory. A person is an entry of a directory, found
  // again by its own id (entryUUID, objectGUID). An account the directory sync disabled is marked,
  // so only those are enabled again when the entry is back.
  '0021_ldap': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('ldap_directory')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('key', 'text', (c) => c.notNull().unique())
        .addColumn('name', 'text', (c) => c.notNull())
        .addColumn('position', 'integer', (c) => c.notNull())
        .addColumn('url', 'text', (c) => c.notNull())
        .addColumn('start_tls', 'integer', (c) => c.notNull())
        .addColumn('bind_dn', 'text')
        .addColumn('bind_password_enc', 'text')
        .addColumn('user_base', 'text', (c) => c.notNull())
        .addColumn('user_filter', 'text', (c) => c.notNull())
        .addColumn('id_attr', 'text', (c) => c.notNull())
        .addColumn('login_attr', 'text', (c) => c.notNull())
        .addColumn('name_attr', 'text', (c) => c.notNull())
        .addColumn('email_attr', 'text', (c) => c.notNull())
        // memberof: the user's attribute; search: a search of the group base.
        .addColumn('group_mode', 'text', (c) => c.notNull())
        .addColumn('group_base', 'text')
        .addColumn('group_filter', 'text')
        // Active Directory: userAccountControl's "account disabled" bit counts as gone.
        .addColumn('ad_disabled', 'integer', (c) => c.notNull())
        .addColumn('sync_minutes', 'integer', (c) => c.notNull())
        .addColumn('enabled', 'integer', (c) => c.notNull())
        .addColumn('last_sync_at', 'text')
        .addColumn('last_sync_result', 'text')
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('updated_at', 'text', (c) => c.notNull())
        .execute();
      await db.schema
        .createTable('ldap_mapping')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('directory_id', 'text', (c) =>
          c.notNull().references('ldap_directory.id').onDelete('cascade'),
        )
        // A group's DN or its name (the RDN's value), compared without case.
        .addColumn('group_value', 'text', (c) => c.notNull())
        .addColumn('group_id', 'text', (c) => c.references('user_group.id').onDelete('cascade'))
        .addColumn('admin', 'integer', (c) => c.notNull())
        .execute();
      await db.schema
        .createTable('ldap_identity')
        .addColumn('directory_id', 'text', (c) =>
          c.notNull().references('ldap_directory.id').onDelete('cascade'),
        )
        .addColumn('object_id', 'text', (c) => c.notNull())
        .addColumn('dn', 'text', (c) => c.notNull())
        .addColumn('user_id', 'text', (c) =>
          c.notNull().references('user_account.id').onDelete('cascade'),
        )
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('last_at', 'text', (c) => c.notNull())
        .addPrimaryKeyConstraint('ldap_identity_pk', ['directory_id', 'object_id'])
        .execute();
      await db.schema.alterTable('user_account').addColumn('disabled_source', 'text').execute();
    },
  },
  // AFS-30: sign-in with OIDC providers. A person is an identity at a provider (its subject);
  // group memberships and administrator rights a provider gave are marked, so a sign-in can
  // take them back without touching what was set here by hand.
  '0020_oidc': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('oidc_provider')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('key', 'text', (c) => c.notNull().unique())
        .addColumn('name', 'text', (c) => c.notNull())
        .addColumn('issuer', 'text', (c) => c.notNull())
        .addColumn('client_id', 'text', (c) => c.notNull())
        .addColumn('secret_enc', 'text')
        .addColumn('scopes', 'text', (c) => c.notNull())
        .addColumn('groups_claim', 'text', (c) => c.notNull())
        .addColumn('login_claim', 'text', (c) => c.notNull())
        .addColumn('enabled', 'integer', (c) => c.notNull())
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('updated_at', 'text', (c) => c.notNull())
        .execute();
      await db.schema
        .createTable('oidc_mapping')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('provider_id', 'text', (c) =>
          c.notNull().references('oidc_provider.id').onDelete('cascade'),
        )
        .addColumn('claim_value', 'text', (c) => c.notNull())
        // A server group, or (group_id null) administrator.
        .addColumn('group_id', 'text', (c) => c.references('user_group.id').onDelete('cascade'))
        .addColumn('admin', 'integer', (c) => c.notNull())
        .execute();
      await db.schema
        .createTable('user_identity')
        .addColumn('provider_id', 'text', (c) =>
          c.notNull().references('oidc_provider.id').onDelete('cascade'),
        )
        .addColumn('subject', 'text', (c) => c.notNull())
        .addColumn('user_id', 'text', (c) =>
          c.notNull().references('user_account.id').onDelete('cascade'),
        )
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('last_at', 'text', (c) => c.notNull())
        .addPrimaryKeyConstraint('user_identity_pk', ['provider_id', 'subject'])
        .execute();
      // A sign-in under way: what its return must match (state), and what it proves (PKCE, nonce).
      await db.schema
        .createTable('oidc_login')
        .addColumn('state', 'text', (c) => c.primaryKey())
        .addColumn('provider_id', 'text', (c) =>
          c.notNull().references('oidc_provider.id').onDelete('cascade'),
        )
        .addColumn('verifier', 'text', (c) => c.notNull())
        .addColumn('nonce', 'text', (c) => c.notNull())
        .addColumn('return_to', 'text', (c) => c.notNull())
        .addColumn('expires_at', 'text', (c) => c.notNull())
        .execute();
      // Null: by hand; else the provider whose claim put it there.
      await db.schema.alterTable('group_member').addColumn('source', 'text').execute();
      await db.schema.alterTable('user_account').addColumn('admin_source', 'text').execute();
    },
  },
  '0001_setting': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('setting')
        .addColumn('name', 'text', (c) => c.primaryKey())
        .addColumn('value', 'text', (c) => c.notNull())
        .addColumn('updated_at', 'text', (c) => c.notNull())
        .execute();
    },
  },
  // AFS-12: people, groups and sign-ins.
  '0002_users': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('user_account')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('login', 'text', (c) => c.notNull().unique())
        .addColumn('name', 'text', (c) => c.notNull())
        .addColumn('email', 'text')
        .addColumn('webhook_url', 'text')
        .addColumn('password_hash', 'text')
        .addColumn('is_admin', 'integer', (c) => c.notNull().defaultTo(0))
        .addColumn('disabled', 'integer', (c) => c.notNull().defaultTo(0))
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('updated_at', 'text', (c) => c.notNull())
        .addColumn('last_login_at', 'text')
        .execute();
      await db.schema
        .createTable('user_group')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('name', 'text', (c) => c.notNull().unique())
        .addColumn('email', 'text')
        .addColumn('webhook_url', 'text')
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('updated_at', 'text', (c) => c.notNull())
        .execute();
      await db.schema
        .createTable('group_member')
        .addColumn('group_id', 'text', (c) =>
          c.notNull().references('user_group.id').onDelete('cascade'),
        )
        .addColumn('user_id', 'text', (c) =>
          c.notNull().references('user_account.id').onDelete('cascade'),
        )
        .addPrimaryKeyConstraint('group_member_pk', ['group_id', 'user_id'])
        .execute();
      await db.schema
        .createIndex('group_member_user')
        .on('group_member')
        .column('user_id')
        .execute();
      await db.schema
        .createTable('session')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('user_id', 'text', (c) =>
          c.notNull().references('user_account.id').onDelete('cascade'),
        )
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('last_seen_at', 'text', (c) => c.notNull())
        .addColumn('expires_at', 'text', (c) => c.notNull())
        .addColumn('ip', 'text')
        .addColumn('user_agent', 'text')
        .execute();
      await db.schema.createIndex('session_user').on('session').column('user_id').execute();
    },
  },
  // AFS-13: workspaces and their projects (git repositories).
  '0003_projects': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('workspace')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('key', 'text', (c) => c.notNull().unique())
        .addColumn('name', 'text', (c) => c.notNull())
        .addColumn('description', 'text')
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('updated_at', 'text', (c) => c.notNull())
        .execute();
      await db.schema
        .createTable('project')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('workspace_id', 'text', (c) => c.notNull().references('workspace.id'))
        .addColumn('key', 'text', (c) => c.notNull())
        .addColumn('name', 'text', (c) => c.notNull())
        .addColumn('git_url', 'text', (c) => c.notNull())
        .addColumn('git_ref', 'text', (c) => c.notNull())
        .addColumn('commit_id', 'text')
        .addColumn('sync_state', 'text', (c) => c.notNull())
        .addColumn('sync_error', 'text')
        .addColumn('synced_at', 'text')
        .addColumn('poll_seconds', 'integer', (c) => c.notNull())
        .addColumn('hook_token_hash', 'text')
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('updated_at', 'text', (c) => c.notNull())
        .addUniqueConstraint('project_workspace_key', ['workspace_id', 'key'])
        .execute();
    },
  },
  // AFS-57: personal access tokens.
  '0004_tokens': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('api_token')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('user_id', 'text', (c) =>
          c.notNull().references('user_account.id').onDelete('cascade'),
        )
        .addColumn('name', 'text', (c) => c.notNull())
        .addColumn('token_hash', 'text', (c) => c.notNull().unique())
        .addColumn('hint', 'text', (c) => c.notNull())
        .addColumn('read_only', 'integer', (c) => c.notNull().defaultTo(0))
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('last_used_at', 'text')
        .addColumn('expires_at', 'text')
        .execute();
      await db.schema.createIndex('api_token_user').on('api_token').column('user_id').execute();
    },
  },
  // AFS-14: who pushed what through the server.
  '0005_git_push': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('git_push')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('project_id', 'text', (c) =>
          c.notNull().references('project.id').onDelete('cascade'),
        )
        .addColumn('user_id', 'text', (c) => c.notNull())
        .addColumn('login', 'text', (c) => c.notNull())
        .addColumn('ref', 'text', (c) => c.notNull())
        .addColumn('old_commit', 'text')
        .addColumn('new_commit', 'text')
        .addColumn('created_at', 'text', (c) => c.notNull())
        .execute();
      await db.schema
        .createIndex('git_push_project')
        .on('git_push')
        .columns(['project_id', 'created_at'])
        .execute();
    },
  },
  // AFS-17: credentials, and the one a project signs in to its source with.
  '0006_credentials': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('credential')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('workspace_id', 'text', (c) => c.notNull().references('workspace.id'))
        .addColumn('name', 'text', (c) => c.notNull())
        .addColumn('kind', 'text', (c) => c.notNull())
        .addColumn('description', 'text')
        .addColumn('fields_json', 'text', (c) => c.notNull())
        .addColumn('has_json', 'text', (c) => c.notNull())
        .addColumn('secret_enc', 'text', (c) => c.notNull())
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('updated_at', 'text', (c) => c.notNull())
        .addUniqueConstraint('credential_workspace_name', ['workspace_id', 'name'])
        .execute();
      await db.schema
        .alterTable('project')
        .addColumn('git_credential_id', 'text', (c) => c.references('credential.id'))
        .execute();
    },
  },
  // AFS-18: launch configurations.
  '0007_launch_configs': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('launch_config')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('project_id', 'text', (c) =>
          c.notNull().references('project.id').onDelete('cascade'),
        )
        .addColumn('name', 'text', (c) => c.notNull())
        .addColumn('description', 'text')
        .addColumn('flow_file', 'text', (c) => c.notNull())
        .addColumn('git_ref', 'text')
        .addColumn('commit_id', 'text')
        .addColumn('inventory', 'text')
        .addColumn('ee_image', 'text')
        .addColumn('mode', 'text', (c) => c.notNull())
        .addColumn('run_limit', 'text')
        .addColumn('inputs_json', 'text', (c) => c.notNull())
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('updated_at', 'text', (c) => c.notNull())
        .addUniqueConstraint('launch_config_project_name', ['project_id', 'name'])
        .execute();
      await db.schema
        .createTable('launch_config_credential')
        .addColumn('config_id', 'text', (c) =>
          c.notNull().references('launch_config.id').onDelete('cascade'),
        )
        .addColumn('credential_id', 'text', (c) => c.notNull().references('credential.id'))
        .addColumn('position', 'integer', (c) => c.notNull())
        .addPrimaryKeyConstraint('launch_config_credential_pk', ['config_id', 'credential_id'])
        .execute();
    },
  },
  // AFS-19: runs, and the queue they wait in.
  '0008_runs': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('run')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('number', 'integer', (c) => c.notNull())
        .addColumn('project_id', 'text', (c) => c.notNull().references('project.id'))
        .addColumn('config_id', 'text')
        .addColumn('config_name', 'text')
        .addColumn('commit_id', 'text', (c) => c.notNull())
        .addColumn('git_ref', 'text')
        .addColumn('flow_file', 'text', (c) => c.notNull())
        .addColumn('flow_key', 'text', (c) => c.notNull())
        .addColumn('flow_name', 'text', (c) => c.notNull())
        .addColumn('flow_version', 'integer', (c) => c.notNull())
        .addColumn('mode', 'text', (c) => c.notNull())
        .addColumn('inventory', 'text')
        .addColumn('ee_image', 'text')
        .addColumn('run_limit', 'text')
        .addColumn('inputs_enc', 'text', (c) => c.notNull())
        .addColumn('inputs_shown_json', 'text', (c) => c.notNull())
        .addColumn('targets_json', 'text', (c) => c.notNull())
        .addColumn('credentials_json', 'text', (c) => c.notNull())
        .addColumn('state', 'text', (c) => c.notNull())
        .addColumn('requested_by', 'text', (c) => c.notNull())
        .addColumn('requested_login', 'text', (c) => c.notNull())
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('updated_at', 'text', (c) => c.notNull())
        .addColumn('claimed_at', 'text')
        .addColumn('started_at', 'text')
        .addColumn('ended_at', 'text')
        .addColumn('attempts', 'integer', (c) => c.notNull().defaultTo(0))
        .addColumn('lease_owner', 'text')
        .addColumn('lease_token', 'text')
        .addColumn('lease_until', 'text')
        .addColumn('cancel_requested', 'integer', (c) => c.notNull().defaultTo(0))
        .addColumn('cancelled_by', 'text')
        .addColumn('error', 'text')
        .addUniqueConstraint('run_project_number', ['project_id', 'number'])
        .execute();
      await db.schema.createIndex('run_state').on('run').columns(['state', 'created_at']).execute();
      await db.schema
        .createIndex('run_project')
        .on('run')
        .columns(['project_id', 'created_at'])
        .execute();
    },
  },
  // AFS-20: how a run went, as the designer shows it.
  '0009_run_view': {
    async up(db: Kysely<unknown>) {
      await db.schema.alterTable('run').addColumn('view_json', 'text').execute();
    },
  },
  // AFS-21: where a run's events are.
  '0010_run_dir': {
    async up(db: Kysely<unknown>) {
      await db.schema.alterTable('run').addColumn('run_dir', 'text').execute();
    },
  },
  // AFS-32: execution environments: specs the server builds, or registered images, and builds.
  '0019_environments': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('environment')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('workspace_id', 'text', (c) => c.notNull())
        .addColumn('name', 'text', (c) => c.notNull())
        .addColumn('description', 'text')
        .addColumn('kind', 'text', (c) => c.notNull())
        .addColumn('image', 'text')
        .addColumn('spec_json', 'text')
        .addColumn('keep', 'integer', (c) => c.notNull())
        .addColumn('created_by', 'text', (c) => c.notNull())
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('updated_at', 'text', (c) => c.notNull())
        .addUniqueConstraint('environment_name', ['workspace_id', 'name'])
        .execute();
      await db.schema
        .createTable('environment_build')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('environment_id', 'text', (c) => c.notNull())
        .addColumn('number', 'integer', (c) => c.notNull())
        .addColumn('state', 'text', (c) => c.notNull())
        .addColumn('image', 'text')
        .addColumn('lock_json', 'text')
        .addColumn('catalog_json', 'text')
        .addColumn('error', 'text')
        .addColumn('pruned', 'integer', (c) => c.notNull())
        .addColumn('by_id', 'text', (c) => c.notNull())
        .addColumn('by_login', 'text', (c) => c.notNull())
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('started_at', 'text')
        .addColumn('ended_at', 'text')
        .execute();
      await db.schema
        .createIndex('environment_build_of')
        .on('environment_build')
        .columns(['environment_id', 'number'])
        .execute();
      await db.schema.alterTable('launch_config').addColumn('environment_id', 'text').execute();
    },
  },
  // AFS-34: schedules: a launch configuration run on a cron or once.
  '0018_schedules': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('schedule')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('config_id', 'text', (c) => c.notNull())
        .addColumn('name', 'text', (c) => c.notNull())
        .addColumn('kind', 'text', (c) => c.notNull())
        .addColumn('cron', 'text')
        .addColumn('timezone', 'text', (c) => c.notNull())
        .addColumn('once_at', 'text')
        .addColumn('enabled', 'integer', (c) => c.notNull())
        .addColumn('mode', 'text')
        .addColumn('inputs_json', 'text', (c) => c.notNull())
        .addColumn('commit_id', 'text')
        .addColumn('missed', 'text', (c) => c.notNull())
        .addColumn('overlap', 'text', (c) => c.notNull())
        .addColumn('owner_id', 'text', (c) => c.notNull())
        .addColumn('owner_login', 'text', (c) => c.notNull())
        .addColumn('next_at', 'text')
        .addColumn('last_at', 'text')
        .addColumn('last_result', 'text')
        .addColumn('last_detail', 'text')
        .addColumn('last_run_id', 'text')
        .addColumn('created_by', 'text', (c) => c.notNull())
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('updated_at', 'text', (c) => c.notNull())
        .execute();
      await db.schema
        .createIndex('schedule_due')
        .on('schedule')
        .columns(['enabled', 'next_at'])
        .execute();
      await db.schema
        .createIndex('schedule_config')
        .on('schedule')
        .columns(['config_id'])
        .execute();
      await db.schema.alterTable('run').addColumn('schedule_id', 'text').execute();
    },
  },
  // AFS-26: dev runs: someone's unpushed work, taken in as a git bundle, run in check mode.
  '0017_dev_runs': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('dev_bundle')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('project_id', 'text', (c) => c.notNull())
        .addColumn('commit_id', 'text', (c) => c.notNull())
        .addColumn('size', 'integer', (c) => c.notNull())
        .addColumn('created_by', 'text', (c) => c.notNull())
        .addColumn('created_login', 'text', (c) => c.notNull())
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('expires_at', 'text', (c) => c.notNull())
        .execute();
      await db.schema
        .createIndex('dev_bundle_expires')
        .on('dev_bundle')
        .columns(['expires_at'])
        .execute();
      await db.schema.alterTable('run').addColumn('dev_bundle', 'text').execute();
    },
  },
  // AFS-24: a token may let an agent decide approvals over MCP.
  '0016_token_mcp_approve': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .alterTable('api_token')
        .addColumn('mcp_approve', 'integer', (c) => c.notNull().defaultTo(0))
        .execute();
    },
  },
  // AFS-29: notifications, and who a launch configuration's runs tell.
  '0015_notifications': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('notification')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('event_id', 'text', (c) => c.notNull())
        .addColumn('event', 'text', (c) => c.notNull())
        .addColumn('channel', 'text', (c) => c.notNull())
        .addColumn('recipient', 'text', (c) => c.notNull())
        .addColumn('target', 'text', (c) => c.notNull())
        .addColumn('message_json', 'text', (c) => c.notNull())
        .addColumn('run_id', 'text')
        .addColumn('dedupe', 'text', (c) => c.unique())
        .addColumn('status', 'text', (c) => c.notNull())
        .addColumn('attempts', 'integer', (c) => c.notNull().defaultTo(0))
        .addColumn('next_at', 'text', (c) => c.notNull())
        .addColumn('last_error', 'text')
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('sent_at', 'text')
        .execute();
      await db.schema
        .createIndex('notification_due')
        .on('notification')
        .columns(['status', 'next_at'])
        .execute();
      await db.schema
        .createIndex('notification_created')
        .on('notification')
        .columns(['created_at', 'id'])
        .execute();
      await db.schema.alterTable('launch_config').addColumn('notify_json', 'text').execute();
    },
  },
  // AFS-28: approval gates.
  '0014_approval_gates': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .alterTable('workspace')
        .addColumn('self_approve', 'integer', (c) => c.notNull().defaultTo(0))
        .execute();
      await db.schema.alterTable('run').addColumn('segments_json', 'text').execute();
      await db.schema
        .createTable('run_gate')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('run_id', 'text', (c) => c.notNull())
        .addColumn('node_id', 'text', (c) => c.notNull())
        .addColumn('node_key', 'text', (c) => c.notNull())
        .addColumn('title', 'text', (c) => c.notNull())
        .addColumn('segment', 'text', (c) => c.notNull())
        .addColumn('status', 'text', (c) => c.notNull())
        .addColumn('carried_json', 'text', (c) => c.notNull())
        .addColumn('deadline', 'text')
        .addColumn('approval_json', 'text')
        .addColumn('decided_by', 'text')
        .addColumn('decided_at', 'text')
        .addColumn('comment', 'text')
        .addColumn('created_at', 'text', (c) => c.notNull())
        .execute();
      await db.schema.createIndex('run_gate_run').on('run_gate').columns(['run_id']).execute();
      await db.schema
        .createIndex('run_gate_status')
        .on('run_gate')
        .columns(['status', 'deadline'])
        .execute();
    },
  },
  // AFS-27: access levels.
  '0013_access_grants': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('access_grant')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('principal_type', 'text', (c) => c.notNull())
        .addColumn('principal_id', 'text', (c) => c.notNull())
        .addColumn('level', 'text', (c) => c.notNull())
        .addColumn('workspace_id', 'text', (c) => c.notNull())
        .addColumn('project_id', 'text')
        .addColumn('flow_file', 'text')
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('created_by', 'text', (c) => c.notNull())
        .execute();
      await db.schema
        .createIndex('access_grant_principal')
        .on('access_grant')
        .columns(['principal_type', 'principal_id'])
        .execute();
      await db.schema
        .createIndex('access_grant_workspace')
        .on('access_grant')
        .columns(['workspace_id'])
        .execute();
    },
  },
  // AFS-23: service accounts, and tokens for one workspace.
  '0012_service_accounts': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .alterTable('user_account')
        .addColumn('service', 'integer', (c) => c.notNull().defaultTo(0))
        .execute();
      await db.schema.alterTable('api_token').addColumn('workspace_id', 'text').execute();
    },
  },
  // AFS-22: the audit log.
  '0011_audit': {
    async up(db: Kysely<unknown>) {
      await db.schema
        .createTable('audit_entry')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('at', 'text', (c) => c.notNull())
        .addColumn('actor_id', 'text')
        .addColumn('actor_login', 'text')
        .addColumn('token_id', 'text')
        .addColumn('source', 'text', (c) => c.notNull())
        .addColumn('action', 'text', (c) => c.notNull())
        .addColumn('object_type', 'text', (c) => c.notNull())
        .addColumn('object_id', 'text')
        .addColumn('object_name', 'text')
        .addColumn('result', 'text', (c) => c.notNull())
        .addColumn('status', 'integer')
        .addColumn('ip', 'text')
        .addColumn('request_id', 'text')
        .addColumn('detail_json', 'text')
        .execute();
      await db.schema.createIndex('audit_at').on('audit_entry').columns(['at', 'id']).execute();
      await db.schema
        .createIndex('audit_actor')
        .on('audit_entry')
        .columns(['actor_login', 'at'])
        .execute();
      await db.schema
        .createIndex('audit_object')
        .on('audit_entry')
        .columns(['object_type', 'object_id', 'at'])
        .execute();
    },
  },
};

const provider: MigrationProvider = { getMigrations: async () => MIGRATIONS };
/**
 * AFS-45: changes were merged out of their numbers' order (0049 after 0050 and 0051), so a
 * database may lack a change numbered before ones it has: it is applied all the same. Without
 * this the migrator refuses such a database as "corrupted".
 */
const ORDER = { allowUnorderedMigrations: true } as const;

/** How long a start waits for another server, or a command, that is changing the same file. */
const BUSY_MS = 120_000;
/** The same on PostgreSQL, where the changes of a large database may take long. */
const LOCKED_MS = 60 * 60_000;
/** The key of Kysely's own lock, so a server of a version without this wait is waited for too. */
const LOCK = sql.raw('3853314791062309107');

export interface MigrateOptions {
  /** Called once when another server, or a command, is changing the database. */
  waiting?: () => void;
  /**
   * AFS-567: asked under the lock before the changes are made, with the names of those the database
   * has; not when it has them all, or is of a newer version. What it throws leaves it as it was.
   */
  before?: (db: Kysely<unknown>, applied: string[]) => Promise<void>;
}

/**
 * AFS-567: Kysely locks only once it has listed the tables. A server started beside one that was
 * upgrading then asked PostgreSQL after a table that was just renamed, and ended. So the lock is
 * taken before anything is asked, on the connection that makes the changes.
 */
async function alone<T>(
  db: Kysely<unknown>,
  work: (on: Kysely<unknown>) => Promise<T>,
  waiting?: () => void,
): Promise<T> {
  return db.connection().execute(async (connection) => {
    const until = Date.now() + LOCKED_MS;
    for (let first = true; ; first = false) {
      const { rows } = await sql<{
        got: boolean;
      }>`select pg_try_advisory_lock(${LOCK}) as got`.execute(connection);
      if (rows[0]?.got) break;
      if (first) waiting?.();
      if (Date.now() > until)
        throw new Error('Another server or command has been changing the database for an hour');
      await new Promise((r) => setTimeout(r, 300));
    }
    try {
      return await work(connection);
    } finally {
      // A connection that broke has let go of it already.
      await sql`select pg_advisory_unlock(${LOCK})`.execute(connection).catch(() => undefined);
    }
  });
}

/**
 * AFS-475: Kysely runs the changes in one transaction on PostgreSQL but not on SQLite, where a
 * server killed between two statements of a change left half of it, and no start got past it any
 * more. SQLite can change a schema in a transaction, so all of them are made, or none. The write
 * lock is taken first: of two servers started at once, the second waits and finds them made.
 */
async function migrated<T extends { error?: unknown }>(
  db: Kysely<unknown>,
  work: (migrator: Migrator, on: Kysely<unknown>) => Promise<T>,
  { waiting }: MigrateOptions = {},
): Promise<T> {
  const migratorOf = (on: Kysely<unknown>) => new Migrator({ db: on, provider, ...ORDER });
  if (db.getExecutor().adapter.supportsTransactionalDdl)
    return alone(db, (on) => work(migratorOf(on), on), waiting);
  return db.connection().execute(async (connection) => {
    const until = Date.now() + BUSY_MS;
    for (;;) {
      try {
        await sql`begin immediate`.execute(connection);
        break;
      } catch (e) {
        if (!/locked|busy/i.test((e as Error).message) || Date.now() > until) throw e;
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    try {
      const done = await work(migratorOf(connection), connection);
      await (done.error ? sql`rollback` : sql`commit`).execute(connection);
      return done;
    } catch (e) {
      await sql`rollback`.execute(connection).catch(() => undefined);
      throw e;
    }
  });
}

/** The names of the changes this server knows, in order. */
export const migrationNames = (): string[] => Object.keys(MIGRATIONS).sort();

/** AFS-37: the changes a database has, in order (a backup says which schema its rows are of). */
export async function appliedMigrations(db: Kysely<unknown>): Promise<string[]> {
  const known = await new Migrator({ db, provider, ...ORDER }).getMigrations();
  return known.filter((m) => m.executedAt).map((m) => m.name);
}

/** The changes a database says it has, those this server does not know too; read only. */
async function appliedOf(db: Kysely<unknown>): Promise<string[]> {
  const table = 'kysely_migration';
  const { rows: there } = await (db.getExecutor().adapter.supportsTransactionalDdl
    ? sql<{ yes: boolean }>`select 1 as yes where to_regclass(${table}) is not null`
    : sql<{ yes: number }>`select 1 as yes from sqlite_master where name = ${table}`
  ).execute(db);
  if (!there.length) return [];
  const { rows } = await sql<{ name: string }>`select name from ${sql.ref(table)}`.execute(db);
  return rows.map((r) => r.name);
}

/** AFS-37: brings a new database up to one change (a restore loads rows of that schema). */
export async function migrateTo(db: Kysely<unknown>, name: string): Promise<void> {
  const { error, results } = await migrated(db, (m) => m.migrateTo(name));
  const failed = results?.find((r) => r.status === 'Error');
  if (error || failed)
    throw new Error(
      `The database could not be made at ${name}: ${error instanceof Error ? error.message : String(error ?? failed?.migrationName)}`,
    );
}

/**
 * Brings the database up to this server's schema. Resolves with the changes it made now; throws
 * when one fails (the database then has none of them) or when the database has a change
 * this server does not know: it was last used by a newer server.
 */
export async function migrate(
  db: Kysely<unknown>,
  options: MigrateOptions = {},
): Promise<string[]> {
  const { error, results } = await migrated(
    db,
    async (m, on) => {
      if (options.before) {
        const applied = await appliedOf(on);
        const known = new Set(migrationNames());
        if (applied.every((n) => known.has(n)) && applied.length < known.size)
          await options.before(on, applied);
      }
      return m.migrateToLatest();
    },
    options,
  );
  const failed = results?.find((r) => r.status === 'Error');
  if (error || failed) {
    const why = error instanceof Error ? error.message : String(error ?? 'unknown error');
    const newer = /previously executed migration (\S+) is missing/.exec(why)?.[1];
    if (newer)
      throw new Error(
        `The database is of a newer version of the server: it has the change ${newer}, which this version does not know. Nothing was changed. Start the newer version again, or, to go back to this one, restore the backup made before the upgrade`,
      );
    throw new Error(
      failed
        ? `The database change ${failed.migrationName} failed: ${why}`
        : `The database could not be brought up to date: ${why}`,
    );
  }
  return (results ?? []).filter((r) => r.status === 'Success').map((r) => r.migrationName);
}
