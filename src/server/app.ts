// The HTTP server: what it answers before any feature exists. Whether the process is up
// (/healthz), whether it can do its work (/readyz: the database answers), and what it is
// (/api/v1/meta, which clients read before they talk to it).

import type { RoleInfo } from '@ansible-flow/core/protocol';
import fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import { registerAccess } from './access/routes';
import { registerActions } from './actions/routes';
import { registerCatalog } from './api/catalog';
import { registerIdempotency } from './api/idempotency';
import { plainInvalid } from './api/invalid';
import { fromPage, movedReply, movedTo, reloadReply } from './api/moved';
import { registerV1Facade } from './api/v1facade';
import { registerV1Gate } from './api/v1gate';
import { type ApiMeta, apiMeta, routedUrl, versionOf } from './api/versions';
import { registerApprovals } from './approvals/routes';
import { registerAudit } from './audit/routes';
import type { Connect } from './auth/ldap/client';
import { LdapSignIn } from './auth/ldap/ldap';
import { registerPreferences } from './auth/preferences';
import { registerAuth } from './auth/routes';
import { registerAwxImport } from './awx/routes';
import { ChangedSince } from './changedSince';
import type { SummaryHtml } from './config';
import type { Database } from './db/database';
import { outageWords } from './db/outage';
import { Drafts } from './drafts/drafts';
import { registerDrafts } from './drafts/routes';
import { registerStartFrom } from './drafts/startFromRoutes';
import { registerFlowChecks } from './environments/checkRoutes';
import type { Environments } from './environments/environments';
import { registerEnvironments } from './environments/routes';
import { DEFAULT_EE_IMAGE, serverDefault } from './environments/serverDefault';
import { registerFirstCheck } from './firstCheck/routes';
import { registerInbox } from './inbox/routes';
import type { InventoryReads } from './inventories/reader';
import { registerWorkspaceInventories } from './inventories/routes';
import { WorkspaceInventories } from './inventories/store';
import { registerInventory } from './inventory/routes';
import { flowAt, LaunchConfigs } from './launch/configs';
import { type InventoryReader, registerLaunch } from './launch/routes';
import { layouts } from './layout/autoLayout';
import { registerLibrarySave } from './library/routes';
import type { Logger } from './log';
import { registerMcp } from './mcp/routes';
import { type ServerMeta, serverMeta } from './meta';
import type { Notifier } from './notify/notifier';
import type { NotLaunched } from './notify/notLaunched';
import { registerNotifications } from './notify/routes';
import { type ReadinessDeps, readiness } from './ops/health';
import type { Metrics } from './ops/metrics';
import { registerFiles } from './projects/filesRoutes';
import { RepoClosed } from './projects/git';
import { registerGit } from './projects/gitHttp';
import { registerHistory } from './projects/historyRoutes';
import { Library } from './projects/library';
import { registerLibrary } from './projects/libraryRoutes';
import { RepoRoles } from './projects/roles';
import { type ProjectDeps, registerProjects } from './projects/routes';
import { VarIndexes } from './projects/vars';
import { registerVars } from './projects/varsRoutes';
import { ProjectWatch } from './projects/watch';
import type { CatalogState } from './runs/catalogs';
import { registerContact } from './runs/contactRoutes';
import type { RunHub } from './runs/hub';
import { registerRunHosts } from './runs/outcomes';
import type { RunQueue } from './runs/queue';
import { registerQueue } from './runs/queueRoutes';
import { registerRelaunch } from './runs/relaunch';
import { registerRuns } from './runs/routes';
import { runDevices, runWanted } from './runs/runDevices';
import { registerStepping, type Stepper } from './runs/stepping';
import { NO_QUEUE, ScenarioChecks } from './scenarios/checks';
import { registerScenarios } from './scenarios/routes';
import { registerSchedules } from './schedules/routes';
import type { Schedules } from './schedules/schedules';
import { registerSearch } from './search/routes';
import type { MasterKey } from './secrets/masterKey';
import { registerSecretProviders } from './secrets/providers/routes';
import { registerCredentials } from './secrets/routes';
import { registerSettings } from './settings/routes';
import type { ServerSettings } from './settings/settings';
import { registerStreams } from './stream/routes';
import type { Streamer } from './stream/streamer';
import { type CertificateDeps, registerCertificate } from './tls/routes';
import { webHandler } from './web';
import type { WorkerJobs } from './workers/jobs';
import { WorkerRegistry } from './workers/registry';
import { registerWorkers } from './workers/routes';

export interface AppDeps {
  log: Logger;
  database: Database;
  /** This installation's id (db/settings.ts). */
  instance: string;
  /** The certificate and key to speak HTTPS with; without them the server speaks plain HTTP. */
  https?: { cert: string; key: string };
  /**
   * Proxies whose word is taken for who asked (X-Forwarded-For) and over what
   * (X-Forwarded-Proto): only for a server behind a proxy that does HTTPS.
   */
  trustedProxies?: string[];
  /** Mark the session cookie for HTTPS only. Default: when the server speaks HTTPS itself. */
  secureCookies?: boolean;
  /** Workspaces and projects: the mirrors and what keeps them up to date. */
  projects?: Omit<ProjectDeps, 'db'>;
  /** The runs and their queue. */
  runs?: RunQueue;
  /** Where a run's output is kept, when this server runs flows. */
  runOutput?: (runId: string) => string;
  /** What runs going here say while they go. */
  hub?: RunHub;
  /** AFS-177: drives the step-by-step runs going here (the executor). */
  stepper?: Stepper;
  /** AFS-177: how long a step-by-step run's pause may wait (AFS_RUN_STEP_TIMEOUT_MINUTES). */
  stepTimeoutMinutes?: number;
  /** The master key: with it the server keeps credentials. */
  masterKey?: MasterKey;
  /** The folder of the built web application (dist/web); without it there are no pages. */
  webDir?: string;
  /** AFS-419: how much HTML summaries may use in the pages (AFS_SUMMARY_HTML); unset: safe. */
  summaryHtml?: SummaryHtml;
  /** AFS-29: what tells people of what happens; without it nobody is told. */
  notifier?: Notifier;
  /** AFS-53: sends audit entries and runs to syslog and OpenTelemetry destinations. */
  streamer?: Streamer;
  /** The address people use for the server (AFS_PUBLIC_URL), for links in messages. */
  /** AFS-32: execution environments and their builds. */
  environments?: Environments;
  /** AFS-34: schedules of operations. */
  schedules?: Schedules;
  /** AFS-426: reads dynamic workspace inventories. */
  inventoryReads?: InventoryReads;
  /** The server certificate's store, for the certificate page and API (AFS-54). */
  certificate?: CertificateDeps;
  publicUrl?: string;
  /** AFS-348: the address runs call the server at (AFS_RUN_URL), when it is not the public one. */
  runUrl?: string;
  /** AFS-26: a dev run's bundle at most this many bytes, kept this many hours. */
  dev?: { maxBytes: number; keepHours: number };
  /** AFS-67: reads a launch's inventory in its image (the executor's probes). */
  inventory?: InventoryReader;
  /** AFS-76: the module catalog of an image (the server's default without one), and Rebuild. */
  catalog?: {
    get(image?: string): CatalogState;
    retry(image?: string): void;
    /** AFS-396: the docs an image's catalog was built from (ready catalogs only). */
    docs?(image: string): { name: string; version: string; path: string }[] | undefined;
    /** AFS-393: the roles of the image's collections, read in the image once. */
    roles?(image?: string): Promise<RoleInfo[]>;
  };
  /** AFS-31: tests: the directory a test plays, instead of real LDAP connections. */
  ldapConnect?: Connect;
  /** AFS-37: what /readyz checks beyond the database. */
  readiness?: Omit<ReadinessDeps, 'database' | 'log'>;
  /** AFS-37: /metrics, for whoever has the token (AFS_METRICS_TOKEN). */
  metrics?: Metrics;
  metricsToken?: string;
  /** AFS-328: the workers; without it, one on the database with this server's defaults. */
  workers?: WorkerRegistry;
  /** AFS-331: the job protocol for remote workers; without it they are given no job. */
  workerJobs?: WorkerJobs;
  /** AFS-45: scenario checks (serve.ts's, which check on push); without them, ones that do not. */
  scenarios?: ScenarioChecks;
  /**
   * AFS-200: the settings saved in the pages, and their page. Settings that change at once are
   * read from `deps` where they are used (serve.ts gives getters), never copied here.
   */
  settings?: ServerSettings;
}

export interface MetaReply extends ServerMeta {
  api: 'v1';
  instance: string;
  /** AFS-419: the summary HTML level the pages render with. */
  summaryHtml: SummaryHtml;
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const app = fastify({
    loggerInstance: deps.log,
    // A request that names no id gets one; it is on every log line of that request.
    requestIdHeader: 'x-request-id',
    // Bodies are small until a feature says otherwise (a git bundle, a certificate).
    bodyLimit: 1024 * 1024,
    // On shutdown: finish what is in flight, close the connections that are only kept alive.
    forceCloseConnections: 'idle',
    // A field a request has no business sending is refused, not quietly dropped: the sender
    // learns that it had no effect.
    // A debugger path item is a name or a list index: with one type only, index 0 arrives as
    // the text "0". Strict mode otherwise warns about such a schema at every start.
    ajv: { customOptions: { removeAdditional: false, allowUnionTypes: true } },
    // AFS-435: /api/v2 reaches the same routes as /api/v1 (api/versions.ts).
    rewriteUrl: (request: { url?: string; method?: string }) =>
      routedUrl(request.url ?? '/', request.method),
    ...(deps.https ? { https: deps.https } : {}),
    ...(deps.trustedProxies?.length ? { trustProxy: deps.trustedProxies } : {}),
    // The type of the instance differs with HTTPS; the rest of the server uses neither's own.
  } as Parameters<typeof fastify>[0]) as unknown as FastifyInstance;

  // A request that is being answered when the server is asked to close is answered in full. Its
  // connection would then be kept alive, and the close would wait for it until it timed out
  // (found by a test): once closing, each answer says the connection ends with it, and
  // connections with nothing on them are closed as answers go out.
  // AFS-37: every request is timed (before any route, so every route is).
  deps.metrics?.instrument(app);

  let closing = false;
  app.addHook('preClose', async () => {
    closing = true;
  });
  app.addHook('onSend', async (_request, reply) => {
    if (closing) reply.header('connection', 'close');
  });
  app.addHook('onResponse', async () => {
    if (closing) setImmediate(() => app.server.closeIdleConnections());
  });

  layouts.onFailure = (e) =>
    deps.log.warn({ err: e }, 'Steps of a flow without positions are shown in one column');
  // First: their hooks see every route. The catalog describes and scopes them, the audit log
  // records what they change.
  // AFS-435: before the catalog, so a route gone from v1 says where it went, not a refusal.
  registerV1Gate(app, { db: deps.database.db });
  registerV1Facade(app, { db: deps.database.db });
  registerCatalog(app, { db: deps.database.db });
  // After the catalog: a resent run start is answered only once its rights are checked again.
  const made = deps.runs;
  registerIdempotency(app, {
    db: deps.database.db,
    ...(made ? { run: (id: string) => made.get(id) } : {}),
  });
  // AFS-409: a person's home page and starred operations.
  registerPreferences(app, { db: deps.database.db });
  registerAudit(app, {
    db: deps.database.db,
    ...(deps.projects ? { git: deps.projects.git } : {}),
  });
  registerAuth(app, {
    db: deps.database.db,
    // Behind a proxy the server itself speaks plain HTTP, but people reach it over HTTPS.
    secureCookies: deps.secureCookies ?? !!deps.https,
    ...(deps.masterKey
      ? {
          oidc: {
            key: deps.masterKey,
            log: deps.log,
            get publicUrl() {
              return deps.publicUrl;
            },
          },
          // AFS-31: directories, with the server's own connections unless a test plays one.
          ldap: new LdapSignIn({
            db: deps.database.db,
            key: deps.masterKey,
            log: deps.log,
            ...(deps.ldapConnect ? { connect: deps.ldapConnect } : {}),
          }),
        }
      : {}),
  });

  if (deps.projects) {
    // AFS-75: one watcher of the projects' branches for every event stream of this server.
    const watch = deps.projects.watch ?? new ProjectWatch(deps.database.db, deps.log);
    app.addHook('onClose', async () => watch.stop());
    // AFS-79: one library for its routes and for the flows' checks.
    const library = new Library({ db: deps.database.db, git: deps.projects.git });
    // AFS-183: the repository's variables for the canvas (where a value comes from), kept per
    // commit; the launch form's origins of the inputs read them too. AFS-246: and the flow's
    // repository findings (a network module on hosts the inventory reaches locally).
    const vars = new VarIndexes(deps.projects.git);
    // AFS-45: scenario checks; without serve.ts's (tests), ones that read and simulate, and queue
    // their job only where there is a queue.
    const scenarios =
      deps.scenarios ??
      new ScenarioChecks({
        db: deps.database.db,
        git: deps.projects.git,
        queue: deps.runs ?? NO_QUEUE,
        log: deps.log,
        defaultImage: async () =>
          (
            await serverDefault(
              deps.database.db,
              deps.environments?.configuredImage ?? DEFAULT_EE_IMAGE,
            )
          ).image,
        onPush: () => false,
      });
    registerProjects(app, {
      db: deps.database.db,
      ...deps.projects,
      watch,
      library,
      vars,
      ...(deps.masterKey ? { masterKey: deps.masterKey } : {}),
      get publicUrl() {
        return deps.publicUrl;
      },
    });
    // AFS-78: the project's files in the pages.
    const { notifier: teller } = deps;
    const notLaunched = teller && {
      notLaunched: (told: NotLaunched) => teller.notLaunched(told),
    };
    registerFiles(app, { db: deps.database.db, ...deps.projects, ...notLaunched });
    registerVars(app, { db: deps.database.db, git: deps.projects.git, vars });
    // AFS-225: the project's inventory, read and changed with the designer's code.
    registerInventory(app, { db: deps.database.db, ...deps.projects });
    registerWorkspaceInventories(app, {
      git: deps.projects.git,
      db: deps.database.db,
      inventories: new WorkspaceInventories(deps.database.db, deps.inventoryReads),
      ...(deps.inventoryReads ? { reads: deps.inventoryReads } : {}),
    });
    // AFS-123: the project's history: its commits, one commit's files, a flow at a commit.
    registerHistory(app, { db: deps.database.db, git: deps.projects.git });
    // AFS-45: a flow's scenario checks, per commit; a check asked for by hand.
    registerScenarios(app, { db: deps.database.db, git: deps.projects.git, scenarios });
    // AFS-79: the flow library: library projects' subflows, offered to every project.
    registerLibrary(app, { db: deps.database.db, git: deps.projects.git, library });
    // AFS-76: flows edited in the pages, together.
    const drafts = new Drafts({
      db: deps.database.db,
      git: deps.projects.git,
      sync: deps.projects.sync,
      log: deps.log,
    });
    registerDrafts(app, {
      db: deps.database.db,
      ...(deps.catalog ? { catalog: deps.catalog } : {}),
      roles: new RepoRoles(deps.projects.git),
      files: deps.projects.git,
      git: deps.projects.git,
      drafts,
    });
    // AFS-202: a subflow of a draft saved to a library project, and made the library's copy.
    registerLibrarySave(app, {
      db: deps.database.db,
      git: deps.projects.git,
      sync: deps.projects.sync,
      drafts,
    });
    // AFS-126: an empty flow starts from a sample, a playbook or an AWX template.
    registerStartFrom(app, {
      db: deps.database.db,
      drafts,
      git: deps.projects.git,
      ...(deps.masterKey ? { key: deps.masterKey } : {}),
    });
    registerGit(app, { db: deps.database.db, ...deps.projects });
    registerLaunch(app, {
      db: deps.database.db,
      git: deps.projects.git,
      sync: deps.projects.sync,
      ...(deps.runs ? { queue: deps.runs } : {}),
      ...(deps.dev ? { dev: deps.dev } : {}),
      ...(deps.inventory ? { inventory: deps.inventory } : {}),
      ...(deps.inventoryReads ? { inventoryReads: deps.inventoryReads } : {}),
      scenarios,
      get stepTimeoutMinutes() {
        return deps.stepTimeoutMinutes;
      },
      vars,
    });
    if (deps.runs) {
      const { git } = deps.projects;
      // AFS-515: how far a lost run got is read against its flow, wherever it is said.
      deps.runs.flowOf = async (run) =>
        (await flowAt(git, run.project, run.commit, run.flow.file)).doc;
      deps.runs.devicesOf = (run) => runDevices({ db: deps.database.db, vars }, run);
      deps.runs.wantedOf = (run, limitHosts) =>
        runWanted({ db: deps.database.db, vars }, run, limitHosts);
    }
    // AFS-214, AFS-240: Run again, of some hosts, step by step: through the launch's checks.
    if (deps.runs)
      registerRelaunch(app, {
        db: deps.database.db,
        git: deps.projects.git,
        sync: deps.projects.sync,
        queue: deps.runs,
        scenarios,
        get stepTimeoutMinutes() {
          return deps.stepTimeoutMinutes;
        },
      });
    // AFS-46: import AWX or AAP templates: flows on a new branch, configurations, schedules (off).
    registerAwxImport(app, {
      db: deps.database.db,
      git: deps.projects.git,
      sync: deps.projects.sync,
      ...(deps.masterKey ? { key: deps.masterKey } : {}),
      ...(deps.schedules ? { schedules: deps.schedules } : {}),
    });
    // AFS-217: from a playbook to the first check run in one press.
    registerFirstCheck(app, {
      db: deps.database.db,
      git: deps.projects.git,
      sync: deps.projects.sync,
      ...(deps.runs ? { queue: deps.runs } : {}),
      defaultImage: async () =>
        (
          await serverDefault(
            deps.database.db,
            deps.environments?.configuredImage ?? DEFAULT_EE_IMAGE,
          )
        ).image,
    });
    // AFS-213: one plain line per host of a run that ended.
    if (deps.runs) registerRunHosts(app, { git: deps.projects.git, queue: deps.runs });
    // AFS-175: actions: approved launches for people who do not read flows.
    registerActions(app, {
      db: deps.database.db,
      git: deps.projects.git,
      sync: deps.projects.sync,
      vars,
      ...(deps.runs ? { queue: deps.runs } : {}),
      ...(deps.hub ? { hub: deps.hub } : {}),
      scenarios,
      ...notLaunched,
    });
  }

  if (deps.projects) registerAccess(app, { db: deps.database.db });
  // AFS-24: agents, over MCP.
  if (deps.projects)
    registerMcp(app, {
      db: deps.database.db,
      git: deps.projects.git,
      get publicUrl() {
        return deps.publicUrl;
      },
    });
  if (deps.masterKey) {
    registerCredentials(app, { db: deps.database.db, key: deps.masterKey });
    // AFS-241: secret providers credentials read their secret parts from.
    registerSecretProviders(app, { db: deps.database.db, key: deps.masterKey });
  }
  if (deps.runs) {
    const notifier = deps.notifier;
    registerRuns(
      app,
      deps.runs,
      deps.runOutput,
      deps.hub,
      deps.database.db,
      notifier ? (run, gate) => notifier.approvalCancelled(run, gate) : undefined,
    );
    // AFS-332: Give up on an out-of-contact run.
    registerContact(app, {
      queue: deps.runs,
      db: deps.database.db,
      ...(deps.hub ? { hub: deps.hub } : {}),
    });
    // AFS-330: the queue view, and the workers and tags a configuration's targets name.
    registerQueue(app, { db: deps.database.db, queue: deps.runs });
    // AFS-177: Step, Continue, Pause, Stop; each person's pause points per flow.
    registerStepping(app, {
      queue: deps.runs,
      db: deps.database.db,
      ...(deps.hub ? { hub: deps.hub } : {}),
      ...(deps.stepper ? { stepper: deps.stepper } : {}),
      ...(notifier ? { gateClosed: (run, gate) => notifier.approvalCancelled(run, gate) } : {}),
      ...(deps.projects ? { git: deps.projects.git } : {}),
    });
    const approvals = registerApprovals(app, {
      db: deps.database.db,
      queue: deps.runs,
      ...(deps.hub ? { hub: deps.hub } : {}),
      ...(deps.projects ? { git: deps.projects.git } : {}),
      ...(notifier ? { decided: (run, gate) => notifier.approvalDecided(run, gate) } : {}),
    });
    // AFS-212: Home's inbox, what needs the person now.
    const certificate = deps.certificate?.store;
    registerInbox(app, {
      db: deps.database.db,
      queue: deps.runs,
      approvals,
      ...(deps.projects ? { git: deps.projects.git } : {}),
      ...(certificate ? { certificate: () => certificate.current()?.info } : {}),
      ...(deps.settings ? { settingsRefused: () => deps.settings?.refusedAtStart() ?? [] } : {}),
    });
  }
  if (deps.certificate) registerCertificate(app, deps.certificate);
  if (deps.projects) registerSearch(app, { db: deps.database.db, git: deps.projects.git });
  if (deps.environments)
    registerEnvironments(app, {
      db: deps.database.db,
      environments: deps.environments,
      ...(deps.catalog ? { catalog: deps.catalog } : {}),
    });
  if (deps.environments && deps.projects)
    registerFlowChecks(app, {
      db: deps.database.db,
      git: deps.projects.git,
      environments: deps.environments,
      galaxy: deps.environments.galaxy,
    });
  if (deps.schedules && deps.projects)
    registerSchedules(app, {
      schedules: deps.schedules,
      configs: new LaunchConfigs(deps.database.db, deps.projects.git),
    });
  if (deps.notifier && deps.masterKey)
    registerNotifications(app, {
      db: deps.database.db,
      key: deps.masterKey,
      notifier: deps.notifier,
      get publicUrl() {
        return deps.publicUrl;
      },
    });
  // AFS-53: event streaming's destinations.
  if (deps.masterKey)
    registerStreams(app, {
      db: deps.database.db,
      key: deps.masterKey,
      ...(deps.streamer ? { streamer: deps.streamer } : {}),
    });

  // AFS-328: workers, for administrators, and the worker's own registration and heartbeat.
  registerWorkers(app, {
    db: deps.database.db,
    registry:
      deps.workers ??
      new WorkerRegistry(deps.database.db, {
        version: serverMeta().version,
        // AFS-330: read where used: the queue's limits are getters on the settings.
        get builtInSlots() {
          return deps.runs?.limits.maxRuns ?? 4;
        },
      }),
    ...(deps.workerJobs ? { jobs: deps.workerJobs } : {}),
    ...(deps.readiness?.works ? { works: deps.readiness.works } : {}),
    ...(deps.runs ? { queue: deps.runs } : {}),
    // Read when asked: both are settings that change without a restart.
    address: () => ({ publicUrl: deps.publicUrl, runUrl: deps.runUrl }),
  });

  app.get('/healthz', { config: { open: 'anyone: it says only that it is up' } }, async () => ({
    status: 'ok',
  }));

  // AFS-37: check by check; why goes to the log, not to whoever asks (it can name hosts, files).
  app.get('/readyz', { config: { open: 'anyone: it says no reason' } }, async (_request, reply) => {
    const ready = await readiness({
      database: deps.database,
      ...(deps.readiness ?? {}),
      ...(deps.settings ? { restartNeeded: () => deps.settings?.restartNeeded() ?? [] } : {}),
      log: app.log,
    });
    return reply.code(ready.status === 'unavailable' ? 503 : 200).send(ready);
  });
  deps.metrics?.register(app, () => deps.metricsToken);
  registerSettings(app, deps.settings);

  app.get(
    '/api/v1/meta',
    async (): Promise<MetaReply> => ({
      ...serverMeta(),
      api: 'v1',
      instance: deps.instance,
      summaryHtml: deps.summaryHtml ?? 'safe',
    }),
  );

  // AFS-435 (ADR-0044 §1): which API versions this server speaks, at an address of none of them.
  app.get(
    '/api/meta',
    async (): Promise<ApiMeta & { instance: string; summaryHtml: SummaryHtml }> => ({
      ...apiMeta(),
      instance: deps.instance,
      // AFS-454: the pages read this meta; v2 has none of its own.
      summaryHtml: deps.summaryHtml ?? 'safe',
    }),
  );

  // Whatever is not the server's own address is the web application's: one of its files, or
  // one of its pages (which are all the same file).
  const web = deps.webDir ? webHandler(deps.webDir, () => deps.summaryHtml ?? 'safe') : undefined;
  if (deps.webDir && !web)
    app.log.warn({ folder: deps.webDir }, 'No built web application: the server has no pages');
  app.setNotFoundHandler((request, reply) => {
    // The address as sent: a v2 address was looked up as its v1 twin (AFS-435).
    const path = request.originalUrl.split('?')[0] ?? '';
    // AFS-408: an address of before 1.4 says where it went, before the pages get a say. Only v1
    // had them; under v2 they never were.
    const now = versionOf(path) === 'v2' ? undefined : movedTo(path);
    if (now)
      return reply.code(410).send(fromPage(request) ? reloadReply(now) : movedReply(path, now));
    return (
      web?.(request, reply) ??
      reply.code(404).send({ error: 'not_found', message: `Nothing at ${path}` })
    );
  });

  app.setErrorHandler(async (error: FastifyError, request, reply) => {
    if (error instanceof ChangedSince)
      return reply
        .code(409)
        .send({ error: 'changed_since', message: error.message, now: error.now });
    if (error instanceof RepoClosed)
      return reply
        .code(503)
        .header('retry-after', '30')
        .send({ error: 'unavailable', message: error.message, request: request.id });
    const status = error.statusCode && error.statusCode >= 400 ? error.statusCode : 500;
    if (status >= 500) request.log.error({ err: error }, 'The request failed');
    // AFS-523: nothing is wrong with the request, and it may go through soon.
    const outage = status >= 500 ? await outageWords(error, () => deps.database.ping()) : undefined;
    if (outage)
      return reply
        .code(503)
        .header('retry-after', '10')
        .send({ error: 'unavailable', message: outage, request: request.id });
    // What went wrong inside stays inside: a 500 says only that it happened, and which request.
    return reply.code(status).send(
      status >= 500
        ? { error: 'internal', message: 'The server could not do this', request: request.id }
        : error.validation
          ? { error: 'invalid', ...plainInvalid(error.validation) }
          : {
              error: error.code ?? (status === 409 ? 'conflict' : 'bad_request'),
              message: error.message,
            },
    );
  });

  return app;
}
