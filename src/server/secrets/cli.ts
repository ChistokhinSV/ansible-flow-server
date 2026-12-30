// The secrets commands, for whoever administers the machine the server runs on.
//   secrets status    which master key the server has, and whether the stored secrets open with it
//   secrets rotate    make a new master key and seal everything again with it
// Stop the server before `rotate`: a running server keeps the old key in memory.
import { existsSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';
import { CertificateStore } from '../tls/store';
import { checkKey, rotate } from './credentials';
import { SealError } from './crypto';
import {
  type KeySettings,
  keyId,
  loadMasterKey,
  type MasterKey,
  MasterKeyError,
  newKey,
  writeKeyFile,
} from './masterKey';

const USAGE = 'Use: secrets status | secrets rotate';

export async function secretsCommand(
  db: Kysely<Schema>,
  settings: KeySettings,
  args: string[],
  print: (line: string) => void = console.log,
): Promise<number> {
  const [command] = args;
  if (command !== 'status' && command !== 'rotate') {
    print(USAGE);
    return 2;
  }
  let key: MasterKey;
  try {
    key = loadMasterKey(settings, false);
  } catch (e) {
    if (!(e instanceof MasterKeyError)) throw e;
    print(e.message);
    return 1;
  }
  const where = key.source === 'env' ? 'the setting AFS_MASTER_KEY' : `the file ${key.file}`;
  const count = await db
    .selectFrom('credential')
    .select((eb) => eb.fn.countAll().as('n'))
    .executeTakeFirstOrThrow();
  try {
    await checkKey(db, key);
  } catch (e) {
    if (!(e instanceof SealError)) throw e;
    print(`The master key ${key.id} (from ${where}) is not the one the stored secrets need.`);
    print(e.message);
    if (key.file && existsSync(`${key.file}.new`))
      print(
        `A rotation was cut off here: the key they need is most likely in ${key.file}.new. Keep the present file under another name and put that one in its place.`,
      );
    return 1;
  }
  if (command === 'status') {
    print(`Master key ${key.id}, from ${where}.`);
    print(`${Number(count.n)} stored credential(s) open with it.`);
    return 0;
  }

  const next = newKey();
  const to: MasterKey = { key: next, id: keyId(next), source: key.source, file: key.file };
  // What could stop the rotation is found before anything takes the new key.
  let certificates: ReturnType<CertificateStore['reseal']>;
  try {
    certificates = new CertificateStore(join(settings.dataDir, 'tls'), key).reseal(to);
  } catch (e) {
    print(`Nothing was changed: the master key is still ${key.id}. ${(e as Error).message}`);
    print(
      'If it is a key of the previous certificate or of an unanswered request, and you do not need that, move its .sealed file out of the tls folder. If it is the key in use, install the certificate again with its key.',
    );
    return 1;
  }
  // Nor is there a moment when a database could need a key that is nowhere: a new key goes to its
  // file, or to whoever runs this, before the database takes it. The old one stays beside it.
  const pending = key.file ? `${key.file}.new` : undefined;
  if (pending) {
    rmSync(pending, { force: true });
    writeKeyFile(pending, next);
  } else {
    // The key lives in the settings: the server cannot change them.
    print(`The new master key ${to.id}. Keep it, and the old one, until this command has ended:`);
    print(next.toString('base64'));
  }
  let sealed: number;
  try {
    sealed = await rotate(db, key, to);
  } catch (e) {
    // It may be the answer that was lost, not the change: which key the database has is asked.
    const changed = await checkKey(db, to).then(
      () => true,
      (why) => (why instanceof SealError ? false : undefined),
    );
    if (changed !== true) {
      if (changed === false) certificates.drop();
      print(
        changed === false
          ? `Nothing was changed: the master key is still ${key.id}.`
          : `It is not known whether the database took the new key. Keep both, ${key.id} and ${to.id}${pending ? ` (${pending})` : ''}; "secrets status" says whether the server has the right one.`,
      );
      throw e;
    }
    sealed = 0;
  }
  if (key.file && pending) {
    const old = `${key.file}.${key.id}.old`;
    if (existsSync(old)) rmSync(old);
    renameSync(key.file, old);
    renameSync(pending, key.file);
  }
  let left = '';
  try {
    certificates.finish();
  } catch (e) {
    left = (e as Error).message;
  }
  print(
    sealed
      ? `${sealed} credential(s) sealed again with the new master key ${to.id}.`
      : `Everything is sealed with the new master key ${to.id}.`,
  );
  if (left)
    print(
      `The certificate keys could not be put in place (${left}). The server reads them from the .rotated files in the tls folder: leave these there.`,
    );
  else if (certificates.count) print(`${certificates.count} certificate key(s) sealed again.`);
  if (key.file)
    print(
      `The key is in ${key.file}; the old one is kept as ${key.file}.${key.id}.old until you remove it.`,
    );
  else {
    print('Set AFS_MASTER_KEY to this value before the server starts again:');
    print(next.toString('base64'));
  }
  return 0;
}
