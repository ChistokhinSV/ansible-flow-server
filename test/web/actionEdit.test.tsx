// AFS-201: an action is changed on its own page (/actions/<id>/edit): its settings, the full link
// with values (checked by the link's own question, which runs nothing), and who may run it. The
// launch configuration's Settings keep one line leading there; a runner copies a link with the
// values they filled in.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigActionLine } from '../../src/web/actionEdit';
import { linkWithValues } from '../../src/web/actions';
import { App } from '../../src/web/app';

const wanda = { id: 'u1', login: 'wanda', name: 'Wanda Rossi', admin: false, groups: [] };
const action = {
  id: 'c1',
  title: 'Restart the edge switch',
  summary: 'Restarts one edge switch and checks it answers again.',
  asked: [
    { name: 'devices', label: 'Switch', choices: ['sw-edge-01', 'sw-edge-02'] },
    { name: 'reason', label: 'Why', help: 'A ticket number is enough.' },
  ],
  mode: 'real',
  confirm: true,
  enabled: true,
  updatedAt: '',
};
const place = {
  workspaceKey: 'net',
  workspaceName: 'Network',
  projectKey: 'core',
  configName: 'Edge restart',
  flowFile: 'restart.flow.yaml',
};
const launchForm = {
  commit: 'a'.repeat(40),
  mode: 'real',
  fields: [
    { name: 'devices', type: 'host_list', secret: false, text: '' },
    { name: 'reason', type: 'string', secret: false, text: '' },
    { name: 'wait_s', type: 'int', secret: false, text: '30' },
    { name: 'api_token', type: 'string', secret: true, text: '' },
  ],
};

let asked: { key: string; body?: unknown }[];
let routes: Record<string, (body?: unknown) => { status?: number; body?: unknown }>;
beforeEach(() => {
  asked = [];
  window.scrollTo = () => undefined;
  vi.stubGlobal(
    'EventSource',
    class {
      addEventListener() {}
      close() {}
    },
  );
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

const linkAnswer = (query: string) => {
  const values = Object.fromEntries(new URLSearchParams(query));
  const missing = ['devices', 'reason'].filter((n) => !values[n]);
  return {
    form: { id: 'c1', fields: [] },
    values,
    given: Object.keys(values),
    missing,
    problems:
      values.devices === 'sw-core-01' ? [{ field: 'devices', message: 'Pick a switch' }] : [],
    ready: missing.length === 0,
  };
};

const pageRoutes = (mayManage: boolean, level = mayManage ? 'rw' : 'ro') => ({
  // AFS-201: the configuration's start values, and whether this person may change them.
  'GET /launch-configs/c1': () => ({
    body: {
      id: 'c1',
      project: 'p1',
      flowFile: 'restart.flow.yaml',
      inputs: { wait_s: 30, devices: 'sw-core-09' },
    },
  }),
  'GET /projects/p1/access': () => ({
    body: { admin: false, workspace: level, approve: false, flows: {} },
  }),
  'GET /session': () => ({ body: wanda }),
  'GET /workspaces': () => ({ body: [{ key: 'net', name: 'Network' }] }),
  'GET /workspaces/net/projects': () => ({ body: [{ key: 'core', name: 'Core network' }] }),
  'GET /actions': () => ({ body: [] }),
  'GET /approvals': () => ({ body: [] }),
  'GET /launch-configs/c1/action': () => ({
    body: {
      action,
      place,
      mayManage,
      ...(mayManage ? { grants: [], tokens: [], people: { users: [], groups: [] } } : {}),
    },
  }),
  'GET /launch-configs/c1/form?': () => ({ body: launchForm }),
  'GET /workspaces/net/credentials': () => ({ body: [] }),
});

describe("an action's own page", () => {
  it('shows its settings, the values it runs with, the links and who may run it', async () => {
    routes = {
      ...pageRoutes(true),
      'GET /actions/c1/link': () => ({ body: linkAnswer('') }),
    };
    for (const q of [
      'devices=sw-edge-02',
      'devices=sw-edge-02&reason=CHG-1042',
      'devices=sw-core-01&reason=CHG-1042',
    ])
      routes[`GET /actions/c1/link?${q}`] = () => ({ body: linkAnswer(q) });
    window.history.replaceState(null, '', '/actions/c1/edit');
    render(<App />);
    expect(await screen.findByRole('heading', { level: 1, name: action.title })).toBeTruthy();
    // Where it is: the crumbs lead back to its configuration.
    const crumbs = screen.getByRole('navigation', { name: 'Breadcrumb' });
    expect(crumbs.textContent).toContain('Edge restart');
    expect(await screen.findByRole('heading', { name: 'Settings' })).toBeTruthy();
    // AFS-201: Values, every input: what it asks, then what it runs with, changed in place.
    const values = (await screen.findByRole('heading', { name: 'Values' })).closest(
      'section',
    ) as HTMLElement;
    expect(values.textContent).toContain(
      'These values are also the start values of the launch configuration Edge restart',
    );
    expect(values.textContent).toContain('Switch (devices)');
    expect(values.textContent).toContain('A ticket number is enough.');
    // AFS-309: the choices on a line of their own; a start value outside them is said.
    expect(values.textContent).toContain('Choices: sw-edge-01, sw-edge-02');
    // AFS-312: a host list starts with the action's own start hosts, never the configuration's.
    expect(values.querySelector('[data-start-value="devices"]')?.textContent).toBe(
      "The form starts with no host picked: who runs it picks. The launch configuration's start value (sw-core-09) is not used for a host list. To start with hosts picked, give them under Settings.",
    );
    expect(values.querySelector('[data-start-value="reason"]')).toBeNull();
    expect(
      ((await screen.findByRole('textbox', { name: /^wait_s/ })) as HTMLInputElement).value,
    ).toBe('30');
    // A secret is never kept in a configuration: said, never asked for here.
    expect(values.querySelector('[data-secret="api_token"]')?.textContent).toContain(
      'Never kept in a launch configuration',
    );
    expect(document.body.textContent).not.toContain('Runs with');
    expect(screen.getByRole('heading', { name: 'Who may run it' })).toBeTruthy();
    expect(screen.getByText('Links from NetBox and Zabbix')).toBeTruthy();

    // The link with values: open its disclosure; empty ones are left for the person.
    fireEvent.click(screen.getByText('A link with values'));
    expect(await screen.findByText(/The short form, asking only for Switch, Why/)).toBeTruthy();
    fireEvent.change(screen.getByRole('combobox', { name: 'Switch' }), {
      target: { value: 'sw-edge-02' },
    });
    expect(await screen.findByText(/The short form, asking only for Why\./)).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox', { name: 'Why' }), {
      target: { value: 'CHG-1042' },
    });
    expect(await screen.findByText(/A confirm page with these values and Run/)).toBeTruthy();
    expect(document.body.textContent).toContain(
      `${window.location.origin}/a/c1?devices=sw-edge-02&reason=CHG-1042`,
    );
    // Nothing ran: only the link's own question was asked.
    expect(asked.some((a) => a.key.startsWith('POST /actions'))).toBe(false);
  });

  it("AFS-201: changes the values it does not ask, saved as the configuration's start values", async () => {
    const patched: unknown[] = [];
    routes = {
      ...pageRoutes(true),
      'GET /actions/c1/link': () => ({ body: linkAnswer('') }),
      'PATCH /launch-configs/c1': (body) => {
        patched.push(body);
        return { body: { id: 'c1', project: 'p1', flowFile: 'restart.flow.yaml', inputs: body } };
      },
    };
    window.history.replaceState(null, '', '/actions/c1/edit');
    render(<App />);
    const wait = (await screen.findByRole('textbox', { name: /^wait_s/ })) as HTMLInputElement;
    const save = screen.getByRole('button', { name: 'Save values' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(wait, { target: { value: '45' } });
    expect(save.disabled).toBe(false);
    // Discard puts it back.
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(wait.value).toBe('30');
    fireEvent.change(wait, { target: { value: '45' } });
    fireEvent.click(save);
    await vi.waitFor(() =>
      expect(patched).toEqual([{ inputs: { wait_s: '45', devices: 'sw-core-09' } }]),
    );
    expect(await screen.findByText(/Saved: the action and its launch configuration/)).toBeTruthy();
    // A value refused is said at its field.
    routes['PATCH /launch-configs/c1'] = () => ({
      status: 400,
      body: { error: 'invalid', message: 'wait_s: a whole number', field: 'wait_s' },
    });
    fireEvent.change(wait, { target: { value: 'soon' } });
    fireEvent.click(save);
    expect(await screen.findByText('wait_s: a whole number')).toBeTruthy();
  });

  it('AFS-201: the values are read only without rw on the flow', async () => {
    routes = pageRoutes(true, 'operator');
    window.history.replaceState(null, '', '/actions/c1/edit');
    render(<App />);
    expect(
      await screen.findByText(/Changing them needs read and write on the flow restart.flow.yaml/),
    ).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: /^wait_s/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save values' })).toBeNull();
    expect(document.body.textContent).toContain('30');
  });

  it("AFS-296: the menu's workspace switcher shows the action's workspace", async () => {
    routes = {
      ...pageRoutes(false),
      'GET /workspaces': () => ({
        body: [
          { key: 'lab', name: 'Lab' },
          { key: 'net', name: 'Network' },
        ],
      }),
    };
    // No workspace kept from a page before: the first would be shown.
    window.localStorage.clear();
    window.history.replaceState(null, '', '/actions/c1/edit');
    render(<App />);
    expect(await screen.findByRole('heading', { level: 1, name: action.title })).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Workspace: Network, change' })).toBeTruthy();
  });

  it('says a wrong value at its field, as the form would', async () => {
    routes = {
      ...pageRoutes(true),
      'GET /actions/c1/link': () => ({ body: linkAnswer('') }),
      'GET /actions/c1/link?reason=x': () => ({
        body: {
          ...linkAnswer('reason=x'),
          problems: [{ field: 'reason', message: 'Why: at most 80 characters' }],
        },
      }),
    };
    window.history.replaceState(null, '', '/actions/c1/edit');
    render(<App />);
    fireEvent.click(await screen.findByText('A link with values'));
    fireEvent.change(await screen.findByRole('textbox', { name: 'Why' }), {
      target: { value: 'x' },
    });
    expect(await screen.findByText('Why: at most 80 characters')).toBeTruthy();
    expect(await screen.findByText(/A value is not right/)).toBeTruthy();
  });

  it('read only for who may see the flow but not change it', async () => {
    routes = pageRoutes(false);
    window.history.replaceState(null, '', '/actions/c1/edit');
    render(<App />);
    expect(
      await screen.findByText(/Changing it needs read and write on the workspace Network/),
    ).toBeTruthy();
    await screen.findByRole('heading', { name: 'Settings' });
    expect(screen.queryByRole('button', { name: 'Change the action' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Who may run it' })).toBeNull();
  });

  it('refused for who may not see where it is', async () => {
    routes = {
      ...pageRoutes(false),
      'GET /launch-configs/c1/action': () => ({ body: { action, mayManage: false } }),
    };
    window.history.replaceState(null, '', '/actions/c1/edit');
    render(<App />);
    expect(await screen.findByText(/No such action, or it is not yours to see/)).toBeTruthy();
  });

  it('an empty sentence is said by the field\'s label, not "Summary"', async () => {
    routes = pageRoutes(true);
    window.history.replaceState(null, '', '/actions/c1/edit');
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Change the action' }));
    fireEvent.change(screen.getByRole('textbox', { name: /What it does/ }), {
      target: { value: '  ' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save the action' }));
    expect(await screen.findByText(/What it does is needed/)).toBeTruthy();
    expect(asked.some((a) => a.key === 'PUT /launch-configs/c1/action')).toBe(false);
  });

  it('AFS-254: asks before an unsaved change is left; a save renames the page at once', async () => {
    const questions: string[] = [];
    vi.stubGlobal('confirm', (text: string) => {
      questions.push(text);
      return false;
    });
    let saved = action;
    routes = {
      ...pageRoutes(true),
      'GET /launch-configs/c1/action': () => ({
        body: { action: saved, place, mayManage: true, grants: [], tokens: [] },
      }),
      'PUT /launch-configs/c1/action': (body) => {
        saved = { ...action, ...(body as object) };
        return { body: saved };
      },
    };
    window.history.replaceState(null, '', '/actions/c1/edit');
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Change the action' }));
    fireEvent.change(screen.getByRole('textbox', { name: /Title/ }), {
      target: { value: 'Restart one switch' },
    });
    fireEvent.click(screen.getAllByRole('link', { name: 'Edge restart' })[0] as HTMLElement);
    expect(questions).toEqual(['Leave this page? What you typed is not saved.']);
    expect(window.location.pathname).toBe('/actions/c1/edit');
    fireEvent.click(screen.getByRole('button', { name: 'Save the action' }));
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Restart one switch' }),
    ).toBeTruthy();
    expect(screen.getByText('The action is changed.')).toBeTruthy();
  });

  it('AFS-254: a group and choices are not both kept in silence; the summary says the choices', async () => {
    routes = pageRoutes(true);
    window.history.replaceState(null, '', '/actions/c1/edit');
    render(<App />);
    // The summary says what a host list may be picked from.
    expect(
      await screen.findByText(
        'Switch: any number of hosts from sw-edge-01, sw-edge-02, starts empty',
      ),
    ).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: 'Change the action' }));
    const choices = screen.getAllByRole('textbox', { name: /Choices/ })[0] as HTMLElement;
    fireEvent.change(choices, { target: { value: '' } });
    fireEvent.change(screen.getByRole('combobox', { name: /Only hosts of group/ }), {
      target: { value: 'edge' },
    });
    fireEvent.change(choices, { target: { value: 'sw-edge-01' } });
    // The group stays in sight, and Save says they do not go together.
    expect(screen.getByRole('combobox', { name: /Only hosts of group/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save the action' }));
    expect(
      await screen.findByText(/Switch: give Choices or Only hosts of group, not both/),
    ).toBeTruthy();
    expect(asked.some((a) => a.key === 'PUT /launch-configs/c1/action')).toBe(false);
  });
});

describe("a launch configuration's Settings", () => {
  it('keep one line that leads to the action', async () => {
    routes = { 'GET /launch-configs/c1/action': () => ({ body: { action, mayManage: true } }) };
    render(<ConfigActionLine config="c1" />);
    const to = await screen.findByRole('link', { name: 'Action settings' });
    expect(to.getAttribute('href')).toBe('/actions/c1/edit');
    expect(screen.queryByRole('button', { name: 'Change the action' })).toBeNull();
  });

  it('offer to make one, for who may', async () => {
    routes = {
      'GET /launch-configs/c1/action': () => ({ body: { action: null, mayManage: true } }),
    };
    render(<ConfigActionLine config="c1" />);
    const to = await screen.findByRole('link', { name: 'Make it an action' });
    expect(to.getAttribute('href')).toBe('/actions/c1/edit');
  });
});

describe('a runner', () => {
  it('copies a link with the values they filled in', async () => {
    const copied: string[] = [];
    vi.stubGlobal('navigator', {
      ...navigator,
      clipboard: { writeText: async (t: string) => void copied.push(t) },
    });
    routes = {
      'GET /session': () => ({ body: wanda }),
      'GET /workspaces': () => ({ body: [] }),
      'GET /actions': () => ({ body: [] }),
      'GET /approvals': () => ({ body: [] }),
      'GET /actions/c1': () => ({
        body: {
          id: 'c1',
          title: action.title,
          summary: action.summary,
          mode: 'real',
          confirm: true,
          fields: [
            { name: 'reason', label: 'Why', type: 'string', required: true, text: '' },
            { name: 'site', label: 'Site', type: 'string', required: false, text: '' },
          ],
          happens: [],
          ask: [],
          editPage: '/actions/c1/edit',
        },
      }),
    };
    window.history.replaceState(null, '', '/actions/c1');
    render(<App />);
    fireEvent.change(await screen.findByRole('textbox', { name: /Why/ }), {
      target: { value: 'CHG 1042 & more' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Copy a link with these values' }));
    expect(await screen.findByText(/Copied: the link opens this action/)).toBeTruthy();
    expect(copied).toEqual([`${window.location.origin}/a/c1?reason=CHG+1042+%26+more`]);
    // Who may change it finds its page from the form.
    expect(screen.getByRole('link', { name: 'Change this action' }).getAttribute('href')).toBe(
      '/actions/c1/edit',
    );
  });

  it('a link leaves out the empty values and has no query when none is given', () => {
    expect(linkWithValues('https://afs.example.net', 'c 1', { a: ' ', b: 'x' })).toBe(
      'https://afs.example.net/a/c%201?b=x',
    );
    expect(linkWithValues('https://afs.example.net', 'c1', {})).toBe(
      'https://afs.example.net/a/c1',
    );
  });
});
