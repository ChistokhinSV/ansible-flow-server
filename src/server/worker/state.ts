// AFS-331 (ADR-0041 §1.3): what a worker keeps between starts, in its data folder: its id, its
// worker token (mode 0600) and the certificate fingerprints its server named. Nothing of a job.
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface WorkerState {
  /** The server the token is for (its origin): a token is never sent anywhere else. */
  server: string;
  id: string;
  name: string;
  token: string;
  /** Fingerprints the server's heartbeat named (normalized), kept for a certificate change. */
  pins?: string[];
}

const FILE = 'worker.json';

export function readState(dataDir: string): WorkerState | undefined {
  let text: string;
  try {
    text = readFileSync(join(dataDir, FILE), 'utf8');
  } catch {
    return undefined;
  }
  try {
    const s = JSON.parse(text) as Partial<WorkerState>;
    return s.server && s.id && s.token ? (s as WorkerState) : undefined;
  } catch {
    return undefined;
  }
}

/** Written beside and renamed: a stop halfway never leaves the worker without its token. */
export function writeState(dataDir: string, state: WorkerState): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const temp = join(dataDir, `${FILE}.new`);
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  // A file made before under a looser umask keeps its mode on rename: set it again.
  chmodSync(temp, 0o600);
  renameSync(temp, join(dataDir, FILE));
}
