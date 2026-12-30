// `backup` and `restore` (AFS-37) on the command line:
//   backup <file.tar.gz> [--with-key] [--allow-broken]   while the server runs
//   restore <file.tar.gz> [--force] [--allow-broken]     with the server stopped
import { userInfo } from 'node:os';
import { resolve } from 'node:path';
import { recordAudit } from '../audit/store';
import type { Config } from '../config';
import { openDatabase } from '../db/database';
import { BackupError, backup, restore } from './backup';

const osUser = () => {
  try {
    return userInfo().username;
  } catch {
    return 'unknown';
  }
};

async function audit(config: Config, action: string, detail: Record<string, unknown>) {
  const database = openDatabase(config.database);
  try {
    await recordAudit(database.db, {
      actor: null,
      source: 'cli',
      action,
      object: { type: 'server' },
      result: 'ok',
      detail: { ...detail, osUser: osUser() },
    });
  } catch (e) {
    console.error(`The audit log could not be written: ${(e as Error).message}`);
  } finally {
    await database.close().catch(() => undefined);
  }
}

const USAGE = {
  backup: 'backup <file.tar.gz> [--with-key] [--allow-broken]',
  restore: 'restore <file.tar.gz> [--force] [--allow-broken]',
};

export async function opsCommand(
  config: Config,
  command: 'backup' | 'restore',
  args: string[],
): Promise<number> {
  const file = args.find((a) => !a.startsWith('--'));
  const flags = new Set(args.filter((a) => a.startsWith('--')));
  const allowed = [command === 'backup' ? '--with-key' : '--force', '--allow-broken'];
  const odd = [...flags].find((f) => !allowed.includes(f));
  if (!file || odd) {
    console.error(`${odd ? `Unknown option ${odd}. ` : ''}Use: ${USAGE[command]}`);
    return 2;
  }
  const path = resolve(file);
  try {
    if (command === 'backup') {
      const { manifest } = await backup(config, path, {
        withKey: flags.has('--with-key'),
        allowBroken: flags.has('--allow-broken'),
      });
      const rows = manifest.tables.reduce((n, t) => n + t.rows, 0);
      console.log(`Backup written: ${path}`);
      console.log(
        `  ${manifest.database} database, ${rows} rows in ${manifest.tables.length} tables; folders: ${manifest.folders.join(', ') || 'none'}`,
      );
      for (const text of manifest.broken ?? [])
        console.log(`  NOT WHOLE in it, as on this server: ${text}`);
      if (manifest.withKey)
        console.log(
          '  It holds the master key: keep it as safely as every credential it can open.',
        );
      else if (manifest.keyId)
        console.log(
          `  The master key (${manifest.keyId}) is not in it: keep a copy of the key apart; without it the credentials cannot be read after a restore.`,
        );
      await audit(config, 'server.backup', {
        file: path,
        withKey: manifest.withKey,
        rows,
        ...(manifest.broken ? { broken: manifest.broken } : {}),
      });
      return 0;
    }
    const result = await restore(config, path, {
      force: flags.has('--force'),
      allowBroken: flags.has('--allow-broken'),
    });
    console.log(`Restored ${path}`);
    console.log(
      `  made ${result.manifest.createdAt} by server ${result.manifest.server} on ${result.manifest.database}; ${result.rows} rows into ${config.database.kind}`,
    );
    if (result.migrated.length)
      console.log(`  then brought up to this server: ${result.migrated.length} database changes`);
    for (const text of result.broken) console.log(`  NOT WHOLE in the backup: ${text}`);
    if (result.unheld)
      console.log(
        `  Whether a server runs on ${config.dataDir} could not be told here (${result.unheld}): if one does, stop it now`,
      );
    if (result.keyFile) console.log(`  master key written to ${result.keyFile}`);
    console.log(
      '  At its first start the server runs nothing the backup had under way: runs that had not ended become lost, one-time schedules whose time has passed are turned off, and repeating schedules go on from their next time.',
    );
    await audit(config, 'server.restore', {
      file: path,
      from: result.manifest.createdAt,
      rows: result.rows,
      ...(result.broken.length ? { broken: result.broken } : {}),
    });
    return 0;
  } catch (e) {
    console.error(
      e instanceof BackupError ? e.message : `The ${command} failed: ${(e as Error).message}`,
    );
    return 1;
  }
}
