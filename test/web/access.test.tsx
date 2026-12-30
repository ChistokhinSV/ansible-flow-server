// The Access panel of a workspace, with the server played by the test: who can do what as a
// matrix (AFS-273), giving a grant on a flow, taking one back and changing a level from a row's
// menu, asked in the row.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../src/web/app';

const dana = { id: 'u1', login: 'dana', name: 'Dana Whitfield', admin: true, groups: [] };
const network = { id: 'w1', key: 'network', name: 'Network team', projects: 1 };
const edge = {
  id: 'p1',
  workspace: 'w1',
  key: 'edge',
  name: 'Edge',
  hosted: true,
  gitRef: 'main',
  sync: { state: 'ok' },
};
const grant = {
  id: 'g1',
  principal: { type: 'group', id: 'gr1', name: 'net-ops' },
  level: 'rw',
  workspace: 'w1',
  createdAt: '2026-11-13T10:00:00.000Z',
  createdBy: 'dana',
};

const omarRow = {
  user: { id: 'u2', login: 'omar', name: 'Omar Haddad' },
  admin: false,
  disabled: false,
  service: false,
  workspace: 'rw',
  approve: false,
  flows: [{ project: 'edge', projectId: 'p1', file: 'flows/upgrade.flow.yaml', level: 'ro' }],
  through: ['group:net-ops', 'user:omar'],
};

let asked: { key: string; body?: unknown }[];
let grants: object[];
let people: object[];
let patched: () => { status?: number; body?: unknown };
let space: () => { status?: number; body?: unknown };
beforeEach(() => {
  space = () => ({ body: network });
  patched = () => ({ body: network });
  asked = [];
  grants = [grant];
  people = [omarRow];
  window.scrollTo = () => undefined;
  // AFS-273: a removal is asked in its row, never in the browser's dialog.
  window.confirm = () => {
    throw new Error('asked in a dialog');
  };
  const routes: Record<string, (body?: unknown) => { status?: number; body?: unknown }> = {
    'GET /session': () => ({ body: dana }),
    'GET /workspaces/network': () => space(),
    'PATCH /workspaces/network': () => patched(),
    'GET /workspaces/network/projects': () => ({ body: [edge] }),
    'GET /workspaces/network/grants': () => ({ body: grants }),
    'GET /workspaces/network/access': () => ({ body: people }),
    'GET /users': () => ({
      body: [dana, { id: 'u2', login: 'omar', name: 'Omar Haddad', admin: false, service: false }],
    }),
    'GET /groups': () => ({ body: [{ id: 'gr1', name: 'net-ops', members: ['omar'] }] }),
    'GET /projects/p1/flows': () => ({
      body: { flows: [{ file: 'flows/upgrade.flow.yaml', name: 'Firewall upgrade' }] },
    }),
    'POST /workspaces/network/grants': () => {
      const made = {
        ...grant,
        id: 'g2',
        principal: { type: 'user', id: 'u2', name: 'omar' },
        level: 'ro',
        flow: { project: 'p1', projectKey: 'edge', file: 'flows/upgrade.flow.yaml' },
      };
      grants = [...grants, made];
      return { status: 201, body: made };
    },
    'DELETE /grants/g2': () => {
      grants = grants.filter((g) => (g as { id: string }).id !== 'g2');
      return { status: 204 };
    },
    'DELETE /grants/g1': () => {
      grants = grants.filter((g) => (g as { id: string }).id !== 'g1');
      return { status: 204 };
    },
    'PATCH /grants/g1': (body) => {
      grants = grants.map((g) =>
        (g as { id: string }).id === 'g1' ? { ...g, ...(body as object) } : g,
      );
      return { body: grants.find((g) => (g as { id: string }).id === 'g1') };
    },
  };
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

describe("a workspace's access", () => {
  const open = async () => {
    // AFS-84: access is a tab of the workspace.
    window.history.replaceState(null, '', '/w/network/-/access');
    render(<App />);
    return (await screen.findByRole('heading', { name: 'Access' })).closest(
      'section',
    ) as HTMLElement;
  };
  /** A matrix row's cells, as their words say them (what a screen reader hears). */
  const rowWords = (row: HTMLElement) =>
    [...row.querySelectorAll('td')].map((td) => td.textContent?.trim());

  it.each([
    [true, /^Saved: who launched a run may decide its approvals on\./],
    [false, /^Not saved: who launched a run may decide its approvals is still off\./],
  ])(
    'AFS-575: a switch whose answer is lost is not known until read again (saved: %s)',
    async (saved, says) => {
      const panel = await open();
      const box = () =>
        within(panel).getByLabelText(
          'Who launched a run may decide its approvals',
        ) as HTMLInputElement;
      const lost = () => {
        throw new TypeError('Failed to fetch');
      };
      patched = lost;
      space = lost;
      fireEvent.click(box());
      const said = () => document.querySelector('[data-switch-said]')?.textContent ?? '';
      await waitFor(() => expect(said()).toMatch(/^Not known whether it was saved/));
      expect(box().disabled).toBe(true);
      space = () => ({ body: { ...network, ...(saved ? { selfApprove: true } : {}) } });
      await waitFor(() => expect(said()).toMatch(says), { timeout: 6_000 });
      expect([box().checked, box().disabled]).toEqual([saved, false]);
    },
    12_000,
  );

  it('says who can do what as a matrix: given here, through a group, or with a higher level', async () => {
    const panel = await open();
    const matrix = await within(panel).findByRole('table', { name: /^Who can do what/ });
    const heads = [...matrix.querySelectorAll('thead th')].map((th) => th.textContent);
    expect(heads).toEqual([
      'Person or group',
      'Read',
      'Operate',
      'Edit',
      'Approve',
      'Manage',
      'Through',
      'More',
    ]);
    const [group, omar] = within(matrix).getAllByRole('row').slice(1) as HTMLElement[];
    expect(rowWords(group as HTMLElement).slice(0, 7)).toEqual([
      'net-ops group · 1 person',
      'Read: comes with Edit',
      'Operate: comes with Edit',
      'Edit: given here',
      'Approve: no',
      'Manage: no',
      'given here',
    ]);
    // Omar's Edit comes through the group; his grant on one flow is said where it comes from.
    expect(rowWords(omar as HTMLElement).slice(0, 7)).toEqual([
      'Omar Haddad omar',
      'Read: comes with Edit',
      'Operate: comes with Edit',
      'Edit: through net-ops',
      'Approve: no',
      'Manage: no',
      'net-ops · Read on 1 flow',
    ]);
    // The marks are drawn: the words are for who does not see them, and on hover.
    expect(omar?.querySelector('[data-mark="group"]')?.getAttribute('title')).toBe(
      'Edit: through net-ops',
    );
    // Omar has no grant of his own on the workspace: his row has nothing to take back.
    expect(within(omar as HTMLElement).queryByRole('button')).toBeNull();
    // One main button: Give access, in the table's title bar.
    expect(within(panel).getByRole('button', { name: 'Give access' }).className).toBe('primary');
  });

  it('AFS-397: Manage is a column of its own, edits too, is offered on a workspace only, and says what goes when taken back', async () => {
    const manage = {
      ...grant,
      id: 'g9',
      principal: { type: 'user', id: 'u3', name: 'maya' },
      level: 'manage',
    };
    grants = [grant, manage];
    people = [
      omarRow,
      {
        ...omarRow,
        user: { id: 'u3', login: 'maya', name: 'Maya Lindqvist' },
        workspace: 'rw',
        manage: true,
        flows: [],
        through: ['user:maya'],
      },
    ];
    const panel = await open();
    const matrix = await within(panel).findByRole('table', { name: /^Who can do what/ });
    const maya = within(matrix)
      .getAllByRole('row')
      .find((r) => r.textContent?.includes('Maya Lindqvist')) as HTMLElement;
    // Her Edit is hers (it comes with Manage), not a group's.
    expect(rowWords(maya).slice(1, 6)).toEqual([
      'Read: comes with Edit',
      'Operate: comes with Edit',
      'Edit: given here',
      'Approve: no',
      'Manage: given here',
    ]);
    // Manage has no level to change: only to take back, which says what goes with it.
    fireEvent.click(within(maya).getByRole('button', { name: /More/ }));
    const items = screen.getAllByRole('menuitem').map((i) => i.textContent);
    expect(items).toEqual(['Take back Manage…']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Take back Manage…' }));
    expect(
      await within(panel).findByText(
        /They can no longer add or change projects and credentials here\. They keep no level here\./,
      ),
    ).toBeTruthy();

    // Offered for the whole workspace, not for one flow.
    fireEvent.click(within(panel).getByRole('button', { name: 'Give access' }));
    expect(
      within(panel).getByRole('radio', { name: /^Manage: adds, changes and deletes/ }),
    ).toBeTruthy();
    fireEvent.change(within(panel).getByLabelText('On'), { target: { value: 'p1' } });
    await waitFor(() => expect(within(panel).queryByRole('radio', { name: /^Manage/ })).toBeNull());
  });

  it('gives a grant on a flow, and takes it back from its row, asked in the row', async () => {
    const panel = await open();
    await within(panel).findByRole('table', { name: /^Who can do what/ });
    fireEvent.click(within(panel).getByRole('button', { name: 'Give access' }));
    fireEvent.change(within(panel).getByLabelText('Who'), { target: { value: 'user:u2' } });
    // Groups are marked as groups among the people.
    expect(within(panel).getByRole('option', { name: 'group net-ops' })).toBeTruthy();
    fireEvent.click(within(panel).getByLabelText(/^Read:/));
    fireEvent.change(within(panel).getByLabelText('On'), { target: { value: 'p1' } });
    const flow = await within(panel).findByLabelText('Flow');
    await within(panel).findByRole('option', { name: /Firewall upgrade/ });
    fireEvent.change(flow, { target: { value: 'flows/upgrade.flow.yaml' } });
    const giveButton = within(panel).getByRole('button', { name: 'Give' });
    giveButton.focus();
    fireEvent.click(giveButton);
    // A browser takes the focus off a button disabled while it has it (jsdom does not).
    expect((giveButton as HTMLButtonElement).disabled).toBe(true);
    giveButton.blur();
    await waitFor(() =>
      expect(asked.find((a) => a.key === 'POST /workspaces/network/grants')?.body).toEqual({
        user: 'u2',
        level: 'ro',
        project: 'p1',
        flow: 'flows/upgrade.flow.yaml',
      }),
    );
    // AFS-152: what was given is said, the form starts again, the flow is named by its title.
    expect((await within(panel).findByText(/^Gave Omar Haddad/)).textContent).toBe(
      'Gave Omar Haddad (omar) Read on the flow Firewall upgrade in Edge.',
    );
    expect((within(panel).getByLabelText('Who') as HTMLSelectElement).value).toBe('');
    // AFS-307: Give was disabled while it worked; the focus is on what it said, not the body.
    await waitFor(() => expect(document.activeElement?.textContent).toMatch(/^Gave Omar Haddad/));
    // A grant on one flow is an exception: what it gives, and what it replaces there.
    const flows = await within(panel).findByRole('table', { name: /^Exceptions on single flows/ });
    expect(rowWords(within(flows).getAllByRole('row')[1] as HTMLElement).slice(0, 4)).toEqual([
      'Firewall upgrade in Edge',
      'Omar Haddad (omar)',
      'Read',
      'Edit, from the workspace',
    ]);

    // Take back is a row's lesser action: in its menu, asked in the row.
    fireEvent.click(
      within(flows).getByRole('button', {
        name: 'More for Omar Haddad (omar) on Firewall upgrade',
      }),
    );
    fireEvent.click(screen.getByRole('menuitem', { name: 'Take back Read…' }));
    const question = within(flows).getByRole('group');
    // AFS-194: the question says what the person keeps.
    expect(question.querySelector('legend')?.textContent).toBe(
      'Take back Read on the flow Firewall upgrade in Edge from Omar Haddad (omar)? It ends at once. They keep Edit on the whole workspace through group net-ops.',
    );
    const yes = within(question).getByRole('button', { name: 'Take back' });
    // The question takes the focus on Cancel (AFS-356): Enter, Enter does not take it back.
    expect(document.activeElement).toBe(within(question).getByRole('button', { name: 'Cancel' }));
    fireEvent.click(yes);
    // A note says it is done, as Give does.
    expect(
      (await within(panel).findByText(/^Took back Read on the flow Firewall upgrade/)).textContent,
    ).toBe(
      'Took back Read on the flow Firewall upgrade in Edge from Omar Haddad (omar). They keep Edit on the whole workspace through group net-ops.',
    );
    expect(asked.some((a) => a.key === 'DELETE /grants/g2')).toBe(true);
  });

  it('AFS-575: a choice in the Give form is asked about before the page is left', async () => {
    const questions: string[] = [];
    window.confirm = (question) => {
      questions.push(question ?? '');
      return false;
    };
    const panel = await open();
    fireEvent.click(await within(panel).findByRole('button', { name: 'Give access' }));
    await within(panel).findByRole('option', { name: /Omar Haddad/ });
    fireEvent.change(within(panel).getByLabelText('Who'), { target: { value: 'user:u2' } });
    fireEvent.click(screen.getByRole('link', { name: /^Projects/ }));
    await waitFor(() => expect(questions).toHaveLength(1));
    expect(window.location.pathname).toBe('/w/network/-/access');
  });

  it('AFS-363: the Give access form closes on Escape and on Close, back to its button', async () => {
    const panel = await open();
    await within(panel).findByRole('table', { name: /^Who can do what/ });
    for (const how of ['escape', 'close'] as const) {
      const opener = within(panel).getByRole('button', { name: 'Give access' });
      opener.focus();
      fireEvent.click(opener);
      const who = within(panel).getByLabelText('Who');
      who.focus();
      if (how === 'escape') fireEvent.keyDown(who, { key: 'Escape' });
      else fireEvent.click(within(panel).getByRole('button', { name: 'Close' }));
      await waitFor(() => expect(within(panel).queryByLabelText('Who')).toBeNull());
      await waitFor(() =>
        expect(document.activeElement).toBe(
          within(panel).getByRole('button', { name: 'Give access' }),
        ),
      );
    }
  });

  it('AFS-307: Give access leads to Change the level for who already has one there', async () => {
    const panel = await open();
    const matrix = await within(panel).findByRole('table', { name: /^Who can do what/ });
    fireEvent.click(within(panel).getByRole('button', { name: 'Give access' }));
    fireEvent.change(within(panel).getByLabelText('Who'), { target: { value: 'group:gr1' } });
    // net-ops has Edit on the whole workspace: no level is offered again, Approve still is.
    const levels = within(panel)
      .getAllByRole('radio')
      .map((r) => [r.parentElement?.textContent?.split(':')[0], (r as HTMLInputElement).disabled]);
    expect(levels).toEqual([
      ['Read', true],
      ['Operate', true],
      ['Edit', true],
      ['Approve', false],
      // AFS-397: Manage is given beside a level, as Approve is.
      ['Manage', false],
    ]);
    expect((within(panel).getByLabelText(/^Approve:/) as HTMLInputElement).checked).toBe(true);
    const note = panel.querySelector('[data-has-level]') as HTMLElement;
    expect(note.textContent).toMatch(/^group net-ops already has Edit on the whole workspace\./);
    fireEvent.click(within(note).getByRole('button', { name: 'Change the level…' }));
    // The form closes; the question is asked in the group's row, its level chosen.
    expect(within(panel).queryByLabelText('Who')).toBeNull();
    const change = within(matrix).getByRole('group');
    expect((within(change).getByLabelText(/^Edit:/) as HTMLInputElement).checked).toBe(true);
    expect(asked.some((a) => a.key === 'POST /workspaces/network/grants')).toBe(false);
  });

  it("changes a group's level in place, and Escape asks nothing", async () => {
    const panel = await open();
    const matrix = await within(panel).findByRole('table', { name: /^Who can do what/ });
    const more = within(matrix).getByRole('button', { name: 'More for group net-ops' });
    fireEvent.click(more);
    const menu = screen.getByRole('menu', { name: 'More for group net-ops' });
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((i) => i.textContent),
    ).toEqual(['Change the level…', 'Take back Edit…']);
    // The keyboard moves in the menu, and Escape gives the focus back to its button.
    expect(document.activeElement?.textContent).toBe('Change the level…');
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement?.textContent).toBe('Take back Edit…');
    fireEvent.click(document.activeElement as HTMLElement);
    const asking = within(matrix).getByRole('group');
    fireEvent.keyDown(within(asking).getByRole('button', { name: 'Take back' }), { key: 'Escape' });
    expect(within(matrix).queryByRole('group')).toBeNull();
    expect(asked.some((a) => a.key === 'DELETE /grants/g1')).toBe(false);
    // The focus goes back to the row's More button: the keyboard stays where it was.
    await waitFor(() => expect(document.activeElement).toBe(more));

    fireEvent.click(more);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Change the level…' }));
    const change = within(matrix).getByRole('group');
    // The level it has now is chosen, and has the focus.
    const now = within(change).getByLabelText(/^Edit:/) as HTMLInputElement;
    expect(now.checked).toBe(true);
    expect(document.activeElement).toBe(now);
    fireEvent.click(within(change).getByLabelText(/^Operate:/));
    fireEvent.click(within(change).getByRole('button', { name: 'Change' }));
    await waitFor(() =>
      expect(asked.find((a) => a.key === 'PATCH /grants/g1')?.body).toEqual({ level: 'operator' }),
    );
    await waitFor(() => expect(document.activeElement).toBe(more));
    expect(
      await within(panel).findByText('group net-ops now has Operate on the whole workspace.'),
    ).toBeTruthy();
    // The matrix reads the grants again.
    await waitFor(() =>
      expect(rowWords(within(matrix).getAllByRole('row')[1] as HTMLElement).slice(1, 4)).toEqual([
        'Read: comes with Operate',
        'Operate: given here',
        'Edit: no',
      ]),
    );
  });

  it('a workspace switch that is not saved goes back and says why; one saved says so (AFS-356)', async () => {
    patched = () => ({
      status: 409,
      body: { error: 'conflict', message: 'The workspace changed meanwhile' },
    });
    const panel = await open();
    const box = within(panel).getByRole('checkbox', {
      name: 'Who launched a run may decide its approvals',
    });
    fireEvent.click(box);
    await waitFor(() =>
      expect(panel.querySelector('[data-switch-said]')?.textContent).toContain(
        'The workspace changed meanwhile',
      ),
    );
    expect((box as HTMLInputElement).checked).toBe(false);
    patched = () => ({ body: network });
    fireEvent.click(box);
    await waitFor(() =>
      expect(panel.querySelector('[data-switch-said]')?.textContent).toMatch(/^Saved: .* on\.$/),
    );
  });

  it('says what is kept: an administrator keeps everything; taking back Approve says whether they still approve', async () => {
    people = [
      { ...omarRow, approve: true },
      {
        user: { id: 'u1', login: 'dana', name: 'Dana Whitfield' },
        admin: true,
        disabled: false,
        service: false,
        workspace: 'rw',
        approve: true,
        flows: [],
        through: ['user:dana'],
      },
    ];
    grants = [
      grant,
      { ...grant, id: 'g3', principal: { type: 'user', id: 'u2', name: 'omar' }, level: 'approve' },
      { ...grant, id: 'g4', principal: { type: 'user', id: 'u1', name: 'dana' }, level: 'ro' },
    ];
    const panel = await open();
    const matrix = await within(panel).findByRole('table', { name: /^Who can do what/ });
    // AFS-356 (R1E1-8): an administrator's marks are drawn as such, not as grants given here.
    const danaRow = within(matrix).getByText('Dana Whitfield').closest('tr') as HTMLElement;
    expect(danaRow.querySelector('[data-mark="given"]')).toBeNull();
    // Edit, Approve and (AFS-397) Manage.
    expect(danaRow.querySelectorAll('[data-mark="admin"]')).toHaveLength(3);
    const question = (name: string, item: string) => {
      fireEvent.click(within(matrix).getByRole('button', { name }));
      fireEvent.click(screen.getByRole('menuitem', { name: item }));
      return within(matrix).getByRole('group').querySelector('legend')?.textContent;
    };
    // Omar keeps Edit through the group, but that is not what is taken: whether he approves is.
    expect(question('More for Omar Haddad', 'Take back Approve…')).toBe(
      'Take back Approve on the whole workspace from Omar Haddad (omar)? It ends at once. They can no longer approve here.',
    );
    // A new question in the same row takes the focus again.
    fireEvent.click(within(matrix).getByRole('button', { name: 'More for Dana Whitfield' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Take back Read…' }));
    const admin = within(matrix).getByRole('group');
    expect(admin.querySelector('legend')?.textContent).toBe(
      'Take back Read on the whole workspace from Dana Whitfield (dana)? It ends at once. They are an administrator: they may still do everything here.',
    );
    fireEvent.click(within(matrix).getByRole('button', { name: 'More for Dana Whitfield' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Change the level…' }));
    const now = within(within(matrix).getByRole('group')).getByLabelText(
      /^Read:/,
    ) as HTMLInputElement;
    expect(document.activeElement).toBe(now);
  });
});
