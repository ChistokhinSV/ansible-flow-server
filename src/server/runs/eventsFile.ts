// The events a run's engine writes into its folder (events.jsonl). The engine takes out the secrets
// it knows; an older one does not know the values of environment credentials and of secret
// providers. So while a run goes, what must not be read is kept beside its events, sealed with the
// master key, and every reader masks with it, also after a server that went away. When the run has
// ended the file itself is written again without the values.
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { REDACTED } from '@ansible-flow/core/run/redact';
import { open, seal } from '../secrets/crypto';
import type { MasterKey } from '../secrets/masterKey';
import { hide } from './hide';
import { maskEvents } from './hideRun';

const EVENTS = 'events.jsonl';
const SEALED = 'hidden.sealed';
const context = (run: string) => `run-events:${run}`;

const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT';

/** What a reader of this run's folder must not show, from now on. */
export async function guardEvents(
  key: MasterKey,
  run: string,
  dir: string,
  hidden: readonly string[],
): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, SEALED), seal(key, JSON.stringify(hidden), context(run)), {
    mode: 0o600,
  });
}

/** The values kept beside the events; `unknown` when they are there and cannot be read. */
async function kept(key: MasterKey, run: string, dir: string): Promise<string[] | 'unknown'> {
  try {
    return JSON.parse(open(key, await readFile(join(dir, SEALED), 'utf8'), context(run)));
  } catch (e) {
    return missing(e) ? [] : 'unknown';
  }
}

/** The events of a run's folder without its secrets; empty when there are none. */
export async function readEvents(
  key: MasterKey,
  run: string,
  dir: string,
  more: readonly string[] = [],
): Promise<string> {
  // The values first: a run that ends in between takes them away, and has its events clean.
  let values = await kept(key, run, dir);
  const text = await readFile(join(dir, EVENTS), 'utf8').catch(() => '');
  if (!text) return '';
  // It may have started in between.
  if (values !== 'unknown' && !values.length) values = await kept(key, run, dir);
  if (values === 'unknown') return maskEvents(text, () => REDACTED);
  const all = [...values, ...more];
  return all.length ? maskEvents(text, (t) => hide(t, all)) : text;
}

/** The run is over here: its events are written again without the values, and those go. */
export async function settleEvents(key: MasterKey, run: string, dir: string): Promise<void> {
  const values = await kept(key, run, dir);
  // Left as they are, and masked for whoever reads them.
  if (values === 'unknown') return;
  const file = join(dir, EVENTS);
  const text = await readFile(file, 'utf8').catch((e) => {
    if (missing(e)) return undefined;
    throw e;
  });
  if (text !== undefined && values.length) {
    const clean = maskEvents(text, (t) => hide(t, values));
    if (clean !== text) {
      await writeFile(`${file}.new`, clean, { mode: 0o600 });
      await rename(`${file}.new`, file);
    }
  }
  await rm(join(dir, SEALED), { force: true });
}
