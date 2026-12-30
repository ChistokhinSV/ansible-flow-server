// Starts the server and says how to stop it. main.ts calls it with the settings and stops it on a
// signal; tests call it with their own.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { createServer as createTcpServer, isIP } from 'node:net';
import { hostname } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { buildModel } from '@ansible-flow/core/flow/model';
import { buildApp } from './app';
import { resumeDecided, timeOutDue } from './approvals/gates';
import { notHere } from './approvals/notHere';
import { auditStream, pruneAudit, recordAudit } from './audit/store';
import { DirectorySync, LdapSignIn } from './auth/ldap/ldap';
import { sweepSessions } from './auth/sessions';
import { setupAddress, setupCode } from './auth/setup';
import { sweepTokens } from './auth/tokens';
import { prunePreviews } from './awx/imports';
import { checkStartBefore, wrongKey } from './beforeUpgrade';
import { type Config, publicHost, withoutPassword } from './config';
import { openDatabase, SERVER_NAME } from './db/database';
import { migrate } from './db/migrations';
import { atLeisure } from './db/queryWatch';
import { instanceId } from './db/settings';
import { WorkHold } from './db/workHold';
import { Environments } from './environments/environments';
import { type Galaxy, galaxyClient } from './environments/galaxy';
import { serverDefault } from './environments/serverDefault';
import { pruneInboxReads } from './inbox/read';
import { InventoryReads } from './inventories/reader';
import { flowAt } from './launch/configs';
import { pruneDevBundles } from './launch/dev';
import type { Logger } from './log';
import { serverMeta } from './meta';
import { emailChannel, webhookChannel } from './notify/channels';
import { Notifier } from './notify/notifier';
import { netboxChannel, type ReplyCredential, zabbixChannel } from './notify/replies';
import { smtpForSending, webhookKey } from './notify/settings';
import { Metrics } from './ops/metrics';
import { settleRestored, unfinishedRestore } from './ops/restored';
import { Git } from './projects/git';
import { Packer } from './projects/pack';
import { listProjects } from './projects/store';
import { ProjectSync } from './projects/sync';
import { lostReportOf } from './runs/contactRoutes';
import { Executor, outputFileOf } from './runs/executor';
import { FolderHold } from './runs/folderHold';
import { RunHub } from './runs/hub';
import { countEnded, recountLost } from './runs/outcomes';
import { RunQueue } from './runs/queue';
import { pruneRuns } from './runs/retention';
import { ScenarioChecks } from './scenarios/checks';
import { Schedules } from './schedules/schedules';
import { checkKey, gitAuthOf, reveal } from './secrets/credentials';
import { SealError } from './secrets/crypto';
import { bindUsed } from './secrets/gitBinding';
import { loadMasterKey, type MasterKey } from './secrets/masterKey';
import { SecretResolver } from './secrets/providers/resolver';
import { type Env, ServerSettings, type StartProbe } from './settings/settings';
import { Streamer } from './stream/streamer';
import { type CertificateInfo, certificateProblems, certificatesOf } from './tls/certificates';
import { CertificateStore } from './tls/store';
import { watchCertificates } from './tls/watch';
import { inventoryReader } from './workers/commands';
import { WorkerJobs } from './workers/jobs';
import { WorkerRegistry } from './workers/registry';

/** A certificate this close to its end is warned about, at start and once a day. */
/** A line's end in what a run's output is told (AFS-332). */
const NL = '\n';

export const EXPIRY_WARNING_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface RunningServer {
  /** The address it answers at, as a URL. */
  url: string;
  /** With HTTPS and a redirect port: the plain HTTP address that redirects. */
  redirectUrl?: string;
  /** With HTTPS: the certificate new connections get now. */
  certificate?(): CertificateInfo;
  /**
   * With HTTPS: reads the certificate from the store again and serves it to new connections.
   * False when the stored pair is the one already served, or is not usable (it is logged).
   */
  reloadCertificate?(): boolean;
  /**
   * Stops it in order: no new requests, the ones in flight finish, the database is closed.
   * Resolves once all of it is done; a second call waits for the first.
   */
  stop(why: string): Promise<void>;
}

/** Where the certificate is kept; with the master key its private keys are sealed (AFS-62). */
export const certificateStore = (config: Config, masterKey?: MasterKey) =>
  new CertificateStore(join(config.dataDir, 'tls'), masterKey);

/**
 * The names a self-signed certificate is made for: the public address's host when the settings
 * name one, the address the server listens on, this machine's name, and localhost.
 */
export function selfSignedNames(config: Config): string[] {
  const listen = /^(0\.0\.0\.0|::|)$/.test(config.host) ? undefined : config.host;
  return [
    ...new Set(
      [publicHost(config), listen, hostname(), 'localhost', '127.0.0.1', '::1'].filter(
        (name): name is string => !!name,
      ),
    ),
  ];
}

/** `flows.example.net` or `[::1]`, with the port unless it is the default for HTTPS. */
function httpsAuthority(host: string, port: number): string {
  return `${isIP(host) === 6 ? `[${host}]` : host}${port === 443 ? '' : `:${port}`}`;
}

/**
 * Plain HTTP beside HTTPS: every request is sent to the same address over HTTPS. Only this
 * machine may ask /healthz without it, for a probe that has no certificate to trust.
 */
function redirectServer(config: Config, httpsPort: number): Server {
  const known = config.publicUrl ? new URL(config.publicUrl).host : undefined;
  return createServer((request, reply) => {
    const local = /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(
      request.socket.remoteAddress ?? '',
    );
    if (local && request.url === '/healthz') {
      reply.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}');
      return;
    }
    // The host comes from the settings when they name it; else from the request, and only when
    // it reads as a host: the answer must not send anyone where a header says.
    const asked = (request.headers.host ?? '').replace(/:\d+$/, '');
    const host = /^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+)$/.test(asked) ? asked : undefined;
    const to =
      known ?? (host ? httpsAuthority(host.replace(/^\[|\]$/g, ''), httpsPort) : undefined);
    if (!to) {
      reply.writeHead(400, { 'content-type': 'text/plain' }).end('Use HTTPS\n');
      return;
    }
    reply.writeHead(308, { location: `https://${to}${request.url ?? '/'}` }).end();
  });
}

/** Authorities of an internal network, for what the server connects to (git, sign-in, mail). */
function trustAuthorities(file: string, log: Logger): void {
  const extra = certificatesOf(readFileSync(file, 'utf8'));
  if (extra.length === 0) throw new Error(`AFS_CA_FILE has no certificate: ${file}`);
  tls.setDefaultCACertificates([...tls.getCACertificates('default'), ...extra]);
  log.info({ file, authorities: extra.length }, 'Also trusting the authorities');
}

/** Whether a port can be listened on now: the reason it cannot, or undefined. */
function portFree(host: string, port: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    const probe = createTcpServer();
    probe.once('error', (e: NodeJS.ErrnoException) =>
      resolve(
        e.code === 'EADDRINUSE'
          ? `port ${port} is in use`
          : e.code === 'EADDRNOTAVAIL'
            ? `${host} is not an address of this machine`
            : `port ${port} on ${host} cannot be used (${e.code ?? e.message})`,
      ),
    );
    probe.listen(port, host, () => probe.close(() => resolve(undefined)));
  });
}

/**
 * AFS-200: what a setting saved for this start needs beyond loadConfig's check: its port free,
 * its file there. A value that fails is refused, and the server starts with the value it had.
 */
export const startProbe: StartProbe = async (name, next) => {
  if (name === 'AFS_HOST' || name === 'AFS_PORT')
    return next.port ? portFree(next.host, next.port) : undefined;
  if (name === 'AFS_HTTP_PORT' && next.httpPort) return portFree(next.host, next.httpPort);
  if (name === 'AFS_CA_FILE' && next.caFile) {
    if (!existsSync(next.caFile)) return `${next.caFile} is not there`;
    try {
      if (certificatesOf(readFileSync(next.caFile, 'utf8')).length === 0)
        return `${next.caFile} has no certificate`;
    } catch (e) {
      return `${next.caFile} cannot be read (${(e as Error).message})`;
    }
  }
  return undefined;
};

export interface StartOptions {
  /**
   * AFS-200: the environment the settings were read from (main.ts: the process's, with .env). A
   * variable set there wins over the Settings page. Default: none (tests give their config).
   */
  env?: Env;
  /** Checks of values saved for this start (default: ports free, files there). */
  probe?: StartProbe;
}

/** Rejects when the server cannot start; whatever it had opened by then is closed again. */
export async function startServer(
  given: Config,
  log: Logger,
  options: StartOptions = {},
): Promise<RunningServer> {
  // AFS-521: from before the database is opened until it is closed, with or without a container
  // engine: `restore` asks for it. Taken by another server: this one starts and takes no runs.
  mkdirSync(given.dataDir, { recursive: true });
  const hold = new FolderHold(given.dataDir);
  await hold.take();
  try {
    const running = await startHeld(given, log, options, hold);
    return { ...running, stop: (why) => running.stop(why).finally(() => hold.release()) };
  } catch (e) {
    await hold.release();
    throw e;
  }
}

async function startHeld(
  given: Config,
  log: Logger,
  options: StartOptions,
  hold: FolderHold,
): Promise<RunningServer> {
  const meta = serverMeta();
  log.info({ version: meta.version, designer: meta.designer.version }, `${meta.name} starts`);

  const cut = unfinishedRestore(given);
  if (cut) throw new Error(cut);

  // The environment's authorities first: a PostgreSQL database may need them.
  if (given.caFile) trustAuthorities(given.caFile, log);

  // AFS-200: the database before the rest, for the settings saved in the pages: they apply over
  // the environment's defaults (the environment wins), and those saved for a restart apply now.
  const database = openDatabase(given.database, SERVER_NAME, {});
  let settings: ServerSettings;
  try {
    await database.ping();
    const applied = await atLeisure(() =>
      migrate(database.db as never, {
        waiting: () =>
          log.info('Another server or command is changing the database: waiting until it is done'),
        before: (db, applied) =>
          checkStartBefore(given, options.env ?? {}, db as never, applied, startProbe),
      }),
    );
    log.info(
      {
        kind: database.kind,
        where:
          given.database.kind === 'sqlite'
            ? given.database.file
            : withoutPassword(given.database.url),
        changes: applied.length,
      },
      'Database ready',
    );
    // AFS-474: before anything takes work from the database: after a restore, the backup's is held.
    await atLeisure(() => settleRestored(database.db, log));
    settings = await ServerSettings.start({
      db: database.db,
      env: options.env ?? {},
      base: given,
      log,
      probe: options.probe ?? startProbe,
    });
  } catch (e) {
    await database.close().catch(() => undefined);
    throw e;
  }
  // The config in use: changed in place when a setting that applies at once changes, so what
  // reads it where it is used (not a copy) follows.
  const config = settings.config;
  log.level = config.log.level;
  settings.onChange = () => {
    log.level = config.log.level;
  };
  if (config.caFile && config.caFile !== given.caFile) trustAuthorities(config.caFile, log);

  // The master key: made at a first start (the database checks it below). It is needed before
  // the certificate, whose private keys it seals (AFS-62).
  const masterKey = loadMasterKey(config);
  const store = certificateStore(config, masterKey);
  const sealedNow = store.sealKeys();
  if (sealedNow)
    log.info({ keys: sealedNow }, "Sealed the certificate's private keys with the master key");
  // Made once the database is open; the certificate's warnings reach it from then on.
  let notifier: Notifier | undefined;
  let streamer: Streamer | undefined;
  let served =
    config.tls === 'on' ? await store.ensure(selfSignedNames(config), { by: 'server' }) : undefined;
  const warnOfExpiry = () => {
    if (!served) return;
    const { daysLeft, notAfter, subject } = served.info;
    if (daysLeft < 0)
      log.error({ subject, expired: notAfter }, 'The server certificate has expired');
    else if (daysLeft <= EXPIRY_WARNING_DAYS)
      log.warn(
        { subject, expires: notAfter, days: daysLeft },
        'The server certificate expires soon',
      );
    // AFS-29: and the administrators are told, once per step (notify/notifier.ts).
    notifier?.certificate(served.info);
  };
  if (served) {
    log.info(
      {
        subject: served.info.subject,
        names: served.info.names.join(','),
        expires: served.info.notAfter,
        source: served.source,
      },
      'Server certificate',
    );
    warnOfExpiry();
  }

  // A PostgreSQL database can be reached by a second server; a SQLite file is in the data folder.
  const work =
    database.kind === 'postgres' ? new WorkHold(database.db, given.dataDir, log) : undefined;
  const holds = () => work?.holds !== false;
  let takingOver: Promise<void> | undefined;
  let app: ReturnType<typeof buildApp> | undefined;
  let redirect: Server | undefined;
  let unwatch: (() => void) | undefined;
  let daily: NodeJS.Timeout | undefined;
  let sweep: NodeJS.Timeout | undefined;
  let leases: NodeJS.Timeout | undefined;
  let executor: Executor | undefined;
  let schedules: Schedules | undefined;
  let directories: DirectorySync | undefined;
  let environments: Environments | undefined;
  let inventoryReads: InventoryReads | undefined;
  let metrics: Metrics | undefined;
  let retention: NodeJS.Timeout | undefined;
  let packer: Packer | undefined;
  let stopPruning: () => Promise<unknown> = async () => undefined;
  const hub = new RunHub();
  let projects: ProjectSync | undefined;
  try {
    const git = new Git({
      reposDir: join(config.dataDir, 'repos'),
      workDir: join(config.dataDir, 'work'),
      allowLocal: config.gitLocal,
      ...(work ? { notChanging: () => work.notChanging() } : {}),
      // With authorities of the network's own (AFS_CA_FILE), git is given all the server trusts.
      ...(config.caFile ? { caBundle: tls.getCACertificates('default').join('\n') } : {}),
      // AFS-60: an SSH host seen for the first time is trusted (its key kept): said and audited.
      onTrusted: (host, fingerprints) => {
        log.info(
          { host, keys: fingerprints },
          'Trusted the SSH host key of a git source on first use',
        );
        void recordAudit(database.db, {
          actor: null,
          source: 'server',
          action: 'git.host-key-trusted',
          object: { type: 'host', name: host },
          result: 'ok',
          detail: { keys: fingerprints.join(', ') },
        }).catch(() => undefined);
      },
    });
    // The master key must be the one the secrets need.
    try {
      await checkKey(database.db, masterKey);
    } catch (e) {
      if (e instanceof SealError) throw new Error(wrongKey(e));
      throw e;
    }
    const bound = await bindUsed(database.db);
    if (bound) log.info({ credentials: bound }, 'Git credentials are bound to their servers');
    // AFS-200: secret settings saved in the pages (the metrics token) open with the key.
    settings.openSecrets(masterKey);
    if (masterKey.source === 'generated')
      log.warn(
        { file: masterKey.file, key: masterKey.id },
        'Made a master key. Keep a copy somewhere safe: stored credentials cannot be read without it',
      );
    else log.info({ key: masterKey.id, from: masterKey.source }, 'Master key ready');
    const db = database.db;
    // AFS-200: getters, here and below: a setting changed in the pages applies from the next use.
    const runs = new RunQueue(
      db,
      database.kind,
      masterKey,
      {
        get maxRuns() {
          return config.maxRuns;
        },
        get perProject() {
          return config.maxRunsPerProject;
        },
      },
      // AFS-330: where runs go (ADR-0041 §2), from the settings as they are at each claim and tick.
      {
        version: meta.version,
        get defaultTags() {
          return config.defaultWorkerTags;
        },
        get lastResort() {
          return config.lastResort;
        },
        get lastResortWhen() {
          return config.lastResortWhen;
        },
        get lastResortWaitMinutes() {
          return config.lastResortWaitMinutes;
        },
        get queueWaitMinutes() {
          return config.queueWaitMinutes;
        },
        // AFS-331: a worker out of contact has its runs this long (plus 15 minutes) at most.
        get runTimeoutMinutes() {
          return config.runTimeoutMinutes;
        },
        // AFS-338: the built-in worker's switch and tags (ADR-0041 §1.6).
        get builtInWorker() {
          return config.builtInWorker;
        },
        get builtInTags() {
          return config.builtInWorkerTags;
        },
        // AFS-45: the workers that verify scenario checks (AFS_SCENARIO_WORKER_TAGS).
        get scenarioTags() {
          return config.scenarioWorkerTags;
        },
      },
    );
    // AFS-45 (ADR-0041 §5): scenario checks: simulated here, verified in Ansible by a worker.
    const scenarios = new ScenarioChecks({
      db,
      git,
      queue: runs,
      log,
      defaultImage: async () => (await serverDefault(db, config.eeImage)).image,
      onPush: () => config.scenariosOnPush !== false,
    });
    // AFS-328: the workers; the built-in one has AFS_MAX_RUNS slots. AFS-330: read where used, so
    // a change on the Settings page reaches its slots at once, as it reaches the queue.
    const workers = new WorkerRegistry(db, {
      version: meta.version,
      get builtInSlots() {
        return config.maxRuns;
      },
      runTimeoutMinutes: () => config.runTimeoutMinutes,
      builtInTags: () => config.builtInWorkerTags ?? ['server'],
      builtInOff: () => config.builtInWorker === false,
      // AFS-331 (ADR-0041 §1.4): a pinned worker may trust the certificate in use, and the one
      // before it for 7 days after a switch, so a renewal does not cut it off.
      fingerprints: () => {
        if (config.tls !== 'on') return [];
        const now = store.current();
        if (!now) return [];
        const since = store.inUseSince();
        const before = store.previous();
        const recent = since && Date.now() - since.getTime() < 7 * 24 * 3_600_000;
        return [now.info.fingerprint, ...(before && recent ? [before.fingerprint] : [])];
      },
    });
    await workers.ensureBuiltIn();
    // AFS-29: what happens is told by email and webhook, from an outbox in the database.
    // AFS-176: and to NetBox and Zabbix, with a credential read when a message is sent.
    const replyCredential: ReplyCredential = async (id) => {
      const c = await reveal(db, masterKey, id).catch(() => undefined);
      const address = c?.fields.address;
      const token = c?.secret.token;
      return c && (c.kind === 'netbox' || c.kind === 'zabbix') && address && token
        ? { address, token }
        : undefined;
    };
    const agent = `${meta.name}/${meta.version}`;
    const notify = new Notifier(
      db,
      [
        emailChannel(() => smtpForSending(db, masterKey)),
        webhookChannel(() => webhookKey(db, masterKey), agent),
        netboxChannel(replyCredential, agent),
        zabbixChannel(replyCredential, agent),
      ],
      log,
      {
        get keepDays() {
          return config.notificationsKeepDays;
        },
        get publicUrl() {
          return config.publicUrl;
        },
      },
    );
    notifier = notify;
    // AFS-53: audit entries and the start and end of runs go to the event streams.
    const stream = new Streamer({
      db,
      key: masterKey,
      log,
      version: meta.version,
      steps: async ({ project, commit, file }) => {
        const flow = await flowAt(git, project, commit, file);
        if (!flow.doc) return {};
        return Object.fromEntries(
          [...buildModel(flow.doc).nodes.values()].map(({ node }) => [
            node.id,
            { key: node.key, kind: node.type, title: node.title },
          ]),
        );
      },
      failing: (sink) => notify.streamFailing(sink),
    });
    streamer = stream;
    auditStream.recorded = () => stream.wake();
    auditStream.failed = (e) =>
      log.error({ err: e }, 'An audit entry was not given to the event streams');
    // AFS-45: a scenario check's job is not a run anyone launched: its end settles the check,
    // and nobody is told of it as a run.
    runs.onEnded = (id) => {
      void scenarios
        .jobEnded(id)
        .catch((e) => {
          log.error({ err: e, run: id }, 'A scenario check was not settled');
          return false;
        })
        .then(async (check) => {
          if (check) return;
          // AFS-407: its hosts counted by where they ended before anyone is told how it went.
          await countEnded({ git, queue: runs }, id).catch((e) =>
            log.warn({ err: e, run: id }, 'The hosts of a run that ended were not counted'),
          );
          notify.runEnded(id);
          stream.runEnded(id);
        });
    };
    runs.onStarted = (id) => {
      void db
        .selectFrom('run')
        .select('kind')
        .where('id', '=', id)
        .executeTakeFirst()
        .then((r) => {
          if (r?.kind !== 'scenarios') stream.runStarted(id);
        })
        .catch((e) => log.error({ err: e, run: id }, 'A started run was not told'));
    };
    // AFS-338: a paused run stopped because its worker restarted says why, and its page ends.
    runs.onPausedStopped = (id, why) => {
      void appendFile(outputFileOf(config.dataDir, id), `${why}${NL}`, { mode: 0o600 }).catch(
        () => {},
      );
      hub.publish(id, { kind: 'output', text: `${why}${NL}` });
      hub.ended(id);
    };
    // AFS-332 (ADR-0041 §3): a run out of contact or lost with its worker says so in its output,
    // and who launched it and the flow's operators are told it is out of contact, once.
    const said = (id: string, text: string) => {
      void appendFile(outputFileOf(config.dataDir, id), text, { mode: 0o600 }).catch(() => {});
      hub.publish(id, { kind: 'output', text });
      hub.publish(id, { kind: 'state' });
    };
    runs.onOutOfContact = (c) => {
      said(
        c.run.id,
        `-- ${c.lostAt.slice(11, 19)} UTC out of contact with ${c.worker.name}: waiting for its report --${NL}`,
      );
      notify.runOutOfContact(c.run.id, c.worker.name, c.lostAt);
    };
    notify.lostReport = async (id) => {
      const run = await runs.get(id);
      if (!run) return undefined;
      const record = await runs.contactRecord(id);
      const report = await lostReportOf(runs, run, hub);
      return {
        ...(report ? { report } : {}),
        ...(record.lost
          ? { lost: { ...record.lost, by: record.lost.byName ?? record.lost.by } }
          : {}),
      };
    };
    notify.notHere = async (gate) => (await notHere({ git, queue: runs }, gate)) ?? [];
    runs.onLost = (id, why, by) => {
      const at = new Date().toISOString().slice(11, 16);
      said(
        id,
        `-- ${at} UTC ${why === 'given-up' ? `given up by ${by ?? 'someone'}` : why === 'revoked' ? 'its worker was revoked' : why === 'stopped' ? 'the server stopped while it was going' : 'nothing came by the contact limit'}; run lost --${NL}`,
      );
      // Give up keeps its own report; lost at the limit or by a revoke keeps how far it got now,
      // before a late report replaces the view it is read from.
      if (why !== 'given-up')
        void (async () => {
          const run = await runs.get(id);
          const report = run && (await lostReportOf(runs, run, hub));
          if (report)
            await runs.keepContact(id, (r) =>
              r.lost && !r.lost.report ? { ...r, lost: { ...r.lost, report } } : r,
            );
        })().catch((e) => log.warn({ err: e, run: id }, 'Keeping a lost run report failed'));
    };
    notify.start();
    stream.start();
    if (served) notify.certificate(served.info);
    // A worker that stops answering lets its runs go: back to the queue, or lost (runs/queue.ts).
    leases = setInterval(() => {
      if (!holds()) return;
      // AFS-28: approvals whose time ran out time out, and their runs go on.
      void timeOutDue(database.db, runs, new Date(), (run, gate) =>
        notify.approvalDecided(run, gate),
      ).then(
        (went) => {
          if (went.length) log.info({ runs: went.length }, 'Approvals timed out: runs go on');
        },
        (e) => log.error({ err: e }, 'Timing out approvals failed'),
      );
      void resumeDecided(database.db, runs).then(
        ({ went, ended }) => {
          if (went.length)
            log.warn({ runs: went }, 'Runs that waited at a decided approval: they go on');
          for (const { run, why } of ended) {
            log.warn({ run }, 'A run whose approval was decided too long ago ended: not gone on');
            said(run, `-- ${why} --${NL}`);
          }
        },
        (e) => log.error({ err: e }, 'Looking for runs that wait at a decided approval failed'),
      );
      // AFS-328: a worker silent for 10 minutes is told to the administrators, once per outage.
      void workers.offlineDue().then(
        (gone) => {
          for (const w of gone) {
            log.warn({ worker: w.name, lastSeen: w.lastSeenAt }, 'A worker is offline');
            notify.workerOffline(w);
          }
        },
        (e) => log.error({ err: e }, 'Looking for offline workers failed'),
      );
      void runs.expire().then(
        (n) => {
          if (n.requeued || n.lost || n.cancelled || n.outOfContact)
            log.warn(n, 'Runs whose worker stopped answering');
        },
        (e) => log.error({ err: e }, 'Looking for runs whose worker went away failed'),
      );
      // AFS-330: queued runs move along their targets, or fail after the queue wait.
      void runs.advance().then(
        (n) => {
          if (n.moved) log.info({ runs: n.moved }, 'Runs moved to their next target');
          if (n.failed) log.warn({ runs: n.failed }, 'Runs no target took within the queue wait');
        },
        (e) => log.error({ err: e }, 'Moving queued runs along their targets failed'),
      );
    }, 15_000);
    leases.unref();
    projects = new ProjectSync(db, git, log, async (project) => {
      if (!project.gitCredential) return undefined;
      // AFS-241: a part taken from a secret provider is read for this fetch only; what the
      // provider said goes to this log.
      const resolver = new SecretResolver(db, masterKey, { log });
      try {
        const revealed = await reveal(db, masterKey, project.gitCredential, resolver);
        if (!revealed) throw new Error('The credential is gone');
        return gitAuthOf(revealed);
      } finally {
        await resolver.close();
      }
    });
    projects.lost.onLost = (project, lost, waits) => notify.commitsLost(project, lost, waits);
    projects.onNewCommit = (project, commit) => scenarios.onNewCommit(project, commit);
    schedules = new Schedules({
      db,
      git,
      sync: projects,
      queue: runs,
      log,
      mayFire: holds,
      scenarios,
      notLaunched: (told) => notify.notLaunched(told),
    });
    // AFS-37: what Prometheus reads; the certificate in use changes when one is installed.
    metrics = new Metrics({
      db,
      version: meta.version,
      designer: meta.designer.version,
      certificateEnds: () => (served ? new Date(served.info.notAfter) : undefined),
      workers: () => workers.list(),
    });
    // AFS-32: execution environments are built on the same engine as runs, one at a time.
    let galaxy: { url: string; client: Galaxy } | undefined;
    environments = new Environments({
      db,
      log,
      get galaxy() {
        if (galaxy?.url !== config.galaxyUrl)
          galaxy = { url: config.galaxyUrl, client: galaxyClient(config.galaxyUrl) };
        return galaxy.client;
      },
      dir: join(config.dataDir, 'environments'),
      engine: config.containerEngine,
      get timeoutMs() {
        return config.buildTimeoutMinutes * 60_000;
      },
      metrics,
      get defaultImage() {
        return config.eeImage;
      },
      key: masterKey,
    });
    // AFS-426: dynamic workspace inventories are read on this server's engine, on a schedule.
    const envs = environments;
    inventoryReads = new InventoryReads({
      db,
      log,
      ...(masterKey ? { key: masterKey } : {}),
      read: (r) =>
        executor
          ? executor.readInventorySource(r)
          : Promise.reject(new Error('This server is still starting')),
      imageFor: async (environment) =>
        environment
          ? envs.imageFor(environment)
          : { image: (await serverDefault(database.db, config.eeImage)).image },
    });
    // AFS-331: the job protocol of remote workers: they claim from the same queue.
    const workerJobs = new WorkerJobs({
      db,
      queue: runs,
      git,
      key: masterKey,
      log,
      dataDir: config.dataDir,
      hub,
      ...(metrics ? { metrics } : {}),
      approvalWaiting: (run, gate) => notify.approvalWaiting(run, gate),
      outputFile: (id) => outputFileOf(config.dataDir, id),
      defaultImage: async () => (await serverDefault(database.db, config.eeImage)).image,
      server: () => {
        const url = config.runUrl ?? config.publicUrl;
        if (!url) return undefined;
        const selfSigned = config.tls === 'on' && !!store.current()?.info.selfSigned;
        return { url, verifyTls: config.runVerifyTls ?? !selfSigned };
      },
      timeoutMinutes: () => config.runTimeoutMinutes,
      recordInputs: () => config.runRecordInputs !== false,
      scenarioResult: (run, result) => scenarios.result(run, result),
    });
    workers.options.jobBeats = (worker, jobs) => workerJobs.beats(worker, jobs);
    app = buildApp({
      log,
      database,
      metrics,
      workers,
      workerJobs,
      scenarios,
      get metricsToken() {
        return config.metricsToken;
      },
      settings,
      readiness: {
        dataDir: config.dataDir,
        engine: () => executor?.engineName,
        works: holds,
        get minFreeBytes() {
          return (config.minFreeMb ?? 1024) * 1024 * 1024;
        },
      },
      projects: {
        git,
        sync: projects,
        allowLocal: config.gitLocal,
        archiveMaxBytes: config.archiveMaxMb * 1024 * 1024,
      },
      masterKey,
      runs,
      runOutput: (id) => executor?.outputFile(id) ?? '',
      // AFS-177: step-by-step runs going here, driven through the executor. AFS-333: a run on a
      // remote worker through its commands, from any server node.
      stepper: {
        drive: async (run, ask, by) =>
          (await executor?.drive(run, ask, by)) ?? workerJobs.remote.drive(run, ask, by),
        // AFS-179: variables, evaluate and watch at a debug run's pause.
        inspect: async (run, ask) =>
          (await executor?.inspect(run, ask)) ?? workerJobs.remote.inspect(run, ask),
      },
      get stepTimeoutMinutes() {
        return config.runStepTimeoutMinutes ?? 60;
      },
      get summaryHtml() {
        return config.summaryHtml ?? 'safe';
      },
      // AFS-76: module catalogs from images, for editing in the pages.
      catalog: {
        get: (image) =>
          executor
            ? executor.catalog(image)
            : { state: 'error', image: image ?? '', error: 'This server is still starting' },
        retry: (image) => executor?.retryCatalog(image),
        docs: (image) => executor?.catalogDocs(image),
        roles: (image) =>
          executor
            ? executor.collectionRoles(image)
            : Promise.reject(new Error('This server is still starting')),
      },
      // AFS-67: the executor reads inventories with the engine it found. AFS-333: where the
      // configuration's runs would run: a remote worker of its targets reads it there.
      inventory: inventoryReader(
        runs,
        workerJobs.remote,
        async (q) =>
          executor
            ? executor.inventory(q)
            : { factsError: 'This server is still starting', environment: '' },
        async () => (await serverDefault(database.db, config.eeImage)).image,
      ),
      hub,
      // The pages are built beside the server (dist/server.js, dist/web).
      webDir: fileURLToPath(new URL('./web', import.meta.url)),
      instance: await instanceId(database.db),
      ...(served ? { https: { cert: served.certificate, key: served.key } } : {}),
      notifier: notify,
      streamer: stream,
      schedules,
      environments,
      inventoryReads,
      certificate: {
        store,
        tls: config.tls,
        defaultNames: selfSignedNames(config),
        ...(publicHost(config) ? { host: publicHost(config) } : {}),
      },
      dev: {
        maxBytes: config.devBundleMaxMb * 1024 * 1024,
        get keepHours() {
          return config.devKeepHours;
        },
      },
      get publicUrl() {
        return config.publicUrl;
      },
      get runUrl() {
        return config.runUrl;
      },
      trustedProxies: config.trustedProxies,
      // Plain HTTP by the server itself is only for behind a proxy that does HTTPS; when the
      // settings say people come over plain HTTP, the cookie must travel that way too.
      secureCookies:
        !config.publicUrl?.startsWith('http://') && (config.tls === 'on' || !!config.publicUrl),
    });
    // A new server has no user. Its first administrator is made by whoever can read this line.
    const code = await setupCode(database.db);
    sweep = setInterval(
      () =>
        void Promise.all([sweepSessions(database.db), sweepTokens(database.db)]).catch((e) =>
          log.warn({ err: e }, 'Ended sessions were not removed'),
        ),
      60 * 60 * 1000,
    );
    sweep.unref();
    const url = await app.listen({ host: config.host, port: config.port });
    if (code)
      log.warn(
        { setup: code },
        `No user yet. Make the first administrator with this setup code: open ${setupAddress(config.publicUrl ?? url, code)} (or POST /api/v1/setup, or: user add --admin)`,
      );
    const running = app;
    // Takes runs from the queue; started below, when nothing can stop this start any more.
    executor = new Executor(
      {
        db: database.db,
        git,
        sync: projects,
        queue: runs,
        key: masterKey,
        log,
        hub,
        approvalWaiting: (run, gate) => notify.approvalWaiting(run, gate),
        ...(metrics ? { metrics } : {}),
        scenarioResult: (run, result) => scenarios.result(run, result),
      },
      {
        dataDir: config.dataDir,
        hold,
        engine: config.containerEngine,
        get image() {
          return config.eeImage;
        },
        // AFS-163: an environment an administrator picked, else AFS_EE_IMAGE.
        defaultImage: async () => (await serverDefault(database.db, config.eeImage)).image,
        ...(config.engineDataDir ? { engineDataDir: config.engineDataDir } : {}),
        worker: `server:${await instanceId(database.db)}`,
        get slots() {
          return config.maxRuns;
        },
        get timeoutMs() {
          return config.runTimeoutMinutes * 60_000;
        },
        // AFS-182: the value each step's inputs had per host, unless AFS_RUN_RECORD_INPUTS=false.
        get recordInputs() {
          return config.runRecordInputs !== false;
        },
        // AFS-116: where runs reach this server (AFS_RUN_URL, else the public address), and
        // whether they check its certificate (AFS_RUN_VERIFY_TLS, else unless it is self-signed).
        server: () => {
          const url = config.runUrl ?? config.publicUrl;
          if (!url) return undefined;
          const selfSigned = config.tls === 'on' && !!store.current()?.info.selfSigned;
          return { url, verifyTls: config.runVerifyTls ?? !selfSigned };
        },
      },
    );
    runs.builtInWaits = () => work?.notTaking ?? executor?.notTaking;
    runs.mayTake = holds;
    // AFS-31: directories bring their people in step on their own schedule (and disable those
    // they no longer have, signed in or not).
    directories = new DirectorySync(
      new LdapSignIn({ db: database.db, key: masterKey, log }),
      database.db,
      log,
    );
    // Ended runs and audit entries past their keeping go, now and every hour.
    // What is being removed now: a server that stops waits for it before it closes the database
    // (closing SQLite under a query in flight can bring the process down).
    const pruning = new Set<Promise<unknown>>();
    const track = (work: Promise<unknown>) => {
      pruning.add(work);
      void work.finally(() => pruning.delete(work));
    };
    stopPruning = () => Promise.allSettled([...pruning]);
    const pruneAll = () => {
      if (!holds()) return;
      track(
        pruneAudit(database.db, config.auditKeepDays).then(
          (n) => {
            if (n) log.info({ entries: n }, 'Removed audit entries past their keeping');
          },
          (e) => log.error({ err: e }, 'Removing old audit entries failed'),
        ),
      );
      track(
        pruneDevBundles(database.db, git).then(
          (n) => {
            if (n) log.info({ bundles: n }, 'Removed dev bundles past their time');
          },
          (e) => log.error({ err: e }, 'Removing old dev bundles failed'),
        ),
      );
      track(
        notify.prune().then(
          (n) => {
            if (n) log.info({ notifications: n }, 'Removed notifications past their keeping');
          },
          (e) => log.error({ err: e }, 'Removing old notifications failed'),
        ),
      );
      // AFS-46: AWX import previews are kept for a day.
      track(
        prunePreviews(database.db).then(
          (n) => {
            if (n) log.debug({ previews: n }, 'Removed AWX import previews past their day');
          },
          (e) => log.error({ err: e }, 'Removing old AWX import previews failed'),
        ),
      );
      // AFS-299: inbox items marked read, a while after they would have left anyway.
      track(
        pruneInboxReads(database.db).then(
          (n) => {
            if (n) log.debug({ rows: n }, 'Removed inbox read marks past their keeping');
          },
          (e) => log.error({ err: e }, 'Removing old inbox read marks failed'),
        ),
      );
      track(
        stream.prune().then(
          (n) => {
            if (n) log.debug({ rows: n }, 'Removed event streaming rows sent or dropped');
          },
          (e) => log.error({ err: e }, 'Removing old event streaming rows failed'),
        ),
      );
      if (!executor) return;
      const output = executor.outputFile.bind(executor);
      track(
        pruneRuns(
          database.db,
          { days: config.runsKeepDays, perFlow: config.runsKeepPerFlow },
          output,
        ).then(
          (n) => {
            if (n) log.info({ runs: n }, 'Removed runs past their keeping');
          },
          (e) => log.error({ err: e }, 'Removing old runs failed'),
        ),
      );
    };
    const prune = () => atLeisure(async () => pruneAll());
    // AFS-568: repositories grow by some small files a save.
    packer = projects && new Packer(git, projects, log);
    let packing: Promise<unknown> | undefined;
    const pack = () => {
      packing ??= listProjects(database.db)
        .then((all) => packer?.tidy(all))
        .catch((e) => log.error({ err: e }, 'Packing the repositories failed'))
        .finally(() => {
          packing = undefined;
        });
    };
    retention = setInterval(
      () => {
        void prune();
        pack();
      },
      60 * 60 * 1000,
    );
    retention.unref();

    let reloadCertificate: (() => boolean) | undefined;
    if (served) {
      reloadCertificate = () => {
        let next: ReturnType<CertificateStore['current']>;
        try {
          next = store.current();
        } catch (e) {
          log.error({ err: e }, 'The stored certificate cannot be read: the one in use stays');
          return false;
        }
        if (!next || next.info.fingerprint === served?.info.fingerprint) return false;
        // The store checks before it writes; this is for a file changed by hand.
        const problems = certificateProblems(next);
        if (problems.length) {
          log.error(
            { problems: problems.join('; ') },
            'The stored certificate is not usable: the one in use stays',
          );
          return false;
        }
        (running.server as unknown as tls.Server).setSecureContext({
          cert: next.certificate,
          key: next.key,
        });
        served = next;
        log.info(
          { subject: next.info.subject, expires: next.info.notAfter, source: next.source },
          'Server certificate replaced: new connections get it',
        );
        warnOfExpiry();
        return true;
      };
      // A change made by the cert commands, or by another process, is picked up here.
      mkdirSync(join(config.dataDir, 'tls'), { recursive: true });
      const reload = reloadCertificate;
      unwatch = watchCertificates(join(config.dataDir, 'tls'), () => void reload(), log);
      daily = setInterval(warnOfExpiry, DAY_MS);
      daily.unref();
    }

    let redirectUrl: string | undefined;
    if (config.httpPort && served) {
      const listener = redirectServer(config, new URL(url).port ? Number(new URL(url).port) : 443);
      redirect = listener;
      await new Promise<void>((resolve, reject) => {
        listener.once('error', reject);
        listener.listen(config.httpPort, config.host, resolve);
      });
      const address = listener.address();
      const port = typeof address === 'object' && address ? address.port : config.httpPort;
      redirectUrl = `http://${httpsAuthority(config.host, port).replace(/:443$/, '')}`;
      log.info({ port }, 'Plain HTTP redirects to HTTPS');
    }

    // AFS-512: work is taken last, after all that can stop this start (a port that is taken, a
    // folder that cannot be read): a start that fails must not use up a waiting run or a schedule,
    // and with a restart policy one after the other.
    let stopping: Promise<void> | undefined;
    const parts = { environments, projects, executor, schedules, inventoryReads, directories };
    const takeWork = async () => {
      // AFS-517: lost runs an earlier version counted without the devices nobody heard of.
      void atLeisure(() => recountLost({ db, git, queue: runs })).catch((e) =>
        log.warn({ err: e }, 'The hosts of earlier lost runs were not counted again'),
      );
      void prune();
      await parts.environments.start();
      // From now on the projects' sources are looked at when they are due.
      parts.projects.start();
      // Runs are taken when a container engine answers.
      await parts.executor.start();
      if (stopping) return;
      // AFS-34: schedules fire from here: due ones are looked for every half minute.
      parts.schedules.start();
      parts.inventoryReads.start();
      parts.directories.start();
    };
    await work?.start();
    if (holds()) await takeWork();
    else if (work)
      work.onHeld = () => {
        // Once: what is started stays, and takes nothing while the work is not this server's.
        if (stopping || takingOver) return;
        takingOver = takeWork().catch((e) =>
          log.error({ err: e }, 'Taking over the work of the database failed: restart this server'),
        );
      };

    return {
      url,
      ...(redirectUrl ? { redirectUrl } : {}),
      ...(served && reloadCertificate
        ? { certificate: () => (served as NonNullable<typeof served>).info, reloadCertificate }
        : {}),
      stop(why) {
        stopping ??= (async () => {
          log.info({ why }, 'Shutting down');
          unwatch?.();
          clearInterval(daily);
          clearInterval(sweep);
          clearInterval(leases);
          clearInterval(retention);
          packer?.stop();
          redirect?.close();
          redirect?.closeAllConnections();
          await takingOver;
          // A fetch that is going is waited for: a mirror is not left half written.
          directories?.stop();
          await schedules?.stop();
          inventoryReads?.stop();
          await environments?.stop();
          await executor?.stop();
          await projects?.stop();
          await running.close();
          await stopPruning();
          // Messages being written or sent are finished; the rest wait in the outbox.
          await notifier?.stop();
          await streamer?.stop();
          await work?.stop();
          await database.close();
          log.info('Stopped');
        })();
        return stopping;
      },
    };
  } catch (e) {
    unwatch?.();
    clearInterval(daily);
    clearInterval(sweep);
    clearInterval(leases);
    clearInterval(retention);
    packer?.stop();
    redirect?.close();
    directories?.stop();
    await schedules?.stop().catch(() => undefined);
    await environments?.stop().catch(() => undefined);
    await executor?.stop().catch(() => undefined);
    await projects?.stop().catch(() => undefined);
    await app?.close().catch(() => undefined);
    await stopPruning();
    await notifier?.stop().catch(() => undefined);
    await streamer?.stop().catch(() => undefined);
    await work?.stop();
    await database.close().catch(() => undefined);
    throw e;
  }
}
