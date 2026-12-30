// AFS-401 (ADR-0042): an action is changed in its operation's Settings, in the section
// Launch form: its settings, the full link with values (checked by the link's own question, which
// runs nothing), and who may run it. The address these settings had (/operations/<id>/edit, AFS-201)
// goes on to that section; a runner copies a link with the values they filled in.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActionEditPage, LaunchFormSection } from '../../src/web/actionEdit';
import { linkWithValues } from '../../src/web/actions';
import { App } from '../../src/web/app';
import { holdUnsaved, Link } from '../../src/web/router';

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
  operationName: 'Edge restart',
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
  'GET /operations/c1': () => ({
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
  'GET /operations/published': () => ({ body: [] }),
  'GET /approvals': () => ({ body: [] }),
  'GET /operations/c1/publication': () => ({
    body: {
      publication: action,
      place,
      mayManage,
      ...(mayManage ? { grants: [], tokens: [], people: { users: [], groups: [] } } : {}),
    },
  }),
  'GET /operations/c1/form?': () => ({ body: launchForm }),
  'GET /workspaces/net/credentials': () => ({ body: [] }),
});

const SETTINGS = '/w/net/core/launch/c1/settings';
/** The section, on its configuration's Settings. */
const section = () => {
  window.history.replaceState(null, '', SETTINGS);
  return render(<LaunchFormSection config="c1" />);
};

describe("an action's launch form", () => {
  it("AFS-575: a person's full name, as the list shows it, gives it to their login", async () => {
    const given: unknown[] = [];
    const users = [
      { id: 'u7', login: 'omar', name: 'Omar Haddad' },
      { id: 'u8', login: 'ana', name: 'Ana Lind' },
      { id: 'u9', login: 'ana2', name: 'Ana Lind' },
    ];
    routes = {
      ...pageRoutes(true),
      'GET /operations/published/c1/link': () => ({ body: linkAnswer('') }),
      'GET /operations/c1/publication': () => ({
        body: {
          publication: action,
          place,
          mayManage: true,
          grants: [],
          tokens: [],
          people: { users, groups: [] },
        },
      }),
      'POST /operations/c1/publication/grants': (body) => {
        given.push(body);
        return {
          status: 201,
          body: { id: 'g1', principal: { type: 'user', name: 'Omar Haddad' } },
        };
      },
    };
    section();
    const press = async (who: string) => {
      fireEvent.change(await screen.findByLabelText('Login'), { target: { value: who } });
      fireEvent.click(screen.getByRole('button', { name: 'Let them run it' }));
    };
    await press('Omar Haddad');
    expect(await screen.findByText(/Omar Haddad may run/)).toBeTruthy();
    // Two people of one name: never a guess, the server says it knows no such login.
    await press('Ana Lind');
    await waitFor(() => expect(given).toEqual([{ user: 'omar' }, { user: 'Ana Lind' }]));
  });

  it('shows its settings, the values it runs with, the links and who may run it', async () => {
    routes = {
      ...pageRoutes(true),
      'GET /operations/published/c1/link': () => ({ body: linkAnswer('') }),
    };
    for (const q of [
      'devices=sw-edge-02',
      'devices=sw-edge-02&reason=CHG-1042',
      'devices=sw-core-01&reason=CHG-1042',
    ])
      routes[`GET /operations/published/c1/link?${q}`] = () => ({ body: linkAnswer(q) });
    section();
    expect(await screen.findByRole('heading', { name: "Operation's form" })).toBeTruthy();
    // AFS-201: Values, every input: what it asks, then what it runs with, changed in place.
    const values = (await screen.findByRole('heading', { name: 'Values' })).closest(
      'section',
    ) as HTMLElement;
    expect(values.textContent).toContain(
      'These are the start values of the operation Edge restart',
    );
    expect(values.textContent).toContain('Switch (devices)');
    expect(values.textContent).toContain('A ticket number is enough.');
    // AFS-309: the choices on a line of their own; a start value outside them is said.
    expect(values.textContent).toContain('Choices: sw-edge-01, sw-edge-02');
    // AFS-312: a host list starts with the action's own start hosts, never the configuration's.
    expect(values.querySelector('[data-start-value="devices"]')?.textContent).toBe(
      "The form starts with no host picked: who runs it picks. The operation's start value (sw-core-09) is not used for a host list. To start with hosts picked, give them under Operation's form.",
    );
    expect(values.querySelector('[data-start-value="reason"]')).toBeNull();
    expect(
      ((await screen.findByRole('textbox', { name: /^wait_s/ })) as HTMLInputElement).value,
    ).toBe('30');
    // A secret is never kept in a configuration: said, never asked for here.
    expect(values.querySelector('[data-secret="api_token"]')?.textContent).toContain(
      'Never kept in an operation',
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
    expect(asked.some((a) => a.key.startsWith('POST /operations/published'))).toBe(false);
  });

  it("AFS-201: changes the values it does not ask, saved as the configuration's start values", async () => {
    const patched: unknown[] = [];
    routes = {
      ...pageRoutes(true),
      'GET /operations/published/c1/link': () => ({ body: linkAnswer('') }),
      'PATCH /operations/c1': (body) => {
        patched.push(body);
        return { body: { id: 'c1', project: 'p1', flowFile: 'restart.flow.yaml', inputs: body } };
      },
    };
    section();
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
      expect(patched).toEqual([
        {
          inputs: { wait_s: '45', devices: 'sw-core-09' },
          was: { inputs: { wait_s: 30, devices: 'sw-core-09' } },
        },
      ]),
    );
    expect(await screen.findByText(/Saved: the operation and its form/)).toBeTruthy();
    // A value refused is said at its field.
    routes['PATCH /operations/c1'] = () => ({
      status: 400,
      body: { error: 'invalid', message: 'wait_s: a whole number', field: 'wait_s' },
    });
    fireEvent.change(wait, { target: { value: 'soon' } });
    fireEvent.click(save);
    expect(await screen.findByText('wait_s: a whole number')).toBeTruthy();
  });

  it('AFS-201: the values are read only without rw on the flow', async () => {
    routes = pageRoutes(true, 'operator');
    section();
    expect(
      await screen.findByText(/Changing them needs read and write on the flow restart.flow.yaml/),
    ).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: /^wait_s/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save values' })).toBeNull();
    expect(document.body.textContent).toContain('30');
  });

  it('the address its settings had goes on to the section', async () => {
    routes = pageRoutes(true);
    window.history.replaceState(null, '', '/operations/c1/edit');
    render(<ActionEditPage id="c1" />);
    await waitFor(() => expect(window.location.pathname).toBe(SETTINGS));
    expect(window.location.hash).toBe('#launch-form');
  });

  it('says a wrong value at its field, as the form would', async () => {
    routes = {
      ...pageRoutes(true),
      'GET /operations/published/c1/link': () => ({ body: linkAnswer('') }),
      'GET /operations/published/c1/link?reason=x': () => ({
        body: {
          ...linkAnswer('reason=x'),
          problems: [{ field: 'reason', message: 'Why: at most 80 characters' }],
        },
      }),
    };
    section();
    fireEvent.click(await screen.findByText('A link with values'));
    fireEvent.change(await screen.findByRole('textbox', { name: 'Why' }), {
      target: { value: 'x' },
    });
    expect(await screen.findByText('Why: at most 80 characters')).toBeTruthy();
    expect(await screen.findByText(/A value is not right/)).toBeTruthy();
  });

  it('read only for who may see the flow but not change it', async () => {
    routes = pageRoutes(false);
    section();
    expect(
      await screen.findByText(
        /Changing the operation's form needs read and write on the workspace Network/,
      ),
    ).toBeTruthy();
    await screen.findByRole('heading', { name: "Operation's form" });
    expect(screen.queryByRole('button', { name: 'Change the form' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Who may run it' })).toBeNull();
  });

  it('refused for who may not see where it is', async () => {
    routes = {
      ...pageRoutes(false),
      'GET /operations/c1/publication': () => ({ body: { publication: action, mayManage: false } }),
    };
    window.history.replaceState(null, '', '/operations/c1/edit');
    render(<App />);
    expect(
      await screen.findByText(/No such published operation, or it is not yours to see/),
    ).toBeTruthy();
  });

  it('an empty sentence is said by the field\'s label, not "Summary"', async () => {
    routes = pageRoutes(true);
    section();
    fireEvent.click(await screen.findByRole('button', { name: 'Change the form' }));
    fireEvent.change(screen.getByRole('textbox', { name: /What it does/ }), {
      target: { value: '  ' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save the form' }));
    expect(await screen.findByText(/What it does is needed/)).toBeTruthy();
    expect(asked.some((a) => a.key === 'PUT /operations/c1/publication')).toBe(false);
  });

  it('AFS-254: asks before an unsaved change is left; a save shows the new title at once', async () => {
    const questions: string[] = [];
    vi.stubGlobal('confirm', (text: string) => {
      questions.push(text);
      return false;
    });
    let saved = action;
    routes = {
      ...pageRoutes(true),
      'GET /operations/c1/publication': () => ({
        body: { publication: saved, place, mayManage: true, grants: [], tokens: [] },
      }),
      'PUT /operations/c1/publication': (body) => {
        saved = { ...action, ...(body as object) };
        return { body: saved };
      },
    };
    window.history.replaceState(null, '', SETTINGS);
    render(
      <>
        <Link to="/operations">Elsewhere</Link>
        <LaunchFormSection config="c1" />
      </>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Change the form' }));
    fireEvent.change(screen.getByRole('textbox', { name: /Title/ }), {
      target: { value: 'Restart one switch' },
    });
    fireEvent.click(screen.getByRole('link', { name: 'Elsewhere' }));
    expect(questions).toEqual(['Leave this page? What you typed is not saved.']);
    expect(window.location.pathname).toBe(SETTINGS);
    fireEvent.click(screen.getByRole('button', { name: 'Save the form' }));
    expect(await screen.findByText('Restart one switch')).toBeTruthy();
    expect(screen.getByText('The published operation is changed.')).toBeTruthy();
  });

  it('AFS-254: a group and choices are not both kept in silence; the summary says the choices', async () => {
    routes = pageRoutes(true);
    section();
    // The summary says what a host list may be picked from.
    expect(
      await screen.findByText(
        'Switch: any number of hosts from sw-edge-01, sw-edge-02, starts empty',
      ),
    ).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: 'Change the form' }));
    const choices = screen.getAllByRole('textbox', { name: /Choices/ })[0] as HTMLElement;
    fireEvent.change(choices, { target: { value: '' } });
    fireEvent.change(screen.getByRole('combobox', { name: /Only hosts of group/ }), {
      target: { value: 'edge' },
    });
    fireEvent.change(choices, { target: { value: 'sw-edge-01' } });
    // The group stays in sight, and Save says they do not go together.
    expect(screen.getByRole('combobox', { name: /Only hosts of group/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save the form' }));
    expect(
      await screen.findByText(/Switch: give Choices or Only hosts of group, not both/),
    ).toBeTruthy();
    expect(asked.some((a) => a.key === 'PUT /operations/c1/publication')).toBe(false);
  });
});

// AFS-436: a publication with real runs runs one commit; Update to latest shows what it brings.
describe('a pinned publication', () => {
  const PINNED = 'a'.repeat(40);
  const LATEST = 'b'.repeat(40);
  it('says the branch moved on, shows the commits and files, and updates to the one looked at', async () => {
    routes = {
      ...pageRoutes(true),
      'GET /operations/c1/publication': () => ({
        body: {
          publication: { ...action, commit: PINNED, follow: false },
          place,
          mayManage: true,
          grants: [],
          tokens: [],
          people: { users: [], groups: [] },
        },
      }),
      'GET /operations/c1/publication/update': () => ({
        body: {
          pinned: PINNED,
          branch: 'main',
          latest: LATEST,
          onBranch: true,
          commits: [
            {
              commit: LATEST,
              subject: 'Wait longer for sw-edge-01',
              author: 'Dana Whitfield',
              date: '2026-12-20T10:00:00Z',
            },
          ],
          files: [{ file: 'restart.flow.yaml', change: 'changed' }],
        },
      }),
      'POST /operations/c1/publication/update': () => ({
        body: { ...action, commit: LATEST, follow: false },
      }),
    };
    section();
    expect(
      await screen.findByText(/main has moved on to bbbbbbbbbbbb \(1 newer commit\)/),
    ).toBeTruthy();
    screen.getByRole('button', { name: 'Update to latest' }).focus();
    fireEvent.click(screen.getByRole('button', { name: 'Update to latest' }));
    // The button goes: the focus is on the one that does it, not at the top of the page.
    await waitFor(() => expect(document.activeElement?.hasAttribute('data-update-to')).toBe(true));
    expect(screen.getByText(/Wait longer for sw-edge-01/)).toBeTruthy();
    expect(screen.getByText(/Files it changes: restart\.flow\.yaml \(changed\)/)).toBeTruthy();
    const forms = () => asked.filter((a) => a.key.startsWith('GET /operations/c1/form')).length;
    const before = forms();
    fireEvent.click(screen.getByRole('button', { name: 'Update to bbbbbbbbbbbb' }));
    await waitFor(() =>
      expect(asked.find((a) => a.key === 'POST /operations/c1/publication/update')?.body).toEqual({
        to: LATEST,
      }),
    );
    // What is beside it on the page (the start values and whether they fit) is read again too.
    await waitFor(() => expect(forms()).toBeGreaterThan(before));
  });

  it('AFS-575: the link beside the start values opens what the update brings, and Cancel closes it', async () => {
    routes = {
      ...pageRoutes(true),
      'GET /operations/c1/publication': () => ({
        body: {
          publication: { ...action, commit: PINNED, follow: false },
          place,
          mayManage: true,
          grants: [],
          tokens: [],
          people: { users: [], groups: [] },
        },
      }),
      'GET /operations/c1/publication/update': () => ({
        body: { pinned: PINNED, branch: 'main', latest: LATEST, commits: [], files: [] },
      }),
    };
    window.history.replaceState(null, '', '/w/net/core/launch/c1/settings#update-latest');
    render(<LaunchFormSection config="c1" />);
    expect(await screen.findByRole('button', { name: 'Update to bbbbbbbbbbbb' })).toBeTruthy();
    const preview = document.querySelector('[data-update-preview]') as HTMLElement;
    fireEvent.click(within(preview).getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByRole('button', { name: 'Update to latest' })).toBeTruthy();
    expect(window.location.hash).toBe('');
    window.history.replaceState(null, '', '/');
  });
});

// AFS-575: an input renamed in the flow took its field off the form without a word.
describe('a field the flow has no input for any more', () => {
  it('is said before the update that loses it, and on the form that lost it', async () => {
    const pinned = { ...action, commit: 'a'.repeat(40), follow: false };
    const standing = (gone?: unknown) => ({ runners: 1, ...(gone ? { gone } : {}) });
    let lost = false;
    routes = {
      ...pageRoutes(true),
      'GET /operations/c1/publication': () => ({
        body: {
          publication: pinned,
          place,
          mayManage: true,
          grants: [],
          tokens: [],
          standing: standing(lost ? [{ name: 'reason', label: 'Why' }] : undefined),
        },
      }),
      'GET /operations/c1/publication/update': () => ({
        body: {
          pinned: 'a'.repeat(40),
          branch: 'main',
          latest: 'b'.repeat(40),
          commits: [],
          files: [],
          gone: [{ name: 'reason', label: 'Why' }],
          added: ['ticket'],
          unused: ['reason'],
        },
      }),
      'POST /operations/c1/publication/update': () => {
        lost = true;
        return { body: { ...pinned, commit: 'b'.repeat(40) } };
      },
    };
    section();
    fireEvent.click(await screen.findByRole('button', { name: 'Update to latest' }));
    expect(document.querySelector('[data-form-loses]')?.textContent).toMatch(
      /stops asking for Why \(reason\).*bbbbbbbbbbbb.*its new inputs: ticket/,
    );
    expect(document.querySelector('[data-unused-values]')?.textContent).toMatch(/reason/);
    expect(document.querySelector('[data-gone-fields]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Update to bbbbbbbbbbbb' }));
    await waitFor(() =>
      expect(document.querySelector('[data-gone-fields]')?.textContent).toMatch(
        /Not on the form: Why/,
      ),
    );
  });
});

// AFS-575: the later save put back the scope and On that somebody else had just changed.
describe('a form somebody else saved meanwhile', () => {
  it('keeps what is typed, says what they changed, and saves it on theirs', async () => {
    const scope = { allow: ['edge'], max: 1 };
    let saved: Record<string, unknown> = action;
    const puts: Record<string, unknown>[] = [];
    routes = {
      ...pageRoutes(true),
      'GET /operations/c1/publication': () => ({
        body: { publication: saved, place, mayManage: true, grants: [], tokens: [] },
      }),
      'PUT /operations/c1/publication': (body) => {
        const { was, ...sent } = body as { was: Record<string, unknown> };
        puts.push(body as Record<string, unknown>);
        if (was.enabled !== saved.enabled)
          return {
            status: 409,
            body: {
              error: 'changed_since',
              message: 'It was changed by someone else',
              now: { enabled: false, scope },
            },
          };
        saved = { ...saved, ...sent };
        return { body: saved };
      },
    };
    section();
    fireEvent.click(await screen.findByRole('button', { name: 'Change the form' }));
    const title = () => screen.getByRole('textbox', { name: /Title/ }) as HTMLInputElement;
    fireEvent.change(title(), { target: { value: 'Restart one switch' } });
    saved = { ...action, enabled: false, scope };
    fireEvent.click(screen.getByRole('button', { name: 'Save the form' }));
    const notice = await waitFor(() => {
      const at = document.querySelector<HTMLElement>('[data-changed-since]');
      if (!at) throw new Error('no notice yet');
      return at;
    });
    expect(title().value).toBe('Restart one switch');
    expect(notice.textContent).toMatch(/Enabled: on before, off now/);
    expect(notice.textContent).toMatch(/Device scope: none before, edge, at most one device now/);
    // Saved again as it is: refused again, never over theirs.
    fireEvent.click(screen.getByRole('button', { name: 'Save the form' }));
    await waitFor(() => expect(puts).toHaveLength(2));
    fireEvent.click(screen.getByRole('button', { name: 'Keep their changes and save mine' }));
    expect(await screen.findByText('The published operation is changed.')).toBeTruthy();
    expect(saved).toMatchObject({
      title: 'Restart one switch',
      enabled: false,
      scope,
      asked: action.asked,
    });
  });
});

describe('a device scope (AFS-437)', () => {
  it('is said in the summary, refused half given, and saved as groups and a count', async () => {
    let saved = action;
    routes = {
      ...pageRoutes(true),
      'GET /operations/c1/publication': () => ({
        body: { publication: saved, place, mayManage: true, grants: [], tokens: [] },
      }),
      'PUT /operations/c1/publication': (body) => {
        saved = { ...action, ...(body as object) };
        return { body: saved };
      },
    };
    section();
    expect((await screen.findByText(/none: a run reaches any device/)).textContent).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Change the form' }));
    expect(screen.queryByText(/Run as soon as a complete link opens/)).toBeNull();
    fireEvent.change(screen.getByRole('textbox', { name: /Groups, hosts or patterns/ }), {
      target: { value: 'edge, fw-0?' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save the form' }));
    expect(await screen.findByText(/say how many devices one run may reach/)).toBeTruthy();
    expect(asked.some((a) => a.key === 'PUT /operations/c1/publication')).toBe(false);
    fireEvent.change(screen.getByRole('spinbutton', { name: /At most this many devices/ }), {
      target: { value: '2' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save the form' }));
    await waitFor(() =>
      expect(asked.find((a) => a.key === 'PUT /operations/c1/publication')?.body).toMatchObject({
        scope: { allow: ['edge', 'fw-0?'], max: 2 },
      }),
    );
    expect(await screen.findByText('edge, fw-0?, at most 2 devices a run')).toBeTruthy();
  });
});

describe("an operation's Settings", () => {
  it('offer to make it an action, for who may', async () => {
    routes = {
      ...pageRoutes(true),
      'GET /operations/c1/publication': () => ({
        body: { publication: null, place, mayManage: true },
      }),
    };
    section();
    const publish = await screen.findByRole('button', { name: 'Publish it' });
    expect(
      screen.getByText(/Not published\. Publish it and the people you choose run it/),
    ).toBeTruthy();
    // AFS-485: the button gives way to the form, and Cancel to the button: so does the focus.
    publish.focus();
    fireEvent.click(publish);
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('textbox', { name: /^Title/ })),
    );
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    cancel.focus();
    fireEvent.click(cancel);
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Publish it' })),
    );
  });

  it('AFS-575: published, and the person stays for typing elsewhere: it is shown published', async () => {
    let publication: object | null = null;
    vi.stubGlobal('confirm', () => false);
    routes = {
      ...pageRoutes(true),
      'GET /operations/c1/publication': () => ({
        body: { publication, place, mayManage: true, grants: [], tokens: [] },
      }),
      'PUT /operations/c1/publication': () => {
        publication = action;
        return { body: action };
      },
    };
    section();
    const limit = {};
    holdUnsaved(limit, true);
    try {
      fireEvent.click(await screen.findByRole('button', { name: 'Publish it' }));
      fireEvent.change(screen.getByRole('textbox', { name: /^Title/ }), {
        target: { value: action.title },
      });
      fireEvent.change(screen.getByRole('textbox', { name: /^What it does/ }), {
        target: { value: action.summary },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Publish it' }));
      expect(await screen.findByText('It is published now.')).toBeTruthy();
      expect(await screen.findByRole('button', { name: 'Change the form' })).toBeTruthy();
      expect(screen.queryByText(/^Not published/)).toBeNull();
      expect(window.location.pathname).toBe(SETTINGS);
    } finally {
      holdUnsaved(limit, false);
    }
  });

  it('say nothing of a launch form to who may not make one', async () => {
    routes = {
      ...pageRoutes(false),
      'GET /operations/c1/publication': () => ({
        body: { publication: null, place, mayManage: false },
      }),
    };
    const { container } = section();
    await waitFor(() =>
      expect(asked.some((a) => a.key === 'GET /operations/c1/publication')).toBe(true),
    );
    await Promise.resolve();
    expect(container.textContent).toBe('');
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
      'GET /operations/published': () => ({ body: [] }),
      'GET /approvals': () => ({ body: [] }),
      'GET /operations/published/c1': () => ({
        body: {
          id: 'c1',
          title: action.title,
          summary: action.summary,
          mode: 'real',
          confirm: true,
          fields: [
            { name: 'reason', label: 'Why', type: 'string', required: true, text: '' },
            { name: 'site', label: 'Site', type: 'string', required: false, text: '' },
            { name: 'note', label: 'Note', type: 'string', required: false, text: 'n' },
          ],
          happens: [],
          ask: [],
          editPage: '/operations/c1/edit',
        },
      }),
    };
    window.history.replaceState(null, '', '/operations/c1');
    render(<App />);
    fireEvent.change(await screen.findByRole('textbox', { name: /Why/ }), {
      target: { value: 'CHG 1042 & more' },
    });
    fireEvent.change(screen.getByRole('textbox', { name: /Note/ }), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Copy a link with these values' }));
    expect(await screen.findByText(/Copied: the link opens this operation/)).toBeTruthy();
    expect(copied).toEqual([`${window.location.origin}/a/c1?reason=CHG+1042+%26+more&_empty=note`]);
    // Who may change it finds its page from the form.
    expect(screen.getByRole('link', { name: 'Change this operation' }).getAttribute('href')).toBe(
      '/operations/c1/edit',
    );
  });

  it('a link says which start values were emptied', () => {
    const starts = { note: 'n', ntp: '192.0.2.1', site: '' };
    expect(
      linkWithValues('https://afs.example.net', 'c1', { note: '', ntp: ' ', site: '' }, starts),
    ).toBe('https://afs.example.net/a/c1?_empty=note%2Cntp');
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
