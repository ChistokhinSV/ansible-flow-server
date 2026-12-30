// AFS-200 (ADR-0041 §4): the settings an administrator gives in the Settings page, over the
// environment's. The environment wins: a variable it sets is fixed here. A value saved here is
// checked by loadConfig with everything else that is set, as the environment's values are at
// start, so a value the server would refuse at start is refused when it is saved.
//
// Settings of the kind `now` change the live config object at once; the parts of the server read
// it where they use it (serve.ts). Settings of the kind `restart` are kept as pending values and
// applied at the next start, each checked again: one that fails then is refused, not applied, and
// the server starts with the value it had. It never stops for a value saved here.
import type { Kysely } from 'kysely';
import { recordAudit } from '../audit/store';
import { type Config, ConfigError, loadConfig, shownAddress } from '../config';
import type { Schema, ServerSettingTable } from '../db/schema';
import { createLogger, type Logger } from '../log';
import { open, seal } from '../secrets/crypto';
import type { MasterKey } from '../secrets/masterKey';
import { SETTING, SETTINGS, type SettingDef } from './registry';
import type { SettingChange, SettingSource, SettingsView, SettingView } from './types';

type Db = Kysely<Schema>;
export type Env = Record<string, string | undefined>;

/** A refusal of a change: the setting it is about and why. */
export interface SettingProblem {
  field?: string;
  message: string;
}

export type ChangeResult =
  | { ok: true; view: SettingsView }
  | { ok: false; status: 409 | 422; problems: SettingProblem[] };

/** Who changes settings, for the row and the audit log. */
export interface SettingsActor {
  id: string;
  login: string;
  name: string;
  source: 'ui' | 'api' | 'mcp';
  request?: string;
  ip?: string;
}

/**
 * A check made at start before a pending value is applied, beyond loadConfig's (a port in use,
 * a file gone): the reason it cannot be used, or undefined.
 */
export type StartProbe = (name: string, next: Config) => Promise<string | undefined>;

/** The sealing context of a secret setting (secrets/crypto.ts). */
export const secretContext = (name: string) => `server-setting:${name}`;
const MAX_VALUE = 2000;

const parse = (json: string | null): string | null | undefined => {
  if (json === null) return undefined;
  const value = JSON.parse(json) as unknown;
  return typeof value === 'string' ? value : null;
};

/** The settings a problem of loadConfig names, in its order. */
const namesIn = (problem: string) => [...new Set(problem.match(/AFS_[A-Z_]+/g) ?? [])];

export class ServerSettings {
  /** The config in use: one object, changed in place when a `now` setting changes. */
  readonly config: Config;
  /** Called after settings changed, with the names that changed (the log level, for one). */
  onChange?: (names: string[]) => void;
  private rows = new Map<string, ServerSettingTable>();
  /** Values saved here the server does not use now, and why (the environment changed since). */
  private ignored = new Map<string, string>();
  /** Secrets saved here, opened with the master key. */
  private secrets = new Map<string, string>();
  /** The master key, to seal a secret saved here (openSecrets). */
  private key?: MasterKey;

  private constructor(
    private readonly db: Db,
    private readonly env: Env,
    /** The config the environment gives, before any value saved here. */
    private readonly base: Config,
    private readonly log: Logger,
  ) {
    this.config = structuredClone(base);
  }

  /**
   * Reads the saved settings, applies the pending ones (each checked again, `probe` too), and
   * makes the config in use. `env`: the environment the base config was read from.
   */
  static async start(options: {
    db: Db;
    env: Env;
    base: Config;
    log: Logger;
    probe?: StartProbe;
  }): Promise<ServerSettings> {
    const settings = new ServerSettings(options.db, options.env, options.base, options.log);
    await settings.load();
    await settings.applyPending(options.probe);
    settings.rebuild(true);
    return settings;
  }

  /**
   * AFS-567: the config the values saved and in use give, and the names with one waiting for this
   * start; nothing is applied or written.
   */
  static async asSaved(
    db: Db,
    env: Env,
    base: Config,
  ): Promise<{ config: Config; waiting: string[] }> {
    // What is not used is said when the settings are really read.
    const quiet = createLogger({ level: 'silent', format: 'text' });
    const settings = new ServerSettings(db, env, base, quiet);
    await settings.load();
    settings.rebuild(true);
    const waiting = [...settings.rows.values()].filter((r) => r.pending !== null);
    return { config: settings.config, waiting: waiting.map((r) => r.name) };
  }

  private async load(): Promise<void> {
    const rows = await this.db.selectFrom('server_setting').selectAll().execute();
    this.rows = new Map(rows.filter((r) => SETTING.has(r.name)).map((r) => [r.name, r]));
  }

  /** The variable is given by the environment (or the .env file): it wins. */
  private fixed(name: string): boolean {
    return !!this.env[name]?.trim();
  }

  /**
   * These values saved here with the environment's: a variable it gives wins. AFS-499: one it only
   * names (`AFS_MAX_RUNS=`) gives nothing, so it does not take the place of a saved value.
   */
  private withEnv(saved: Env): Env {
    const out: Env = { ...saved, ...this.env };
    for (const [name, value] of Object.entries(saved)) if (!this.fixed(name)) out[name] = value;
    return out;
  }

  /** The values saved here and in use, by name, without secrets and those the environment sets. */
  private applied(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [name, row] of this.rows) {
      const def = SETTING.get(name);
      const value = parse(row.value_json);
      if (!def || def.kind === 'secret' || def.kind === 'environment' || this.fixed(name)) continue;
      // AFS-345: an empty value (saved by 1.4.0-rc.1 for a reset) is no value: the default.
      if (typeof value === 'string' && value !== '') out[name] = value;
    }
    return out;
  }

  /**
   * The config from the base and the values saved here. A value loadConfig refuses with the rest
   * (the environment changed since it was saved) is left out and said: never a stop.
   */
  private compute(applied: Record<string, string>): Config {
    const page = { ...applied };
    this.ignored.clear();
    for (;;) {
      const names = Object.keys(page);
      const out = structuredClone(this.base);
      if (names.length) {
        let parsed: Config;
        try {
          parsed = loadConfig(this.withEnv(page));
        } catch (e) {
          if (!(e instanceof ConfigError)) throw e;
          const ours = new Set<string>();
          for (const problem of e.problems)
            for (const name of namesIn(problem))
              if (name in page) {
                ours.add(name);
                if (!this.ignored.has(name)) this.ignored.set(name, problem);
              }
          if (ours.size === 0) return out;
          for (const name of ours) {
            this.log.error(
              { setting: name, why: this.ignored.get(name) },
              'A setting saved in the pages is not used',
            );
            delete page[name];
          }
          continue;
        }
        for (const name of names) SETTING.get(name)?.set(out, parsed);
      }
      for (const [name, value] of this.secrets)
        if (!this.fixed(name)) (out as unknown as Record<string, unknown>)[fieldOf(name)] = value;
      return out;
    }
  }

  /** Makes the config in use again: every setting at start, the `now` and secret ones after. */
  private rebuild(all: boolean): void {
    const next = this.compute(this.applied());
    for (const def of SETTINGS)
      if (all || def.kind === 'now' || def.kind === 'secret') def.set(this.config, next);
  }

  /** Opens the secrets saved here with the master key, once it is known (serve.ts). */
  openSecrets(key: MasterKey): void {
    for (const [name, row] of this.rows) {
      const def = SETTING.get(name);
      if (def?.kind !== 'secret' || this.fixed(name)) continue;
      const sealed = parse(row.value_json);
      if (typeof sealed !== 'string') continue;
      try {
        this.secrets.set(name, open(key, sealed, secretContext(name)));
      } catch {
        this.log.error({ setting: name }, 'A secret setting saved in the pages cannot be opened');
      }
    }
    this.key = key;
    this.rebuild(false);
  }

  /**
   * At start: the pending values checked again, then applied, or refused and kept. AFS-499:
   * together first, as they were checked when they were saved: two that need each other (HTTPS by
   * the server off, and the trusted proxies) do not pass in every order. Else each on its own, and
   * the refused ones again once others applied, so one that fails now does not hold back the rest.
   */
  private async applyPending(probe?: StartProbe): Promise<void> {
    const applied = this.applied();
    const waiting = SETTINGS.flatMap((def) => {
      const row = this.rows.get(def.name);
      return def.kind !== 'restart' || !row || row.pending === null || this.fixed(def.name)
        ? []
        : [{ def, value: parse(row.pending) ?? null }];
    });
    const withThese = (some: typeof waiting) => {
      const next = { ...applied };
      for (const { def, value } of some)
        if (value === null) delete next[def.name];
        else next[def.name] = value;
      return next;
    };
    const check = async (some: typeof waiting): Promise<string | undefined> => {
      let config: Config;
      try {
        config = loadConfig(this.withEnv(withThese(some)));
      } catch (e) {
        if (!(e instanceof ConfigError)) throw e;
        return e.problems.join('; ');
      }
      for (const { def } of some) {
        const why = await probe?.(def.name, config);
        if (why) return why;
      }
      return undefined;
    };
    const refused = new Map<string, string>();
    if (waiting.length && (await check(waiting))) {
      const good: typeof waiting = [];
      for (let left = waiting, before = -1; left.length && good.length > before; ) {
        before = good.length;
        const again: typeof waiting = [];
        for (const one of left) {
          const why = await check([...good, one]);
          if (why) {
            refused.set(one.def.name, why);
            again.push(one);
          } else {
            refused.delete(one.def.name);
            good.push(one);
          }
        }
        left = again;
      }
    }
    for (const { def, value } of waiting) {
      const why = refused.get(def.name);
      const shown = value ?? 'the default';
      if (why) {
        this.log.error(
          { setting: def.name, value: shown, why },
          'A setting saved for this start was refused: the server starts with the value it had',
        );
        await this.db
          .updateTable('server_setting')
          .set({ refused: why })
          .where('name', '=', def.name)
          .execute();
      } else {
        if (value === null) delete applied[def.name];
        else applied[def.name] = value;
        this.log.info(
          { setting: def.name, value: shown },
          'A setting saved for this start applies',
        );
        await this.db
          .updateTable('server_setting')
          .set({
            value_json: value === null ? null : JSON.stringify(value),
            pending: null,
            refused: null,
          })
          .where('name', '=', def.name)
          .execute();
      }
      await recordAudit(this.db, {
        actor: null,
        source: 'server',
        action: 'server.setting-applied',
        object: { type: 'setting', id: def.name, name: def.label },
        result: why ? 'refused' : 'ok',
        detail: { setting: def.name, value: shown, ...(why ? { why } : {}) },
      });
    }
    await this.load();
  }

  /** The settings saved for the next start, by label (a refused one waits too). */
  restartNeeded(): string[] {
    return SETTINGS.filter(
      (d) => d.kind === 'restart' && this.rows.get(d.name)?.pending != null && !this.fixed(d.name),
    ).map((d) => d.label);
  }

  /** Pending values refused at the last start: the administrators are told (the inbox). */
  refusedAtStart(): { name: string; label: string; why: string; at: string }[] {
    return SETTINGS.flatMap((d) => {
      const row = this.rows.get(d.name);
      return row?.refused && row.pending !== null && !this.fixed(d.name)
        ? [{ name: d.name, label: d.label, why: row.refused, at: row.changed_at ?? '' }]
        : [];
    });
  }

  view(): SettingsView {
    const settings = SETTINGS.map((def) => this.one(def));
    return { settings, restartNeeded: this.restartNeeded() };
  }

  private one(def: SettingDef): SettingView {
    const row = this.rows.get(def.name);
    const fixed = this.fixed(def.name);
    const saved = row ? parse(row.value_json) : undefined;
    const ignored = this.ignored.get(def.name);
    const source: SettingSource = fixed
      ? 'environment'
      : def.kind !== 'environment' && typeof saved === 'string' && saved !== '' && !ignored
        ? 'page'
        : 'default';
    const pending =
      def.kind === 'restart' && row && row.pending !== null ? parse(row.pending) : undefined;
    const running = def.get(this.config);
    let refused: string | undefined;
    if (fixed && (pending !== undefined || typeof saved === 'string'))
      refused = 'saved here, not used: the environment sets it';
    else if (row?.refused && pending !== undefined) refused = `refused at start: ${row.refused}`;
    else if (ignored) refused = `saved here, not used: ${ignored}`;
    return {
      name: def.name,
      label: def.label,
      group: def.group,
      help: def.help,
      kind: def.kind,
      type: def.type,
      ...(def.unit ? { unit: def.unit } : {}),
      ...(def.min !== undefined ? { min: def.min } : {}),
      ...(def.max !== undefined ? { max: def.max } : {}),
      ...(def.choices ? { choices: [...def.choices] } : {}),
      ...(def.default !== undefined ? { default: def.default } : {}),
      ...(def.defaultWords ? { defaultWords: def.defaultWords } : {}),
      ...(running !== undefined ? { running } : {}),
      ...(pending !== undefined && !fixed ? { pending: pending ?? null } : {}),
      source,
      ...(fixed ? { fixed: true as const } : {}),
      ...(refused ? { refused } : {}),
      ...(row?.changed_by && row.changed_at
        ? { changed: { by: row.changed_by, at: row.changed_at } }
        : {}),
    };
  }

  /**
   * Changes settings, all or none: each value checked with everything else that is set, as at
   * start. 409 for one the environment sets or that is the environment's only; 422 with a problem
   * per setting.
   */
  async change(changes: Record<string, SettingChange>, by: SettingsActor): Promise<ChangeResult> {
    const conflicts: SettingProblem[] = [];
    const invalid: SettingProblem[] = [];
    for (const [name, change] of Object.entries(changes)) {
      const def = SETTING.get(name);
      if (!def) invalid.push({ field: name, message: `${name} is not a setting of this server` });
      else if (def.kind === 'environment')
        conflicts.push({
          field: name,
          message: `${name} is read from the environment only: the server needs it before it can read stored settings`,
        });
      else if (this.fixed(name))
        conflicts.push({
          field: name,
          message: `${name} is set in the environment, which wins: remove it there and restart to change it here`,
        });
      else if (typeof change === 'object' && change !== null) {
        if (def.kind !== 'restart' || change.discard !== true)
          invalid.push({ field: name, message: `${name}: only a pending value can be discarded` });
      } else if (typeof change === 'string' && change.length > MAX_VALUE)
        invalid.push({ field: name, message: `${name} is too long` });
      else if (def.kind === 'secret' && change !== null && !change.trim())
        invalid.push({ field: name, message: `${name}: give a value, or remove it` });
    }
    if (conflicts.length) return { ok: false, status: 409, problems: conflicts };
    if (invalid.length) return { ok: false, status: 422, problems: invalid };

    const applied = this.applied();
    const pending = new Map<string, string | null>();
    for (const def of SETTINGS) {
      const row = this.rows.get(def.name);
      if (def.kind === 'restart' && row && row.pending !== null && !this.fixed(def.name))
        pending.set(def.name, parse(row.pending) ?? null);
    }
    const secrets: Record<string, string | null> = {};
    for (const [name, change] of Object.entries(changes)) {
      const def = SETTING.get(name) as SettingDef;
      // AFS-345: a blank value is a reset to the default, not an empty value set here.
      const value = typeof change === 'string' ? change.trim() || null : change;
      if (def.kind === 'secret') secrets[name] = value as string | null;
      else if (def.kind === 'restart') {
        if (value !== null && typeof value === 'object') pending.delete(name);
        // The value in use again: nothing waits.
        else if ((value ?? undefined) === applied[name]) pending.delete(name);
        else pending.set(name, value);
      } else if (value === null) delete applied[name];
      else applied[name] = value as string;
    }
    // Checked as the next start would read them: the values in use, those waiting, the secrets.
    const next: Env = { ...applied };
    for (const [name, value] of pending)
      if (value === null) delete next[name];
      else next[name] = value;
    for (const [name, value] of Object.entries(secrets)) if (value) next[name] = value;
    try {
      const would = loadConfig(this.withEnv(next));
      // AFS-346 (ADR-0041 §1.6): the last resort may not name the built-in worker while it is
      // off: every run without a target of its own would have nowhere to go. Said only when
      // this change touches either, so a server started that way is not stuck on other saves.
      const asked = Object.keys(changes);
      const touches = ['AFS_LAST_RESORT', 'AFS_BUILTIN_WORKER'].filter((n) => asked.includes(n));
      if (would.builtInWorker === false && would.lastResort === 'worker:server' && touches.length)
        return {
          ok: false,
          status: 422,
          problems: [
            {
              field: touches[0] as string,
              message:
                touches[0] === 'AFS_LAST_RESORT'
                  ? 'Last resort: the built-in worker (server) is off; name another worker, tags, or none'
                  : 'Built-in worker: the last resort is the built-in worker (server); choose another last resort in the same save',
            },
          ],
        };
    } catch (e) {
      if (!(e instanceof ConfigError)) throw e;
      const asked = Object.keys(changes);
      return {
        ok: false,
        status: 422,
        problems: e.problems.map((message) => {
          const names = namesIn(message);
          const field = names.find((n) => asked.includes(n)) ?? names[0];
          return { ...(field ? { field } : {}), message };
        }),
      };
    }
    if (Object.values(secrets).some((v) => v) && !this.key)
      return {
        ok: false,
        status: 422,
        problems: [{ message: 'Secrets cannot be kept: this server has no master key' }],
      };

    const at = new Date().toISOString();
    const words = (v: string | null | undefined) => (v === undefined || v === null ? 'default' : v);
    const audits: Parameters<typeof recordAudit>[1][] = [];
    await this.db.transaction().execute(async (trx) => {
      for (const [name, change] of Object.entries(changes)) {
        const def = SETTING.get(name) as SettingDef;
        const row = this.rows.get(name);
        const before = row ? parse(row.value_json) : undefined;
        const beforePending = row && row.pending !== null ? parse(row.pending) : undefined;
        let set: Omit<ServerSettingTable, 'name'>;
        let detail: Record<string, string | boolean>;
        if (def.kind === 'secret') {
          const value = secrets[name];
          set = {
            value_json: value
              ? JSON.stringify(seal(this.key as MasterKey, value, secretContext(name)))
              : null,
            pending: null,
            refused: null,
            changed_by: by.name || by.login,
            changed_at: at,
          };
          detail = { setting: name, new: value ? 'replaced' : 'removed', pending: false };
        } else if (def.kind === 'restart') {
          const waits = pending.has(name);
          const value = pending.get(name);
          const discarded = typeof change === 'object' && change !== null;
          set = {
            value_json: row?.value_json ?? null,
            pending: waits ? JSON.stringify(value ?? null) : null,
            refused: null,
            changed_by: by.name || by.login,
            changed_at: at,
          };
          detail = discarded
            ? { setting: name, old: words(beforePending), new: 'discarded', pending: true }
            : {
                setting: name,
                old: words(beforePending === undefined ? def.get(this.config) : beforePending),
                new: words(value),
                pending: waits,
              };
        } else {
          const value = applied[name];
          set = {
            value_json: value === undefined ? null : JSON.stringify(value),
            pending: null,
            refused: null,
            changed_by: by.name || by.login,
            changed_at: at,
          };
          detail = {
            setting: name,
            old:
              typeof before === 'string' && before !== ''
                ? // One saved by an earlier version and refused since may hold a password.
                  this.ignored.has(name)
                  ? shownAddress(before)
                  : before
                : `default (${def.get(this.config) ?? 'unset'})`,
            new: words(value),
            pending: false,
          };
        }
        await trx
          .insertInto('server_setting')
          .values({ name, ...set })
          .onConflict((c) => c.column('name').doUpdateSet(set))
          .execute();
        audits.push({
          actor: { id: by.id, login: by.login },
          source: by.source,
          action: 'server.setting-change',
          object: { type: 'setting', id: name, name: def.label },
          result: 'ok',
          ...(by.request ? { request: by.request } : {}),
          ...(by.ip ? { ip: by.ip } : {}),
          detail,
        });
      }
    });
    for (const entry of audits) await recordAudit(this.db, entry);
    for (const [name, value] of Object.entries(secrets))
      if (value) this.secrets.set(name, value);
      else this.secrets.delete(name);
    await this.load();
    this.rebuild(false);
    this.onChange?.(Object.keys(changes));
    return { ok: true, view: this.view() };
  }
}

/** The config field a secret setting fills. */
function fieldOf(name: string): string {
  if (name === 'AFS_METRICS_TOKEN') return 'metricsToken';
  throw new Error(`No field for the secret setting ${name}`);
}

/** AFS-200: the secret settings sealed again with a new master key (secrets rotate). */
export async function resealSettings(
  db: Db,
  again: (sealed: string, where: string) => string,
): Promise<number> {
  const rows = await db.selectFrom('server_setting').select(['name', 'value_json']).execute();
  let n = 0;
  for (const row of rows) {
    if (SETTING.get(row.name)?.kind !== 'secret') continue;
    const sealed = parse(row.value_json);
    if (typeof sealed !== 'string') continue;
    await db
      .updateTable('server_setting')
      .set({ value_json: JSON.stringify(again(sealed, secretContext(row.name))) })
      .where('name', '=', row.name)
      .execute();
    n++;
  }
  return n;
}
