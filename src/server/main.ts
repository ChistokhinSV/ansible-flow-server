// The server's entry.
//   node dist/server.js                 start the server
//   node dist/server.js check <flows>   read flow files and say what they are (no server)
//   node dist/server.js cert <command>  the server's certificate (tls/cli.ts)
//   node dist/server.js user <command>  the people who sign in (auth/cli.ts)
//   node dist/server.js worker          a worker of another server (worker/agent.ts, AFS-331)
import { existsSync, readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { auditCommand, changes } from './audit/cli';
import { userCommand } from './auth/cli';
import { checkKeyBefore } from './beforeUpgrade';
import { type Config, ConfigError, loadConfig } from './config';
import { openDatabase } from './db/database';
import { type MigrateOptions, migrate } from './db/migrations';
import { isOutage } from './db/outage';
import { summarizeFlow } from './flows';
import { lastGuard } from './lastGuard';
import { createLogger } from './log';
import { serverMeta } from './meta';
import { opsCommand } from './ops/cli';
import { secretsCommand } from './secrets/cli';
import { type RunningServer, startServer } from './serve';
import { certCommand } from './tls/cli';
import { EXIT_REFUSED, WorkerAgent } from './worker/agent';
import { loadWorkerConfig, WorkerConfigError } from './worker/config';

/** How long a shutdown may take before the process ends anyway. */
const SHUTDOWN_MS = 15_000;

function checkFlows(files: string[]): number {
  const meta = serverMeta();
  console.log(
    `${meta.name} ${meta.version}, built on Ansible Flow Designer ${meta.designer.version}; reads flows up to format ${meta.designer.format}`,
  );
  let failed = false;
  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (e) {
      console.error(`${file}: ${(e as Error).message}`);
      failed = true;
      continue;
    }
    const flow = summarizeFlow(file, text);
    if (!flow.ok) {
      console.error(`${file}: ${flow.problem}`);
      failed = true;
    } else {
      console.log(
        `${file}: ${flow.name} (${flow.key} v${flow.version}, format ${flow.format}), ${flow.steps} steps, ${flow.errors} errors, ${flow.warnings} warnings`,
      );
    }
  }
  return failed ? 1 : 0;
}

/** The settings, from a .env file beside the server if there is one; the environment wins. */
function settings(): Config | undefined {
  const envFile = process.env.AFS_ENV_FILE ?? '.env';
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  try {
    return loadConfig();
  } catch (e) {
    console.error(e instanceof ConfigError ? e.message : e);
    process.exitCode = 2;
    return undefined;
  }
}

async function serve(config: Config): Promise<void> {
  const log = createLogger(config.log);
  // A slip in the background (the database going away, mostly) must not end the server: runs on
  // its own worker would be cut off half-way through a step on their devices.
  process.on('unhandledRejection', (e) =>
    log.error({ err: e }, 'Something went wrong in the background: the server goes on'),
  );
  let server: RunningServer | undefined;
  lastGuard(process, log, 'server', () => server?.stop('an unexpected error'), SHUTDOWN_MS);
  try {
    server = await startServer(config, log, { env: process.env });
  } catch (e) {
    // AFS-567: a driver's own words do not say what did not answer.
    const away = config.database.kind === 'postgres' && isOutage(e);
    log.fatal(
      { err: e },
      away
        ? 'The server could not start: its PostgreSQL database (AFS_DATABASE_URL) does not answer'
        : 'The server could not start',
    );
    process.exitCode = 1;
    return;
  }
  const stop = (signal: string) => {
    // A request or a connection that will not end must not keep the process: it ends anyway.
    const timer = setTimeout(() => {
      log.error({ after_ms: SHUTDOWN_MS }, 'Shutdown took too long: ending now');
      process.exit(1);
    }, SHUTDOWN_MS);
    timer.unref();
    server?.stop(signal).catch((e) => {
      log.error({ err: e }, 'Shutdown did not finish cleanly');
      process.exitCode = 1;
    });
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
}

/** AFS-567: a command of a new version upgrades the database too: never with another master key. */
const keyFirst = (config: Config): MigrateOptions => ({
  before: async (db, applied) => void (await checkKeyBefore(config, db as never, applied)),
});

/** A user command works on the database directly, with or without a server running. */
async function users(config: Config, args: string[]): Promise<number> {
  const database = openDatabase(config.database);
  try {
    await migrate(database.db as never, keyFirst(config));
    return await userCommand(database.db, args);
  } catch (e) {
    console.error(`The database could not be used: ${(e as Error).message}`);
    return 1;
  } finally {
    await database.close().catch(() => undefined);
  }
}

/** A secrets command works on the database and the key file directly: stop the server first. */
async function secrets(config: Config, args: string[]): Promise<number> {
  const database = openDatabase(config.database);
  try {
    await migrate(database.db as never, keyFirst(config));
    return await secretsCommand(database.db, config, args);
  } catch (e) {
    console.error(`The secrets could not be used: ${(e as Error).message}`);
    return 1;
  } finally {
    await database.close().catch(() => undefined);
  }
}

/** A command that changed something leaves its entry in the audit log. */
async function audited(config: Config, command: string, args: string[]): Promise<void> {
  const database = openDatabase(config.database);
  try {
    await migrate(database.db as never, keyFirst(config));
    let osUser = 'unknown';
    try {
      osUser = userInfo().username;
    } catch {}
    await auditCommand(database.db, command, args, Number(process.exitCode ?? 0), osUser);
  } catch (e) {
    console.error(`The audit log could not be written: ${(e as Error).message}`);
  } finally {
    await database.close().catch(() => undefined);
  }
}

/**
 * AFS-331: `worker`: runs jobs of the server at AFS_SERVER_URL. It has no database and no settings
 * of the server's: only its own environment (worker/config.ts).
 */
async function worker(): Promise<void> {
  const envFile = process.env.AFS_ENV_FILE ?? '.env';
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  let config: ReturnType<typeof loadWorkerConfig>;
  try {
    config = loadWorkerConfig();
  } catch (e) {
    console.error(e instanceof WorkerConfigError ? e.message : e);
    process.exitCode = 2;
    return;
  }
  const log = createLogger(config.log, { role: 'worker' });
  // AFS-472: a slip in the background (a full disk, mostly) must not end the worker: its runs
  // would be cut off half-way through a step on their devices.
  process.on('unhandledRejection', (e) =>
    log.error({ err: e }, 'Something went wrong in the background: the worker goes on'),
  );
  const agent = new WorkerAgent(config, log);
  lastGuard(process, log, 'worker', () => agent.stop(), SHUTDOWN_MS);
  try {
    await agent.start();
  } catch (e) {
    log.fatal({ err: e }, 'The worker could not start');
    await agent.stop(0).catch(() => undefined);
    process.exitCode = 1;
    return;
  }
  const stop = (signal: string) => {
    log.info({ signal }, 'The worker stops');
    const timer = setTimeout(() => process.exit(1), SHUTDOWN_MS);
    timer.unref();
    void agent.stop();
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
  const code = await agent.done;
  process.exitCode = code;
  if (code === EXIT_REFUSED) process.exit(code);
}

const [command, ...rest] = process.argv.slice(2);
if (command === 'check') process.exitCode = checkFlows(rest);
else if (command === 'worker') await worker();
else if (
  command === undefined ||
  command === 'cert' ||
  command === 'user' ||
  command === 'secrets' ||
  command === 'backup' ||
  command === 'restore'
) {
  const config = settings();
  if (config) {
    const args = [...rest];
    if (command === 'cert') process.exitCode = await certCommand(config, rest);
    else if (command === 'user') process.exitCode = await users(config, rest);
    else if (command === 'secrets') process.exitCode = await secrets(config, rest);
    else if (command === 'backup' || command === 'restore')
      process.exitCode = await opsCommand(config, command, rest);
    else await serve(config);
    if (command && changes(command, args)) await audited(config, command, args);
  }
} else {
  console.error(
    `Unknown command "${command}". Use no command to start the server, or: worker, check <flow files>, cert <command>, user <command>, secrets <command>, backup <file>, restore <file>`,
  );
  process.exitCode = 2;
}
