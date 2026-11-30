// AFS-225: the Inventory tab with the server played by the test: the tree and a host's variables,
// masked ones never shown and replaced write-only (typed twice); a change set previewed by the
// server, Review showing its masked diff, and Save as one request with the commit it began at.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../src/web/app';
import { messageFrom } from '../../src/web/inventory';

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
    const key = `${init.method ?? 'GET'} ${url.replace('/api/v1', '')}`;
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
        { op: 'set_var', host: 'sw-edge-01', key: 'ansible_password', value: 'new-secret-1' },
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
      await screen.findByText(/changing the inventory needs rw on the workspace/),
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
