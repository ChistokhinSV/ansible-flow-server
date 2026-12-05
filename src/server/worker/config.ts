// AFS-331 (ADR-0041 §1.3, §1.4): `afs worker`'s settings, from its environment. The names are the
// ones the Workers page prints in its `docker run` command; nothing else is required.
import { isAbsolute, resolve } from 'node:path';
import { LOG_LEVELS, type LogLevel } from '../config';

export interface WorkerConfig {
  /** The server, `https://…` (plain `http://` only to localhost, for tests). */
  serverUrl: URL;
  /** `afsr_…`: spent at the first start; not needed once the worker has its token. */
  registrationToken?: string;
  /** The server certificate's SHA-256, normalized (64 hex digits, lower case). */
  fingerprint?: string;
  /** A PEM bundle of private authorities, trusted besides the system's. */
  caFile?: string;
  /** The worker's state: its token and the snapshot cache (never secrets that outlive a job). */
  dataDir: string;
  /** The data folder as the engine's machine sees it, when it cannot be found by itself. */
  engineDataDir?: string;
  cacheBytes: number;
  spoolBytes: number;
  engine: 'docker' | 'podman' | 'auto';
  log: { level: LogLevel; format: 'text' | 'json' };
}

export class WorkerConfigError extends Error {}

const LEVELS: readonly string[] = LOG_LEVELS;

/** `sha256:4F:9A:…`, `4f9a…` or `4F 9A …` as 64 lower-case hex digits; undefined when it is not one. */
export function normalFingerprint(text: string): string | undefined {
  const hex = text
    .trim()
    .replace(/^sha-?256[:=]?/i, '')
    .replace(/[\s:]/g, '')
    .toLowerCase();
  return /^[0-9a-f]{64}$/.test(hex) ? hex : undefined;
}

export function loadWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const text = (name: string) => {
    const v = env[name]?.trim();
    return v ? v : undefined;
  };
  const mb = (name: string, fallback: number, min: number) => {
    const v = text(name);
    if (v === undefined) return fallback * 1024 * 1024;
    const n = Number(v);
    if (!Number.isInteger(n) || n < min)
      throw new WorkerConfigError(
        `${name} is "${v}": a whole number of megabytes, at least ${min}`,
      );
    return n * 1024 * 1024;
  };

  const address = text('AFS_SERVER_URL');
  if (!address)
    throw new WorkerConfigError(
      'AFS_SERVER_URL is not set: the address of the server, e.g. https://flows.example.com:8443',
    );
  let serverUrl: URL;
  try {
    serverUrl = new URL(address);
  } catch {
    throw new WorkerConfigError(`AFS_SERVER_URL is "${address}": not an address`);
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(serverUrl.hostname);
  if (serverUrl.protocol !== 'https:' && !(serverUrl.protocol === 'http:' && local))
    throw new WorkerConfigError(
      `AFS_SERVER_URL is "${address}": a worker speaks HTTPS to its server (plain HTTP only to localhost)`,
    );
  if (serverUrl.username || serverUrl.password)
    throw new WorkerConfigError('AFS_SERVER_URL must not carry a user or password');

  const pin = text('AFS_SERVER_FINGERPRINT');
  const fingerprint = pin ? normalFingerprint(pin) : undefined;
  if (pin && !fingerprint)
    throw new WorkerConfigError(
      "AFS_SERVER_FINGERPRINT is not a SHA-256 fingerprint: copy it from the server's Workers page",
    );

  const engineDataDir = text('AFS_ENGINE_DATA_DIR');
  if (engineDataDir && !engineDataDir.startsWith('/'))
    throw new WorkerConfigError(
      `AFS_ENGINE_DATA_DIR is "${engineDataDir}": an absolute path on the engine's machine`,
    );
  const engine = (text('AFS_CONTAINER_ENGINE') ?? 'auto').toLowerCase();
  if (!['docker', 'podman', 'auto'].includes(engine))
    throw new WorkerConfigError(`AFS_CONTAINER_ENGINE is "${engine}": docker, podman or auto`);
  const level = (text('AFS_LOG_LEVEL') ?? 'info').toLowerCase();
  if (!LEVELS.includes(level))
    throw new WorkerConfigError(`AFS_LOG_LEVEL is "${level}": one of ${LEVELS.join(', ')}`);
  const format = (text('AFS_LOG_FORMAT') ?? 'text').toLowerCase();
  if (format !== 'text' && format !== 'json')
    throw new WorkerConfigError(`AFS_LOG_FORMAT is "${format}": text or json`);
  const dataDir = text('AFS_WORKER_DATA_DIR') ?? '/data';
  const caFile = text('AFS_CA_FILE');

  return {
    serverUrl,
    ...(text('AFS_REGISTRATION_TOKEN')
      ? { registrationToken: text('AFS_REGISTRATION_TOKEN') }
      : {}),
    ...(fingerprint ? { fingerprint } : {}),
    ...(caFile ? { caFile: resolve(caFile) } : {}),
    dataDir: isAbsolute(dataDir) ? dataDir : resolve(dataDir),
    ...(engineDataDir ? { engineDataDir: engineDataDir.replace(/\/+$/, '') } : {}),
    cacheBytes: mb('AFS_WORKER_CACHE_MB', 2048, 0),
    spoolBytes: mb('AFS_WORKER_SPOOL_MB', 500, 10),
    engine: engine as WorkerConfig['engine'],
    log: { level: level as LogLevel, format },
  };
}
