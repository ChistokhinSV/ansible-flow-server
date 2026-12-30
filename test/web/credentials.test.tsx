// Credentials on the pages (AFS-63), with the server played by the test: a workspace's list with
// what each holds; an administrator adds one (secret inputs not filled by the browser), renames
// one without touching its secret, and is told why one in use cannot be deleted; someone else
// only sees the list. A project whose https source asks for a sign-in says so, and its
// administrator chooses the git credential.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../src/web/app';

const dana = { id: 'u1', login: 'dana', name: 'Dana Whitfield', admin: true, groups: [] };
const omar = { id: 'u2', login: 'omar', name: 'Omar Haddad', admin: false, groups: [] };
const network = { id: 'w1', key: 'network', name: 'Network team', projects: 1 };
const sshKey = {
  id: 'c1',
  workspace: 'w1',
  name: 'edge-ssh',
  kind: 'ssh_key',
  fields: { username: 'netops' },
  has: ['privateKey'],
  usedBy: 3,
  uses: [
    { kind: 'project', project: 'edge', name: 'Edge' },
    { kind: 'launch', project: 'edge', id: 'lc1', name: 'nightly backup' },
    { kind: 'environment', project: '', id: 'e1', name: 'edge-ee' },
  ],
  createdAt: '2026-11-13T09:00:00.000Z',
  updatedAt: '2026-11-13T09:00:00.000Z',
};
const gitToken = {
  ...sshKey,
  id: 'c2',
  name: 'git-bot',
  kind: 'git_token',
  fields: {},
  has: ['token'],
  usedBy: 0,
};

let asked: { key: string; body?: unknown }[];
let routes: Record<string, (body?: unknown) => { status?: number; body?: unknown }>;
beforeEach(() => {
  asked = [];
  window.scrollTo = () => undefined;
  vi.stubGlobal('confirm', () => true);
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
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const sent = (key: string) => asked.filter((a) => a.key === key).map((a) => a.body);
const open = (path: string) => {
  window.history.replaceState(null, '', path);
  render(<App />);
};
const panel = async () =>
  (await screen.findByRole('heading', { name: 'Credentials' })).closest('section') as HTMLElement;

describe("a workspace's credentials", () => {
  it('an administrator adds, renames without the secret, and is told why one in use stays', async () => {
    let list = [sshKey];
    routes = {
      'GET /session': () => ({ body: dana }),
      'GET /workspaces/network': () => ({ body: network }),
      'GET /workspaces/network/projects': () => ({ body: [] }),
      'GET /workspaces/network/credentials': () => ({ body: list }),
      'POST /workspaces/network/credentials': (body) => {
        const made = { ...sshKey, id: 'c3', usedBy: 0, ...(body as object), has: ['password'] };
        list = [...list, made as typeof sshKey];
        return { status: 201, body: made };
      },
      'PATCH /credentials/c1': (body) => {
        list = [{ ...sshKey, ...(body as object) }];
        return { body: list[0] };
      },
      'DELETE /credentials/c1': () => ({
        status: 409,
        body: {
          error: 'in_use',
          message:
            'The project edge signs in to its repository with it: give the project another first',
        },
      }),
    };
    open('/w/network/-/credentials');
    const section = await panel();
    expect(await within(section).findByText('user name netops · private key')).toBeTruthy();
    expect(within(section).getByText('SSH key')).toBeTruthy();

    fireEvent.click(within(section).getByRole('button', { name: 'Add credential' }));
    fireEvent.change(within(section).getByLabelText('Kind'), { target: { value: 'login' } });
    fireEvent.change(within(section).getByLabelText('Name'), { target: { value: 'switch-login' } });
    fireEvent.change(within(section).getByLabelText('User name'), { target: { value: 'admin' } });
    const password = within(section).getByLabelText('Password') as HTMLInputElement;
    expect(password.type).toBe('password');
    expect(password.autocomplete).toBe('off');
    fireEvent.change(password, { target: { value: 'an example secret' } });
    fireEvent.click(within(section).getByRole('button', { name: 'Add credential' }));
    await within(section).findByText('switch-login');
    expect(sent('POST /workspaces/network/credentials')).toEqual([
      {
        name: 'switch-login',
        kind: 'login',
        fields: { username: 'admin' },
        secret: { password: 'an example secret' },
      },
    ]);

    fireEvent.click(within(section).getByRole('button', { name: 'Change edge-ssh' }));
    const change = within(section).getByRole('region', { name: 'Change edge-ssh' });
    // The secret stays unless asked: its fields are not even there.
    expect(within(change).queryByLabelText('Private key')).toBeNull();
    fireEvent.change(within(change).getByLabelText('Name'), { target: { value: 'edge-ssh-2026' } });
    fireEvent.click(within(change).getByRole('button', { name: 'Save' }));
    await within(section).findByText('edge-ssh-2026');
    expect(sent('PATCH /credentials/c1')).toEqual([
      {
        name: 'edge-ssh-2026',
        description: null,
        fields: { username: 'netops' },
        was: { name: 'edge-ssh', description: null, fields: { username: 'netops' }, refs: null },
      },
    ]);

    // AFS-134: operations use it: Delete is not offered, and says why.
    const del = within(section).getByRole('button', { name: 'Delete edge-ssh-2026' });
    expect((del as HTMLButtonElement).disabled).toBe(true);
    expect(del.getAttribute('title')).toMatch(/In use \(see Used by\)/);
    // AFS-150: what uses it, by name, each a link.
    expect(within(section).getByRole('link', { name: 'nightly backup' }).getAttribute('href')).toBe(
      '/w/network/edge/launch/lc1/settings',
    );
    expect(within(section).getByRole('link', { name: 'Edge' }).getAttribute('href')).toBe(
      '/w/network/edge/settings',
    );
    // AFS-360 (R1E5-1): an environment that pushes its images with it, named and linked.
    const env = within(section).getByRole('link', { name: 'edge-ee' });
    expect(env.getAttribute('href')).toBe('/w/network/environments/e1');
    expect(env.parentElement?.textContent).toContain('environment: pushes its images with it');
  });

  it('AFS-140: checks fields before sending and says each problem at its field', async () => {
    routes = {
      'GET /session': () => ({ body: dana }),
      'GET /workspaces/network': () => ({ body: network }),
      'GET /workspaces/network/projects': () => ({ body: [] }),
      'GET /workspaces/network/credentials': () => ({ body: [] }),
      'POST /workspaces/network/credentials': () => ({
        status: 400,
        body: { error: 'invalid', message: 'This is not a private key.', field: 'privateKey' },
      }),
    };
    open('/w/network/-/credentials');
    const section = await panel();
    fireEvent.click(within(section).getByRole('button', { name: 'Add credential' }));
    // The form opened takes the cursor.
    await waitFor(() =>
      expect(document.activeElement).toBe(within(section).getByLabelText('Kind')),
    );

    // Two variables of one name: one value would be lost, so it is refused at the second.
    fireEvent.change(within(section).getByLabelText('Kind'), { target: { value: 'env' } });
    fireEvent.change(within(section).getByLabelText('Name'), { target: { value: 'api' } });
    fireEvent.change(within(section).getByLabelText('Name 1'), { target: { value: 'API_KEY' } });
    // AFS-150: a variable with no value is refused at its value.
    fireEvent.click(within(section).getByRole('button', { name: 'Add credential' }));
    const value1 = within(section).getByLabelText('Value 1');
    await waitFor(() => expect(value1.getAttribute('aria-invalid')).toBe('true'));
    expect(within(section).getByText(/API_KEY has no value/)).toBeTruthy();
    fireEvent.change(value1, { target: { value: 'a' } });
    fireEvent.click(within(section).getByRole('button', { name: 'Add a variable' }));
    fireEvent.change(within(section).getByLabelText('Name 2'), { target: { value: 'API_KEY' } });
    fireEvent.change(within(section).getByLabelText('Value 2'), { target: { value: 'b' } });
    fireEvent.click(within(section).getByRole('button', { name: 'Add credential' }));
    const second = within(section).getByLabelText('Name 2');
    await waitFor(() => expect(second.getAttribute('aria-invalid')).toBe('true'));
    expect(within(section).getByText(/API_KEY is given twice/)).toBeTruthy();
    expect(sent('POST /workspaces/network/credentials')).toEqual([]);
    // Changing it takes the problem away.
    fireEvent.change(second, { target: { value: 'API_URL' } });
    expect(within(section).queryByText(/is given twice/)).toBeNull();

    // A become method that is no name.
    fireEvent.change(within(section).getByLabelText('Kind'), { target: { value: 'become' } });
    fireEvent.change(within(section).getByLabelText('Become method'), {
      target: { value: 'notamethod!!' },
    });
    fireEvent.change(within(section).getByLabelText('Password'), { target: { value: 'p' } });
    fireEvent.click(within(section).getByRole('button', { name: 'Add credential' }));
    expect(await within(section).findByText(/A become method is a name/)).toBeTruthy();
    expect(within(section).getByLabelText('Become method').getAttribute('aria-invalid')).toBe(
      'true',
    );
    expect(sent('POST /workspaces/network/credentials')).toEqual([]);

    // What the server refuses about a field is said at that field, not at the bottom.
    fireEvent.change(within(section).getByLabelText('Kind'), { target: { value: 'ssh_key' } });
    fireEvent.change(within(section).getByLabelText('Private key'), {
      target: {
        value: ['-----BEGIN PRIVATE KEY-----', 'x', '-----END PRIVATE KEY-----'].join(' '),
      },
    });
    fireEvent.click(within(section).getByRole('button', { name: 'Add credential' }));
    const key = within(section).getByLabelText('Private key');
    await waitFor(() => expect(key.getAttribute('aria-invalid')).toBe('true'));
    expect(within(section).getByText('This is not a private key.')).toBeTruthy();
    expect(within(section).queryByRole('alert')).toBeNull();
  });

  it('someone who is not an administrator sees the list and nothing to change', async () => {
    routes = {
      'GET /session': () => ({ body: omar }),
      'GET /workspaces/network': () => ({ body: network }),
      'GET /workspaces/network/projects': () => ({ body: [] }),
      'GET /workspaces/network/credentials': () => ({ body: [sshKey] }),
    };
    open('/w/network/-/credentials');
    const section = await panel();
    await within(section).findByText('edge-ssh');
    expect(within(section).queryByRole('button')).toBeNull();
  });
});

describe('the Git servers of a token', () => {
  it('are given with it; another one asks for the token again', async () => {
    const bound = { ...gitToken, servers: ['https://git.example.net'] };
    routes = {
      'GET /session': () => ({ body: dana }),
      'GET /workspaces/network': () => ({ body: network }),
      'GET /workspaces/network/projects': () => ({ body: [] }),
      'GET /workspaces/network/credentials': () => ({ body: [bound] }),
      'PATCH /credentials/c2': () => ({ body: bound }),
    };
    open('/w/network/-/credentials');
    const section = await panel();
    await within(section).findByText('token · for https://git.example.net');
    fireEvent.click(within(section).getByRole('button', { name: 'Change git-bot' }));
    const change = within(section).getByRole('region', { name: 'Change git-bot' });
    const servers = within(change).getByLabelText('Git servers') as HTMLInputElement;
    expect(servers.value).toBe('https://git.example.net');
    expect(within(change).queryByLabelText('Token')).toBeNull();
    fireEvent.change(servers, {
      target: { value: 'https://git.example.net, https://git.example.org/' },
    });
    expect(within(change).getByText(/give the token again to have it sent/)).toBeTruthy();
    fireEvent.change(within(change).getByLabelText('Token'), { target: { value: 'made-up' } });
    fireEvent.click(within(change).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sent('PATCH /credentials/c2')).toHaveLength(1));
    expect(sent('PATCH /credentials/c2')[0]).toMatchObject({
      servers: ['https://git.example.net', 'https://git.example.org'],
      secret: { token: 'made-up' },
    });
  });

  it('a login that names none says so, and its first one asks for the password (AFS-574)', async () => {
    const devices = {
      ...gitToken,
      name: 'switches',
      kind: 'login',
      fields: { username: 'netops' },
      has: ['password'],
    };
    routes = {
      'GET /session': () => ({ body: dana }),
      'GET /workspaces/network': () => ({ body: network }),
      'GET /workspaces/network/projects': () => ({ body: [] }),
      'GET /workspaces/network/credentials': () => ({ body: [devices] }),
    };
    open('/w/network/-/credentials');
    const section = await panel();
    fireEvent.click(await within(section).findByRole('button', { name: 'Change switches' }));
    const change = within(section).getByRole('region', { name: 'Change switches' });
    expect(within(change).getByText(/on none, the login is for devices/)).toBeTruthy();
    fireEvent.change(within(change).getByLabelText('Git servers'), {
      target: { value: 'https://git.example.net' },
    });
    expect(within(change).getByText(/was given for no Git server yet/)).toBeTruthy();
    expect(within(change).getByLabelText('Password')).toBeTruthy();
  });

  it("a project's address on another server takes its credential in the same change", async () => {
    const edge = {
      id: 'p1',
      workspace: 'w1',
      key: 'edge',
      name: 'Edge',
      hosted: false,
      gitUrl: 'https://git.example.net/network/edge-flows.git',
      gitCredential: 'c9',
      gitRef: 'main',
      sync: { state: 'ok' },
    };
    routes = {
      'GET /session': () => ({ body: dana }),
      'GET /workspaces/network/projects': () => ({ body: [edge] }),
      'GET /workspaces/network/credentials': () => ({ body: [gitToken] }),
      'PATCH /projects/p1': () => ({ body: edge }),
    };
    open('/w/network/edge/settings');
    const address = await screen.findByLabelText('Repository address');
    const form = within(address.closest('form') as HTMLElement);
    fireEvent.change(address, { target: { value: 'https://git.example.net/network/new.git' } });
    expect(form.queryByLabelText('Signs in with')).toBeNull();
    const gitUrl = 'https://git.example.org/network/edge-flows.git';
    fireEvent.change(address, { target: { value: gitUrl } });
    await form.findByText(/This is another server/);
    await form.findByRole('option', { name: 'git-bot (git token)' });
    fireEvent.change(form.getByLabelText('Signs in with'), { target: { value: 'c2' } });
    fireEvent.click(form.getByRole('button', { name: 'Change the address and look' }));
    await waitFor(() =>
      expect(sent('PATCH /projects/p1')).toEqual([{ gitUrl, gitCredential: 'c2' }]),
    );
  });
});

describe("a project's git credential", () => {
  it('a source that asks for a sign-in says so; the administrator chooses a git token', async () => {
    let edge = {
      id: 'p1',
      workspace: 'w1',
      key: 'edge',
      name: 'Edge',
      hosted: false,
      gitUrl: 'https://git.example.net/network/edge-flows.git',
      gitRef: 'main',
      sync: {
        state: 'error',
        error:
          "fatal: could not read Username for 'https://git.example.net': terminal prompts disabled",
      },
    } as Record<string, unknown>;
    routes = {
      'GET /session': () => ({ body: dana }),
      'GET /workspaces/network/projects': () => ({ body: [edge] }),
      'GET /workspaces/network/credentials': () => ({ body: [sshKey, gitToken] }),
      'PATCH /projects/p1': (body) => {
        edge = { ...edge, ...(body as object), sync: { state: 'ok' } };
        return { body: edge };
      },
    };
    open('/w/network/edge/settings');
    await screen.findByText(/The repository asks for a sign-in/);
    const choice = (await screen.findByLabelText('Signs in with')) as HTMLSelectElement;
    // Only what a git source can sign in with is offered.
    await waitFor(() =>
      expect([...choice.options].map((o) => o.textContent)).toEqual([
        'nothing (a public repository)',
        'git-bot (git token)',
      ]),
    );
    fireEvent.change(choice, { target: { value: 'c2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save and look at the source' }));
    await screen.findByText('Saved.');
    expect(sent('PATCH /projects/p1')).toEqual([{ gitCredential: 'c2' }]);
  });
});

describe('an ssh source (AFS-60)', () => {
  it('signs in with an SSH key, shows the trusted host key, and an administrator accepts a changed one', async () => {
    let edge = {
      id: 'p1',
      workspace: 'w1',
      key: 'edge',
      name: 'Edge',
      hosted: false,
      gitUrl: 'git@git.example.net:network/edge-flows.git',
      gitRef: 'main',
      sync: {
        state: 'error',
        error:
          "The source's SSH host key is not the one the server trusts: if the change is expected, an administrator accepts the new key on the project's page",
      },
    } as Record<string, unknown>;
    routes = {
      'GET /session': () => ({ body: dana }),
      'GET /workspaces/network/projects': () => ({ body: [edge] }),
      'GET /workspaces/network/credentials': () => ({ body: [sshKey, gitToken] }),
      'GET /projects/p1/host-key': () => ({
        body: { host: 'git.example.net', keys: ['ED25519 SHA256:ZmljdGlvbmFsIGhvc3Qga2V5'] },
      }),
      'POST /projects/p1/host-key/forget': () => {
        edge = { ...edge, sync: { state: 'ok', at: '2026-11-15T10:00:00.000Z' } };
        return { body: edge };
      },
    };
    open('/w/network/edge/settings');
    await screen.findByText('ED25519 SHA256:ZmljdGlvbmFsIGhvc3Qga2V5');
    expect(screen.getByText(/another key than the one trusted/)).toBeTruthy();
    const choice = (await screen.findByLabelText('Signs in with')) as HTMLSelectElement;
    await waitFor(() =>
      expect([...choice.options].map((o) => o.textContent)).toEqual([
        "the server's own SSH key",
        'edge-ssh (SSH key)',
      ]),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Accept the new host key' }));
    await waitFor(() => expect(sent('POST /projects/p1/host-key/forget')).toHaveLength(1));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Accept the new host key' })).toBeNull(),
    );
  });
});

describe('the push hook (AFS-61)', () => {
  it('an administrator sets one up and sees the token once, with how to give it to GitHub', async () => {
    let edge = {
      id: 'p1',
      workspace: 'w1',
      key: 'edge',
      name: 'Edge',
      hosted: false,
      gitUrl: 'https://git.example.net/network/edge-flows.git',
      gitRef: 'main',
      hook: false,
      hookSigned: false,
      sync: { state: 'ok' },
    } as Record<string, unknown>;
    routes = {
      'GET /session': () => ({ body: dana }),
      'GET /workspaces/network/projects': () => ({ body: [edge] }),
      'GET /workspaces/network/credentials': () => ({ body: [gitToken] }),
      'POST /projects/p1/hook': () => {
        edge = { ...edge, hook: true, hookSigned: true };
        return {
          status: 201,
          body: {
            token: 'fictional-hook-token',
            url: '/api/v2/hooks/projects/p1/push',
            headers: ['X-Gitlab-Token', 'X-AFS-Token', 'Authorization: Bearer'],
            signature: 'X-Hub-Signature-256',
          },
        };
      },
    };
    open('/w/network/edge/settings');
    const panel = (await screen.findByRole('heading', { name: 'Push hook' })).closest(
      'section',
    ) as HTMLElement;
    expect(within(panel).getByText('No hook yet.')).toBeTruthy();
    fireEvent.click(within(panel).getByRole('button', { name: 'Set up a hook' }));
    await within(panel).findByText('fictional-hook-token');
    expect(
      within(panel).getByText(`${window.location.origin}/api/v2/hooks/projects/p1/push`),
    ).toBeTruthy();
    expect(panel.textContent).toContain('the token as Secret');
    await within(panel).findByRole('button', { name: 'Remove the hook' });
  });
});
