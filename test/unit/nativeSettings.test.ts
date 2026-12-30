// AFS-567: the native install's command has the settings the service has. What is expected here is
// what systemd 255 gave a unit with this EnvironmentFile.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const native = resolve('deploy/native');
const reader = join(native, 'env-file.cjs');
const root = mkdtempSync(join(tmpdir(), 'afs-native-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const URL = 'postgres://flows:p&ss$HOME`id`@db.example.net:5432/flows?sslmode=require&x=1 #y';
const FILE = String.raw`# a comment
; another
AFS_DATABASE_URL=${URL}
 A1 = "two words" tail  
A2='sin\gle "q" $X'
A3="d\"q \$X \n \\ \`k\`"
A4=a\ b\
c\&d\  
A5="multi
line"
export A6=x
A7=
A8=it's "fine"
A9=a;b|c(d)
1X=bad
noequals
A10="a"'b'c
# trailing \
A11=after
A11=again
A12="open`;
const WANTED: Record<string, string> = {
  AFS_DATABASE_URL: URL,
  A1: 'two wordstail',
  A2: 'sin\\gle "q" $X',
  A3: 'd"q $X \\n \\ `k`',
  A4: 'a bc&d ',
  A5: 'multi\nline',
  A7: '',
  A8: 'it\'s "fine"',
  A9: 'a;b|c(d)',
  A10: 'abc',
  A11: 'again',
  A12: 'open',
};

const write = (name: string, content: string | Buffer) => {
  const file = join(root, name);
  writeFileSync(file, content);
  return file;
};
const read = (...args: string[]) =>
  spawnSync(process.execPath, [reader, ...args], { encoding: 'utf8' });

describe('the settings of a native install', () => {
  it('are read as systemd reads them', () => {
    const file = write('afs.env', FILE);
    for (const [name, value] of Object.entries(WANTED))
      expect(read(file, name).stdout, name).toBe(value);
    const all = read(file);
    expect(all.stdout.match(/^export \w+=/gm)).toHaveLength(Object.keys(WANTED).length);
    // What the service does not take is named by its line, never by its text.
    expect(all.stderr.match(/line \d+/g)).toEqual(['line 11', 'line 15', 'line 16', 'line 18']);
    expect(all.stderr).not.toContain('noequals');
  });

  it('are refused where the service would not start', () => {
    const bad = read(write('bad.env', Buffer.from([0x41, 0x3d, 0xff, 0x0a])));
    expect(bad).toMatchObject({ status: 1, stdout: '' });
    expect(bad.stderr).toMatch(/is not UTF-8/);
    expect(read(join(root, 'none.env')).status).toBe(1);
  });

  // It is a script for Linux: another system's shell may have another name for the user.
  it.skipIf(process.platform === 'win32')('are the ones the command gives the server', () => {
    const prefix = join(root, 'opt');
    mkdirSync(join(prefix, 'current/node/bin'), { recursive: true });
    mkdirSync(join(prefix, 'current/app/dist'), { recursive: true });
    writeFileSync(
      join(prefix, 'current/node/bin/node'),
      `#!/bin/sh\nexec '${process.execPath}' "$@"\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(prefix, 'current/app/dist/server.js'),
      'process.stdout.write(JSON.stringify([process.env, process.argv.slice(2)]))',
    );
    writeFileSync(join(prefix, 'env-file.cjs'), readFileSync(reader));
    const file = write('wrapper.env', `AFS_DATA_DIR='${root}'\n${FILE}`);
    const user = execFileSync('id', ['-un'], { encoding: 'utf8' }).trim();
    const command = write(
      'ansible-flow-server',
      readFileSync(join(native, 'ansible-flow-server'), 'utf8')
        .replace('@PREFIX@', prefix)
        .replace('@USER@', user)
        .replace('/etc/ansible-flow-server/afs.env', file),
    );
    const run = () => spawnSync('sh', [command, 'user', 'add', 'dana smith'], { encoding: 'utf8' });
    const [env, args] = JSON.parse(run().stdout);
    expect(env).toMatchObject(WANTED);
    expect(args).toEqual(['user', 'add', 'dana smith']);
    // A file that cannot be read: the server's command does not begin with other settings.
    writeFileSync(file, Buffer.from([0x41, 0x3d, 0xff, 0x0a]));
    expect(run()).toMatchObject({ status: 1, stdout: '' });
  });
});
