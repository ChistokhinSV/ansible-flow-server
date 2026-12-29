// AFS-138: a server for the layout check, as `just start` runs it but on SQLite in a temporary
// folder, over plain HTTP on loopback, with no container engine (runs wait in the queue, which is
// enough to show their pages). Then a small team's things, with names long enough to find the
// pages that grow sideways. Needs `node scripts/build.mjs` first (dist/server.js and dist/web).
//
// Also by hand, to look at the pages (prints the address and the administrator's password):
//   node test/layout/stack.ts
import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export interface Stack {
  base: string;
  login: string;
  password: string;
  /** Paths of the pages to look at, by a short name. */
  pages: Record<string, string>;
  stop(): Promise<void>;
}

/** A long name without spaces, as people paste them: the pages must not grow with it. */
const LONG =
  'platform-network-automation-for-the-eastern-datacenter-edge-switches-and-firewalls-rollout';

export async function startStack(port = Number(process.env.AFS_LAYOUT_PORT ?? 18_438)) {
  if (!existsSync(join(root, 'dist/server.js')) || !existsSync(join(root, 'dist/web')))
    throw new Error('Build first: node scripts/build.mjs (or just build)');
  const taken = await fetch(`http://127.0.0.1:${port}/healthz`).then(
    () => true,
    () => false,
  );
  if (taken) throw new Error(`Port ${port} is taken: stop what runs there, or set AFS_LAYOUT_PORT`);
  const data = mkdtempSync(join(tmpdir(), 'afs-layout-'));
  const child = spawn(process.execPath, ['dist/server.js'], {
    cwd: root,
    env: {
      ...process.env,
      AFS_TLS: 'off',
      AFS_HOST: '127.0.0.1',
      AFS_PORT: String(port),
      AFS_CONTAINER_ENGINE: 'off',
      AFS_DATA_DIR: data,
      AFS_DATABASE_URL: '',
      AFS_PUBLIC_URL: '',
      AFS_MASTER_KEY: randomBytes(32).toString('base64'),
      AFS_LOG_LEVEL: 'info',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stop = async () => {
    await new Promise<void>((done) => {
      if (child.exitCode !== null) return done();
      child.once('exit', () => done());
      child.kill();
    });
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
  try {
    const code = await setupCode(child);
    const base = `http://127.0.0.1:${port}`;
    const password = `${randomBytes(9).toString('base64url')}-Afs`;
    const pages = await seed(base, code, password, data);
    return { base, login: 'dana', password, pages, stop } satisfies Stack;
  } catch (e) {
    await stop();
    throw e;
  }
}

/** The setup code the server prints while it has no user, once it listens. */
function setupCode(child: ChildProcess): Promise<string> {
  return new Promise((done, fail) => {
    let log = '';
    let code = '';
    const timer = setTimeout(() => fail(new Error(`The server did not start:\n${log}`)), 180_000);
    const read = (chunk: Buffer) => {
      log += chunk.toString();
      code ||= /setup=([\w-]+)/.exec(log)?.[1] ?? '';
      if (code && /listening at/.test(log)) {
        clearTimeout(timer);
        done(code);
      }
    };
    child.stdout?.on('data', read);
    child.stderr?.on('data', read);
    child.once('exit', (status) => {
      clearTimeout(timer);
      fail(new Error(`The server stopped (${status}):\n${log}`));
    });
  });
}

async function seed(
  base: string,
  code: string,
  password: string,
  data: string,
): Promise<Record<string, string>> {
  let cookie = '';
  // biome-ignore lint/suspicious/noExplicitAny: the answers are read by the few fields used here
  const call = async (method: string, path: string, body?: unknown): Promise<any> => {
    const res = await fetch(`${base}/api/v2${path}`, {
      method,
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0] ?? cookie;
    const text = await res.text();
    if (res.status >= 400)
      throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : undefined;
  };
  await call('POST', '/setup', {
    code,
    login: 'dana',
    name: 'Dana Whitfield',
    email: 'dana@example.net',
    password,
  });
  await call('POST', '/session', { login: 'dana', password });
  for (const [login, name] of [
    ['mia', 'Mia Ortega'],
    ['omar', 'Omar Haddad'],
    ['bartholomew.vandenberghe-longname', 'Bartholomew Vandenberghe-Kowalczyk'],
  ])
    await call('POST', '/users', {
      login,
      name,
      email: `${login}@example.net`,
      password: `${randomBytes(9).toString('base64url')}-Afs`,
    });
  await call('POST', '/workspaces', {
    key: 'network',
    name: 'Network team',
    description: 'Switches, firewalls and the edge',
  });
  for (const [key, name, sample] of [
    ['hello', 'Hello', 'hello'],
    ['edge', 'Edge switches', 'edge-baseline'],
  ])
    await call('POST', '/workspaces/network/projects', { key, name, sample });
  await call('POST', '/workspaces/network/projects', {
    key: 'long',
    name: LONG,
    sample: 'hello',
  });
  // AFS-202: a library project whose flow has subflows, for the Save to Library dialog.
  const patterns = await call('POST', '/workspaces/network/projects', {
    key: 'patterns',
    name: 'Network patterns',
    sample: 'firewall-upgrade',
  });
  await call('PATCH', `/projects/${patterns.id}`, { library: true });
  await call('POST', '/workspaces/network/credentials', {
    name: `${LONG}-ssh-key`.slice(0, 100),
    kind: 'login',
    fields: { username: `svc_${LONG.replaceAll('-', '_')}` },
    secret: { password: randomBytes(12).toString('base64url') },
  });
  await call('POST', '/tokens', { name: `ci-pipeline-${LONG}`.slice(0, 100), expiresInDays: 30 });
  // AFS-424: a workspace inventory with a long name, a masked value and a few versions.
  const kept = await call('POST', '/workspaces/network/inventories', {
    name: `Branch offices ${LONG}`.slice(0, 63),
    description: 'Edge switches and firewalls of the branch offices',
    text: [
      'all:',
      '  children:',
      '    branch_firewalls:',
      '      hosts:',
      '        fw-01:',
      '          ansible_host: 192.0.2.11',
      `          ansible_password: ${randomBytes(9).toString('base64url')}`,
      '    branch_switches:',
      '      hosts:',
      `        sw-edge-01: { ansible_host: 192.0.2.21, site: ${LONG} }`,
      '        sw-edge-02: { ansible_host: 192.0.2.22 }',
      '',
    ].join('\n'),
  });
  await call('POST', `/inventories/${kept.id}/changes`, {
    base: 1,
    note: 'A third branch switch',
    ops: [{ op: 'add_host', host: 'sw-edge-03', group: 'branch_switches' }],
  });
  // AFS-426: a dynamic inventory, its answer and a failed read written below (never read here).
  const plugin = await call('POST', '/workspaces/network/inventories', {
    name: 'NetBox sites',
    kind: 'dynamic',
  });
  // AFS-169: an environment whose spec is longer than a window, for its sticky Save and Build bar.
  const environment = await call('POST', '/workspaces/network/environments', {
    name: 'net-tools',
    kind: 'spec',
    spec: {
      ansibleCore: '2.19',
      collections: [
        { name: 'cisco.ios', version: '11.7.0' },
        { name: 'ansible.netcommon', version: '8.7.1' },
        { name: 'ansible.utils', version: '6.0.0' },
        { name: 'arista.eos', version: '12.0.0' },
        { name: 'junipernetworks.junos', version: '10.0.0' },
        { name: 'community.general', version: '11.4.0' },
      ],
      python: ['netaddr>=1.3', 'jmespath', 'paramiko', 'ncclient', 'textfsm', 'ttp'],
      system: ['iputils-ping', 'openssh-client', 'git'],
    },
  });

  const projects = await call('GET', '/workspaces/network/projects');
  const hello = (Array.isArray(projects) ? projects : projects.projects).find(
    (p: { key: string }) => p.key === 'hello',
  );
  const configs = await call('GET', `/projects/${hello.id}/operations`);
  const config = (Array.isArray(configs) ? configs : configs.configs)[0];
  const flow = config.flowFile ?? config.flow;
  // AFS-123: a few commits after the first, for the History tab and a flow at a commit.
  const fileAt = async (commit: string, path: string) =>
    (
      await fetch(
        `${base}/api/v2/projects/${hello.id}/files/content?commit=${commit}&path=${encodeURIComponent(path)}`,
        { headers: { cookie } },
      )
    ).text();
  let tip: string = hello.commit;
  const save = async (message: string, changes: unknown[]) => {
    tip = (await call('POST', `/projects/${hello.id}/files`, { base: tip, message, changes }))
      .commit;
    return tip;
  };
  await save('Add a readme for the team', [
    { op: 'write', path: 'README.md', text: '# Hello\n\nThe smallest useful flow.\n' },
  ]);
  const text = await fileAt(tip, flow);
  const changed = await save(
    `Greet the team by name in ${flow.split('/').at(-1)}, and say where the facts come from`,
    [
      {
        op: 'write',
        path: flow,
        text: text
          .replace('title: Say hello\n', 'title: Say hello to the team\n')
          .replace('title: Read a few facts\n', 'title: Read the minimal facts\n'),
      },
    ],
  );
  // AFS-45: scenarios beside the flow, for its Scenarios panel (checked on the push, simulated).
  const flowKey = /\n {2}key: (\S+)/.exec(text)?.[1] ?? 'hello';
  await save('Add scenarios: every host says hello', [
    {
      op: 'write',
      path: flow.replace(/[^/]+\.flow\.yaml$/, `${flowKey}.scenarios.yaml`),
      text: `flow: ${flowKey}
scenarios:
  - name: Every host says hello
    inputs:
      devices: [fw-01, sw-edge-01]
    expect:
      fw-01: done
      sw-edge-01: done
  - name: A host that fails stays out of the greeting
    inputs:
      devices: [fw-01, sw-edge-01]
    expect:
      fw-01: done
      sw-edge-01: stopped
`,
    },
  ]);
  // AFS-195: a flow deep in folders with long names: its breadcrumb must not push the page down.
  const deep =
    'flows/edge-baseline-for-the-branch-offices/edge-baseline-for-the-branch-offices.flow.yaml';
  await save('A copy deep in folders', [{ op: 'write', path: deep, text }]);
  await save('Tune the inventory', [
    { op: 'write', path: 'inventory.ini', text: '[all]\nlocalhost ansible_connection=local\n' },
  ]);
  const run = await call('POST', `/operations/${config.id}/launch`, {});
  // AFS-177: a step-by-step run paused before its second step. Nothing runs flows here, so the
  // record is put as a worker leaves it while the run waits (no lease: the check for silent runs passes it over).
  const stepped = await call('POST', `/operations/${config.id}/launch`, {
    step: { every: true },
  });
  const now = new Date().toISOString();
  const facts = '01M6GPM99KC9TX091MCH61REQV';
  const hosts = ['localhost', `${LONG}-host`.slice(0, 60)];
  const pausedView = {
    id: stepped.id,
    mode: 'check',
    startedAt: now,
    state: 'running',
    summary: {
      nodes: { '01M6GPM979RJPCDJ0XFF22GBSV': { ok_hosts: hosts } },
      outcome: {},
      failures: [],
      unreachable: [],
      hosts,
      stoppedEarly: false,
    },
    step: {
      every: true,
      points: [],
      pauses: 2,
      paused: {
        id: 'layout-2',
        node: facts,
        play: '[facts] Read the minimal facts',
        hosts,
        since: Date.now() / 1000,
        timeout: 3600,
      },
    },
  };
  // AFS-250: a debug run paused where a host failed, with its Debugger panel (tabs on a phone, a
  // drawer beside the canvas at 1024, a column at 1440).
  const debugged = await call('POST', `/operations/${config.id}/launch`, {
    step: { debug: true, points: [facts] },
  });
  const debugView = {
    ...pausedView,
    id: debugged.id,
    step: {
      every: false,
      points: [facts],
      pauses: 1,
      debug: true,
      paused: {
        ...pausedView.step.paused,
        id: 'layout-debug-1',
        kind: 'failure',
        // AFS-258: every host failed, with the engine's long words: the canvas's failure bar at
        // its tallest, which hid the failed step at 1024 and on a phone.
        failed: hosts.map((host) => ({
          host,
          task: 'Validating arguments against arg spec main - Read the minimal facts',
          msg: "Task failed: 'layout_nope' is undefined. The error appears to be in the role's argument spec.",
        })),
        attempt: 1,
        debug: true,
      },
    },
  };
  // AFS-292: a debug run that ended (its status line says how), for the workbench's height.
  const debugEnded = await call('POST', `/operations/${config.id}/launch`, {
    step: { debug: true, points: [facts] },
  });
  const { paused: _paused, ...endedStep } = debugView.step;
  const endedView = {
    ...debugView,
    id: debugEnded.id,
    state: 'failed',
    step: endedStep,
    // AFS-485: why a host failed, with a path longer than a phone is wide.
    summary: {
      ...debugView.summary,
      failures: [
        {
          host: 'localhost',
          task: 'Read the minimal facts',
          msg: `Unable to find '/etc/${LONG.replaceAll('-', '_')}/running_config_before_the_change.cfg'`,
        },
      ],
    },
  };
  // AFS-271: a real run waiting at an approval the person signed in may decide, saying what each
  // answer lets happen, with a check run of the same configuration before it as evidence.
  const checked = await call('POST', `/operations/${config.id}/launch`, {});
  const gated = await call('POST', `/operations/${config.id}/launch`, { mode: 'real' });
  // AFS-332: a run whose remote worker fell silent, and a run lost with its worker that reported
  // late after its run again, the hosts both changed said on it.
  const silent = await call('POST', `/operations/${config.id}/launch`, { mode: 'real' });
  const lostRun = await call('POST', `/operations/${config.id}/launch`, { mode: 'real' });
  const sqlite = new DatabaseSync(join(data, 'afs.db'));
  try {
    // AFS-426: one good answer, then a failed read with a long error, and no schedule.
    sqlite
      .prepare(
        `insert into workspace_inventory_read (inventory_id, number, text, hosts, groups, version,
           first_at, last_at) values (?, 1, ?, 2, 1, 1, ?, ?)`,
      )
      .run(
        plugin.id,
        'all:\n  hosts:\n    fw-01:\n      ansible_host: 192.0.2.10\n    sw-edge-01:\n      ansible_host: 192.0.2.21\n  children:\n    site_branch:\n      hosts:\n        fw-01:\n        sw-edge-01:\n',
        now,
        now,
      );
    sqlite
      .prepare(
        `update workspace_inventory set last_read = 1, every_minutes = 0, next_read_at = null,
           failed_at = ?, read_error = ? where id = ?`,
      )
      .run(
        now,
        `[ERROR]: Completely failed to parse inventory source /afs-inventory/nb_inventory.yml: HTTP 403 from https://netbox.example.com/api/dcim/devices/?limit=0&${LONG}`,
        plugin.id,
      );
    sqlite
      .prepare(
        `update run set mode = 'check', state = 'succeeded', started_at = ?, ended_at = ?,
           updated_at = ? where id = ?`,
      )
      .run(now, now, now, checked.id);
    sqlite
      .prepare(
        `update run set mode = 'real', state = 'waiting', claimed_at = ?, started_at = ?,
           attempts = 1, updated_at = ? where id = ?`,
      )
      .run(now, now, now, gated.id);
    sqlite
      .prepare(
        `insert into run_gate (id, run_id, node_id, node_key, title, segment, status, carried_json,
           deadline, approval_json, decided_by, decided_at, comment, created_at)
         values (?, ?, ?, ?, ?, ?, 'waiting', ?, ?, ?, null, null, null, ?)`,
      )
      .run(
        randomUUID(),
        gated.id,
        'layout-gate',
        'change-approval',
        'Change approval',
        'start',
        JSON.stringify({ afd_hostsets: { flow_change_approval_waiting: hosts } }),
        new Date(Date.now() + 4 * 3600_000).toISOString(),
        JSON.stringify({
          approvers: [],
          message: 'Check the change ticket first',
          // AFS-395: a summary with a table wider than a phone and a word that does not break:
          // it scrolls inside its box, never the page.
          summary: [
            '**2 hosts** will change:',
            '',
            '| Host | Model | Now | Target | Window | Change ticket |',
            '| --- | --- | --- | --- | --- | --- |',
            `| ${hosts[1]} | edge-router-with-a-long-model-name | 17.6.5 | 17.9.4a | 02:00-04:00 | CHG-0001234567 |`,
            '| localhost | lab | 17.6.5 | 17.9.4a | 02:00-04:00 | CHG-0001234568 |',
            '',
            `<p>${LONG}</p>`,
          ].join('\n'),
          next: { approved: 'Say hello to the team', rejected: 'Not approved' },
          after: ['Say hello to the team', `${LONG}-step`.slice(0, 80), 'Done'],
        }),
        now,
      );
    // Who launched it may decide it here, so the decision and its buttons are on the pages.
    sqlite.prepare('update workspace set self_approve = 1').run();
    const pause = sqlite.prepare(
      `update run set state = 'running', claimed_at = ?, started_at = ?, attempts = 1,
         lease_owner = 'layout', lease_token = 'layout', lease_until = null,
         step_paused = 'Read the minimal facts', view_json = ?, updated_at = ? where id = ?`,
    );
    pause.run(now, now, JSON.stringify(pausedView), now, stepped.id);
    pause.run(now, now, JSON.stringify(debugView), now, debugged.id);
    sqlite
      .prepare(
        `update run set state = 'failed', claimed_at = ?, started_at = ?, ended_at = ?,
           attempts = 1, view_json = ?, updated_at = ? where id = ?`,
      )
      .run(now, now, now, JSON.stringify(endedView), now, debugEnded.id);
    const worker = 'platform-network-automation-eastern-datacenter-edge-switches';
    const many = Array.from({ length: 12 }, (_, i) => `sw-edge-${String(i + 1).padStart(2, '0')}`);
    const places = many.map((host, i) =>
      i < 4
        ? { host, place: 'in', step: 'Read the minimal facts', finished: false }
        : i < 6
          ? { host, place: 'not-reached', finished: false }
          : { host, place: 'changed', step: 'Check the host answers', finished: true, at: now },
    );
    sqlite
      .prepare(
        `update run set state = 'running', claimed_at = ?, started_at = ?, attempts = 1,
           lease_owner = 'layout', lease_token = 'layout', lease_until = ?, worker_id = 'layout-w',
           worker_name = ?, contact_lost_at = ?, events_seq = 3, updated_at = ? where id = ?`,
      )
      .run(now, now, now, worker, now, now, silent.id);
    sqlite
      .prepare(
        `update run set state = 'lost', claimed_at = ?, started_at = ?, ended_at = ?, attempts = 1,
           worker_id = 'layout-w', worker_name = ?, lost_reason = 'given-up', late_report_json = ?,
           error = ?, updated_at = ? where id = ?`,
      )
      .run(
        now,
        now,
        now,
        worker,
        JSON.stringify({
          lost: {
            reason: 'given-up',
            at: now,
            by: 'dana',
            byName: 'Dana Whitfield',
            lastContact: now,
            worker,
            report: { step: 'Read the minimal facts', hosts: places },
          },
          late: {
            worker,
            receivedAt: now,
            events: 4,
            endedAt: now,
            outcome: 'succeeded',
            hosts: places.map((h) => ({ ...h, place: 'changed', finished: true })),
            counts: { total: 12, changed: 12, failed: 0 },
            afterRunAgain: { id: checked.id, number: checked.number, at: now },
          },
          changedTwice: [
            {
              run: { id: checked.id, number: checked.number },
              hosts: many.slice(0, 4).map((host) => ({ host, here: now, there: now })),
              late: 'here',
            },
          ],
        }),
        `Dana Whitfield gave up on it: the worker ${worker} was out of contact`,
        now,
        lostRun.id,
      );
  } finally {
    sqlite.close();
  }
  // AFS-175: an action on the edge sample, a person who may only run it, and a run of it.
  const edge = (Array.isArray(projects) ? projects : projects.projects).find(
    (p: { key: string }) => p.key === 'edge',
  );
  const edgeConfigs = await call('GET', `/projects/${edge.id}/operations`);
  const edgeConfig = (Array.isArray(edgeConfigs) ? edgeConfigs : edgeConfigs.configs)[0];
  await call('PUT', `/operations/${edgeConfig.id}/publication`, {
    title: 'Restart the edge switch',
    summary:
      'Puts the NTP and AAA baseline back on one edge switch, with a backup first and a rollback if it does not validate.',
    asked: [
      {
        name: 'devices',
        label: 'Switch',
        help: 'The switch to put right: one of the edge switches of the site.',
      },
      {
        name: 'site',
        label: 'Site',
        help: 'Where the switch is.',
        choices: ['Berlin', 'Lisbon', `${LONG}-site`.slice(0, 80)],
      },
    ],
    mode: 'check',
    confirm: true,
  });
  await call('POST', `/operations/${edgeConfig.id}/publication/grants`, { user: 'mia' });
  // AFS-225: an inventory with groups, a range, variables beside it, a secret-looking name and a
  // dynamic source, for the Inventory tab. Long names find the rows that grow sideways.
  const edgeNow = await call('GET', `/projects/${edge.id}/files`);
  await call('POST', `/projects/${edge.id}/files`, {
    base: edgeNow.commit,
    message: 'Add the lab inventory',
    changes: [
      {
        op: 'write',
        path: 'inventories/lab.yml',
        text: [
          '# The lab: edge switches and the core',
          'all:',
          '  children:',
          '    edge:',
          '      hosts:',
          '        sw-edge-01:',
          '          ansible_host: 192.0.2.11',
          '          snmp_password: not-a-real-one',
          '        sw-edge-02:',
          '          ansible_host: 192.0.2.12',
          `        sw-edge-${LONG.slice(0, 60)}:`,
          '      vars:',
          '        ntp_server: 192.0.2.1',
          '    core:',
          '      hosts:',
          '        fw-01:',
          '        core-01:',
          '    site_a:',
          '      children:',
          '        edge:',
          '',
        ].join('\n'),
      },
      {
        op: 'write',
        path: 'inventories/host_vars/sw-edge-01.yml',
        text: `vlan_id: 120\ndescription: ${LONG}\ninterfaces: [Gi0/1, Gi0/2, Gi0/3]\n`,
      },
      { op: 'write', path: 'inventories/group_vars/edge.yml', text: 'aaa_server: 192.0.2.5\n' },
      {
        op: 'write',
        path: 'inventories/netbox.yml',
        text: 'plugin: netbox.netbox.nb_inventory\napi_endpoint: https://netbox.example.com\n',
      },
    ],
  });
  // AFS-273: the Access matrix: a group with a level, someone with a long name who reads and
  // approves, and a grant on one flow (an exception) for the group's member.
  const ops = await call('POST', '/groups', { name: 'network-ops' });
  const people: { id: string; login: string }[] = await call('GET', '/users');
  await call('PUT', `/groups/${ops.id}/members`, {
    users: people.filter((u) => u.login === 'omar').map((u) => u.id),
  });
  await call('POST', '/workspaces/network/grants', { group: 'network-ops', level: 'operator' });
  for (const level of ['ro', 'approve'])
    await call('POST', '/workspaces/network/grants', {
      user: 'bartholomew.vandenberghe-longname',
      level,
    });
  await call('POST', '/workspaces/network/grants', {
    user: 'omar',
    level: 'rw',
    project: hello.id,
    flow,
  });
  // AFS-289: a refused sign-in, so the audit log has a result with its status ("refused 401").
  await fetch(`${base}/api/v2/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ login: 'mia', password: 'not-her-password' }),
  });
  // AFS-329: workers: one started with images (its page), one with a long name waiting to
  // start, one draining with many tags. A started one spends its registration and heartbeats
  // as a worker does (it shows offline once the suite runs past 45 s: the page is the same size).
  const { version } = (await (await fetch(`${base}/api/meta`)).json()) as { version: string };
  const startWorker = async (input: object, images: { name: string; digest?: string }[] = []) => {
    const made = await call('POST', '/admin/workers', input);
    const started = await fetch(`${base}/api/v1/workers/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        registration: made.registration.token,
        version,
        engine: 'docker 27.3',
        os: 'linux x64',
      }),
    }).then((r) => r.json());
    await fetch(`${base}/api/v1/worker/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${started.token}` },
      body: JSON.stringify({ free: 1, images, diskFreeMb: 38_000 }),
    });
    return made.worker.id as string;
  };
  const fwWorker = await startWorker(
    { name: 'fw-01', tags: ['site-a', 'zone-dmz'], workspaces: ['network'], slots: 2 },
    [
      { name: `registry.example.com/net/${LONG}:2026.11`, digest: `sha256:${'ab'.repeat(32)}` },
      { name: 'ghcr.io/ansible/community-ansible-dev-tools:latest' },
    ],
  );
  const draining = await startWorker({
    name: 'sw-edge-01',
    tags: ['site-b', 'lab', 'gpu', 'zone-core', 'zone-edge-east', 'rack-14'],
    slots: 12,
  });
  await call('POST', `/admin/workers/${draining}/drain`);
  const waiting = await call('POST', '/admin/workers', {
    name: 'platform-network-automation-eastern-datacenter-edge-switches',
    tags: ['site-c'],
  });
  // AFS-337: where runs go: the hello configuration names fw-01, then a pool tagged site-b when
  // it is offline or busy for 10 minutes, then a long tag no worker has yet (a warning on its
  // Settings); a run of it waits in the queue, saying why.
  const placed = await call('PATCH', `/operations/${config.id}`, {
    targets: [
      { worker: 'fw-01' },
      { tags: ['site-b', 'zone-edge-east'], when: ['offline', 'busy'], waitMinutes: 10 },
      { tags: ['platform-network-automation-eastern-dc'], when: ['offline'], waitMinutes: 1440 },
    ],
  });
  if (!placed.targets) throw new Error('The configuration kept no targets');
  const targeted = await call('POST', `/operations/${config.id}/launch`, {});
  const actionRun = await call('POST', `/operations/published/${edgeConfig.id}/run`, {
    inputs: { devices: 'sw-edge-01', site: 'Berlin' },
  });
  // AFS-409: starred and run, the edge operation is under Favourites and Recent on Operations.
  await call('PUT', `/operations/published/${edgeConfig.id}/favourite`);
  // One of each thing whose page has buttons only when there is one: schedules (one off, one whose
  // owner is gone: its reason and Hand over), a sign-in provider and a directory, a secret
  // provider, a destination. Nothing answers at their addresses, and nothing needs to.
  const service = await call('POST', '/users', { login: 'night-runs', service: true });
  const leaving = await call('POST', '/users', { login: 'leaving-runs', service: true });
  for (const [name, more] of [
    ['Saturday night', { mode: 'real' }],
    ['First of the year', {}],
    ['Every quarter', {}],
  ] as const) {
    const made = await call('POST', `/operations/${config.id}/schedules`, {
      name,
      kind: 'cron',
      cron: '0 3 1 1 *',
      timezone: 'Europe/Berlin',
      ...more,
    });
    if (name === 'Saturday night')
      await call('PATCH', `/operations/${config.id}/schedules/${made.id}`, { enabled: false });
    if (name === 'Every quarter')
      await call('PATCH', `/operations/${config.id}/schedules/${made.id}`, { owner: leaving.id });
  }
  await call('DELETE', `/users/${leaving.id}`);
  await call('POST', '/admin/oidc-providers', {
    key: 'sso',
    name: 'Company sign-in',
    issuer: 'https://sso.example.com/realms/platform-network-automation',
    clientId: 'ansible-flow-server',
  });
  await call('POST', '/admin/ldap-directories', {
    key: 'directory',
    name: 'Company directory',
    url: 'ldaps://directory.example.com',
    userBase: 'ou=people,dc=example,dc=com',
  });
  await call('POST', '/admin/secret-providers', {
    key: 'vault',
    name: 'Network vault',
    kind: 'vault',
    settings: { address: 'https://vault.example.com:8200', auth: 'token' },
    secret: { token: randomBytes(9).toString('base64url') },
    workspaces: [],
  });
  await call('POST', '/admin/streams', {
    name: 'Collector of the eastern datacenter',
    type: 'otlp',
    enabled: false,
    otlp: { endpoint: 'https://collector.example.com:4318', headers: [] },
  });
  return {
    home: '/',
    workspace: '/w/network',
    project: '/w/network/hello',
    files: '/w/network/hello/files',
    flow: `/w/network/hello/flow/${flow}`,
    flowEdit: `/w/network/hello/flow/${flow}?edit=1`,
    flowDeep: `/w/network/hello/flow/${deep}`,
    // AFS-404: a role of the edge sample edited as a flow (its draft opens with the page).
    flowRole: '/w/network/edge/role/roles/push_baseline',
    // AFS-45: the flow's Scenarios panel open over the canvas.
    flowScenarios: `/w/network/hello/flow/${flow}?scenarios=1`,
    // AFS-123: the project's history, and the flow as one commit left it.
    history: '/w/network/hello/history',
    flowAtCommit: `/w/network/hello/flow/${flow}?commit=${changed}`,
    longProject: '/w/network/long',
    launch: `/w/network/hello/launch/${config.id}`,
    run: `/runs/${run.id ?? run.run?.id}`,
    // AFS-177: a step-by-step run paused, with Step, Continue and Stop outside the canvas.
    pausedRun: `/runs/${stepped.id}`,
    // AFS-271: a real run waiting at an approval, decided in the side bar's Details view.
    approvalRun: `/runs/${gated.id}`,
    // AFS-250: a debug run paused at a failure, with the Debugger panel.
    debugRun: `/runs/${debugged.id}`,
    // AFS-292: a debug run that ended, its workbench under the run's header.
    debugEnded: `/runs/${debugEnded.id}`,
    // AFS-213: a check run that went well: its hosts line by line, and what comes next.
    checkRun: `/runs/${checked.id}`,
    runs: '/runs',
    approvals: '/approvals',
    credentials: '/w/network/-/credentials',
    tokens: '/account/tokens',
    people: '/admin/people',
    audit: '/admin/audit',
    // AFS-154: the pages the round-2 exploration found wider or covered.
    access: '/w/network/-/access',
    edge: '/w/network/edge',
    newLaunch: '/w/network/hello/launch/new',
    missing: '/w/network/hello/flow/flows/gone.flow.yaml',
    help: '/help',
    // AFS-199: the API reference: Scalar's page in a frame.
    apiDocs: '/docs/api',
    // AFS-155: the guide the server serves, a page with a wide table.
    guide: '/help/guide/README.md',
    // AFS-289: a guide page whose tables start with setting names (AFS_EE_IMAGE), and admin pages
    // the round-3 exploration found cut or out of line.
    guideConfig: '/help/guide/configuration.md',
    // AFS-200: Govern › Settings, which took the Server page's place.
    settings: '/admin/settings',
    // AFS-305: the certificate page, whose "Or a file:" broke letter by letter on a phone.
    certificate: '/admin/certificate',
    streams: '/admin/streams',
    signIn: '/admin/sign-in',
    notifications: '/admin/notifications/settings',
    groups: '/admin/groups',
    person: `/admin/people/${people.find((p) => p.login === 'omar')?.id}`,
    serviceAccount: `/admin/people/${service.id}`,
    group: `/admin/groups/${ops.id}`,
    account: '/account',
    schedules: `/w/network/hello/launch/${config.id}/schedules`,
    newOperation: '/w/network/hello/launch/new',
    branches: '/w/network/hello/branches',
    // AFS-436: what follows a branch, for pinning.
    upgradeReport: '/admin/upgrade-report',
    secretProviders: '/admin/secret-providers',
    // AFS-162: settings that end with a danger zone.
    projectSettings: '/w/network/hello/settings',
    launchSettings: `/w/network/hello/launch/${config.id}/settings`,
    // AFS-169: an environment, with its Save and Build bar.
    environment: `/w/network/environments/${environment.id}`,
    // AFS-175: actions, an action's form, and the progress of a run of one.
    actions: '/operations',
    action: `/operations/${edgeConfig.id}`,
    actionRun: `/operations/runs/${actionRun.id}`,
    edgeLaunchSettings: `/w/network/edge/launch/${edgeConfig.id}/settings`,
    // AFS-401: the address an action's settings had: it opens its configuration's Settings at the
    // Launch form (its settings, links with values, and grants).
    actionEdit: `/operations/${edgeConfig.id}/edit`,
    // AFS-176: a link to the action: every value given (a confirm page), and one left out (a form).
    actionConfirm: `/a/${edgeConfig.id}?devices=sw-edge-01&site=Berlin`,
    actionLink: `/a/${edgeConfig.id}?site=Berlin`,
    // AFS-225: the Inventory tab, a host picked (its variables, a masked one, where each is).
    inventory: '/w/network/edge/inventory?inventory=inventories/lab.yml',
    // AFS-424: a workspace's inventories, one with its hosts, its YAML and its versions.
    inventories: '/w/network/-/inventories',
    keptInventory: `/w/network/inventories/${kept.id}`,
    keptYaml: `/w/network/inventories/${kept.id}/yaml`,
    keptVersions: `/w/network/inventories/${kept.id}/versions`,
    // AFS-426: a dynamic inventory: its reading panel, hosts and configuration.
    pluginInventory: `/w/network/inventories/${plugin.id}`,
    pluginConfig: `/w/network/inventories/${plugin.id}/yaml`,
    // AFS-202: a flow of a library project, edited (its subflows may be saved to the library).
    // AFS-329: Govern › Workers, a started worker's page, one waiting to start, the built-in one.
    workers: '/admin/workers',
    worker: `/admin/workers/${fwWorker}`,
    workerWaiting: `/admin/workers/${waiting.worker.id}`,
    workerBuiltIn: '/admin/workers/server',
    // AFS-337: Runs › Queue, and a queued run of a configuration with targets (its Settings are
    // launchSettings, with the targets editor).
    queue: '/runs/queue',
    targetsRun: `/runs/${targeted.id}`,
    silentRun: `/runs/${silent.id}`,
    lostRun: `/runs/${lostRun.id}`,
    libraryEdit:
      '/w/network/patterns/flow/flows/firewall-upgrade/firewall-upgrade.flow.yaml?edit=1',
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const stack = await startStack();
  console.log(`${stack.base}  login ${stack.login}  password ${stack.password}`);
  for (const [name, path] of Object.entries(stack.pages))
    console.log(`${name}: ${stack.base}${path}`);
  const { stop: _, ...shown } = stack;
  console.log(`AFS_LAYOUT_STACK='${JSON.stringify(shown)}'`);
  console.log('Ctrl+C stops it');
  process.on('SIGINT', () => void stack.stop().then(() => process.exit(0)));
}
