// AFS-225: the Inventory tab with the server played by the test: the tree and a host's variables,
// masked ones never shown and replaced write-only (typed twice); a change set previewed by the
// server, Review showing its masked diff, and Save as one request with the commit it began at.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../src/web/app';
import {
  groupsToOpen,
  heldWords,
  iniFile,
  messageFrom,
  refusalWords,
  removeGroupWords,
  usedByWords,
} from '../../src/web/inventory';

const omar = { id: 'u2', login: 'omar', name: 'Omar Haddad', admin: false, groups: [] };
const COMMIT = '9f2c1e7ab3d45c60e8a1f2b3c4d5e6f708192a3b';
const SAVED = '1a2b3c4d5e6f708192a3b9f2c1e7ab3d45c60e8a';
const project = {
  id: 'p1',
  workspace: 'w1',
  key: 'edge',
  name: 'Edge',
  hosted: true,
  gitRef: 'main',
  commit: COMMIT,
  sync: { state: 'ok' },
};
const FILE = 'inventories/lab.yml';
const v = (key: string, text: string, extra: Record<string, unknown> = {}) => ({
  key,
  text,
  file: FILE,
  line: 6,
  where: 'inventory',
  ...extra,
});
const model = (more: { hosts?: unknown[]; edgeHosts?: string[] } = {}) => ({
  named: [FILE],
  sources: [
    { path: FILE, kind: 'yaml', changeable: true },
    {
      path: 'inventories/netbox.yml',
      kind: 'plugin',
      changeable: false,
      reason:
        'Dynamic source inventories/netbox.yml (an inventory plugin): its hosts are known when a run starts.',
    },
  ],
  groups: [
    {
      name: 'edge',
      written: true,
      at: { file: FILE, line: 3 },
      parents: ['all'],
      children: [],
      hosts: more.edgeHosts ?? ['sw-edge-01'],
      hostLines: more.edgeHosts ?? ['sw-edge-01'],
      hostCount: (more.edgeHosts ?? ['sw-edge-01']).length,
      vars: [],
    },
    {
      name: 'all',
      written: false,
      parents: [],
      children: ['edge', 'ungrouped'],
      hosts: [],
      hostLines: [],
      hostCount: 1,
      vars: [],
    },
    {
      name: 'ungrouped',
      written: false,
      parents: ['all'],
      children: [],
      hosts: [],
      hostLines: [],
      hostCount: 0,
      vars: [],
    },
  ],
  hosts: [
    {
      name: 'sw-edge-01',
      written: true,
      groups: ['edge'],
      at: { file: FILE, line: 5 },
      vars: [
        v('ansible_host', '192.0.2.11', { value: '192.0.2.11' }),
        v('ansible_password', '(hidden: the name looks like a secret)', {
          masked: '(hidden: the name looks like a secret)',
        }),
      ],
    },
    ...(more.hosts ?? []),
  ],
  varFiles: [],
  varDirs: { base: 'inventories' },
  dynamic: [],
  problems: [],
});

let asked: { key: string; body?: unknown }[];
let routes: Record<string, (body?: unknown) => { status?: number; body?: unknown }>;
beforeEach(() => {
  asked = [];
  window.scrollTo = () => undefined;
  try {
    window.localStorage.clear();
  } catch {}
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${url.replace('/api/v2', '')}`;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    asked.push({ key, body });
    const answer = routes[key]?.(body) ?? {
      status: 404,
      body: { error: 'not_found', message: key },
    };
    const status = answer.status ?? 200;
    return {
      ok: status < 300,
      status,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => answer.body,
      text: async () => '',
    } as Response;
  });
  routes = {
    'GET /session': () => ({ body: omar }),
    'GET /workspaces/net/projects': () => ({ body: [project] }),
    'GET /projects/p1/access': () => ({
      body: { admin: false, workspace: 'rw', approve: false, flows: {} },
    }),
    'GET /projects/p1/branches': () => ({ body: { branches: ['main'] } }),
    'GET /projects/p1/inventory': () => ({
      body: {
        branch: 'main',
        commit: COMMIT,
        inventory: FILE,
        inventories: [{ path: FILE, named: true }, { path: 'inventories' }],
        model: model(),
        mayChange: true,
      },
    }),
    'POST /projects/p1/inventory/changes': (body) => {
      const b = body as { preview?: boolean; ops: { op: string }[] };
      if (b.preview)
        return {
          body: {
            base: COMMIT,
            lines: b.ops.map((o) =>
              o.op === 'add_host'
                ? 'Added sw-edge-03 to edge.'
                : `Set ansible_password for sw-edge-01 in ${FILE}.`,
            ),
            files: [
              {
                path: FILE,
                lines: [
                  { type: ' ', text: '        sw-edge-01:', line: 5 },
                  { type: '+', text: '        sw-edge-03: {}', line: 8 },
                ],
              },
            ],
            model: model({
              edgeHosts: ['sw-edge-01', 'sw-edge-03'],
              hosts: [{ name: 'sw-edge-03', written: true, groups: ['edge'], vars: [] }],
            }),
          },
        };
      return {
        status: 201,
        body: {
          branch: 'main',
          commit: SAVED,
          files: [FILE],
          lines: ['Added sw-edge-03 to edge.'],
        },
      };
    },
  };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const sent = (key: string) => asked.filter((a) => a.key === key).map((a) => a.body);

describe('the inventory tab', () => {
  it('shows the tree and a host, masks secrets, and saves a change set as one commit', async () => {
    window.history.replaceState(null, '', '/w/net/edge/inventory');
    render(<App />);
    const host = await screen.findByRole('button', { name: 'sw-edge-01' });
    expect(screen.getByText(/its hosts are known when a run starts/)).toBeTruthy();
    fireEvent.click(host);
    expect(await screen.findByText('hidden: the name looks like a secret')).toBeTruthy();
    expect((screen.getByLabelText('Value of ansible_host') as HTMLInputElement).value).toBe(
      '192.0.2.11',
    );
    // A masked value is replaced write-only: typed twice, never shown.
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }));
    const form = screen.getByRole('form', { name: 'Replace ansible_password' });
    const [one, two] = within(form).getAllByLabelText(/value of|again/i) as HTMLInputElement[];
    fireEvent.change(one as HTMLInputElement, { target: { value: 'new-secret-1' } });
    fireEvent.change(two as HTMLInputElement, { target: { value: 'new-secret-2' } });
    expect(within(form).getByText('The two differ.')).toBeTruthy();
    fireEvent.change(two as HTMLInputElement, { target: { value: 'new-secret-1' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Replace' }));

    // Add a host: the server's preview shows it in the tree.
    fireEvent.click(screen.getByRole('button', { name: 'Add host' }));
    const add = screen.getByRole('form', { name: 'Add host' });
    fireEvent.change(within(add).getByLabelText('Host'), { target: { value: 'sw-edge-03' } });
    fireEvent.click(within(add).getByRole('button', { name: 'Add' }));
    expect(await screen.findByRole('button', { name: /sw-edge-03/ })).toBeTruthy();
    expect(await screen.findByText('2 changes')).toBeTruthy();
    const previews = sent('POST /projects/p1/inventory/changes');
    expect(previews.at(-1)).toEqual({
      inventory: FILE,
      base: COMMIT,
      preview: true,
      ops: [
        {
          op: 'set_var',
          host: 'sw-edge-01',
          key: 'ansible_password',
          value: 'new-secret-1',
          file: FILE,
        },
        { op: 'add_host', host: 'sw-edge-03', group: 'edge' },
      ],
    });

    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    expect(await screen.findByText('+ sw-edge-03: {}')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save…' }));
    const message = screen.getByLabelText('Message') as HTMLInputElement;
    expect(message.value).toBe(
      `Inventory: set ansible_password for sw-edge-01 in ${FILE}; added sw-edge-03 to edge`,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save to main' }));
    expect(await screen.findByText(`Saved to main as ${SAVED.slice(0, 12)}.`)).toBeTruthy();
    const saves = sent('POST /projects/p1/inventory/changes').filter(
      (b) => !(b as { preview?: boolean }).preview,
    );
    expect(saves).toHaveLength(1);
    expect(saves[0]).toMatchObject({ inventory: FILE, base: COMMIT });
    await waitFor(() => expect(screen.queryByText('2 changes')).toBeNull());
  });

  it('names what still uses a group it renames, before the save and after it (AFS-569)', async () => {
    const before = routes['POST /projects/p1/inventory/changes'];
    const operation = { id: 'c1', name: 'Monthly rules', project: 'edge', workspace: 'net' };
    routes['POST /projects/p1/inventory/changes'] = (body) => {
      const answer = before?.(body) as { body: object };
      return {
        ...answer,
        body: {
          ...answer.body,
          stillNamed: [
            {
              name: 'edge',
              kind: 'group',
              now: 'core',
              by: [
                { operation, where: 'its limit' },
                {
                  operation,
                  schedule: { id: 's1', name: 'Nightly' },
                  where: 'its value of devices',
                },
              ],
            },
          ],
        },
      };
    };
    window.history.replaceState(null, '', '/w/net/edge/inventory');
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: /^edge/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    fireEvent.change(screen.getByLabelText('New name'), { target: { value: 'core' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Rename' }).at(-1) as HTMLElement);
    await screen.findByText(/Their runs will not find it/);
    expect(screen.getByRole('link', { name: 'Monthly rules' }).getAttribute('href')).toBe(
      '/w/net/edge/launch/c1/settings',
    );
    expect(screen.getByRole('link', { name: 'Nightly' }).getAttribute('href')).toBe(
      '/w/net/edge/launch/c1/schedules',
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Save…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save to main' }));
    await screen.findByText(/Their runs do not find it/);
  });

  it('keeps a change made while a save is under way, on the commit of that save (AFS-506)', async () => {
    window.history.replaceState(null, '', '/w/net/edge/inventory');
    render(<App />);
    const addHost = async (name: string) => {
      fireEvent.click(screen.getByRole('button', { name: 'Add host' }));
      const form = screen.getByRole('form', { name: 'Add host' });
      fireEvent.change(within(form).getByLabelText('Host'), { target: { value: name } });
      fireEvent.click(within(form).getByRole('button', { name: 'Add' }));
    };
    fireEvent.click(await screen.findByRole('button', { name: 'sw-edge-01' }));
    await addHost('sw-edge-03');
    await screen.findByText('1 change');
    let answer = () => undefined as void;
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const quick = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      const reply = await quick(url, init);
      if (reply.status === 201) await answered;
      return reply;
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save to main' }));
    await addHost('sw-edge-04');
    const now = routes['GET /projects/p1/inventory']?.().body as Record<string, unknown>;
    routes['GET /projects/p1/inventory'] = () => ({ body: { ...now, commit: SAVED } });
    answer();
    await screen.findByText(/Saved to main as/);
    expect(await screen.findByText('1 change')).toBeTruthy();
    await waitFor(() =>
      expect(sent('POST /projects/p1/inventory/changes').at(-1)).toMatchObject({
        base: SAVED,
        ops: [{ op: 'add_host', host: 'sw-edge-04' }],
      }),
    );
  });

  it('picking another inventory shows it (AFS-501)', async () => {
    const other = 'inventories/spare.yml';
    const both = [{ path: FILE, named: true }, { path: other }];
    const view = (inventory: string, host: string) => () => ({
      body: {
        branch: 'main',
        commit: COMMIT,
        inventory,
        inventories: both,
        model: model({
          edgeHosts: [host],
          hosts: [{ name: host, written: true, groups: ['edge'], vars: [] }],
        }),
        mayChange: true,
      },
    });
    routes['GET /projects/p1/inventory'] = view(FILE, 'sw-edge-07');
    routes[`GET /projects/p1/inventory?inventory=${encodeURIComponent(other)}`] = view(
      other,
      'sw-spare-01',
    );
    window.history.replaceState(null, '', '/w/net/edge/inventory');
    render(<App />);
    const list = (await screen.findByDisplayValue(/lab\.yml/)) as HTMLSelectElement;
    fireEvent.change(list, { target: { value: other } });
    expect(await screen.findByDisplayValue(/spare\.yml/)).toBeTruthy();
    await waitFor(() => expect(document.body.textContent).toContain('sw-spare-01'));
  });

  it('is read-only for ro, and says why', async () => {
    routes['GET /projects/p1/access'] = () => ({
      body: { admin: false, workspace: 'ro', approve: false, flows: {} },
    });
    const ro = routes['GET /projects/p1/inventory'] as () => { body: Record<string, unknown> };
    routes['GET /projects/p1/inventory'] = () => ({ body: { ...ro().body, mayChange: false } });
    window.history.replaceState(null, '', '/w/net/edge/inventory');
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'sw-edge-01' }));
    expect(
      await screen.findByText(/changing the inventory needs read and write on the workspace/),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add host' })).toBeNull();
    expect(screen.queryByLabelText('Value of ansible_host')).toBeNull();
  });

  it('words the message from the change lines', () => {
    expect(messageFrom(['Added sw-edge-03 to edge.', 'Set ntp_server for edge in a.yml.'])).toBe(
      'Inventory: added sw-edge-03 to edge; set ntp_server for edge in a.yml',
    );
  });
});

// AFS-302: what the change set keeps in this browser, names refused before they join it, a change
// taken back alone (also one the server refused), and the keys of the tab.
describe('the inventory change set (AFS-302)', () => {
  const KEY = `afs.inventory.p1.${FILE}`;
  const stored = () => window.localStorage.getItem(KEY) ?? '';
  const open = async () => {
    window.history.replaceState(null, '', '/w/net/edge/inventory');
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'sw-edge-01' }));
    await screen.findByLabelText('Value of ansible_host');
  };
  const addHost = (name: string) => {
    fireEvent.click(screen.getByRole('button', { name: 'Add host' }));
    const form = screen.getByRole('form', { name: 'Add host' });
    fireEvent.change(within(form).getByLabelText('Host'), { target: { value: name } });
    return form;
  };
  const addVar = (key: string, value: string) => {
    fireEvent.click(screen.getByRole('button', { name: 'Add variable' }));
    const form = screen.getByRole('form', { name: 'Add variable' });
    fireEvent.change(within(form).getByLabelText('Name'), { target: { value: key } });
    fireEvent.change(within(form).getByLabelText('Value'), { target: { value } });
    fireEvent.click(within(form).getByRole('button', { name: 'Add' }));
  };

  it('keeps secret values out of browser storage, and says they stay on the page', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }));
    const replace = screen.getByRole('form', { name: 'Replace ansible_password' });
    for (const input of within(replace).getAllByLabelText(/value of|again/i))
      fireEvent.change(input, { target: { value: 'Fictional-Secret-7' } });
    fireEvent.click(within(replace).getByRole('button', { name: 'Replace' }));
    addVar('api_token', 'fictional-token-1');
    addVar('creds', '{"user": "dana", "password": "fictional-pass-2"}');
    const form = addHost('sw-edge-03');
    fireEvent.click(within(form).getByRole('button', { name: 'Add' }));
    expect(await screen.findByText('4 changes')).toBeTruthy();
    // Only the host joins the kept change set; the server still previews all four.
    expect(stored()).toContain('sw-edge-03');
    for (const secret of ['Fictional-Secret-7', 'fictional-token-1', 'fictional-pass-2'])
      expect(stored()).not.toContain(secret);
    const last = sent('POST /projects/p1/inventory/changes').at(-1) as { ops: unknown[] };
    expect(last.ops).toHaveLength(4);
    expect(
      screen.getByText(
        /3 of them hold secret values: until Save those are not kept in this browser/,
      ),
    ).toBeTruthy();
    // AFS-364: Save writes them in plain text: the bar says so before, and how not to.
    expect(document.querySelector('[data-inv-plain-secret]')?.textContent).toBe(
      "ansible_password, api_token, creds look like secrets: Save writes their values into the inventory as plain text, kept in the repository's history. Encrypt them instead if they are real secrets.",
    );
  });

  it('encrypts a value with a vault password, so no plain one joins the change set (AFS-520)', async () => {
    const VAULTED = '$ANSIBLE_VAULT;1.1;AES256\n6162';
    routes['GET /workspaces/net/credentials'] = () => ({
      body: [
        { id: 'c1', name: 'Switches', kind: 'login' },
        { id: 'c2', name: 'Network vault', kind: 'vault' },
      ],
    });
    let down = true;
    routes['POST /credentials/c2/encrypt'] = () =>
      down
        ? { status: 502, body: { error: 'secret_unread', message: 'Cannot read the credential' } }
        : { body: { text: VAULTED } };
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }));
    const replace = screen.getByRole('form', { name: 'Replace ansible_password' });
    // Offered encrypted at once; only vault passwords are choices.
    const choice = (await within(replace).findByLabelText('Encrypt with')) as HTMLSelectElement;
    await waitFor(() => expect(choice.value).toBe('c2'));
    expect(choice.options).toHaveLength(2);
    for (const input of within(replace).getAllByLabelText(/value of|again/i))
      fireEvent.change(input, { target: { value: 'Fictional-Secret-7' } });
    fireEvent.click(within(replace).getByRole('button', { name: 'Replace' }));
    // Not encrypted: said, and nothing is set in plain text instead.
    expect((await within(replace).findByRole('alert')).textContent).toMatch(/Cannot read/);
    expect(sent('POST /projects/p1/inventory/changes')).toEqual([]);
    down = false;
    fireEvent.click(within(replace).getByRole('button', { name: 'Replace' }));
    expect(await screen.findByText('1 change')).toBeTruthy();

    // A plain name is not encrypted unless asked; a secret-looking one is, typed twice.
    fireEvent.click(screen.getByRole('button', { name: 'Add variable' }));
    const add = screen.getByRole('form', { name: 'Add variable' });
    const field = (label: string) => within(add).getByLabelText(label) as HTMLInputElement;
    fireEvent.change(field('Name'), { target: { value: 'ntp_server' } });
    expect(field('Encrypt with').value).toBe('');
    fireEvent.change(field('Name'), { target: { value: 'api_token' } });
    expect(field('Encrypt with').value).toBe('c2');
    expect(field('Value').type).toBe('password');
    fireEvent.change(field('Value'), { target: { value: 'fictional-token-1' } });
    expect((within(add).getByRole('button', { name: 'Add' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    fireEvent.change(field('Again'), { target: { value: 'fictional-token-1' } });
    fireEvent.click(within(add).getByRole('button', { name: 'Add' }));
    expect(await screen.findByText('2 changes')).toBeTruthy();
    // The count is shown before the server is asked what the changes make.
    await waitFor(() => {
      const last = sent('POST /projects/p1/inventory/changes').at(-1) as { ops: unknown[] };
      expect(last.ops).toEqual([
        {
          op: 'set_var',
          host: 'sw-edge-01',
          key: 'ansible_password',
          value: VAULTED,
          file: FILE,
        },
        { op: 'set_var', host: 'sw-edge-01', key: 'api_token', value: VAULTED },
      ]);
    });
    expect(stored()).not.toContain('ictional-');
    expect(document.querySelector('[data-inv-plain-secret]')).toBeNull();

    // Cancelled while the server encrypts: nothing joins the change set after.
    fireEvent.click(screen.getByRole('button', { name: 'Add variable' }));
    const third = screen.getByRole('form', { name: 'Add variable' });
    fireEvent.change(within(third).getByLabelText('Name'), { target: { value: 'vpn_psk' } });
    for (const label of ['Value', 'Again'])
      fireEvent.change(within(third).getByLabelText(label), { target: { value: 'fictional-3' } });
    fireEvent.click(within(third).getByRole('button', { name: 'Add' }));
    fireEvent.click(within(third).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(sent('POST /credentials/c2/encrypt')).toHaveLength(4));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByText('2 changes')).toBeTruthy();
  });

  it('takes the plain value off an INI line when the encrypted one goes to a file (AFS-520)', async () => {
    const VAULTED = '$ANSIBLE_VAULT;1.1;AES256\n6162';
    const get = routes['GET /projects/p1/inventory'] as () => { body: Record<string, unknown> };
    routes['GET /projects/p1/inventory'] = () => ({
      body: { ...get().body, inventory: 'inventories/lab.ini' },
    });
    routes['GET /workspaces/net/credentials'] = () => ({
      body: [{ id: 'c2', name: 'Network vault', kind: 'vault' }],
    });
    routes['POST /credentials/c2/encrypt'] = () => ({ body: { text: VAULTED } });
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }));
    const form = screen.getByRole('form', { name: 'Replace ansible_password' });
    await within(form).findByLabelText('Encrypt with');
    for (const input of within(form).getAllByLabelText(/value of|again/i))
      fireEvent.change(input, { target: { value: 'Fictional-Secret-7' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Replace' }));
    await waitFor(() => expect(sent('POST /projects/p1/inventory/changes')).toHaveLength(1));
    expect((sent('POST /projects/p1/inventory/changes')[0] as { ops: unknown[] }).ops).toEqual([
      { op: 'remove_var', host: 'sw-edge-01', key: 'ansible_password', file: FILE },
      {
        op: 'set_var',
        host: 'sw-edge-01',
        key: 'ansible_password',
        value: VAULTED,
        where: 'file',
      },
    ]);
  });

  it('changes and removes a variable in the file of its row, when two set it', async () => {
    const VARS = 'inventories/host_vars/sw-edge-01.yml';
    const get = routes['GET /projects/p1/inventory'] as () => { body: Record<string, unknown> };
    const both = () => {
      const m = model();
      (m.hosts[0] as { vars: unknown[] }).vars.push(
        v('mtu', '1500', { value: 1500 }),
        v('mtu', '9216', { value: 9216, file: VARS, where: 'host_vars', line: 0 }),
      );
      return m;
    };
    routes['GET /projects/p1/inventory'] = () => ({ body: { ...get().body, model: both() } });
    const changes = 'POST /projects/p1/inventory/changes';
    routes[changes] = (body) => ({
      body: {
        base: COMMIT,
        lines: (body as { ops: unknown[] }).ops.map(() => 'Set mtu.'),
        files: [],
        model: both(),
      },
    });
    await open();
    const ops = () => (sent(changes).at(-1) as { ops: unknown[] } | undefined)?.ops ?? [];
    for (const [i, file] of [FILE, VARS].entries()) {
      const input = screen.getAllByLabelText('Value of mtu')[i] as HTMLInputElement;
      fireEvent.change(input, { target: { value: '1400' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => expect(ops()).toHaveLength(i + 1));
      expect(ops()[i]).toEqual({
        op: 'set_var',
        host: 'sw-edge-01',
        key: 'mtu',
        value: 1400,
        file,
      });
    }
    vi.stubGlobal('confirm', () => true);
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove mtu' })[0] as HTMLElement);
    await waitFor(() => expect(ops()).toHaveLength(3));
    expect(ops()[2]).toEqual({ op: 'remove_var', host: 'sw-edge-01', key: 'mtu', file: FILE });
  });

  it('a text stays a text when it is typed over (AFD-507)', async () => {
    const get = routes['GET /projects/p1/inventory'] as () => { body: Record<string, unknown> };
    routes['GET /projects/p1/inventory'] = () => {
      const m = model();
      (m.hosts[0] as { vars: unknown[] }).vars.push(
        v('file_mode', '0600', { value: '0600' }),
        v('retries', '3', { value: 3 }),
      );
      return { body: { ...get().body, model: m } };
    };
    await open();
    const type = (key: string, value: string) => {
      const input = screen.getByLabelText(`Value of ${key}`);
      fireEvent.change(input, { target: { value } });
      fireEvent.keyDown(input, { key: 'Enter' });
    };
    const last = () =>
      (sent('POST /projects/p1/inventory/changes').at(-1) as { ops: { value: unknown }[] }).ops.at(
        -1,
      )?.value;
    type('file_mode', '120');
    await waitFor(() => expect(last()).toBe('120'));
    // The change's preview gives the model without these two: read again for the next.
    cleanup();
    window.localStorage.clear();
    asked = [];
    await open();
    type('retries', '120');
    await waitFor(() => expect(last()).toBe(120));
    cleanup();
    window.localStorage.clear();
    asked = [];
    await open();
    addVar('file_mode', '640');
    await waitFor(() => expect(last()).toBe('640'));
  });

  it('drops secret values a change set kept before', async () => {
    window.localStorage.setItem(
      KEY,
      JSON.stringify({
        base: COMMIT,
        ops: [
          { op: 'set_var', host: 'sw-edge-01', key: 'become_password', value: 'old-fictional-1' },
          { op: 'add_host', host: 'sw-edge-03', group: 'edge' },
        ],
      }),
    );
    await open();
    expect(await screen.findByText('1 change')).toBeTruthy();
    expect(stored()).not.toContain('old-fictional-1');
    expect(stored()).toContain('sw-edge-03');
  });

  it('refuses a bad or taken host name before it joins the change set', async () => {
    await open();
    const form = addHost('bad name!');
    expect(within(form).getByRole('alert').textContent).toMatch(/A host name has letters/);
    const add = within(form).getByRole('button', { name: 'Add' }) as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    fireEvent.submit(form);
    fireEvent.change(within(form).getByLabelText('Host'), { target: { value: 'sw-edge-01' } });
    expect(within(form).getByRole('alert').textContent).toMatch(/sw-edge-01 is in edge already/);
    fireEvent.submit(form);
    expect(sent('POST /projects/p1/inventory/changes')).toEqual([]);
    expect(screen.queryByText('1 change')).toBeNull();
    fireEvent.click(within(form).getByRole('button', { name: 'Cancel' }));
    // A name Ansible refuses for a variable is said there too.
    fireEvent.click(screen.getByRole('button', { name: 'Add variable' }));
    const v = screen.getByRole('form', { name: 'Add variable' });
    fireEvent.change(within(v).getByLabelText('Name'), { target: { value: '1st-var' } });
    expect(within(v).getByRole('alert').textContent).toMatch(/A variable name has letters/);
  });

  it('AFS-575: a preview whose answer is lost is asked for again: Save comes back by itself', async () => {
    const preview = routes['POST /projects/p1/inventory/changes'] as (b?: unknown) => object;
    routes['POST /projects/p1/inventory/changes'] = () => {
      throw new TypeError('Failed to fetch');
    };
    await open();
    fireEvent.click(within(addHost('sw-edge-03')).getByRole('button', { name: 'Add' }));
    expect(await screen.findByText(/^The server did not answer, so what Save writes/)).toBeTruthy();
    const save = () => screen.getByRole('button', { name: 'Save…' }) as HTMLButtonElement;
    expect(save().disabled).toBe(true);
    // Nothing was refused: nothing asks to take a change back.
    expect(screen.queryByRole('button', { name: 'Take back the last change' })).toBeNull();
    routes['POST /projects/p1/inventory/changes'] = preview;
    await waitFor(() => expect(save().disabled).toBe(false), { timeout: 6_000 });
    expect(document.querySelector('[data-preview-lost]')).toBeNull();
  }, 12_000);

  it('takes back one change, also one the server refused', async () => {
    const preview = routes['POST /projects/p1/inventory/changes'] as (b?: unknown) => {
      status?: number;
      body?: unknown;
    };
    routes['POST /projects/p1/inventory/changes'] = (body) =>
      (body as { ops: { key?: string }[] }).ops.some((o) => o.key === 'ntp_server')
        ? {
            status: 422,
            body: { error: 'refused', message: 'op 2 (set_var): the file cannot be read.' },
          }
        : preview(body);
    await open();
    const form = addHost('sw-edge-03');
    fireEvent.click(within(form).getByRole('button', { name: 'Add' }));
    expect(await screen.findByText('1 change')).toBeTruthy();
    // The new host is tagged new in the tree, and the focus is on its details.
    const row = await screen.findByRole('button', { name: /sw-edge-03/ });
    await waitFor(() => expect(within(row).getByText('new')).toBeTruthy());
    await waitFor(() =>
      expect((document.activeElement as HTMLElement).dataset.name).toBe('sw-edge-03'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'sw-edge-01' }));
    await screen.findByLabelText('Value of ansible_host');
    addVar('ntp_server', '192.0.2.1');
    // AFS-313: the person's words start at the reason, not at the op's place and name.
    const refusal = await screen.findByText(/the file cannot be read/i);
    expect(refusal.textContent).not.toMatch(/op 2|set_var/);
    expect(refusal.textContent).toMatch(/^The file cannot be read\./);
    expect((screen.getByRole('button', { name: 'Save…' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    const review = screen.getByRole('region', { name: 'The changes' });
    expect(within(review).getAllByRole('button', { name: /^Take back/ })).toHaveLength(2);
    fireEvent.click(
      within(review).getByRole('button', { name: 'Take back: Set ntp_server for sw-edge-01.' }),
    );
    await waitFor(() => expect(screen.queryByText(/the file cannot be read/)).toBeNull());
    expect(await screen.findByText('1 change')).toBeTruthy();
    expect(stored()).toContain('sw-edge-03');
    expect(stored()).not.toContain('ntp_server');
    // The alert's own button takes back the last change.
    addVar('ntp_server', '192.0.2.1');
    // A click focuses the button in a browser (jsdom's does not): the focus goes with it.
    const back = await screen.findByRole('button', { name: 'Take back the last change' });
    back.focus();
    fireEvent.click(back);
    await waitFor(() => expect(screen.queryByText(/the file cannot be read/i)).toBeNull());
    expect(screen.getByText('1 change')).toBeTruthy();
    // AFS-313: the notice's button went with it: the focus is on the change bar, not the body.
    const bar = screen.getByRole('region', { name: 'Changes not saved' });
    await waitFor(() => expect(bar.contains(document.activeElement)).toBe(true));
  });

  it('opens Save with Ctrl+S and closes it with Escape', async () => {
    await open();
    const form = addHost('sw-edge-03');
    fireEvent.click(within(form).getByRole('button', { name: 'Add' }));
    await waitFor(() =>
      expect((screen.getByRole('button', { name: 'Save…' }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    const message = await screen.findByLabelText('Message');
    fireEvent.keyDown(message, { key: 'Escape' });
    expect(screen.queryByLabelText('Message')).toBeNull();
    // AFS-313: the focus goes back to Save…, not to the page's body.
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Save…' })),
    );
    // Discard takes the bar away: the focus goes to the tree.
    vi.stubGlobal('confirm', () => true);
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(screen.queryByText('1 change')).toBeNull());
    await waitFor(() =>
      expect(document.querySelector('.inv-tree')?.contains(document.activeElement)).toBe(true),
    );
  });

  it('words a refusal and an INI file for the person (AFS-313)', () => {
    expect(
      refusalWords(
        'op 1 (set_var): An INI inventory holds simple values on a line. Nothing was changed.',
      ),
    ).toBe('An INI inventory holds simple values on a line. Nothing was changed.');
    expect(refusalWords('op 3 (add_host) sw-edge-03: the name is taken.')).toBe(
      'The name is taken.',
    );
    expect(refusalWords('No such inventory')).toBe('No such inventory');
    expect(iniFile('inventory.ini')).toBe(true);
    expect(iniFile('hosts')).toBe(true);
    expect(iniFile('inventories/lab.yml')).toBe(false);
    expect(iniFile('inventory/')).toBe(false);
  });

  it("names the workspace as the project's other tabs do, and counts its branches (AFS-303)", async () => {
    routes['GET /workspaces'] = () => ({ body: [{ id: 'w1', key: 'net', name: 'Network team' }] });
    await open();
    const crumbs = document.querySelector('.crumbs') as HTMLElement;
    await waitFor(() => expect(crumbs.textContent).toContain('Network team'));
    const branches = screen.getByRole('link', { name: /Branches/ });
    await waitFor(() => expect(branches.textContent).toMatch(/Branches\s*1/));
    cleanup();
    // The Branches tab ends the trail with its own name.
    window.history.replaceState(null, '', '/w/net/edge/branches');
    render(<App />);
    await waitFor(() =>
      expect(document.querySelector('.crumbs [aria-current="page"]')?.textContent).toBe('Branches'),
    );
  });

  it('moves in the group tree with the arrow keys, Home and End', async () => {
    await open();
    const tree = screen.getByRole('region', { name: 'Groups and hosts' });
    const rows = () => [...tree.querySelectorAll<HTMLButtonElement>('button.inv-row')];
    const first = rows()[0] as HTMLButtonElement;
    first.focus();
    fireEvent.keyDown(first, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(rows()[1]);
    fireEvent.keyDown(document.activeElement as Element, { key: 'End' });
    expect(document.activeElement).toBe(rows().at(-1));
    fireEvent.keyDown(document.activeElement as Element, { key: 'Home' });
    expect(document.activeElement).toBe(first);
    // Left on the open `all` folds it; Right unfolds it again.
    fireEvent.keyDown(first, { key: 'ArrowLeft' });
    expect(rows()).toHaveLength(1);
    fireEvent.keyDown(first, { key: 'ArrowRight' });
    expect(rows().length).toBeGreaterThan(1);
    expect(screen.getByRole('button', { name: 'Fold the group all' })).toBeTruthy();
  });
  it('says one change of several that holds a secret in the singular, after a space (AFS-308)', async () => {
    await open();
    addVar('api_token', 'fictional-token-3');
    const form = addHost('sw-edge-03');
    fireEvent.click(within(form).getByRole('button', { name: 'Add' }));
    expect(await screen.findByText('2 changes')).toBeTruthy();
    const bar = screen.getByRole('region', { name: 'Changes not saved' });
    await waitFor(() =>
      expect(bar.textContent).toMatch(
        /\. 1 of them holds a secret value: until Save it is not kept/,
      ),
    );
    expect(heldWords(1, 1)).toMatch(/^It holds a secret value/);
    expect(heldWords(2, 2)).toMatch(/^They hold secret values/);
    expect(heldWords(2, 3)).toMatch(/^2 of them hold secret values/);
  });

  it('asks before the page is left or reloaded with a change that holds a secret only (AFS-308)', async () => {
    await open();
    addVar('api_token', 'fictional-token-4');
    expect(await screen.findByText('1 change')).toBeTruthy();
    expect(stored()).toBe('');
    const leaving = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leaving);
    expect(leaving.defaultPrevented).toBe(true);
  });

  it('keeps the place in the details after Remove, and focuses the form Move and Add to group open (AFS-308)', async () => {
    routes['GET /projects/p1/inventory'] = () => ({
      body: {
        branch: 'main',
        commit: COMMIT,
        inventory: FILE,
        inventories: [
          { path: FILE, named: true },
          { path: 'lab.ini', usedBy: ['Edge lab hosts'] },
        ],
        model: {
          ...model(),
          groups: [
            ...model().groups,
            {
              name: 'core',
              written: true,
              at: { file: FILE, line: 9 },
              parents: ['all'],
              children: [],
              hosts: [],
              hostLines: [],
              hostCount: 0,
              vars: [],
            },
          ],
        },
        mayChange: true,
      },
    });
    await open();
    expect(screen.getByRole('option', { name: 'lab.ini · used by Edge lab hosts' })).toBeTruthy();
    const move = screen.getByRole('button', { name: 'Move to group…' });
    move.focus();
    fireEvent.click(move);
    expect(document.activeElement).toBe(screen.getByLabelText('From'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    // AFS-367 (R3E2-2): closed, the form gives the focus back to the button that opened it.
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Move to group…' })),
    );
    const rename = screen.getByRole('button', { name: 'Rename' });
    rename.focus();
    fireEvent.click(rename);
    fireEvent.keyDown(screen.getByLabelText('New name'), { key: 'Escape' });
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Rename' })),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Add to group…' }));
    expect(document.activeElement).toBe(screen.getByLabelText('Group'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    const details = screen.getByRole('region', { name: 'Details' });
    vi.stubGlobal('confirm', () => true);
    fireEvent.click(within(details).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(document.activeElement).toBe(details));
    expect(usedByWords(['a', 'b', 'c', 'd'])).toBe('used by a, b and 2 more');
  });
});

// AFS-357 R1E2-5: a host added into a folded group is shown: its groups unfold, up to `all`.
describe('the question before a group is removed (AFD-563)', () => {
  it('names the hosts that leave the inventory and the groups that stay', () => {
    const model = {
      groups: [],
      hosts: [
        { name: 'sw-edge-01', written: true, groups: ['edge'] },
        { name: 'fw-01', written: true, groups: ['edge', 'core'] },
      ],
    };
    const group = { name: 'edge', children: ['lab'] } as never;
    expect(removeGroupWords(group, model)).toBe(
      'Remove the group edge? Its hosts stay in their other groups. In no other group, so they leave the inventory: sw-edge-01. The groups in it stay: lab.',
    );
  });
});

describe('the tree after Add host', () => {
  it('unfolds the groups a host or group added is in', () => {
    const model = {
      hosts: [{ name: 'fw-01', written: true, groups: ['edge'] }],
      groups: [
        { name: 'all', parents: [] },
        { name: 'branches', parents: ['all'] },
        { name: 'edge', parents: ['branches'] },
      ],
    } as unknown as Parameters<typeof groupsToOpen>[0];
    expect(groupsToOpen(model, { kind: 'host', name: 'fw-01' }).sort()).toEqual([
      'all',
      'branches',
      'edge',
    ]);
    expect(groupsToOpen(model, { kind: 'group', name: 'edge' }).sort()).toEqual([
      'all',
      'branches',
    ]);
    // Not in the preview yet: nothing to unfold.
    expect(groupsToOpen(model, { kind: 'host', name: 'sw-edge-01' })).toEqual([]);
  });
});
