// The Server certificate page and banner (AFS-54), with the server played by the test: the
// certificate in use with its days left, a request made then downloadable, an install refused
// with every reason and then accepted, a rollback; administrators see a banner on every page while
// the certificate nears its end, and others never ask. AFS-88: the history comes before the ways
// to replace the certificate, and one way's form shows at a time.
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../src/web/app';

const dana = { id: 'u1', login: 'dana', name: 'Dana Reyes', admin: true, groups: [] };
const omar = { id: 'u2', login: 'omar', name: 'Omar Haddad', admin: false, groups: [] };
const info = (daysLeft: number, extra: Record<string, unknown> = {}) => ({
  subject: 'CN=flows.example.net',
  issuer: 'CN=flows.example.net',
  names: ['flows.example.net', 'localhost'],
  notBefore: '2026-01-01T00:00:00.000Z',
  notAfter: '2027-01-01T00:00:00.000Z',
  daysLeft,
  selfSigned: true,
  fingerprint: 'AA:BB:CC',
  chain: 0,
  ...extra,
});

let asked: { key: string; body?: unknown }[];
let routes: Record<string, (body?: unknown) => { status?: number; body?: unknown }>;
beforeEach(() => {
  asked = [];
  window.scrollTo = () => undefined;
  vi.stubGlobal('confirm', () => true);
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
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const sent = (key: string) => asked.filter((a) => a.key === key).map((a) => a.body);

describe('the Server certificate page', () => {
  it('requests, refuses with every reason, installs, rolls back', async () => {
    let state: Record<string, unknown> = {
      tls: 'on',
      current: { source: 'self-signed', info: info(200) },
      host: 'flows.example.net',
      defaultNames: ['flows.example.net', 'localhost'],
    };
    routes = {
      'GET /session': () => ({ body: dana }),
      'GET /admin/certificate': () => ({ body: state }),
      'GET /admin/certificate/history': () => ({ body: [] }),
      'POST /admin/certificate/request': () => {
        state = { ...state, request: '-----BEGIN CERTIFICATE REQUEST-----' };
        return { status: 201, body: state };
      },
      'POST /admin/certificate/install': (body) => {
        if ((body as { certificate: string }).certificate === 'nonsense')
          return {
            status: 422,
            body: {
              error: 'refused',
              message: 'The certificate was not installed',
              problems: [
                'The private key does not belong to this certificate',
                'The certificate is not good for flows.example.net',
              ],
            },
          };
        state = {
          ...state,
          request: undefined,
          current: {
            source: 'installed',
            info: info(397, { selfSigned: false, issuer: 'CN=Example Issuing CA' }),
          },
          previous: info(200),
        };
        return { body: state };
      },
      'POST /admin/certificate/rollback': () => {
        state = { ...state, current: { source: 'self-signed', info: info(200) } };
        return { body: state };
      },
    };
    window.history.replaceState(null, '', '/admin/certificate');
    render(<App />);
    const inUse = (await screen.findByRole('heading', { name: 'In use' })).closest(
      'section',
    ) as HTMLElement;
    expect(within(inUse).getByText('200 days left')).toBeTruthy();
    expect(within(inUse).getByText('itself (self-signed)')).toBeTruthy();
    // AFS-305: the certificate in use downloads from where clients get it.
    expect(
      within(inUse).getByRole('link', { name: 'Download the certificate' }).getAttribute('href'),
    ).toBe('/api/v1/certificate.pem');
    // No banner on this page, and none with 200 days left.
    expect(screen.queryByText(/The server certificate ends/)).toBeNull();

    // What happened comes before what can be done, and no form shows until a way is chosen.
    const history = screen.getByRole('heading', { name: 'History' });
    const replace = screen.getByRole('heading', { name: 'Replace the certificate' });
    expect(
      history.compareDocumentPosition(replace) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getAllByRole('radio').map((r) => (r as HTMLInputElement).checked)).toEqual([
      false,
      false,
      false,
    ]);
    expect(screen.queryByRole('button', { name: 'Make the request' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Install' })).toBeNull();

    fireEvent.click(screen.getByRole('radio', { name: 'Install a PFX file' }));
    expect(screen.getByLabelText('PFX file')).toBeTruthy();
    fireEvent.click(
      screen.getByRole('radio', { name: 'Request one from your certificate authority' }),
    );
    // One form at a time.
    expect(screen.queryByLabelText('PFX file')).toBeNull();
    expect(screen.queryByLabelText('Certificate')).toBeNull();
    fireEvent.change(screen.getByLabelText('Organization'), {
      target: { value: 'Example Networks' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Make the request' }));
    const link = await screen.findByRole('link', { name: 'Download the request' });
    expect(link.getAttribute('href')).toBe('/api/v1/admin/certificate/request.pem');
    expect(sent('POST /admin/certificate/request')).toEqual([
      { names: ['flows.example.net'], organization: 'Example Networks' },
    ]);
    // The form closed; the waiting request is said with no way chosen, and leads to the install.
    expect(screen.queryByLabelText('Organization')).toBeNull();
    expect(screen.getByText(/A request waits for its signed certificate/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Install the signed certificate' }));

    const install = screen.getByRole('region', { name: 'Install a certificate (PEM)' });
    fireEvent.change(within(install).getByLabelText('Certificate'), {
      target: { value: 'nonsense' },
    });
    fireEvent.click(within(install).getByRole('button', { name: 'Install' }));
    const refusal = await within(install).findByRole('alert');
    expect(
      within(refusal)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual([
      // AFS-315: each reason is a sentence, with its full stop.
      'The private key does not belong to this certificate.',
      'The certificate is not good for flows.example.net.',
    ]);

    fireEvent.change(within(install).getByLabelText('Certificate'), {
      target: { value: '-----BEGIN CERTIFICATE-----signed' },
    });
    fireEvent.click(within(install).getByRole('button', { name: 'Install' }));
    await screen.findByText(/Installed\. New connections get the certificate now/);
    expect(within(inUse).getByText('CN=Example Issuing CA')).toBeTruthy();
    // No key given: the server answers the request with its own key.
    expect(sent('POST /admin/certificate/install').at(-1)).toEqual({
      certificate: '-----BEGIN CERTIFICATE-----signed',
    });

    fireEvent.click(screen.getByRole('button', { name: 'Roll back to it' }));
    await screen.findByText(/Done\. New connections/);
    expect(sent('POST /admin/certificate/rollback')).toHaveLength(1);
  });

  it('installs a PFX file with its passphrase, sent as base64', async () => {
    const state = {
      tls: 'on',
      current: { source: 'self-signed', info: info(200) },
      host: 'flows.example.net',
      defaultNames: ['flows.example.net'],
    };
    routes = {
      'GET /session': () => ({ body: dana }),
      'GET /admin/certificate': () => ({ body: state }),
      'GET /admin/certificate/history': () => ({ body: [] }),
      'POST /admin/certificate/install': () => ({
        body: { ...state, current: { source: 'installed', info: info(397) } },
      }),
    };
    window.history.replaceState(null, '', '/admin/certificate');
    render(<App />);
    fireEvent.click(await screen.findByRole('radio', { name: 'Install a PFX file' }));
    const panel = screen.getByRole('region', { name: 'Install a PFX file' });
    const install = within(panel).getByRole('button', { name: 'Install' }) as HTMLButtonElement;
    expect(install.disabled).toBe(true);
    const file = new File([new Uint8Array([0x30, 0x82, 0x01, 0xff])], 'flows.pfx');
    fireEvent.change(within(panel).getByLabelText('PFX file'), { target: { files: [file] } });
    fireEvent.change(within(panel).getByLabelText('Passphrase'), {
      target: { value: 'not-a-real-one' },
    });
    fireEvent.click(install);
    await screen.findByText(/Installed\. New connections get the certificate now/);
    expect(sent('POST /admin/certificate/install')).toEqual([
      { pfx: 'MIIB/w==', passphrase: 'not-a-real-one' },
    ]);
    // The form closes once installed, and the passphrase with it.
    expect(screen.queryByLabelText('Passphrase')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Install a PFX file' })).toBeNull();
  });

  it('warns administrators on every page when the end is near; others are never asked', async () => {
    routes = {
      'GET /session': () => ({ body: dana }),
      'GET /admin/certificate': () => ({
        body: { tls: 'on', current: { source: 'installed', info: info(12) }, defaultNames: [] },
      }),
      'GET /approvals': () => ({ body: [] }),
    };
    window.history.replaceState(null, '', '/approvals');
    render(<App />);
    const banner = await screen.findByText(/The server certificate ends in 12 days/);
    expect(within(banner).getByRole('link', { name: 'Replace it' }).getAttribute('href')).toBe(
      '/admin/certificate',
    );

    cleanup();
    asked = [];
    routes = { 'GET /session': () => ({ body: omar }), 'GET /approvals': () => ({ body: [] }) };
    render(<App />);
    await screen.findByRole('heading', { name: 'Approvals' });
    expect(asked.some((a) => a.key.startsWith('GET /admin/certificate'))).toBe(false);
  });
});

describe('workers that pin the certificate (AFS-351)', () => {
  it('New self-signed and the install forms name them, the ones not calling in apart', async () => {
    const remote = (name: string, state: string) => ({
      id: name,
      name,
      state,
      builtIn: false,
      draining: false,
      tags: [],
      allWorkspaces: true,
      workspaces: [],
      slots: 2,
      used: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    routes = {
      'GET /session': () => ({ body: dana }),
      'GET /workspaces': () => ({ body: [] }),
      'GET /admin/certificate': () => ({
        body: {
          tls: 'on',
          defaultNames: ['flows.example.net'],
          current: { source: 'self-signed', info: info(300) },
        },
      }),
      'GET /admin/certificate/history': () => ({ body: [] }),
      'GET /admin/workers': () => ({
        body: [
          { ...remote('server', 'online'), builtIn: true },
          remote('fw-01', 'online'),
          remote('sw-edge-01', 'offline'),
          remote('dmz-1', 'revoked'),
        ],
      }),
    };
    window.history.replaceState(null, '', '/admin/certificate');
    render(<App />);
    const note = await vi.waitFor(() => {
      const found = document.querySelector('[data-pinned-workers]');
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    expect(note.textContent).toContain('learn the new one from their next heartbeat: fw-01.');
    expect(note.textContent).toContain('Not calling in now: sw-edge-01.');
    expect(note.textContent).not.toContain('dmz-1');
    expect(note.textContent).not.toContain('server');
    let question = '';
    vi.stubGlobal('confirm', (q: string) => {
      question = q;
      return false;
    });
    fireEvent.click(screen.getByRole('button', { name: 'New self-signed' }));
    await vi.waitFor(() => expect(question).toContain('fw-01'));
    expect(question).toContain('sw-edge-01');
    expect(sent('POST /admin/certificate/self-signed')).toHaveLength(0);
    fireEvent.click(screen.getByRole('radio', { name: 'Install a PFX file' }));
    expect(
      within(screen.getByRole('region', { name: 'Install a PFX file' })).getByText(/sw-edge-01/),
    ).toBeTruthy();
  });
});

describe('IPv6 names (AFS-360)', () => {
  it('are said short', async () => {
    const { shortIp } = await import('../../src/web/certificate');
    expect(shortIp('0:0:0:0:0:0:0:1')).toBe('::1');
    expect(shortIp('2001:db8:0:0:0:0:0:10')).toBe('2001:db8::10');
    expect(shortIp('0:0:0:0:0:0:0:0')).toBe('::');
    expect(shortIp('flows.example.com')).toBe('flows.example.com');
    expect(shortIp('192.0.2.10')).toBe('192.0.2.10');
  });
});
