// AFS-200 (ADR-0041 §4): Govern › Settings with the server played by the test. A setting the
// environment gives is fixed with its variable; one saved for a restart shows the running and the
// saved value with Discard and a banner; changes pile up until Save, which sends them all and
// shows each refusal at its row; search filters the rows; the certificate page says what waits.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SettingsView, SettingView } from '../../src/server/settings/types';
import { App } from '../../src/web/app';
import { navigate } from '../../src/web/router';

const dana = { id: 'u1', login: 'dana', name: 'Dana Whitfield', admin: true, groups: [] };

const setting = (s: Partial<SettingView> & Pick<SettingView, 'name' | 'label' | 'group'>) =>
  ({ help: 'Help words.', kind: 'now', type: 'number', source: 'default', ...s }) as SettingView;
const VIEW: SettingsView = {
  restartNeeded: ['Listen port'],
  settings: [
    setting({
      name: 'AFS_RUN_TIMEOUT_MINUTES',
      label: 'Run timeout',
      group: 'Runs',
      unit: 'minutes',
      min: 1,
      max: 10080,
      default: '240',
      running: '120',
      source: 'environment',
      fixed: true,
    }),
    setting({
      name: 'AFS_RUN_STEP_TIMEOUT_MINUTES',
      label: 'Step timeout',
      group: 'Runs',
      unit: 'minutes',
      min: 1,
      max: 1440,
      default: '60',
      running: '60',
    }),
    setting({
      name: 'AFS_PORT',
      label: 'Listen port',
      group: 'Address and TLS',
      kind: 'restart',
      min: 1,
      max: 65535,
      default: '8443',
      running: '8443',
      pending: '9443',
      source: 'default',
      changed: { by: 'Dana Whitfield', at: '2026-12-02T10:00:00.000Z' },
    }),
    setting({
      name: 'AFS_DATABASE_URL',
      label: 'Database',
      group: 'Storage and database',
      kind: 'environment',
      type: 'text',
      running: 'PostgreSQL at db.example.com',
    }),
    setting({
      name: 'AFS_MASTER_KEY_FILE',
      label: 'Master key file',
      group: 'Storage and database',
      kind: 'environment',
      type: 'text',
      defaultWords: 'master.key in the data folder',
    }),
    setting({
      name: 'AFS_METRICS_TOKEN',
      label: 'Metrics token',
      group: 'Logs and metrics',
      kind: 'secret',
      type: 'text',
      running: 'set',
      source: 'page',
    }),
  ],
};

let asked: { key: string; body?: unknown }[];
let routes: Record<string, (body?: unknown) => { status?: number; body?: unknown }>;
beforeEach(() => {
  asked = [];
  window.scrollTo = () => undefined;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${url.replace('/api/v1', '')}`;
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
    'GET /workspaces': () => ({ body: [] }),
    'GET /admin/settings': () => ({ body: VIEW }),
  };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const row = (name: string) => document.querySelector(`[data-setting="${name}"]`) as HTMLElement;

describe('Settings', () => {
  it('says where each value comes from: the environment fixed, a pending restart, environment only, a secret', async () => {
    window.history.replaceState(null, '', '/admin/settings');
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Settings' });
    await waitFor(() => expect(row('AFS_PORT')).toBeTruthy());
    expect(screen.getByRole('status').textContent).toContain(
      '1 saved setting waits for a restart: Listen port (running 8443, saved 9443)',
    );
    const timeout = row('AFS_RUN_TIMEOUT_MINUTES');
    expect(within(timeout).queryByRole('spinbutton')).toBeNull();
    expect(timeout.textContent).toContain('set by AFS_RUN_TIMEOUT_MINUTES in the environment');
    const port = row('AFS_PORT');
    expect(port.textContent).toMatch(/Running: 8443 · Saved: 9443.*applies at the next start/);
    expect(within(port).getByRole('button', { name: 'Discard Listen port' })).toBeTruthy();
    expect(row('AFS_DATABASE_URL').textContent).toContain('PostgreSQL at db.example.com');
    expect(row('AFS_DATABASE_URL').textContent).toContain('environment only');
    expect(row('AFS_METRICS_TOKEN').textContent).toContain('set');
    // The parts with their own page come first.
    expect(screen.getByRole('heading', { name: 'Parts with their own page' })).toBeTruthy();
  });

  it('piles changes up until Save, sends them all, and shows a refusal at its row', async () => {
    let tries = 0;
    routes['PATCH /admin/settings'] = () =>
      ++tries === 1
        ? {
            status: 422,
            body: {
              error: 'invalid',
              message: 'Not saved: 1 problem',
              problems: [
                {
                  field: 'AFS_RUN_STEP_TIMEOUT_MINUTES',
                  message: 'AFS_RUN_STEP_TIMEOUT_MINUTES is "5000": a number from 1 to 1440',
                },
              ],
            },
          }
        : { body: VIEW };
    window.history.replaceState(null, '', '/admin/settings');
    render(<App />);
    const step = await screen.findByRole('spinbutton', { name: 'Step timeout' });
    fireEvent.change(step, { target: { value: '5000' } });
    fireEvent.click(within(row('AFS_PORT')).getByRole('button', { name: 'Discard Listen port' }));
    const bar = screen.getByRole('region', { name: 'Unsaved settings' });
    expect(bar.textContent).toContain('2 changes');
    expect(bar.textContent).toContain('Step timeout 60 → 5000');
    expect(bar.textContent).toContain('Listen port: drop the saved value');
    fireEvent.click(within(bar).getByRole('button', { name: 'Save 2 changes' }));
    await waitFor(() =>
      expect(within(row('AFS_RUN_STEP_TIMEOUT_MINUTES')).getByRole('alert').textContent).toMatch(
        /from 1 to 1440/,
      ),
    );
    expect(asked.find((a) => a.key === 'PATCH /admin/settings')?.body).toEqual({
      values: { AFS_RUN_STEP_TIMEOUT_MINUTES: '5000', AFS_PORT: { discard: true } },
    });
    // Corrected and saved: the bar goes.
    fireEvent.change(step, { target: { value: '90' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save 2 changes' }));
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Unsaved settings' })).toBeNull(),
    );
    expect(screen.getByText('Saved 2 changes.')).toBeTruthy();
  });

  it('names each row button by its setting, keeps the focus off the body, and marks the row a link led to (AFS-360)', async () => {
    window.history.replaceState(null, '', '/admin/settings#AFS_DATABASE_URL');
    render(<App />);
    await waitFor(() => expect(row('AFS_DATABASE_URL')?.className).toContain('setting-landed'));
    // A setting with no field takes the focus itself.
    expect(document.activeElement).toBe(row('AFS_DATABASE_URL'));
    // Unset, the server uses its default: said so, not "not set".
    expect(row('AFS_MASTER_KEY_FILE').textContent).toContain(
      'default (master.key in the data folder)',
    );
    const step = screen.getByRole('spinbutton', { name: 'Step timeout' });
    step.focus();
    fireEvent.change(step, { target: { value: '90' } });
    const undo = within(row('AFS_RUN_STEP_TIMEOUT_MINUTES')).getByRole('button', {
      name: 'Undo Step timeout',
    });
    undo.focus();
    fireEvent.click(undo);
    await waitFor(() => expect(document.activeElement).toBe(step));
    fireEvent.change(step, { target: { value: '90' } });
    const discard = within(screen.getByRole('region', { name: 'Unsaved settings' })).getByRole(
      'button',
      { name: 'Discard' },
    );
    discard.focus();
    fireEvent.click(discard);
    await waitFor(() => expect(document.activeElement).toBe(step));
  });

  it('a link to another setting on the Settings page itself lands there and moves the mark (AFS-361)', async () => {
    window.history.replaceState(null, '', '/admin/settings#AFS_DATABASE_URL');
    render(<App />);
    await waitFor(() => expect(row('AFS_DATABASE_URL')?.className).toContain('setting-landed'));
    // The menu's search goes to the same page with another hash: only the hash changes.
    act(() => navigate('/admin/settings#AFS_METRICS_TOKEN'));
    await waitFor(() => expect(row('AFS_METRICS_TOKEN')?.className).toContain('setting-landed'));
    expect(row('AFS_DATABASE_URL').className).not.toContain('setting-landed');
    expect(document.activeElement).not.toBe(document.body);
    expect(row('AFS_METRICS_TOKEN').contains(document.activeElement)).toBe(true);
  });

  it('a new port says where the server answers after the restart', async () => {
    window.history.replaceState(null, '', '/admin/settings');
    render(<App />);
    const port = await screen.findByRole('spinbutton', { name: 'Listen port' });
    fireEvent.change(port, { target: { value: '9444' } });
    expect(screen.getByRole('region', { name: 'Unsaved settings' }).textContent).toContain(
      `After the restart the server answers at https://${window.location.hostname}:9444.`,
    );
  });

  it('search filters the rows by name, variable or help', async () => {
    window.history.replaceState(null, '', '/admin/settings');
    render(<App />);
    await waitFor(() => expect(row('AFS_PORT')).toBeTruthy());
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search settings' }), {
      target: { value: 'metrics_token' },
    });
    expect(row('AFS_PORT')).toBeNull();
    expect(row('AFS_METRICS_TOKEN')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Parts with their own page' })).toBeNull();
  });

  it('AFS-370: search finds a section by its name, and the parts with their own page', async () => {
    window.history.replaceState(null, '', '/admin/settings');
    render(<App />);
    await waitFor(() => expect(row('AFS_PORT')).toBeTruthy());
    const search = screen.getByRole('searchbox', { name: 'Search settings' });
    fireEvent.change(search, { target: { value: 'logs' } });
    expect(row('AFS_METRICS_TOKEN')).toBeTruthy();
    expect(row('AFS_PORT')).toBeNull();
    // A part with its own page, by its words: not "No setting matches".
    fireEvent.change(search, { target: { value: 'smtp' } });
    expect(row('AFS_METRICS_TOKEN')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Parts with their own page' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Notifications' })).toBeTruthy();
    expect(screen.queryByText('No setting matches.')).toBeNull();
    fireEvent.change(search, { target: { value: 'nothing-like-this' } });
    expect(screen.getByText('No setting matches.')).toBeTruthy();
  });

  it('AFS-370: a setting of ticks with none ticked says to tick one, and Save waits', async () => {
    routes['GET /admin/settings'] = () => ({
      body: {
        ...VIEW,
        settings: [
          ...VIEW.settings,
          setting({
            name: 'AFS_LAST_RESORT_WHEN',
            label: 'Last resort condition',
            group: 'Runs',
            type: 'choices',
            choices: ['no-worker', 'all-busy'],
            default: 'no-worker',
            running: 'no-worker',
          }),
        ],
      },
    });
    window.history.replaceState(null, '', '/admin/settings');
    render(<App />);
    await waitFor(() => expect(row('AFS_LAST_RESORT_WHEN')).toBeTruthy());
    fireEvent.click(
      within(row('AFS_LAST_RESORT_WHEN')).getByRole('checkbox', { name: 'no worker' }),
    );
    expect(within(row('AFS_LAST_RESORT_WHEN')).getByText('Tick at least one.')).toBeTruthy();
    expect(
      screen.getByText(/Not saved yet: tick at least one for Last resort condition/),
    ).toBeTruthy();
    expect(screen.getByText(/Last resort condition: none ticked./)).toBeTruthy();
    const save = screen.getByRole('button', { name: /^Save/ }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(asked.some((a) => a.key.startsWith('PUT /admin/settings'))).toBe(false);
  });

  it('the certificate page says which address settings wait for a restart', async () => {
    routes['GET /admin/certificate'] = () => ({ body: { tls: 'on', defaultNames: [] } });
    routes['GET /admin/certificate/history'] = () => ({ body: [] });
    window.history.replaceState(null, '', '/admin/certificate');
    render(<App />);
    await waitFor(() =>
      expect(document.querySelector('[data-restart-line]')?.textContent).toContain(
        '1 saved setting waits for a restart: Listen port.',
      ),
    );
  });
});
