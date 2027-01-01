// AFS-466: localhost, which the server adds to the limit of a run that works on the controller,
// must never let in a device of that name. The check runs in the run's container before Ansible;
// here Ansible is played by a small program that answers from a listing (the real one's answers
// were compared by hand: groups, 127.0.0.1 and the implicit localhost).
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseFlow } from '@ansible-flow/core/flow/document';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import { runProcess } from '@ansible-flow/core/run/command';
import { afterAll, describe, expect, it } from 'vitest';
import { addsController, keeperLimit, withLimit } from '../../src/server/runs/limit';
import {
  type GuardFacts,
  guardHosts,
  needsKeeper,
  withGuard,
  writeGuard,
} from '../../src/server/runs/limitGuard';

/** No site packages: they are not needed, and slow to load on some machines. */
const BARE = ['-I', '-S'];
const python = ['python3', 'python'].find(
  (p) => spawnSync(p, [...BARE, '-c', 'import json'], { stdio: 'ignore' }).status === 0,
);
const dir = mkdtempSync(join(tmpdir(), 'afs-guard-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** `ansible-inventory --list` and `ansible --list-hosts` for groups of plain names. */
const FAKE = `import json, sys
args = sys.argv[1:]
inv = json.load(open(args[args.index("-i") + 1]))
if inv is None:
    sys.exit(1)
if "--list" in args:
    print("some warning Ansible printed first")
    print(json.dumps(inv))
    sys.exit(0)
hosts = set(inv["_meta"]["hostvars"])
def match(pattern):
    if pattern[0] == "@":
        pattern = ",".join(open(pattern[1:]).read().split())
    out = set()
    parts = [p for p in pattern.split(",") if p]
    if all(p[0] in "!&" for p in parts):
        out |= hosts
    for p in parts:
        if p[0] in "!&":
            continue
        if p == "all":
            out |= hosts
        elif p in inv and p != "_meta":
            out |= set(inv[p]["hosts"])
        elif p in hosts:
            out.add(p)
        elif p in ("localhost", "127.0.0.1", "::1"):
            # Ansible takes an entry of any of the names as its localhost, else its own.
            out |= (hosts & {"localhost", "127.0.0.1", "::1"}) or {"localhost"}
    # As Ansible: what a pattern leaves out comes after what it takes.
    for p in parts:
        if p[0] == "&":
            out &= match(p[1:])
    for p in parts:
        if p[0] == "!":
            out -= match(p[1:])
    return out
found = match(args[-1])
if "--limit" in args:
    found &= match(args[args.index("--limit") + 1])
    if not found:
        sys.exit(1)
print("  hosts (%d):" % len(found))
for h in sorted(found):
    print("    " + h)
`;

type Vars = Record<string, Record<string, string>>;
async function check(
  inventory: { groups?: Record<string, string[]>; vars: Vars } | null,
  facts: Pick<GuardFacts, 'limit' | 'hosts' | 'anywhere' | 'keeper'>,
) {
  writeFileSync(join(dir, 'fake.py'), FAKE);
  const listing = inventory && {
    _meta: { hostvars: inventory.vars },
    ...Object.fromEntries(
      Object.entries(inventory.groups ?? {}).map(([name, hosts]) => [name, { hosts }]),
    ),
  };
  writeFileSync(join(dir, 'inventory.json'), JSON.stringify(listing));
  const fake = [python as string, ...BARE, join(dir, 'fake.py')];
  await writeGuard(dir, {
    inventory: join(dir, 'inventory.json'),
    ...facts,
    tools: { ansible: fake, 'ansible-inventory': fake },
  });
  const got = spawnSync(python as string, [...BARE, join(dir, 'limit_guard.py')], {
    encoding: 'utf8',
  });
  expect(got.stderr).not.toContain('Traceback');
  return { starts: got.status === 0, said: got.stdout.trim() };
}

const DEVICE = { ansible_host: '192.0.2.50' };
const CONTROLLER = { ansible_connection: 'local' };

describe.skipIf(!python)(
  'the added localhost is only the controller (AFS-466)',
  { timeout: 60_000 },
  () => {
    it.each([
      [
        'a device named localhost',
        { web: ['fw-01', 'localhost'] },
        { localhost: DEVICE },
        'localhost',
      ],
      [
        'a device named 127.0.0.1',
        { web: ['fw-01', '127.0.0.1'] },
        { '127.0.0.1': DEVICE },
        '127.0.0.1',
      ],
      [
        'a group named localhost',
        { web: ['fw-01', 'fw-02'], localhost: ['fw-02'] },
        { 'fw-02': {} },
        'fw-02',
      ],
      [
        'the controller, where the steps run on it too',
        { web: ['fw-01', 'localhost'] },
        { localhost: CONTROLLER },
        'localhost',
      ],
    ])('does not start the run: %s', async (_name, groups, vars, host) => {
      const got = await check(
        { groups, vars: { 'fw-01': {}, ...(vars as unknown as Vars) } },
        { limit: 'fw-01', hosts: ['web'] },
      );
      expect(got.starts).toBe(false);
      expect(got.said).toMatch(/^Not started: /);
      expect(got.said).toContain(`the inventory has ${host} as a host this run would reach`);
    });

    it('starts it when nothing but the controller comes in, or the limit has the host itself', async () => {
      const web = { web: ['fw-01', 'localhost'] };
      for (const [inventory, facts] of [
        [
          { groups: { web: ['fw-01'] }, vars: { 'fw-01': {} } },
          { limit: 'fw-01', hosts: ['web'] },
        ],
        // The usual entry of the controller, in no group the run takes; a step that names it.
        [
          { groups: { web: ['fw-01'] }, vars: { 'fw-01': {}, localhost: CONTROLLER } },
          { limit: 'fw-01', hosts: ['web', 'localhost'], anywhere: true },
        ],
        // A device of that name no play takes: only the host sets are kept there.
        [
          { groups: { web: ['fw-01'] }, vars: { 'fw-01': {}, localhost: DEVICE } },
          { limit: 'fw-01', hosts: ['web'] },
        ],
        [
          { groups: web, vars: { 'fw-01': {}, localhost: DEVICE } },
          { limit: 'web', hosts: ['web'] },
        ],
      ] as const)
        expect(await check(inventory as never, facts as never)).toEqual({ starts: true, said: '' });
    });

    it('does not start it when the limit leaves localhost out again, naming the limit (AFS-571)', async () => {
      const plain = { groups: { edge: ['fw-01'], lab: ['fw-01'] }, vars: { 'fw-01': {} } };
      const own = {
        groups: { edge: ['fw-01', 'localhost'], lab: ['fw-01'] },
        vars: { 'fw-01': {}, localhost: CONTROLLER },
      };
      const facts = (limit: string) => ({
        limit,
        keep: `${limit},localhost`,
        hosts: ['edge'],
      });
      for (const [inventory, limit] of [
        [plain, 'edge,&lab'],
        [own, 'fw-01,!edge'],
      ] as const) {
        const got = await check(inventory, facts(limit));
        expect(got.starts).toBe(false);
        expect(got.said).toContain(`Not started: the limit ${limit} leaves out localhost`);
      }
      expect(await check(plain, facts('edge,!fw-01'))).toEqual({ starts: true, said: '' });
      expect(await check(own, facts('edge,&edge'))).toEqual({ starts: true, said: '' });
    });

    it('does not start it where a playbook may name localhost, or the inventory cannot be read', async () => {
      const vars = { 'fw-01': {}, localhost: DEVICE };
      const wrapped = await check(
        { groups: { web: ['fw-01'] }, vars },
        { hosts: ['web'], anywhere: true },
      );
      expect(wrapped.said).toContain('has localhost as a host this run would reach');
      const unread = await check(null, { limit: 'fw-01', hosts: ['web'] });
      expect(unread).toMatchObject({ starts: false });
      expect(unread.said).toContain('the inventory could not be read');
    });
  },
);

describe('the check in the run command (AFS-466)', () => {
  const run = (script: string) => ['run', 'afd-ee:2.19', 'sh', '-c', script];
  it('comes right before ansible-playbook, after the secret files, with the vault password', () => {
    const plain = withLimit(withGuard(run("ansible-playbook 'site.yml'")), 'fw-01,localhost');
    expect(plain.at(-1)).toMatch(
      /^\$\(command -v python3 .*\) \/afd-run\/limit_guard\.py && ansible-playbook 'site\.yml' --limit fw-01,localhost$/,
    );
    const vaulted = withGuard(
      run(`trap 'x' EXIT; vp=$(mktemp) && ansible-playbook --vault-password-file "$vp" 'site.yml'`),
    ).at(-1);
    expect(vaulted).toContain('limit_guard.py "$vp" && ansible-playbook --vault');
    expect(vaulted).toMatch(/^trap 'x' EXIT; vp=\$\(mktemp\) && \$\(command/);
    expect(() => withGuard(run('ls'))).toThrow();
  });

  // AFS-571: the words are the designer's, and changed: its own builder, of the version installed.
  it.each([
    [false, false],
    [true, false],
    [true, true],
  ])("finds its place in the designer's own command (vault %s, secrets %s)", (vault, secrets) => {
    const env = {
      kind: 'container',
      engine: 'docker',
      image: 'afd-ee:2.19',
      mounts: [],
      options: [],
      source: 'default',
      label: 'c',
    } as unknown as Parameters<typeof runProcess>[0];
    const request = {
      playbook: 'site.yml',
      check: true,
      runDir: '/data/run',
      hasConfig: false,
      vault,
      secrets,
    };
    const spec = runProcess(env, { root: '/repo', probe: '/probe' }, request, 'afd-run-1');
    const own = spec.args.at(-1) as string;
    const line = own.slice(own.lastIndexOf('ansible-playbook '));
    const guarded = withGuard(spec.args).at(-1) as string;
    expect(guarded.endsWith(` && ${line}`)).toBe(true);
    expect(guarded.split('limit_guard.py')).toHaveLength(2);
    expect(guarded.startsWith(own.slice(0, -line.length))).toBe(true);
    expect(guarded.includes('limit_guard.py "$vp" &&')).toBe(vault);
  });

  it('is asked for only where the server added localhost', () => {
    expect(addsController('fw-01', undefined)).toBe(true);
    expect(addsController(undefined, ['fw-01'])).toBe(true);
    expect(addsController('fw-01,localhost', undefined)).toBe(false);
    expect(addsController(undefined, ['localhost'])).toBe(false);
    expect(addsController('all,!fw-01', undefined)).toBe(true);
    expect(addsController(undefined, undefined)).toBe(false);
  });

  it("knows the hosts of the run's plays: its targets and the steps' own", () => {
    const text = readFileSync(join(__dirname, '../fixtures/approval.flow.yaml'), 'utf8');
    const own = (target: string) =>
      parseFlow(
        text.replace(
          'title: Apply the change\n    status: draft',
          `title: Apply the change\n    status: draft\n    settings:\n      inventory_target: "${target}"`,
        ),
      ).doc as FlowDocument;
    expect(guardHosts(own('core'), ['web'], {})).toEqual({ hosts: ['web', 'core'] });
    expect(guardHosts(own('{{ devices }}'), ['web'], { devices: ['fw-01'] })).toEqual({
      hosts: ['web', 'fw-01'],
    });
    expect(guardHosts(own('{{ elsewhere }}'), ['web'], {})).toEqual({
      hosts: ['web'],
      anywhere: true,
    });
  });
});

describe.skipIf(!python)(
  'a limited run outlives a role step that loses all its hosts (AFS-612)',
  { timeout: 60_000 },
  () => {
    const limitAfter = async (
      inventory: Parameters<typeof check>[0],
      limit: string | undefined,
      picked?: string[],
    ) => {
      const keeper = await keeperLimit(limit, picked, dir);
      const got = await check(inventory, { hosts: ['web'], keeper: keeper?.lines ?? [] });
      // It only ever adds: the run starts whatever the check finds.
      expect(got).toEqual({ starts: true, said: '' });
      return readFileSync(join(dir, 'limit.txt'), 'utf8').trim().split('\n');
    };
    const web = { groups: { web: ['fw-01', 'fw-02'] }, vars: { 'fw-01': {}, 'fw-02': {} } };

    it('adds the controller to the devices picked and to a limit as text', async () => {
      expect(await limitAfter(web, undefined, ['fw-01'])).toEqual(['fw-01', 'localhost']);
      expect(await limitAfter(web, 'web:!fw-02')).toEqual(['web', '!fw-02', 'localhost']);
      expect(await limitAfter(web, '!fw-02')).toEqual(['all', '!fw-02', 'localhost']);
      const beside = {
        groups: { ...web.groups, tools: ['localhost'] },
        vars: { ...web.vars, localhost: CONTROLLER },
      };
      expect(await limitAfter(beside, undefined, ['fw-01'])).toEqual(['fw-01', 'localhost']);
    });

    it('leaves the limit as it is where localhost would be a host of the run', async () => {
      const among = {
        groups: { web: ['fw-01', 'localhost'] },
        vars: { 'fw-01': {}, localhost: DEVICE },
      };
      expect(await limitAfter(among, undefined, ['fw-01'])).toEqual(['fw-01']);
      const named = { groups: { ...web.groups, localhost: ['fw-02'] }, vars: web.vars };
      expect(await limitAfter(named, undefined, ['fw-01'])).toEqual(['fw-01']);
      expect(await limitAfter(null, undefined, ['fw-01'])).toEqual(['fw-01']);
      // A limit that matches nothing still ends the run.
      expect(await limitAfter(web, 'fw-09')).toEqual(['fw-09']);
    });

    it('is asked only for code that relies on it, and never beside plays on localhost', () => {
      const files = [
        { text: '- name: "[role] the run goes on when the step loses all its hosts"' },
      ];
      expect(needsKeeper(files, { hosts: ['web'] })).toBe(true);
      expect(needsKeeper([{ text: '- hosts: web' }], { hosts: ['web'] })).toBe(false);
      expect(needsKeeper(files, { hosts: ['web'], anywhere: true })).toBe(false);
      expect(needsKeeper(files, { hosts: ['web', 'localhost'] })).toBe(false);
      const args = ['run', 'sh', '-c', 'ansible-playbook site.yml'];
      expect(withGuard(args, true).at(-1)).toMatch(/^\{ .* \|\| true; \} && ansible-playbook/);
    });
  },
);
