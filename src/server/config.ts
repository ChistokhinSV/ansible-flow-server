// The server's settings, read from the environment (and from a .env file main.ts loads into it).
// Nothing is read from the repository, and a value that is wrong stops the start with every
// problem named at once.
import { isAbsolute, join, resolve } from 'node:path';
import { DEFAULT_EE_IMAGE } from './environments/serverDefault';

/** AFS-419: the summary HTML levels, strictest first. */
export const SUMMARY_HTML = ['safe', 'trusted'] as const;
export type SummaryHtml = (typeof SUMMARY_HTML)[number];

export const LOG_LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export interface Config {
  /** The address to listen on. Default 127.0.0.1: reachable from this machine only. */
  host: string;
  /** Default 8443 with HTTPS, 8080 without. */
  port: number;
  /**
   * HTTPS by the server itself (`on`, the default), or plain HTTP behind a proxy that does it
   * (`off`).
   */
  tls: 'on' | 'off';
  /** With HTTPS: a port that answers plain HTTP with a redirect to HTTPS. Unset: none. */
  httpPort?: number;
  /** The address people use for the server (`https://flows.example.net`). */
  publicUrl?: string;
  /**
   * AFS-116: the address runs reach the server at (AFS_RUN_URL); unset: the public address. A
   * run's containers get it with a token of the run, for the Ansible collection.
   */
  runUrl?: string;
  /** AFS-116: runs check the server's certificate (AFS_RUN_VERIFY_TLS); unset: unless self-signed. */
  runVerifyTls?: boolean;
  /**
   * AFS-182: runs record the value each step's inputs had per host (AFS_RUN_RECORD_INPUTS, default
   * true; redacted and size-limited by the designer's callback). false: no input values at all.
   */
  runRecordInputs?: boolean;
  /**
   * AFS-419: how much HTML an approval's or an end's summary may use in the pages
   * (AFS_SUMMARY_HTML): safe, the AFS-395 allowlist; trusted, also styles and pictures.
   */
  summaryHtml?: SummaryHtml;
  /**
   * Without HTTPS: the proxies whose word is taken for who asked and over what (addresses or
   * networks). Empty: nobody's.
   */
  trustedProxies: string[];
  /** A file of certificate authorities the server also trusts when it connects out. */
  caFile?: string;
  /** The master key as text (AFS_MASTER_KEY), or the file it is in (AFS_MASTER_KEY_FILE). */
  masterKey?: string;
  masterKeyFile?: string;
  /** The container engine runs use (`auto`: docker, else podman; `off`: none). */
  containerEngine: 'auto' | 'docker' | 'podman' | 'off';
  /** The execution environment image a run uses unless its launch names one. */
  eeImage: string;
  /** A run that takes longer is stopped, in minutes. */
  runTimeoutMinutes: number;
  /**
   * AFS-177: how long a step-by-step run waits at a pause before it stops by itself
   * (AFS_RUN_STEP_TIMEOUT_MINUTES, default 60); a launch may ask for less, never more.
   */
  runStepTimeoutMinutes?: number;
  /** Ended runs older than this many days are removed, and beyond this many of one flow. */
  runsKeepDays: number;
  runsKeepPerFlow: number;
  /** Audit entries older than this many days are removed; 0 keeps them all. */
  auditKeepDays: number;
  /** Notifications sent or given up on are kept this many days (the delivery log). */
  notificationsKeepDays: number;
  /** AFS-26: a dev run's bundle at most this many megabytes, kept this many hours. */
  devBundleMaxMb: number;
  /** AFS-58: an archive a hosted project starts from unpacks to at most this many megabytes. */
  archiveMaxMb: number;
  devKeepHours: number;
  /** AFS-32: where collection versions are looked up; how long a build may take. */
  galaxyUrl: string;
  buildTimeoutMinutes: number;
  /** Runs at once on this server, and of one project. */
  maxRuns: number;
  maxRunsPerProject: number;
  /** A project's repository may be a folder of this machine. Default: no. */
  gitLocal: boolean;
  /** AFS-37: the bearer token /metrics asks for (unset: no metrics). */
  metricsToken?: string;
  /** AFS-37: below this many megabytes free in the data folder, /readyz says degraded. */
  minFreeMb?: number;
  /** Where the server keeps what it owns: the SQLite database, its certificate, the mirrors. */
  dataDir: string;
  /**
   * AFS-35: the data folder as the container engine's machine sees it, when the server runs in a
   * container and cannot find out itself. Unset: found from the server's own container.
   */
  engineDataDir?: string;
  database: { kind: 'sqlite'; file: string } | { kind: 'postgres'; url: string };
  log: { level: LogLevel; format: 'text' | 'json' };
  /**
   * AFS-200 (ADR-0041 §2): where a run goes after every target of its configuration
   * (AFS_LAST_RESORT): `worker:<name>`, `tags:<a,b>` or `none`; when it moves there
   * (AFS_LAST_RESORT_WHEN) and after how long (AFS_LAST_RESORT_WAIT_MINUTES). Kept and checked
   * here; the queue of 1.4 reads them.
   */
  lastResort?: string;
  lastResortWhen?: LastResortCondition[];
  lastResortWaitMinutes?: number;
  /**
   * AFS-330 (ADR-0041 §2): the main target of an operation that names none
   * (AFS_DEFAULT_WORKER_TAGS, default `server`), and how long a run waits for a worker before it
   * fails (AFS_QUEUE_WAIT_MINUTES, default 60).
   */
  defaultWorkerTags?: string[];
  queueWaitMinutes?: number;
  /**
   * AFS-338 (ADR-0041 §1.6, §4): whether the server runs jobs itself (AFS_BUILTIN_WORKER, default
   * on; off: only remote workers do), and the built-in worker's tags (AFS_BUILTIN_WORKER_TAGS,
   * default `server`).
   */
  builtInWorker?: boolean;
  builtInWorkerTags?: string[];
  /**
   * AFS-45 (ADR-0041 §4, §5): whether each new commit of a project's branch checks the scenarios
   * of its flows (AFS_SCENARIOS_ON_PUSH, default on), and the tags of the workers scenario checks
   * run on (AFS_SCENARIO_WORKER_TAGS, default `server`).
   */
  scenariosOnPush?: boolean;
  scenarioWorkerTags?: string[];
}

export const LAST_RESORT_CONDITIONS = ['offline', 'busy', 'draining', 'update-needed'] as const;
export type LastResortCondition = (typeof LAST_RESORT_CONDITIONS)[number];

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`The settings are not usable:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

/** A database address for a log line or a message: without its password. */
export function withoutPassword(url: string): string {
  try {
    const u = new URL(url);
    if (u.password) u.password = '***';
    return u.toString();
  } catch {
    return 'an address that is not a URL';
  }
}

/**
 * An address as it was given, for a message: without a user or password, and without a query,
 * where a token may be. What is said of a refused address is shown, logged and kept.
 */
export const shownAddress = (address: string): string =>
  address.replace(/^([a-z][a-z0-9+.-]*:\/*)?.*@/i, '$1***@').replace(/\?.*$/s, '?***');

/** The settings from `env` (default: the process's environment); throws ConfigError. */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const problems: string[] = [];
  const text = (name: string) => env[name]?.trim() || undefined;
  const portOf = (name: string, value: string): number => {
    const port = Number(value);
    if (!/^\d+$/.test(value) || port < 1 || port > 65535)
      problems.push(`${name} is "${value}": a port is a number from 1 to 65535`);
    return port;
  };

  const tlsText = (text('AFS_TLS') ?? 'on').toLowerCase();
  if (tlsText !== 'on' && tlsText !== 'off')
    problems.push(`AFS_TLS is "${tlsText}": use on, or off behind a proxy that does HTTPS`);
  const tls = tlsText === 'off' ? 'off' : 'on';

  const host = text('AFS_HOST') ?? '127.0.0.1';
  const port = portOf('AFS_PORT', text('AFS_PORT') ?? (tls === 'on' ? '8443' : '8080'));
  const httpText = text('AFS_HTTP_PORT');
  let httpPort: number | undefined;
  if (httpText) {
    if (tls === 'off')
      problems.push('AFS_HTTP_PORT is for the redirect to HTTPS: it has no use with AFS_TLS=off');
    else {
      httpPort = portOf('AFS_HTTP_PORT', httpText);
      if (httpPort === port) problems.push('AFS_HTTP_PORT and AFS_PORT are the same port');
    }
  }

  let publicUrl: string | undefined;
  const publicText = text('AFS_PUBLIC_URL');
  if (publicText) {
    try {
      const u = new URL(publicText);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('scheme');
      if (u.username || u.password || u.search || u.hash) throw new Error('parts');
      if (tls === 'on' && u.protocol !== 'https:')
        problems.push('AFS_PUBLIC_URL starts with http:// but the server speaks HTTPS');
      publicUrl = u.toString().replace(/\/$/, '');
    } catch {
      problems.push(
        `AFS_PUBLIC_URL is "${shownAddress(publicText)}": use the address people open, like https://flows.example.net`,
      );
    }
  }

  const trustedProxies = (text('AFS_TRUSTED_PROXIES') ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (trustedProxies.length && tls === 'on')
    problems.push('AFS_TRUSTED_PROXIES is for a server behind a proxy: set AFS_TLS=off with it');
  for (const proxy of trustedProxies)
    if (!/^[0-9a-fA-F:.]+(\/\d{1,3})?$/.test(proxy))
      problems.push(`AFS_TRUSTED_PROXIES has "${proxy}": use addresses or networks (10.0.0.0/8)`);

  const countOf = (name: string, fallback: number): number => {
    const value = text(name);
    if (value === undefined) return fallback;
    const n = Number(value);
    if (!/^\d+$/.test(value) || n < 1 || n > 256) {
      problems.push(`${name} is "${value}": a number from 1 to 256`);
      return fallback;
    }
    return n;
  };
  const engineText = (text('AFS_CONTAINER_ENGINE') ?? 'auto').toLowerCase();
  if (!['auto', 'docker', 'podman', 'off'].includes(engineText))
    problems.push(`AFS_CONTAINER_ENGINE is "${engineText}": use auto, docker, podman or off`);
  const eeImage = text('AFS_EE_IMAGE') ?? DEFAULT_EE_IMAGE;
  // An @ is a digest's (@sha256:…): before a host it would be a registry's user and password.
  if (!/^[A-Za-z0-9][\w.\-/:]{0,299}(@[a-z0-9]+:[0-9a-f]{32,})?$/.test(eeImage))
    problems.push(`AFS_EE_IMAGE is "${shownAddress(eeImage)}": not the name of a container image`);
  const timeoutText = text('AFS_RUN_TIMEOUT_MINUTES') ?? '240';
  const runTimeoutMinutes = Number(timeoutText);
  if (!/^\d+$/.test(timeoutText) || runTimeoutMinutes < 1 || runTimeoutMinutes > 10_080)
    problems.push(`AFS_RUN_TIMEOUT_MINUTES is "${timeoutText}": minutes, from 1 to 10080 (a week)`);
  const keepOf = (name: string, fallback: number, max: number): number => {
    const value = text(name);
    if (value === undefined) return fallback;
    const n = Number(value);
    if (!/^\d+$/.test(value) || n < 1 || n > max) {
      problems.push(`${name} is "${value}": a number from 1 to ${max}`);
      return fallback;
    }
    return n;
  };
  const runsKeepDays = keepOf('AFS_RUNS_KEEP_DAYS', 90, 3650);
  const runsKeepPerFlow = keepOf('AFS_RUNS_KEEP_PER_FLOW', 200, 100_000);
  const notificationsKeepDays = keepOf('AFS_NOTIFICATIONS_KEEP_DAYS', 30, 3650);
  const devBundleMaxMb = keepOf('AFS_DEV_BUNDLE_MAX_MB', 50, 1024);
  const archiveMaxMb = keepOf('AFS_ARCHIVE_MAX_MB', 50, 1024);
  const devKeepHours = keepOf('AFS_DEV_KEEP_HOURS', 24, 24 * 90);
  const buildTimeoutMinutes = keepOf('AFS_BUILD_TIMEOUT_MINUTES', 60, 24 * 60);
  const runStepTimeoutMinutes = keepOf('AFS_RUN_STEP_TIMEOUT_MINUTES', 60, 24 * 60);
  const galaxyUrl = (text('AFS_GALAXY_URL') ?? 'https://galaxy.ansible.com').replace(/\/+$/, '');
  try {
    const u = new URL(galaxyUrl);
    if (!/^https?:\/\/[^\s/]+/i.test(galaxyUrl)) throw new Error('scheme');
    if (u.username || u.password)
      problems.push(
        `AFS_GALAXY_URL is "${shownAddress(galaxyUrl)}": it holds a user or a password, which would be shown and logged; use the address without them`,
      );
  } catch {
    problems.push(`AFS_GALAXY_URL is "${shownAddress(galaxyUrl)}": an http(s) address is needed`);
  }
  const auditText = text('AFS_AUDIT_KEEP_DAYS') ?? '365';
  const auditKeepDays = Number(auditText);
  if (!/^\d+$/.test(auditText) || auditKeepDays > 36_500)
    problems.push(`AFS_AUDIT_KEEP_DAYS is "${auditText}": days, from 0 (keep all) to 36500`);
  const maxRuns = countOf('AFS_MAX_RUNS', 4);
  const maxRunsPerProject = countOf('AFS_MAX_RUNS_PER_PROJECT', 1);
  // AFS-37: /metrics for whoever sends this as a bearer token; below this much free space the
  // server says it is degraded.
  const metricsToken = text('AFS_METRICS_TOKEN');
  if (metricsToken && metricsToken.length < 16)
    problems.push('AFS_METRICS_TOKEN is too short: at least 16 characters (openssl rand -hex 24)');
  const minFreeMb = keepOf('AFS_MIN_FREE_MB', 1024, 1024 * 1024);
  const caFile = text('AFS_CA_FILE');
  const masterKey = text('AFS_MASTER_KEY');
  const masterKeyFile = text('AFS_MASTER_KEY_FILE');
  if (masterKey && masterKeyFile)
    problems.push('AFS_MASTER_KEY and AFS_MASTER_KEY_FILE are both set: use one');
  const localText = (text('AFS_GIT_LOCAL') ?? 'off').toLowerCase();
  if (localText !== 'on' && localText !== 'off')
    problems.push(`AFS_GIT_LOCAL is "${localText}": use on or off`);
  const dataDir = resolve(text('AFS_DATA_DIR') ?? 'data');
  // AFS-35: the data folder as the container engine's machine sees it (the server in a container).
  const engineDataDir = text('AFS_ENGINE_DATA_DIR');
  if (engineDataDir && !engineDataDir.startsWith('/'))
    problems.push(
      `AFS_ENGINE_DATA_DIR is "${engineDataDir}": an absolute path on the engine's machine`,
    );

  let database: Config['database'] = { kind: 'sqlite', file: join(dataDir, 'afs.db') };
  const url = text('AFS_DATABASE_URL');
  if (url) {
    if (/^postgres(ql)?:\/\//i.test(url)) {
      try {
        new URL(url);
        database = { kind: 'postgres', url };
      } catch {
        problems.push('AFS_DATABASE_URL starts as a PostgreSQL address but is not a URL');
      }
    } else if (/^sqlite:/i.test(url)) {
      const file = url.replace(/^sqlite:(\/\/)?/i, '');
      if (!file) problems.push('AFS_DATABASE_URL is "sqlite:" with no file after it');
      else database = { kind: 'sqlite', file: isAbsolute(file) ? file : resolve(dataDir, file) };
    } else {
      problems.push(
        `AFS_DATABASE_URL is ${withoutPassword(url)}: use sqlite:<file> or postgres://user@host/database`,
      );
    }
  }

  const level = (text('AFS_LOG_LEVEL') ?? 'info').toLowerCase();
  if (!(LOG_LEVELS as readonly string[]).includes(level))
    problems.push(`AFS_LOG_LEVEL is "${level}": use one of ${LOG_LEVELS.join(', ')}`);
  let runUrl: string | undefined;
  const runText = text('AFS_RUN_URL');
  if (runText) {
    try {
      const u = new URL(runText);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('scheme');
      if (u.username || u.password || u.search || u.hash) throw new Error('parts');
      runUrl = u.toString().replace(/\/$/, '');
    } catch {
      problems.push(
        `AFS_RUN_URL is "${shownAddress(runText)}": use the address runs reach the server at, like https://flows.example.net`,
      );
    }
  }
  const verifyText = text('AFS_RUN_VERIFY_TLS')?.toLowerCase();
  if (verifyText && !['true', 'false'].includes(verifyText))
    problems.push(`AFS_RUN_VERIFY_TLS is "${verifyText}": use true or false`);
  const recordText = (text('AFS_RUN_RECORD_INPUTS') ?? 'true').toLowerCase();
  if (!['true', 'false'].includes(recordText))
    problems.push(`AFS_RUN_RECORD_INPUTS is "${recordText}": use true or false`);
  const summaryText = (text('AFS_SUMMARY_HTML') ?? 'safe').toLowerCase();
  if (!(SUMMARY_HTML as readonly string[]).includes(summaryText))
    problems.push(`AFS_SUMMARY_HTML is "${summaryText}": use safe or trusted`);
  const format = (text('AFS_LOG_FORMAT') ?? 'text').toLowerCase();
  if (format !== 'text' && format !== 'json')
    problems.push(`AFS_LOG_FORMAT is "${format}": use text or json`);
  // AFS-200: the last resort of the queue (ADR-0041 §2).
  const lastResort = text('AFS_LAST_RESORT') ?? 'worker:server';
  const resortName = /^worker:([A-Za-z0-9][\w.-]{0,62})$/.exec(lastResort);
  const resortTags = /^tags:(.+)$/.exec(lastResort);
  const tagsOk =
    !!resortTags &&
    (resortTags[1] ?? '').split(',').every((t) => /^[a-z0-9][a-z0-9._-]{0,62}$/.test(t.trim()));
  if (lastResort !== 'none' && !resortName && !tagsOk)
    problems.push(
      `AFS_LAST_RESORT is "${lastResort}": use worker:<name>, tags:<a,b> (lower-case tags) or none`,
    );
  const whenText = (text('AFS_LAST_RESORT_WHEN') ?? 'offline').toLowerCase();
  const lastResortWhen = [
    ...new Set(
      whenText
        .split(',')
        .map((w) => w.trim())
        .filter(Boolean),
    ),
  ];
  if (
    lastResortWhen.length === 0 ||
    !lastResortWhen.every((w) => (LAST_RESORT_CONDITIONS as readonly string[]).includes(w))
  )
    problems.push(
      `AFS_LAST_RESORT_WHEN is "${whenText}": one or more of ${LAST_RESORT_CONDITIONS.join(', ')}, separated by commas`,
    );
  const waitText = text('AFS_LAST_RESORT_WAIT_MINUTES') ?? '5';
  const lastResortWaitMinutes = Number(waitText);
  if (!/^\d+$/.test(waitText) || lastResortWaitMinutes > 1440)
    problems.push(`AFS_LAST_RESORT_WAIT_MINUTES is "${waitText}": minutes, from 0 to 1440`);
  // AFS-330: where runs of a configuration with no targets go, and how long any run may wait.
  const defaultTagsText = (text('AFS_DEFAULT_WORKER_TAGS') ?? 'server').toLowerCase();
  const defaultWorkerTags = [
    ...new Set(
      defaultTagsText
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean),
    ),
  ];
  if (
    !defaultWorkerTags.length ||
    defaultWorkerTags.length > 16 ||
    !defaultWorkerTags.every((t) => /^[a-z0-9][a-z0-9._:-]{0,39}$/.test(t))
  )
    problems.push(
      `AFS_DEFAULT_WORKER_TAGS is "${defaultTagsText}": 1 to 16 lower-case tags, separated by commas`,
    );
  const queueWaitText = text('AFS_QUEUE_WAIT_MINUTES') ?? '60';
  const queueWaitMinutes = Number(queueWaitText);
  if (!/^\d+$/.test(queueWaitText) || queueWaitMinutes < 1 || queueWaitMinutes > 10_080)
    problems.push(`AFS_QUEUE_WAIT_MINUTES is "${queueWaitText}": minutes, from 1 to 10080`);

  // AFS-338: the built-in worker's switch and its tags (ADR-0041 §1.6).
  const builtInText = (text('AFS_BUILTIN_WORKER') ?? 'on').toLowerCase();
  if (builtInText !== 'on' && builtInText !== 'off')
    problems.push(`AFS_BUILTIN_WORKER is "${builtInText}": use on or off`);
  const builtInTagsText = (text('AFS_BUILTIN_WORKER_TAGS') ?? 'server').toLowerCase();
  const builtInWorkerTags = [
    ...new Set(
      builtInTagsText
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean),
    ),
  ];
  if (
    !builtInWorkerTags.length ||
    builtInWorkerTags.length > 16 ||
    !builtInWorkerTags.every((t) => /^[a-z0-9][a-z0-9._:-]{0,39}$/.test(t))
  )
    problems.push(
      `AFS_BUILTIN_WORKER_TAGS is "${builtInTagsText}": 1 to 16 lower-case tags, separated by commas`,
    );

  // AFS-45: scenario checks on push, and where they run (ADR-0041 §5).
  const onPushText = (text('AFS_SCENARIOS_ON_PUSH') ?? 'on').toLowerCase();
  if (onPushText !== 'on' && onPushText !== 'off')
    problems.push(`AFS_SCENARIOS_ON_PUSH is "${onPushText}": use on or off`);
  const scenarioTagsText = (text('AFS_SCENARIO_WORKER_TAGS') ?? 'server').toLowerCase();
  const scenarioWorkerTags = [
    ...new Set(
      scenarioTagsText
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean),
    ),
  ];
  if (
    !scenarioWorkerTags.length ||
    scenarioWorkerTags.length > 16 ||
    !scenarioWorkerTags.every((t) => /^[a-z0-9][a-z0-9._:-]{0,39}$/.test(t))
  )
    problems.push(
      `AFS_SCENARIO_WORKER_TAGS is "${scenarioTagsText}": 1 to 16 lower-case tags, separated by commas`,
    );

  if (problems.length) throw new ConfigError(problems);
  return {
    host,
    port,
    tls,
    ...(httpPort ? { httpPort } : {}),
    ...(publicUrl ? { publicUrl } : {}),
    ...(runUrl ? { runUrl } : {}),
    ...(verifyText ? { runVerifyTls: verifyText === 'true' } : {}),
    ...(recordText === 'false' ? { runRecordInputs: false } : {}),
    ...(summaryText === 'trusted' ? { summaryHtml: 'trusted' as const } : {}),
    trustedProxies,
    ...(caFile ? { caFile: resolve(caFile) } : {}),
    ...(masterKey ? { masterKey } : {}),
    ...(masterKeyFile ? { masterKeyFile: resolve(masterKeyFile) } : {}),
    containerEngine: engineText as Config['containerEngine'],
    eeImage,
    runTimeoutMinutes,
    runStepTimeoutMinutes,
    runsKeepDays,
    runsKeepPerFlow,
    auditKeepDays: auditKeepDays > 36_500 || Number.isNaN(auditKeepDays) ? 365 : auditKeepDays,
    notificationsKeepDays,
    devBundleMaxMb,
    archiveMaxMb,
    devKeepHours,
    galaxyUrl,
    buildTimeoutMinutes,
    maxRuns,
    maxRunsPerProject,
    gitLocal: localText === 'on',
    ...(metricsToken ? { metricsToken } : {}),
    minFreeMb,
    dataDir,
    ...(engineDataDir ? { engineDataDir: engineDataDir.replace(/\/+$/, '') } : {}),
    database,
    log: { level: level as LogLevel, format: format as 'text' | 'json' },
    lastResort: resortTags
      ? `tags:${(resortTags[1] ?? '')
          .split(',')
          .map((t) => t.trim())
          .join(',')}`
      : lastResort,
    lastResortWhen: lastResortWhen as LastResortCondition[],
    lastResortWaitMinutes,
    defaultWorkerTags,
    queueWaitMinutes,
    builtInWorker: builtInText === 'on',
    builtInWorkerTags,
    scenariosOnPush: onPushText === 'on',
    scenarioWorkerTags,
  };
}

/** The host people use for the server, when the settings say (the public address's host). */
export function publicHost(config: Config): string | undefined {
  return config.publicUrl ? new URL(config.publicUrl).hostname.replace(/^\[|\]$/g, '') : undefined;
}
