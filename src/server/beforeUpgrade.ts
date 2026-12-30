// AFS-567: what refuses a start is looked at before the first change to the database: once it is
// changed, the version before does not start on it any more, and a mistyped master key would have
// cost the way back. Asked under the lock of the changes, of a database of any earlier version:
// only tables it has are read, and nothing is written there.
import { accessSync, chmodSync, constants, existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSecureContext } from 'node:tls';
import type { Kysely } from 'kysely';
import type { Config } from './config';
import type { Schema } from './db/schema';
import { keyIsRight } from './secrets/credentials';
import { SealError } from './secrets/crypto';
import { loadMasterKey, type MasterKey, NoMasterKeyYet } from './secrets/masterKey';
import { type Env, ServerSettings, type StartProbe } from './settings/settings';
import { CertificateStore } from './tls/store';

type Db = Kysely<Schema>;

/** The changes that made the tables read here. */
const SETTINGS_SINCE = '0001_setting';
const SAVED_SINCE = '0046_server_setting';

export const wrongKey = (e: SealError) =>
  `The master key is not the one this database's secrets were sealed with. ${e.message}. Give the server the right key (AFS_MASTER_KEY or AFS_MASTER_KEY_FILE).`;

/** The server's key, when it has one: that it opens what the database keeps. None is made here. */
export async function checkKeyBefore(
  config: Config,
  db: Db,
  applied: readonly string[],
): Promise<MasterKey | undefined> {
  let key: MasterKey | undefined;
  try {
    key = loadMasterKey(config, false);
  } catch (e) {
    if (!(e instanceof NoMasterKeyYet)) throw e;
  }
  if (!applied.includes(SETTINGS_SINCE)) return key;
  try {
    if ((await keyIsRight(db, key)) === 'no key')
      throw new Error(
        `This database's secrets were sealed with a master key, and the server has none (${config.dataDir} has no key file). Give it that key (AFS_MASTER_KEY or AFS_MASTER_KEY_FILE), or the data folder of the server the database is of.`,
      );
  } catch (e) {
    throw e instanceof SealError ? new Error(wrongKey(e)) : e;
  }
  return key;
}

/** Everything else a start would be refused for after the changes, as far as it can be known. */
export async function checkStartBefore(
  given: Config,
  env: Env,
  db: Db,
  applied: readonly string[],
  probe: StartProbe,
): Promise<void> {
  const key = await checkKeyBefore(given, db, applied);
  // The settings saved in the pages (since 1.4) have their say in the ports and the authorities.
  const saved = applied.includes(SAVED_SINCE)
    ? await ServerSettings.asSaved(db, env, given)
    : { config: given, waiting: [] as string[] };
  const { config, waiting } = saved;
  const https = config.tls === 'on';
  for (const names of [
    ['AFS_PORT', 'AFS_HOST'],
    ...(https ? [['AFS_HTTP_PORT', 'AFS_HOST']] : []),
    ['AFS_CA_FILE'],
  ]) {
    // One saved for this start is looked at when it is put in use, with the one before to go on.
    if (names.some((n) => waiting.includes(n))) continue;
    const why = await probe(names[0] as string, config);
    if (why) throw new Error(`${why} (${names[0]})`);
  }
  canWrite(config);
  if (!https) return;
  const pair = new CertificateStore(join(config.dataDir, 'tls'), key).current();
  if (pair)
    try {
      createSecureContext({ cert: pair.certificate, key: pair.key });
    } catch (e) {
      throw new Error(`The server's certificate cannot be used: ${(e as Error).message}`);
    }
}

/** The folders and files every start writes. */
function canWrite(config: Config): void {
  const { dataDir } = config;
  const hook = join(dataDir, 'repos', 'hooks', 'pre-receive');
  const places = [
    dataDir,
    join(dataDir, 'repos'),
    join(dataDir, 'repos', 'hooks'),
    hook,
    ...(config.caFile ? [join(dataDir, 'repos', 'ca-bundle.pem')] : []),
    ...(config.tls === 'on' ? [join(dataDir, 'tls')] : []),
  ];
  let at = dataDir;
  try {
    for (const place of places) {
      at = place;
      if (existsSync(place)) accessSync(place, constants.R_OK | constants.W_OK);
    }
    // Its mode is set at every start, which only its owner may do.
    at = hook;
    if (existsSync(hook)) chmodSync(hook, 0o755);
    at = dataDir;
    const trial = join(dataDir, '.can-write');
    writeFileSync(trial, 'x');
    rmSync(trial, { force: true });
  } catch (e) {
    throw new Error(
      `The server cannot write ${at} (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}): give the account it runs as the data folder (AFS_DATA_DIR) with all in it`,
    );
  }
}
