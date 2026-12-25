// AFS-329 (ADR-0041 §1.3, §1.6, §1.7): Govern › Workers with the server played by the test. The
// list puts the built-in worker first and says each state in words; Register shows the one-time
// token inside the command and keeps it nowhere once closed; a worker's page drains, and revokes
// only after naming what the worker holds; the built-in worker offers no action.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkerInfo } from '../../src/server/workers/types';
import { App } from '../../src/web/app';

const dana = { id: 'u1', login: 'dana', name: 'Dana Whitfield', admin: true, groups: [] };
const NOW = new Date().toISOString();
const AGO = (ms: number) => new Date(Date.now() - ms).toISOString();

const worker = (
  w: Partial<WorkerInfo> & Pick<WorkerInfo, 'id' | 'name' | 'state'>,
): WorkerInfo => ({
  builtIn: false,
  draining: false,
  tags: [],
  allWorkspaces: true,
  workspaces: [],
  slots: 2,
  used: 0,
  createdAt: NOW,
  ...w,
});
const SERVER = worker({
  id: 'server',
  name: 'server',
  state: 'online',
  builtIn: true,
  tags: ['server'],
  slots: 4,
  used: 1,
  version: '1.4.1',
});
const EAST = worker({
  id: 'w1',
  name: 'fw-01',
  state: 'online',
  tags: ['site-a'],
  allWorkspaces: false,
  workspaces: [{ id: 's1', key: 'network', name: 'Network' }],
  used: 2,
  version: '1.4.1',
  engine: 'docker 27.3',
  os: 'linux x64',
  address: '192.0.2.41',
  lastSeenAt: AGO(4000),
  tokenAt: NOW,
  createdBy: 'dana',
  imageCount: 1,
  images: [{ name: 'registry.example.com/net/edge-ee:2026.11', digest: 'sha256:abc' }],
});
const DOWN = worker({
  id: 'w2',
  name: 'sw-edge-01',
  state: 'offline',
  tags: ['site-a'],
  version: '1.4.1',
  lastSeenAt: AGO(6 * 60_000),
});
const OLD = worker({
  id: 'w3',
  name: 'dmz-1',
  state: 'update-needed',
  version: '1.4.0',
  lastSeenAt: AGO(9000),
});
const TOKEN = 'afsr_testtokentesttokentesttokentesttokenabc';

let asked: { key: string; body?: unknown }[];
let routes: Record<string, (body?: unknown) => { status?: number; body?: unknown }>;
beforeEach(() => {
  asked = [];
  window.scrollTo = () => undefined;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${url.replace('/api/v2', '')}`;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    asked.push({ key, body });
    const answer = routes[key]?.(body) ?? {
      status: 404,
      body: { error: 'not_found', message: key },
    };
    const status = answer.status ?? 200;
    return { ok: status < 300, status, json: async () => answer.body } as Response;
  });
  routes = {
    'GET /session': () => ({ body: dana }),
    'GET /workspaces': () => ({
      body: [{ id: 's1', key: 'network', name: 'Network', projects: 0, selfApprove: false }],
    }),
    'GET /api/meta': () => ({ body: { name: 'ansible-flow-server', version: '1.4.1' } }),
    'GET /admin/certificate': () => ({
      body: {
        tls: 'on',
        defaultNames: [],
        current: {
          source: 'self-signed',
          info: {
            subject: 'CN=flows.example.com',
            issuer: 'CN=flows.example.com',
            names: ['flows.example.com'],
            notBefore: NOW,
            notAfter: NOW,
            daysLeft: 300,
            selfSigned: true,
            fingerprint: '4F:9A:0C:21:7E',
            chain: 0,
          },
        },
      },
    }),
    'GET /admin/workers': () => ({ body: [SERVER, EAST, DOWN, OLD] }),
    'GET /admin/workers/w1': () => ({ body: EAST }),
    'GET /admin/workers/server': () => ({ body: SERVER }),
  };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const rowOf = (name: string) => document.querySelector(`[data-worker="${name}"]`) as HTMLElement;

describe('Workers', () => {
  it('lists the built-in worker first and says each state in words, with the offline one named', async () => {
    window.history.replaceState(null, '', '/admin/workers');
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Workers' });
    await waitFor(() => expect(rowOf('server')).toBeTruthy());
    const rows = [...document.querySelectorAll('[data-worker]')].map((r) =>
      r.getAttribute('data-worker'),
    );
    expect(rows).toEqual(['server', 'fw-01', 'sw-edge-01', 'dmz-1']);
    expect(rowOf('server').textContent).toContain('built in');
    expect(rowOf('server').textContent).toContain('1 of 4');
    expect(rowOf('fw-01').textContent).toMatch(/online.*site-a.*Network.*2 of 2/);
    // Offline: no slot count to trust, and a note above the list.
    expect(rowOf('sw-edge-01').textContent).toContain('offline');
    expect(rowOf('sw-edge-01').textContent).toContain('none in use');
    expect(screen.getByRole('status').textContent).toMatch(/sw-edge-01 has been offline since 6/);
    expect(rowOf('dmz-1').textContent).toContain(
      'update neededThe server is 1.4.1. It takes no job until updated.',
    );
    // The menu's Govern has the page, marked as the current one.
    const link = screen.getByRole('link', { name: 'Workers', current: 'page' });
    expect(link.getAttribute('href')).toBe('/admin/workers');
  });

  it('AFS-473: an online worker that can run nothing is not ready, and why is said', async () => {
    routes['GET /admin/workers'] = () => ({
      body: [
        SERVER,
        {
          ...EAST,
          used: 0,
          health: {
            unsent: 0,
            spoolMb: 0,
            spoolMaxMb: 500,
            cacheMb: 0,
            cacheMaxMb: 500,
            notReady: 'its container engine does not answer',
          },
        },
      ],
    });
    window.history.replaceState(null, '', '/admin/workers');
    render(<App />);
    await waitFor(() => expect(rowOf('fw-01')).toBeTruthy());
    expect(rowOf('fw-01').textContent).toContain(
      'not readyIts container engine does not answer. It takes no job until that is fixed on its machine.',
    );
  });

  it('AFS-370: a tag the server refuses is said while typed and stays typed; 16 is the most', async () => {
    window.history.replaceState(null, '', '/admin/workers');
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Register a worker…' }));
    const dialog = screen.getByRole('dialog', { name: 'Register a worker' });
    const tags = within(dialog).getByRole('textbox', { name: 'Tags' }) as HTMLInputElement;
    fireEvent.change(tags, { target: { value: 'site a' } });
    expect(within(dialog).getByText(/^"site a" is not a tag: 1 to 40 lower-case/)).toBeTruthy();
    fireEvent.keyDown(tags, { key: 'Enter' });
    expect(within(dialog).queryByRole('button', { name: /^Remove the tag/ })).toBeNull();
    expect(tags.value).toBe('site a');
    // Pasted: what can be added is, the rest stays typed with why.
    const many = Array.from({ length: 17 }, (_, i) => `rack-${i + 1}`);
    fireEvent.change(tags, { target: { value: `${many.join(', ')},` } });
    expect(within(dialog).getAllByRole('button', { name: /^Remove the tag/ })).toHaveLength(16);
    expect(tags.value).toBe('rack-17');
    expect(
      within(dialog).getByText(/A worker has at most 16 tags: rack-17 is not added/),
    ).toBeTruthy();
  });

  it('registers one and shows its token once, inside the command, kept nowhere after Done', async () => {
    routes['POST /admin/workers'] = (body) => ({
      status: 201,
      body: {
        worker: worker({
          id: 'w9',
          name: (body as { name: string }).name,
          state: 'waiting',
          tags: (body as { tags: string[] }).tags,
        }),
        registration: { token: TOKEN, expiresAt: NOW },
      },
    });
    window.history.replaceState(null, '', '/admin/workers');
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Register a worker…' }));
    const dialog = screen.getByRole('dialog', { name: 'Register a worker' });
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Name' }), {
      target: { value: 'FW-02' },
    });
    const tags = within(dialog).getByRole('textbox', { name: 'Tags' });
    // Enter adds a tag, Backspace in the empty box takes the last one back.
    for (const t of ['site-a', 'gpu']) {
      fireEvent.change(tags, { target: { value: t } });
      fireEvent.keyDown(tags, { key: 'Enter' });
    }
    expect(within(dialog).getByRole('button', { name: 'Remove the tag gpu' })).toBeTruthy();
    fireEvent.keyDown(tags, { key: 'Backspace' });
    expect(within(dialog).queryByRole('button', { name: 'Remove the tag gpu' })).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Register' }));
    const shown = await screen.findByRole('dialog', { name: 'fw-02 is registered' });
    expect(asked.find((a) => a.key === 'POST /admin/workers')?.body).toEqual({
      name: 'fw-02',
      tags: ['site-a'],
      workspaces: 'all',
      slots: 2,
    });
    await waitFor(() =>
      expect(shown.querySelector('pre')?.textContent).toContain('AFS_SERVER_FINGERPRINT='),
    );
    const command = shown.querySelector('pre')?.textContent ?? '';
    expect(command).toContain(`AFS_REGISTRATION_TOKEN=${TOKEN}`);
    expect(command).toContain('AFS_SERVER_FINGERPRINT=sha256:4F:9A:0C:21:7E');
    expect(command).toContain('ghcr.io/chistokhinsv/ansible-flow-server:1.4.1 worker');
    // Podman's command carries the same token.
    fireEvent.click(within(shown).getByRole('radio', { name: 'Podman' }));
    expect(shown.querySelector('pre')?.textContent).toMatch(/^podman run .*\n[\s\S]*afsr_/);
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    fireEvent.click(within(shown).getByRole('button', { name: 'Copy command' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expect.stringContaining(TOKEN)));
    fireEvent.click(within(shown).getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.body.innerHTML).not.toContain(TOKEN);
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain(TOKEN);
    expect(window.location.href).not.toContain(TOKEN);
  });

  it('drains a worker, and revokes it only after naming what it holds', async () => {
    routes['POST /admin/workers/w1/drain'] = () => ({
      body: { ...EAST, state: 'draining', draining: true },
    });
    routes['POST /admin/workers/w1/revoke?preview=true'] = () => ({
      body: { worker: EAST, runs: [{ id: 'r412', number: 412, flow: 'Edge baseline' }] },
    });
    routes['POST /admin/workers/w1/revoke'] = () => ({
      body: { worker: { ...EAST, state: 'revoked' }, runs: [] },
    });
    window.history.replaceState(null, '', '/admin/workers/w1');
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'fw-01' });
    const details = screen.getByRole('region', { name: 'Details' });
    expect(details.textContent).toContain('Calls from192.0.2.41');
    expect(details.textContent).toContain("1.4.1, the server's");
    expect(screen.getByRole('region', { name: 'Images here' }).textContent).toContain(
      'registry.example.com/net/edge-ee:2026.11',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Drain' }));
    await screen.findByRole('button', { name: 'Resume' });
    expect(screen.getByRole('status').textContent).toContain('fw-01 takes no new job');
    fireEvent.click(screen.getByRole('button', { name: 'Revoke…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Revoke fw-01' });
    await waitFor(() => expect(dialog.textContent).toContain('#412 Edge baseline'));
    expect(asked.some((a) => a.key === 'POST /admin/workers/w1/revoke')).toBe(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(asked.some((a) => a.key === 'POST /admin/workers/w1/revoke')).toBe(true);
    expect(screen.getByRole('status').textContent).toContain('Revoked fw-01');
    // Revoked: only Remove is left.
    expect(screen.queryByRole('button', { name: 'Drain' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Remove' })).toBeTruthy();
  });

  it('the start command and the collection line use the server addresses; "Only these" needs one (AFS-348, AFS-360)', async () => {
    routes['POST /admin/workers'] = (body) => ({
      status: 201,
      body: {
        worker: worker({ id: 'w9', name: (body as { name: string }).name, state: 'waiting' }),
        registration: { token: TOKEN, expiresAt: NOW },
        server: { url: 'https://flows.example.com:8443', runUrl: 'https://192.0.2.10:8443' },
      },
    });
    window.history.replaceState(null, '', '/admin/workers');
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Register a worker…' }));
    const dialog = screen.getByRole('dialog', { name: 'Register a worker' });
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Name' }), {
      target: { value: 'fw-03' },
    });
    // A restricted choice with nothing ticked is not sent as "all".
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Only these:' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Register' }));
    await waitFor(() => expect(dialog.textContent).toContain('Tick at least one workspace'));
    expect(asked.some((a) => a.key === 'POST /admin/workers')).toBe(false);
    fireEvent.click(await within(dialog).findByRole('checkbox', { name: 'Network' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Register' }));
    const shown = await screen.findByRole('dialog', { name: 'fw-03 is registered' });
    expect(asked.find((a) => a.key === 'POST /admin/workers')?.body).toMatchObject({
      workspaces: ['s1'],
    });
    expect(shown.querySelector('pre')?.textContent).toContain(
      'AFS_SERVER_URL=https://flows.example.com:8443',
    );
    expect(shown.textContent).toContain('outgoing HTTPS to flows.example.com:8443');
    expect(shown.textContent).toContain(
      "Runs that use the Ansible collection call https://192.0.2.10:8443 from the worker's",
    );
  });

  it('lists a scenario check job as such, with no run number (AFS-360)', async () => {
    routes['GET /admin/workers/server/jobs'] = () => ({
      body: {
        running: [],
        recent: [
          {
            id: 'j1',
            number: -3,
            kind: 'scenarios',
            flow: 'Hello',
            mode: 'check',
            state: 'failed',
            endedAt: NOW,
          },
          {
            id: 'r7',
            number: 7,
            flow: 'Edge baseline',
            mode: 'check',
            state: 'succeeded',
            endedAt: NOW,
          },
        ],
      },
    });
    window.history.replaceState(null, '', '/admin/workers/server');
    render(<App />);
    const recent = await screen.findByRole('region', { name: 'Recent jobs' });
    await waitFor(() => expect(recent.textContent).toContain('scenario check'));
    expect(recent.textContent).not.toContain('#-3');
    expect(within(recent).getByRole('link', { name: '#7' }).getAttribute('href')).toBe('/runs/r7');
    expect(within(recent).getAllByRole('link')).toHaveLength(1);
  });

  it('shows the built-in worker as such, with no action', async () => {
    window.history.replaceState(null, '', '/admin/workers/server');
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'server' });
    expect(screen.getByText('built in')).toBeTruthy();
    expect(screen.getByText(/The server's own executor/)).toBeTruthy();
    for (const name of ['Edit…', 'Drain', 'Rotate token', 'Revoke…', 'Remove'])
      expect(screen.queryByRole('button', { name })).toBeNull();
  });
});
