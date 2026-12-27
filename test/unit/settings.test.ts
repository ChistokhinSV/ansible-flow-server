// AFS-200 (ADR-0041 §4): settings in the pages. The environment wins; a value is checked by the
// code that checks the environment at start; a setting of the kind `now` changes the config in use
// at once; one that needs a restart waits as a pending value, applied at the next start or refused
// then without stopping the server; a secret is sealed and never shown. The registry is the one
// list the guide's table and .env.example are held to.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/server/app';
import { listAudit } from '../../src/server/audit/store';
import { createToken } from '../../src/server/auth/tokens';
import { createUser } from '../../src/server/auth/users';
import { type Config, loadConfig } from '../../src/server/config';
import { type Database, openDatabase } from '../../src/server/db/database';
import { migrate } from '../../src/server/db/migrations';
import { createLogger } from '../../src/server/log';
import { keyId, type MasterKey, newKey } from '../../src/server/secrets/masterKey';
import { startProbe, startServer } from '../../src/server/serve';
import { SETTINGS } from '../../src/server/settings/registry';
import { type Env, ServerSettings } from '../../src/server/settings/settings';
import type { SettingsView } from '../../src/server/settings/types';

const root = mkdtempSync(join(tmpdir(), 'afs-settings-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const quiet = () => createLogger({ level: 'silent', format: 'text', write: () => undefined });
const key = (): MasterKey => {
  const k = newKey();
  return { key: k, id: keyId(k), source: 'env' } as MasterKey;
};
const DANA = {
  id: 'u-dana',
  login: 'dana',
  name: 'Dana Whitfield',
  source: 'ui' as const,
};
const find = (view: SettingsView, name: string) =>
  view.settings.find((s) => s.name === name) as SettingsView['settings'][number];

describe('the registry', () => {
  it('names every setting in the guide’s table and .env.example, and nothing more in the table', () => {
    const guide = readFileSync('docs/guide/configuration.md', 'utf8');
    const example = readFileSync('.env.example', 'utf8');
    const table = [...guide.matchAll(/^\| `(AFS_[A-Z_]+)`/gm)].map((m) => m[1]);
    const names = SETTINGS.map((s) => s.name);
    expect(new Set(table)).toEqual(new Set(names));
    for (const name of names) expect(example, name).toMatch(new RegExp(`${name}(?![A-Z_])`));
    // The table's In Settings column says the kind the page uses.
    const words = { now: 'at once', restart: 'after a restart', environment: 'environment only' };
    for (const s of SETTINGS) {
      const row = guide.split('\n').find((l) => l.startsWith(`| \`${s.name}\``)) ?? '';
      const kind = s.kind === 'secret' ? 'replace' : words[s.kind];
      expect(row.split('|').at(-2)?.trim(), s.name).toMatch(new RegExp(`^${kind}`));
    }
  });

  it('shows the defaults as the environment would give them', () => {
    const config = loadConfig({});
    for (const s of SETTINGS)
      if (s.default !== undefined && s.kind !== 'environment')
        expect(s.get(config), s.name).toBe(s.default);
  });
});

describe('ServerSettings', () => {
  let database: Database;
  const base = (env: Env = {}): Config => ({
    ...loadConfig(env),
    dataDir: root,
    database: { kind: 'sqlite', file: ':memory:' },
  });
  const start = (
    env: Env = {},
    probe?: (name: string, next: Config) => Promise<string | undefined>,
  ) =>
    ServerSettings.start({
      db: database.db,
      env,
      base: base(env),
      log: quiet(),
      ...(probe ? { probe } : {}),
    });

  beforeEach(async () => {
    database = openDatabase({ kind: 'sqlite', file: ':memory:' });
    await migrate(database.db as never);
  });
  afterEach(() => database.close());

  it('a setting of the kind now is used at once, and the change is audited with old and new', async () => {
    const settings = await start();
    expect(settings.config.runTimeoutMinutes).toBe(240);
    const done = await settings.change(
      { AFS_RUN_TIMEOUT_MINUTES: '90', AFS_RUNS_KEEP_DAYS: '30' },
      DANA,
    );
    expect(done.ok).toBe(true);
    expect(settings.config.runTimeoutMinutes).toBe(90);
    expect(settings.config.runsKeepDays).toBe(30);
    const view = settings.view();
    expect(find(view, 'AFS_RUN_TIMEOUT_MINUTES')).toMatchObject({
      running: '90',
      source: 'page',
      changed: { by: 'Dana Whitfield' },
    });
    const audit = await listAudit(database.db, { action: 'server.setting-change' });
    expect(audit.entries.map((e) => e.detail)).toContainEqual({
      setting: 'AFS_RUN_TIMEOUT_MINUTES',
      old: 'default (240)',
      new: '90',
      pending: false,
    });
    // Reset: the default again.
    await settings.change({ AFS_RUN_TIMEOUT_MINUTES: null }, DANA);
    expect(settings.config.runTimeoutMinutes).toBe(240);
    expect(find(settings.view(), 'AFS_RUN_TIMEOUT_MINUTES').source).toBe('default');
    // And kept: a new start reads it.
    expect((await start()).config.runsKeepDays).toBe(30);
  });

  it('refuses a last resort on the built-in worker while it is off (AFS-346)', async () => {
    const settings = await start();
    // Off with the default last resort (the built-in worker): refused at the switch.
    const off = await settings.change({ AFS_BUILTIN_WORKER: 'off' }, DANA);
    expect(off).toMatchObject({
      ok: false,
      status: 422,
      problems: [{ field: 'AFS_BUILTIN_WORKER' }],
    });
    // Off with another last resort in the same save: fine; naming it again is refused.
    expect(
      (await settings.change({ AFS_BUILTIN_WORKER: 'off', AFS_LAST_RESORT: 'none' }, DANA)).ok,
    ).toBe(true);
    const back = await settings.change({ AFS_LAST_RESORT: 'worker:server' }, DANA);
    expect(back).toMatchObject({
      ok: false,
      status: 422,
      problems: [{ field: 'AFS_LAST_RESORT' }],
    });
    expect(settings.config.lastResort).toBe('none');
    // On again, it may be the last resort.
    expect(
      (await settings.change({ AFS_BUILTIN_WORKER: null, AFS_LAST_RESORT: null }, DANA)).ok,
    ).toBe(true);
  });

  it('every setting that changes at once changes the config in use', async () => {
    const settings = await start();
    const other: Record<string, string> = {
      AFS_PUBLIC_URL: 'https://flows.example.com',
      AFS_RUN_URL: 'https://flows-runs.example.com',
      AFS_LAST_RESORT: 'tags:dc-east,linux',
      AFS_EE_IMAGE: 'registry.example.com/ee:2',
      AFS_GALAXY_URL: 'https://hub.example.com',
      AFS_DEFAULT_WORKER_TAGS: 'dc-east,linux',
      AFS_BUILTIN_WORKER_TAGS: 'server,dc-east',
      AFS_SCENARIO_WORKER_TAGS: 'server,scenarios',
    };
    for (const s of SETTINGS.filter((d) => d.kind === 'now')) {
      const running = s.get(settings.config);
      const value =
        other[s.name] ??
        (s.type === 'number'
          ? String(Number(running) === s.max ? s.min : s.max)
          : s.type === 'choices'
            ? 'busy,draining'
            : (s.choices?.find((c) => c !== running) as string));
      const done = await settings.change({ [s.name]: value }, DANA);
      expect(done.ok, s.name).toBe(true);
      expect(s.get(settings.config), s.name).toBe(value);
    }
  });

  it('the environment wins: its setting is fixed (409), as are the environment-only ones', async () => {
    const settings = await start({ AFS_RUN_TIMEOUT_MINUTES: '120' });
    const refused = await settings.change(
      { AFS_RUN_TIMEOUT_MINUTES: '60', AFS_DATA_DIR: '/srv' },
      DANA,
    );
    expect(refused).toMatchObject({
      ok: false,
      status: 409,
      problems: [
        {
          field: 'AFS_RUN_TIMEOUT_MINUTES',
          message: expect.stringMatching(/environment, which wins/),
        },
        { field: 'AFS_DATA_DIR', message: expect.stringMatching(/environment only/) },
      ],
    });
    const view = settings.view();
    expect(find(view, 'AFS_RUN_TIMEOUT_MINUTES')).toMatchObject({
      running: '120',
      source: 'environment',
      fixed: true,
    });
    expect(find(view, 'AFS_DATABASE_URL')).toMatchObject({ kind: 'environment' });
    expect(find(view, 'AFS_DATABASE_URL').running).toMatch(/^SQLite in /);
  });

  it('a value saved here that the environment later sets is shown as not used', async () => {
    await (await start()).change({ AFS_MAX_RUNS: '8' }, DANA);
    const later = await start({ AFS_MAX_RUNS: '2' });
    expect(later.config.maxRuns).toBe(2);
    expect(find(later.view(), 'AFS_MAX_RUNS')).toMatchObject({
      source: 'environment',
      refused: 'saved here, not used: the environment sets it',
    });
  });

  it('checks every value as at start and refuses all of them, each problem named (422)', async () => {
    const settings = await start();
    const refused = await settings.change(
      {
        AFS_RUN_TIMEOUT_MINUTES: '0',
        AFS_LAST_RESORT: 'somewhere',
        AFS_LAST_RESORT_WHEN: 'offline,sunday',
        AFS_MAX_RUNS: '6',
      },
      DANA,
    );
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.status).toBe(422);
    expect(refused.problems.map((p) => p.field)).toEqual([
      'AFS_RUN_TIMEOUT_MINUTES',
      'AFS_LAST_RESORT',
      'AFS_LAST_RESORT_WHEN',
    ]);
    // Nothing saved: not even the good one.
    expect(settings.config.maxRuns).toBe(4);
    expect((await listAudit(database.db, {})).entries).toEqual([]);
    // A rule across settings is the start's too: trusted proxies need TLS off.
    const across = await settings.change({ AFS_TRUSTED_PROXIES: '192.0.2.10' }, DANA);
    expect(across).toMatchObject({ ok: false, status: 422 });
  });

  it('the last resort is kept and checked though nothing reads it yet', async () => {
    const settings = await start();
    expect(settings.config).toMatchObject({
      lastResort: 'worker:server',
      lastResortWhen: ['offline'],
      lastResortWaitMinutes: 5,
    });
    await settings.change(
      {
        AFS_LAST_RESORT: 'tags: dc-east , linux',
        AFS_LAST_RESORT_WHEN: 'offline,busy',
        AFS_LAST_RESORT_WAIT_MINUTES: '0',
      },
      DANA,
    );
    expect(settings.config).toMatchObject({
      lastResort: 'tags:dc-east,linux',
      lastResortWhen: ['offline', 'busy'],
      lastResortWaitMinutes: 0,
    });
    expect((await settings.change({ AFS_LAST_RESORT: 'none' }, DANA)).ok).toBe(true);
  });

  it('a restart setting waits as pending beside the running value, and Discard drops it', async () => {
    const settings = await start();
    const done = await settings.change({ AFS_PORT: '9443', AFS_LOG_FORMAT: 'json' }, DANA);
    expect(done.ok).toBe(true);
    // Not applied now.
    expect(settings.config.port).toBe(8443);
    expect(find(settings.view(), 'AFS_PORT')).toMatchObject({ running: '8443', pending: '9443' });
    expect(settings.restartNeeded()).toEqual(['Listen port', 'Log format']);
    const audit = await listAudit(database.db, { action: 'server.setting-change' });
    expect(audit.entries.map((e) => e.detail)).toContainEqual({
      setting: 'AFS_PORT',
      old: '8443',
      new: '9443',
      pending: true,
    });
    await settings.change({ AFS_LOG_FORMAT: { discard: true } }, DANA);
    expect(settings.restartNeeded()).toEqual(['Listen port']);
    // Discard is for a pending value only.
    expect(await settings.change({ AFS_MAX_RUNS: { discard: true } }, DANA)).toMatchObject({
      status: 422,
    });
    // At the next start it applies, and says so in the audit log.
    const next = await start();
    expect(next.config.port).toBe(9443);
    expect(next.restartNeeded()).toEqual([]);
    expect(find(next.view(), 'AFS_PORT')).toMatchObject({ running: '9443', source: 'page' });
    expect(
      (await listAudit(database.db, { action: 'server.setting-applied' })).entries[0],
    ).toMatchObject({ result: 'ok', detail: { setting: 'AFS_PORT', value: '9443' } });
  });

  it('AFS-499: a value saved here is used where the environment names the variable without a value', async () => {
    const settings = await start({ AFS_MAX_RUNS: ' ', AFS_PORT: '' });
    await settings.change({ AFS_MAX_RUNS: '8', AFS_PORT: '9443' }, DANA);
    expect(settings.config.maxRuns).toBe(8);
    expect(find(settings.view(), 'AFS_MAX_RUNS')).toMatchObject({ source: 'page', running: '8' });
    const next = await start({ AFS_MAX_RUNS: ' ', AFS_PORT: '' });
    expect([next.config.maxRuns, next.config.port]).toEqual([8, 9443]);
  });

  it('AFS-499: settings that need each other, reset in one save, apply at one start', async () => {
    const pair = { AFS_TLS: 'off', AFS_TRUSTED_PROXIES: '10.0.0.0/8' };
    await (await start()).change(pair, DANA);
    const behind = await start();
    expect([behind.config.tls, behind.config.trustedProxies]).toEqual(['off', ['10.0.0.0/8']]);
    // One more that fails at the start does not hold the two back.
    const reset = { AFS_TLS: null, AFS_TRUSTED_PROXIES: null, AFS_PORT: '9443' };
    expect((await behind.change(reset, DANA)).ok).toBe(true);
    const next = await start({}, async (name) =>
      name === 'AFS_PORT' ? 'port 9443 is in use' : undefined,
    );
    expect(next.refusedAtStart().map((r) => r.name)).toEqual(['AFS_PORT']);
    expect(find(next.view(), 'AFS_TLS').running).toBe('on');
    expect(find(next.view(), 'AFS_TRUSTED_PROXIES').running ?? '').toBe('');
  });

  it('a pending value that fails at start is refused, kept and told, and the server starts as before', async () => {
    await (await start()).change({ AFS_PORT: '9443', AFS_HOST: '0.0.0.0' }, DANA);
    const next = await start({}, async (name) =>
      name === 'AFS_PORT' ? 'port 9443 is in use' : undefined,
    );
    // The port it had; the address, which passed, applies.
    expect(next.config.port).toBe(8443);
    expect(next.config.host).toBe('0.0.0.0');
    expect(find(next.view(), 'AFS_PORT')).toMatchObject({
      running: '8443',
      pending: '9443',
      refused: 'refused at start: port 9443 is in use',
    });
    expect(next.refusedAtStart()).toEqual([
      expect.objectContaining({
        name: 'AFS_PORT',
        label: 'Listen port',
        why: 'port 9443 is in use',
      }),
    ]);
    const applied = await listAudit(database.db, { action: 'server.setting-applied' });
    expect(applied.entries.map((e) => [e.result, e.detail?.setting])).toEqual(
      expect.arrayContaining([
        ['refused', 'AFS_PORT'],
        ['ok', 'AFS_HOST'],
      ]),
    );
    // Saved again, the refusal goes.
    await next.change({ AFS_PORT: '9444' }, DANA);
    expect(next.refusedAtStart()).toEqual([]);
  });

  it('the start probe finds a port in use and a CA file gone', async () => {
    const busy = createServer();
    await new Promise<void>((resolve) => busy.listen(0, '127.0.0.1', resolve));
    const port = (busy.address() as { port: number }).port;
    try {
      const next = { ...loadConfig({}), port };
      expect(await startProbe('AFS_PORT', next)).toBe(`port ${port} is in use`);
      expect(await startProbe('AFS_CA_FILE', { ...next, caFile: join(root, 'gone.pem') })).toMatch(
        /is not there$/,
      );
    } finally {
      busy.close();
    }
  });

  it('a secret is sealed, shown only as set, and opened at the next start', async () => {
    const k = key();
    const settings = await start();
    settings.openSecrets(k);
    expect(find(settings.view(), 'AFS_METRICS_TOKEN').running).toBe('not set');
    expect(await settings.change({ AFS_METRICS_TOKEN: 'short' }, DANA)).toMatchObject({
      status: 422,
    });
    const token = 'metrics-token-0123456789abcdef';
    expect((await settings.change({ AFS_METRICS_TOKEN: token }, DANA)).ok).toBe(true);
    expect(settings.config.metricsToken).toBe(token);
    const view = settings.view();
    expect(JSON.stringify(view)).not.toContain(token);
    expect(find(view, 'AFS_METRICS_TOKEN')).toMatchObject({ running: 'set', source: 'page' });
    const row = await database.db.selectFrom('server_setting').selectAll().executeTakeFirst();
    expect(row?.value_json).not.toContain(token);
    const audit = await listAudit(database.db, { action: 'server.setting-change' });
    expect(JSON.stringify(audit.entries)).not.toContain(token);
    expect(audit.entries[0]?.detail).toMatchObject({ new: 'replaced' });
    const next = await start();
    expect(next.config.metricsToken).toBeUndefined();
    next.openSecrets(k);
    expect(next.config.metricsToken).toBe(token);
  });
});

describe('the settings over HTTP and at start', () => {
  const dir = mkdtempSync(join(root, 'serve-'));
  // As main.ts reads it: the environment's config, and that environment for the settings.
  const ENV = { AFS_RUN_TIMEOUT_MINUTES: '120' };
  const config = (): Config => ({
    ...loadConfig(ENV),
    host: '127.0.0.1',
    port: 0,
    tls: 'off',
    containerEngine: 'off',
    dataDir: dir,
    database: { kind: 'sqlite', file: join(dir, 'afs.db') },
    log: { level: 'info', format: 'text' },
  });
  let admin = '';
  let reader = '';

  it('admin only; PATCH all or none; /readyz says a restart is needed; the metrics token and the log level apply at once', async () => {
    // People first, straight in the database the server will use.
    const database = openDatabase(config().database);
    await migrate(database.db as never);
    const dana = await createUser(database.db, {
      login: 'dana',
      name: 'Dana Whitfield',
      admin: true,
    });
    const omar = await createUser(database.db, { login: 'omar', name: 'Omar Haddad' });
    admin = (await createToken(database.db, dana.id, { name: 't' })).token;
    reader = (await createToken(database.db, omar.id, { name: 't' })).token;
    await database.close();

    const lines: string[] = [];
    const log = createLogger({ level: 'info', format: 'text', write: (l) => lines.push(l) });
    const server = await startServer(config(), log, { env: ENV });
    const ask = (token: string, method = 'GET', body?: unknown) =>
      fetch(`${server.url}/api/v2/admin/settings`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    try {
      expect((await ask(reader)).status).toBe(403);
      expect((await ask(reader, 'PATCH', { values: { AFS_MAX_RUNS: '2' } })).status).toBe(403);
      // AFS-355: a refusal is sent once; the handler must not answer again after the guard.
      expect(lines.join('|')).not.toMatch(/already sent|HEADERS_SENT/);
      const view = (await (await ask(admin)).json()) as SettingsView;
      expect(find(view, 'AFS_RUN_TIMEOUT_MINUTES')).toMatchObject({ fixed: true, running: '120' });

      const conflict = await ask(admin, 'PATCH', { values: { AFS_RUN_TIMEOUT_MINUTES: '30' } });
      expect(conflict.status).toBe(409);
      const invalid = await ask(admin, 'PATCH', {
        values: { AFS_MAX_RUNS: '0', AFS_AUDIT_KEEP_DAYS: 'forever' },
      });
      expect(invalid.status).toBe(422);
      expect(((await invalid.json()) as { problems: unknown[] }).problems).toHaveLength(2);

      // The metrics token: none, then replaced in the page and asked for at once.
      expect((await fetch(`${server.url}/metrics`)).status).toBe(404);
      const token = 'metrics-token-0123456789abcdef';
      const saved = await ask(admin, 'PATCH', {
        values: { AFS_METRICS_TOKEN: token, AFS_LOG_LEVEL: 'warn', AFS_PORT: '9443' },
      });
      expect(saved.status).toBe(200);
      const metrics = await fetch(`${server.url}/metrics`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(metrics.status).toBe(200);
      // The log level: info lines stop.
      const before = lines.length;
      await fetch(`${server.url}/api/v1/meta`);
      log.info('not written');
      expect(lines.slice(before).join('\n')).not.toContain('not written');

      const ready = (await (await fetch(`${server.url}/readyz`)).json()) as {
        restartNeeded?: string[];
      };
      expect(ready.restartNeeded).toEqual(['Listen port']);
      const audit = await fetch(
        `${server.url}/api/v2/audit?action=server.setting-change&result=ok`,
        {
          headers: { authorization: `Bearer ${admin}` },
        },
      );
      const entries = ((await audit.json()) as { entries: { detail?: object }[] }).entries;
      expect(entries).toHaveLength(3);
      expect(JSON.stringify(entries)).not.toContain(token);

      // AFS-345: null over HTTP is a reset, not an empty value set here (the body is coerced).
      const reset = await ask(admin, 'PATCH', {
        values: { AFS_LOG_LEVEL: null, AFS_METRICS_TOKEN: null },
      });
      expect(reset.status, await reset.clone().text()).toBe(200);
      const after = (await reset.json()) as SettingsView;
      expect(find(after, 'AFS_LOG_LEVEL')).toMatchObject({ source: 'default' });
      expect(find(after, 'AFS_METRICS_TOKEN')).toMatchObject({ running: 'not set' });
      const resets = await fetch(
        `${server.url}/api/v2/audit?action=server.setting-change&result=ok`,
        { headers: { authorization: `Bearer ${admin}` } },
      );
      const newest = ((await resets.json()) as { entries: { detail?: object }[] }).entries;
      expect(newest.map((e) => e.detail)).toContainEqual(
        expect.objectContaining({ setting: 'AFS_LOG_LEVEL', old: 'warn', new: 'default' }),
      );
      // A blank value is a reset too.
      const blank = await ask(admin, 'PATCH', { values: { AFS_RUN_STEP_TIMEOUT_MINUTES: ' ' } });
      expect(blank.status).toBe(200);
      expect(
        find((await blank.json()) as SettingsView, 'AFS_RUN_STEP_TIMEOUT_MINUTES'),
      ).toMatchObject({ source: 'default' });
    } finally {
      await server.stop('test');
    }
  });
});
