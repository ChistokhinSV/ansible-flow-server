// AFS-200 (ADR-0041 §4): every setting of the server, described once. The Settings page and its
// API, the menu's search, the guide's table and the .env.example check are all made from this
// list (test/unit/settings.test.ts holds the guide and .env.example to it), so they cannot drift.
// A value is checked by loadConfig, the same code that checks the environment at start.
import { type Config, LAST_RESORT_CONDITIONS, LOG_LEVELS, SUMMARY_HTML } from '../config';
import { DEFAULT_EE_IMAGE } from '../environments/serverDefault';
import type { SettingGroup, SettingKind, SettingType } from './types';

export interface SettingDef {
  name: string;
  label: string;
  group: SettingGroup;
  help: string;
  kind: SettingKind;
  type: SettingType;
  unit?: string;
  min?: number;
  max?: number;
  choices?: readonly string[];
  default?: string;
  defaultWords?: string;
  /** The value in use, as the variable would say it (undefined: unset). */
  get(config: Config): string | undefined;
  /** Takes the setting's part of `from` (a config read with it) into `to`. */
  set(to: Config, from: Config): void;
}

type Field = keyof Config;
const str = (v: unknown): string | undefined =>
  v === undefined || v === null ? undefined : String(v);
/** Its part is these fields of the config, copied as they are. */
const fields =
  (...names: Field[]) =>
  (to: Config, from: Config) => {
    const target = to as unknown as Record<string, unknown>;
    for (const name of names) target[name] = from[name];
  };
/** A setting whose part is one field, shown as text. */
const plain = (field: Field) => ({ get: (c: Config) => str(c[field]), set: fields(field) });
const onOff = (field: Field) => ({
  get: (c: Config) => (c[field] ? 'on' : 'off'),
  set: fields(field),
});

type Def = Omit<SettingDef, 'get' | 'set'> &
  Partial<Pick<SettingDef, 'get' | 'set'>> & { field?: Field };

const minutes = { type: 'number' as const, unit: 'minutes' };

const DEFS: Def[] = [
  // Address and TLS
  {
    name: 'AFS_PUBLIC_URL',
    label: 'Public address',
    group: 'Address and TLS',
    help: 'The address people open, like https://flows.example.com. Links in messages use it.',
    kind: 'now',
    type: 'text',
    field: 'publicUrl',
  },
  {
    name: 'AFS_RUN_URL',
    label: 'Address for runs',
    group: 'Address and TLS',
    help: 'Where runs reach the server, for the Ansible collection. Unset: the public address.',
    kind: 'now',
    type: 'text',
    field: 'runUrl',
    defaultWords: 'the public address',
  },
  {
    name: 'AFS_RUN_VERIFY_TLS',
    label: 'Runs check the certificate',
    group: 'Address and TLS',
    help: "Whether runs check the server's certificate when they call it.",
    kind: 'now',
    type: 'choice',
    choices: ['true', 'false'],
    field: 'runVerifyTls',
    defaultWords: 'unless it is self-signed',
  },
  {
    name: 'AFS_HOST',
    label: 'Listen address',
    group: 'Address and TLS',
    help: 'The address the server listens on; 0.0.0.0 for every interface.',
    kind: 'restart',
    type: 'text',
    default: '127.0.0.1',
    field: 'host',
  },
  {
    name: 'AFS_PORT',
    label: 'Listen port',
    group: 'Address and TLS',
    help: 'The port the server answers on.',
    kind: 'restart',
    type: 'number',
    min: 1,
    max: 65535,
    default: '8443',
    defaultWords: '8443, or 8080 with TLS off',
    field: 'port',
  },
  {
    name: 'AFS_HTTP_PORT',
    label: 'Redirect port',
    group: 'Address and TLS',
    help: 'A plain HTTP port that sends people to HTTPS. Unset: none.',
    kind: 'restart',
    type: 'number',
    min: 1,
    max: 65535,
    field: 'httpPort',
  },
  {
    name: 'AFS_TLS',
    label: 'HTTPS by the server',
    group: 'Address and TLS',
    help: 'off when a proxy in front of the server does HTTPS.',
    kind: 'restart',
    type: 'choice',
    choices: ['on', 'off'],
    default: 'on',
    get: (c) => c.tls,
    // Its default port follows it.
    set: fields('tls', 'port'),
  },
  {
    name: 'AFS_TRUSTED_PROXIES',
    label: 'Trusted proxies',
    group: 'Address and TLS',
    help: "Proxies allowed to say the client's address when TLS is off: addresses or networks.",
    kind: 'restart',
    type: 'list',
    get: (c) => (c.trustedProxies.length ? c.trustedProxies.join(',') : undefined),
    set: fields('trustedProxies'),
  },
  {
    name: 'AFS_CA_FILE',
    label: 'Extra certificate authorities',
    group: 'Address and TLS',
    help: 'A PEM file of authorities the server also trusts for git, sign-in, mail and webhooks.',
    kind: 'restart',
    type: 'text',
    field: 'caFile',
  },
  // Runs
  {
    name: 'AFS_RUN_TIMEOUT_MINUTES',
    label: 'Run timeout',
    group: 'Runs',
    help: 'A run that takes longer is stopped.',
    kind: 'now',
    ...minutes,
    min: 1,
    max: 10_080,
    default: '240',
    field: 'runTimeoutMinutes',
  },
  {
    name: 'AFS_RUN_STEP_TIMEOUT_MINUTES',
    label: 'Step timeout',
    group: 'Runs',
    help: 'How long a step-by-step or debug run waits at a pause before it stops.',
    kind: 'now',
    ...minutes,
    min: 1,
    max: 1440,
    default: '60',
    get: (c) => String(c.runStepTimeoutMinutes ?? 60),
    set: fields('runStepTimeoutMinutes'),
  },
  {
    name: 'AFS_RUN_RECORD_INPUTS',
    label: 'Record step inputs',
    group: 'Runs',
    help: 'Runs record the value each step’s inputs had per host (secrets left out).',
    kind: 'now',
    type: 'choice',
    choices: ['true', 'false'],
    default: 'true',
    get: (c) => (c.runRecordInputs === false ? 'false' : 'true'),
    set: fields('runRecordInputs'),
  },
  {
    name: 'AFS_SUMMARY_HTML',
    label: 'Summary HTML',
    group: 'Runs',
    help: 'What HTML the summaries of approvals and ends may use. safe: text marks, lists, tables and links. trusted: also styles and pictures, for flows from your own sources. Never scripts, forms or frames.',
    kind: 'now',
    type: 'choice',
    choices: SUMMARY_HTML,
    default: 'safe',
    get: (c) => c.summaryHtml ?? 'safe',
    set: fields('summaryHtml'),
  },
  // Workers and queue
  {
    name: 'AFS_LAST_RESORT',
    label: 'Last resort',
    group: 'Workers and queue',
    help: 'Where a run goes after every target of its operation: worker:<name>, tags:<a,b> or none.',
    kind: 'now',
    type: 'text',
    default: 'worker:server',
    field: 'lastResort',
  },
  {
    name: 'AFS_LAST_RESORT_WHEN',
    label: 'Last resort condition',
    group: 'Workers and queue',
    help: 'When a run moves to the last resort: its last target is offline, busy, draining or needs an update.',
    kind: 'now',
    type: 'choices',
    choices: LAST_RESORT_CONDITIONS,
    default: 'offline',
    get: (c) => c.lastResortWhen?.join(','),
    set: fields('lastResortWhen'),
  },
  {
    name: 'AFS_LAST_RESORT_WAIT_MINUTES',
    label: 'Last resort wait',
    group: 'Workers and queue',
    help: 'How long the condition holds before a run moves to the last resort.',
    kind: 'now',
    ...minutes,
    min: 0,
    max: 1440,
    default: '5',
    field: 'lastResortWaitMinutes',
  },
  // AFS-330 (ADR-0041 §2): the queue's own settings.
  {
    name: 'AFS_DEFAULT_WORKER_TAGS',
    label: 'Default worker tags',
    group: 'Workers and queue',
    help: 'Where runs of an operation that names no targets go: workers with all these tags.',
    kind: 'now',
    type: 'list',
    default: 'server',
    get: (c) => c.defaultWorkerTags?.join(','),
    set: fields('defaultWorkerTags'),
  },
  {
    name: 'AFS_QUEUE_WAIT_MINUTES',
    label: 'Queue wait',
    group: 'Workers and queue',
    help: 'How long a run waits for a worker, over all its targets, before it fails.',
    kind: 'now',
    ...minutes,
    min: 1,
    max: 10_080,
    default: '60',
    field: 'queueWaitMinutes',
  },
  // AFS-338 (ADR-0041 §1.6): the server's own worker.
  {
    name: 'AFS_BUILTIN_WORKER',
    label: 'Built-in worker',
    group: 'Workers and queue',
    help: 'off: the server runs no job itself, and only remote workers run them.',
    kind: 'now',
    type: 'choice',
    choices: ['on', 'off'],
    default: 'on',
    get: (c) => (c.builtInWorker === false ? 'off' : 'on'),
    set: fields('builtInWorker'),
  },
  {
    name: 'AFS_BUILTIN_WORKER_TAGS',
    label: 'Built-in worker tags',
    group: 'Workers and queue',
    help: 'The tags of the server’s own worker: runs aimed at workers with these tags may run here.',
    kind: 'now',
    type: 'list',
    default: 'server',
    get: (c) => c.builtInWorkerTags?.join(','),
    set: fields('builtInWorkerTags'),
  },
  // AFS-45 (ADR-0041 §5): scenario tests on the server.
  {
    name: 'AFS_SCENARIOS_ON_PUSH',
    label: 'Scenarios on push',
    group: 'Workers and queue',
    help: 'on: each new commit of a project’s branch checks the scenarios of its flows that have them.',
    kind: 'now',
    type: 'choice',
    choices: ['on', 'off'],
    default: 'on',
    get: (c) => (c.scenariosOnPush === false ? 'off' : 'on'),
    set: fields('scenariosOnPush'),
  },
  {
    name: 'AFS_SCENARIO_WORKER_TAGS',
    label: 'Scenario check workers’ tags',
    group: 'Workers and queue',
    help: 'Scenario checks in Ansible run on workers with all these tags (no credential goes with them).',
    kind: 'now',
    type: 'list',
    default: 'server',
    get: (c) => c.scenarioWorkerTags?.join(','),
    set: fields('scenarioWorkerTags'),
  },
  // Retention
  {
    name: 'AFS_RUNS_KEEP_DAYS',
    label: 'Keep runs',
    group: 'Retention',
    help: 'Runs that ended longer ago than this are removed, with their output.',
    kind: 'now',
    type: 'number',
    unit: 'days',
    min: 1,
    max: 3650,
    default: '90',
    field: 'runsKeepDays',
  },
  {
    name: 'AFS_RUNS_KEEP_PER_FLOW',
    label: 'Runs kept per flow',
    group: 'Retention',
    help: 'Beyond this many ended runs of one flow, the oldest are removed.',
    kind: 'now',
    type: 'number',
    unit: 'runs',
    min: 1,
    max: 100_000,
    default: '200',
    field: 'runsKeepPerFlow',
  },
  {
    name: 'AFS_AUDIT_KEEP_DAYS',
    label: 'Keep the audit log',
    group: 'Retention',
    help: 'Audit entries older than this are removed; 0 keeps them all.',
    kind: 'now',
    type: 'number',
    unit: 'days',
    min: 0,
    max: 36_500,
    default: '365',
    field: 'auditKeepDays',
  },
  {
    name: 'AFS_NOTIFICATIONS_KEEP_DAYS',
    label: 'Keep the delivery log',
    group: 'Retention',
    help: 'Notifications sent or given up on are kept this long.',
    kind: 'now',
    type: 'number',
    unit: 'days',
    min: 1,
    max: 3650,
    default: '30',
    field: 'notificationsKeepDays',
  },
  {
    name: 'AFS_DEV_KEEP_HOURS',
    label: 'Keep designer uploads',
    group: 'Retention',
    help: 'How long a dev run’s bundle sent from VS Code is kept.',
    kind: 'now',
    type: 'number',
    unit: 'hours',
    min: 1,
    max: 2160,
    default: '24',
    field: 'devKeepHours',
  },
  // Limits
  {
    name: 'AFS_MAX_RUNS',
    label: 'Runs at once',
    group: 'Limits',
    help: 'The most runs this server runs at the same time.',
    kind: 'now',
    type: 'number',
    unit: 'runs',
    min: 1,
    max: 256,
    default: '4',
    field: 'maxRuns',
  },
  {
    name: 'AFS_MAX_RUNS_PER_PROJECT',
    label: 'Runs at once per project',
    group: 'Limits',
    help: 'The most runs of one project at the same time.',
    kind: 'now',
    type: 'number',
    unit: 'runs',
    min: 1,
    max: 256,
    default: '1',
    field: 'maxRunsPerProject',
  },
  // The size limits are body limits of their routes, fixed when the routes are made: a restart.
  {
    name: 'AFS_DEV_BUNDLE_MAX_MB',
    label: 'Designer upload size',
    group: 'Limits',
    help: 'The largest dev run bundle VS Code may send.',
    kind: 'restart',
    type: 'number',
    unit: 'MB',
    min: 1,
    max: 1024,
    default: '50',
    field: 'devBundleMaxMb',
  },
  {
    name: 'AFS_ARCHIVE_MAX_MB',
    label: 'Project archive size',
    group: 'Limits',
    help: 'The most a project archive may unpack to.',
    kind: 'restart',
    type: 'number',
    unit: 'MB',
    min: 1,
    max: 1024,
    default: '50',
    field: 'archiveMaxMb',
  },
  // Environments
  {
    name: 'AFS_EE_IMAGE',
    label: 'Fallback image',
    group: 'Environments',
    help: 'The image runs use until an administrator makes an environment the default.',
    kind: 'now',
    type: 'text',
    default: DEFAULT_EE_IMAGE,
    field: 'eeImage',
  },
  {
    name: 'AFS_GALAXY_URL',
    label: 'Galaxy address',
    group: 'Environments',
    help: 'The collection server environments are built from: Galaxy, or a private one without a sign-in. No user or password in it.',
    kind: 'now',
    type: 'text',
    default: 'https://galaxy.ansible.com',
    field: 'galaxyUrl',
  },
  {
    name: 'AFS_BUILD_TIMEOUT_MINUTES',
    label: 'Build timeout',
    group: 'Environments',
    help: 'The longest an environment build may take.',
    kind: 'now',
    ...minutes,
    min: 1,
    max: 1440,
    default: '60',
    field: 'buildTimeoutMinutes',
  },
  {
    name: 'AFS_CONTAINER_ENGINE',
    label: 'Container engine',
    group: 'Environments',
    help: 'The engine runs and builds use: auto finds docker, else podman; off runs nothing.',
    kind: 'restart',
    type: 'choice',
    choices: ['auto', 'docker', 'podman', 'off'],
    default: 'auto',
    field: 'containerEngine',
  },
  {
    name: 'AFS_ENGINE_DATA_DIR',
    label: 'Data folder on the engine',
    group: 'Environments',
    help: 'The data folder as the engine’s machine sees it, when the server runs in a container.',
    kind: 'restart',
    type: 'text',
    field: 'engineDataDir',
    defaultWords: 'found by the server',
  },
  // Logs and metrics
  {
    name: 'AFS_LOG_LEVEL',
    label: 'Log level',
    group: 'Logs and metrics',
    help: 'How much the server writes to its log.',
    kind: 'now',
    type: 'choice',
    choices: LOG_LEVELS,
    default: 'info',
    get: (c) => c.log.level,
    set: (to, from) => {
      to.log = { ...to.log, level: from.log.level };
    },
  },
  {
    name: 'AFS_LOG_FORMAT',
    label: 'Log format',
    group: 'Logs and metrics',
    help: 'Lines of text, or JSON for a log collector.',
    kind: 'restart',
    type: 'choice',
    choices: ['text', 'json'],
    default: 'text',
    get: (c) => c.log.format,
    set: (to, from) => {
      to.log = { ...to.log, format: from.log.format };
    },
  },
  {
    name: 'AFS_METRICS_TOKEN',
    label: 'Metrics token',
    group: 'Logs and metrics',
    help: 'The bearer token Prometheus sends for /metrics (16 characters or more). Unset: no metrics.',
    kind: 'secret',
    type: 'text',
    get: (c) => (c.metricsToken ? 'set' : 'not set'),
    set: fields('metricsToken'),
  },
  // Storage and database
  {
    name: 'AFS_MIN_FREE_MB',
    label: 'Free space warning',
    group: 'Storage and database',
    help: 'Below this much free space in the data folder, /readyz says degraded.',
    kind: 'now',
    type: 'number',
    unit: 'MB',
    min: 1,
    max: 1024 * 1024,
    default: '1024',
    get: (c) => String(c.minFreeMb ?? 1024),
    set: fields('minFreeMb'),
  },
  {
    name: 'AFS_GIT_LOCAL',
    label: 'Local git sources',
    group: 'Storage and database',
    help: 'Projects may use a folder of this machine as their git source.',
    kind: 'restart',
    type: 'choice',
    choices: ['on', 'off'],
    default: 'off',
    ...onOff('gitLocal'),
  },
  {
    name: 'AFS_DATABASE_URL',
    label: 'Database',
    group: 'Storage and database',
    help: 'Where the server keeps its data.',
    kind: 'environment',
    type: 'text',
    get: (c) =>
      c.database.kind === 'postgres'
        ? `PostgreSQL at ${hostOf(c.database.url)}`
        : `SQLite in ${c.database.file}`,
    set: fields('database'),
  },
  {
    name: 'AFS_DATA_DIR',
    label: 'Data folder',
    group: 'Storage and database',
    help: 'The folder of the database file, the repositories, run output and the certificate.',
    kind: 'environment',
    type: 'text',
    default: 'data',
    field: 'dataDir',
  },
  {
    name: 'AFS_MASTER_KEY',
    label: 'Master key',
    group: 'Storage and database',
    help: 'The key stored secrets are sealed with, given as text.',
    kind: 'environment',
    type: 'text',
    get: (c) => (c.masterKey ? 'set' : 'not set'),
    set: fields('masterKey'),
  },
  {
    name: 'AFS_MASTER_KEY_FILE',
    label: 'Master key file',
    group: 'Storage and database',
    help: 'The file the master key is in (made at the first start).',
    kind: 'environment',
    type: 'text',
    field: 'masterKeyFile',
    defaultWords: 'master.key in the data folder',
  },
  {
    name: 'AFS_ENV_FILE',
    label: 'Settings file',
    group: 'Storage and database',
    help: 'The .env file the server reads at start; the environment wins over it.',
    kind: 'environment',
    type: 'text',
    default: '.env',
    // Read by main.ts before the settings, so the config does not keep it.
    get: () => process.env.AFS_ENV_FILE ?? '.env',
    set: () => undefined,
  },
];

/** A PostgreSQL address's host, never its user or password. */
function hostOf(url: string): string {
  try {
    return new URL(url).hostname || 'an address';
  } catch {
    return 'an address';
  }
}

export const SETTINGS: readonly SettingDef[] = DEFS.map(({ field, ...def }) => {
  const own = field ? plain(field) : undefined;
  const get = def.get ?? own?.get;
  const set = def.set ?? own?.set;
  if (!get || !set) throw new Error(`The setting ${def.name} says neither its field nor get/set`);
  return { ...def, get, set };
});

export const SETTING = new Map(SETTINGS.map((s) => [s.name, s]));
