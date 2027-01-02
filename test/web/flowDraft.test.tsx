// Editing a flow's draft on its page (AFS-149), with the server played by the test: a save the
// branch's changes clash with shows both values per place and keeps the side picked; the draft's
// notes lie over the canvas and the activity line is there before the first edit; a save says
// its commit and co-authors, and one made in another tab of the same person says "you"; one
// Discard question names whose edits go. AFS-165: one person editing has the canvas right under the
// head (no line about others, no message field: Save asks for it; the commit is behind "i").
// AFS-166: Ctrl+S saves the draft, from the page and from the designer's frame. AFS-164: `?step=`
// selects a step on the canvas.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../src/web/app';
import { discardQuestion, FlowPage, stillOnWords, summaryWords } from '../../src/web/flow';
import { navigate } from '../../src/web/router';
import { listenForSaveKey, SAVE_KEY } from '../../src/web/saveKey';

const COMMIT = '9f2c1e7ab3d45c60e8a1f2b3c4d5e6f708192a3b';
const SAVED = '269d7e7326b8aa1b2c3d4e5f60718293a4b5c6d7';
const FILE = 'flows/upgrade.flow.yaml';
const project = {
  id: 'p1',
  workspace: 'w1',
  key: 'core',
  name: 'Core',
  hosted: true,
  gitPath: '/git/net/core.git',
  gitRef: 'main',
  commit: COMMIT,
  sync: { state: 'ok' },
};
const flow = { file: FILE, key: 'upgrade', name: 'Firewall upgrade', version: 3 };
const draft = {
  id: 'd1',
  project: 'p1',
  file: FILE,
  baseCommit: COMMIT,
  revision: 0,
  createdAt: '2026-11-18T10:00:00.000Z',
  updatedAt: '2026-11-18T10:00:00.000Z',
  editors: [],
};

let bodies: Record<string, unknown[]>;
let routes: Record<string, (body: unknown) => { status?: number; body?: unknown }>;
beforeEach(() => {
  bodies = {};
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${url.replace('/api/v2', '')}`;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    bodies[key] = [...(bodies[key] ?? []), body];
    const answer = routes[key]?.(body) ?? {
      status: 404,
      body: { error: 'not_found', message: `Nothing at ${key}` },
    };
    const status = answer.status ?? 200;
    return { ok: status < 300, status, json: async () => answer.body } as Response;
  });
});
let stopKeys: () => void;
beforeEach(() => {
  stopKeys = listenForSaveKey();
});
afterEach(() => {
  stopKeys();
  window.history.replaceState(null, '', '/');
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const base = () => ({
  'GET /workspaces/net/projects': () => ({ body: [project] }),
  'GET /projects/p1/flows': () => ({ body: { flows: [flow] } }),
  'GET /projects/p1/drafts': () => ({ body: [] }),
  'GET /projects/p1/access': () => ({
    body: { admin: false, workspace: 'rw', approve: false, flows: { [FILE]: 'rw' } },
  }),
  'GET /projects/p1/operations': () => ({ body: [] }),
  'GET /runs?project=p1&flow=flows%2Fupgrade.flow.yaml&limit=3': () => ({ body: [] }),
  'POST /projects/p1/drafts?path=flows%2Fupgrade.flow.yaml': () => ({ body: draft }),
});
const tell = (data: unknown) =>
  act(() => {
    window.dispatchEvent(new MessageEvent('message', { data, origin: window.location.origin }));
  });
const editing = async () => {
  render(
    <FlowPage
      me={{ login: 'dana', name: 'Dana Whitfield' }}
      workspace="net"
      project="core"
      file={FILE}
      theme="dark"
    />,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
  await screen.findByRole('button', { name: 'Stop editing' });
};
const saveForm = () => screen.getByRole('form', { name: 'Save the draft' });

describe('a draft whose flow is gone from the branch (AFS-506)', () => {
  it('is offered on the page of the missing flow, and Save says it puts the flow back', async () => {
    const kept = { ...draft, editors: [{ id: 'u1', login: 'dana', name: 'Dana Whitfield' }] };
    const sent: unknown[] = [];
    routes = {
      ...base(),
      'GET /projects/p1/flows': () => ({ body: { flows: [] } }),
      'GET /projects/p1/drafts': () => ({ body: [kept] }),
      'POST /drafts/d1/save': (body) => {
        sent.push(body);
        return (body as { putBack?: boolean }).putBack
          ? { body: { commit: SAVED, coAuthors: [] } }
          : {
              status: 409,
              body: { error: 'gone', message: 'It is gone. Save again to put it back' },
            };
      },
    };
    render(
      <FlowPage
        me={{ login: 'dana', name: 'Dana Whitfield' }}
        workspace="net"
        project="core"
        file={FILE}
        theme="dark"
      />,
    );
    expect(await screen.findByText(/Its unsaved draft is kept/)).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: 'Open the draft' }));
    await screen.findByRole('button', { name: 'Stop editing' });
    // The canvas shows the draft, though the branch has no such flow.
    expect(document.querySelector('iframe')?.getAttribute('src')).toContain('draft=d1');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.click(within(saveForm()).getByRole('button', { name: 'Save' }));
    fireEvent.click(
      await within(saveForm()).findByRole('button', { name: 'Put it back and save' }),
    );
    expect(await screen.findByText(/Saved as/)).toBeTruthy();
    expect(sent.map((b) => (b as { putBack?: boolean }).putBack)).toEqual([undefined, true]);
  });
});

it('after Save, names the published operations it changes nothing for (AFS-575)', () => {
  const one = { name: 'Reload', commit: '62500aad17020000' };
  expect(stillOnWords(undefined)).toBe('');
  expect(stillOnWords([one])).toContain('Reload still runs 62500aad1702, without this change');
  expect(stillOnWords([one, { ...one, name: 'Audit' }])).toContain(': Reload and Audit.');
});

describe("a flow's draft on its page (AFS-149)", () => {
  it('shows both values of each clash over the canvas and saves the side picked per place', async () => {
    const clashes = [
      { id: 'c1', label: 'Rollback: title', draft: 'Rollback (a3 draft)', branch: 'Roll back' },
      { id: 'c2', label: 'Ping: settings.timeout', draft: '30', branch: null },
    ];
    routes = {
      ...base(),
      'POST /drafts/d1/save': (body) =>
        (body as { choices?: unknown }).choices
          ? { body: { commit: SAVED, coAuthors: ['Mia Ortega'] } }
          : {
              body: {
                saved: false,
                message: 'The branch changed the same places',
                conflicts: clashes,
                revision: 4,
              },
            },
    };
    await editing();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.change(within(saveForm()).getByLabelText("What changed (the commit's message)"), {
      target: { value: 'Safer rollback' },
    });
    fireEvent.click(within(saveForm()).getByRole('button', { name: 'Save' }));
    const note = await screen.findByRole('alert');
    // AFS-165: the message asked for goes with the save.
    expect(bodies['POST /drafts/d1/save']?.[0]).toMatchObject({ message: 'Safer rollback' });
    // AFS-186: in Save's dialog, not over the canvas.
    expect(note.closest('dialog')).toBeTruthy();
    expect(note.textContent).toContain('Rollback (a3 draft)');
    expect(note.textContent).toContain('Roll back');
    expect(note.textContent).toContain('removed or not set');
    // The tab and "answer conflicts" go with every save from the page: no 409 in the console.
    expect(bodies['POST /drafts/d1/save']?.[0]).toMatchObject({ answerConflicts: true });
    expect(bodies['POST /drafts/d1/save']?.[0]).toMatchObject({ tab: expect.any(String) });
    fireEvent.click(within(note).getAllByRole('radio', { name: /The branch’s/ })[0] as HTMLElement);
    fireEvent.click(within(note).getByRole('button', { name: 'Save with these' }));
    const said = await screen.findByText(/Saved as/);
    // AFS-186: with the draft's revision they were chosen at (a change since asks again).
    expect(bodies['POST /drafts/d1/save']?.[1]).toMatchObject({
      choices: { c1: 'branch', c2: 'draft' },
      seen: 4,
    });
    expect(said.textContent).toContain('with Mia Ortega as co-author.');
    const link = within(said).getByRole('link');
    expect(link.getAttribute('href')).toContain(`commit=${SAVED}`);
    expect(link.textContent).toBe(SAVED.slice(0, 12));
  });

  describe('text typed on the canvas and not in the draft (AFD-505)', () => {
    const typing = (...states: string[]) =>
      tell({
        type: 'afs-draft-typing',
        texts: states.map((state) => ({ field: 'What it does', step: 'Read the version', state })),
      });
    const saveButton = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Save' });

    it('Save waits for it, and is refused while it is held back', async () => {
      routes = {
        ...base(),
        'POST /drafts/d1/save': () => ({ body: { commit: SAVED, coAuthors: [] } }),
      };
      await editing();
      tell({ type: 'afs-draft-changed', changed: false });
      expect(saveButton().disabled).toBe(true);
      // The only change is the text being typed: Save is there for it.
      typing('typed');
      expect(saveButton().disabled).toBe(false);
      fireEvent.click(saveButton());
      const said = await screen.findByRole('alert');
      expect(said.textContent).toMatch(
        /The draft is not saved: what you typed in What it does of Read the version is not in it/,
      );
      expect(screen.queryByRole('form', { name: 'Save the draft' })).toBeNull();
      // On its way: Save opens once it is in, and not before.
      typing('saving');
      fireEvent.click(saveButton());
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(screen.queryByRole('form', { name: 'Save the draft' })).toBeNull();
      typing();
      tell({ type: 'afs-draft-changed', changed: true });
      expect(await screen.findByRole('form', { name: 'Save the draft' })).toBeTruthy();
      expect(screen.queryByText(/The draft is not saved/)).toBeNull();
      // Held back again before the commit is made: nothing is sent.
      typing('refused');
      fireEvent.click(within(saveForm()).getByRole('button', { name: 'Save' }));
      expect(await within(saveForm()).findByText(/The draft is not saved/)).toBeTruthy();
      expect(bodies['POST /drafts/d1/save']).toBeUndefined();
      typing();
      fireEvent.click(within(saveForm()).getByRole('button', { name: 'Save' }));
      expect(await screen.findByText(/Saved as/)).toBeTruthy();
    });

    it('Stop editing, Discard and leaving the page ask first', async () => {
      routes = { ...base(), 'POST /drafts/d1/leave': () => ({ body: {} }) };
      const asked: string[] = [];
      vi.stubGlobal('confirm', (words: string) => {
        asked.push(words);
        return false;
      });
      await editing();
      typing('refused');
      fireEvent.click(screen.getByRole('button', { name: 'Stop editing' }));
      await waitFor(() =>
        expect(asked).toEqual([expect.stringMatching(/^Stop editing\? What you typed in What it/)]),
      );
      fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
      await waitFor(() =>
        expect(asked[1]).toMatch(/What it does of Read the version is not in the draft/),
      );
      navigate('/runs');
      await waitFor(() => expect(asked[2]).toMatch(/^Leave this page\?/));
      expect(screen.getByRole('button', { name: 'Stop editing' })).toBeTruthy();
      expect(window.location.pathname).not.toBe('/runs');
      // On its way and taken in meanwhile: nothing to ask.
      typing('saving');
      navigate('/runs');
      typing();
      await waitFor(() => expect(window.location.pathname).toBe('/runs'));
      expect(asked).toHaveLength(3);
    });

    it('another theme does not load the canvas again until the text is in', async () => {
      routes = base();
      const page = (theme: 'dark' | 'light') => (
        <FlowPage
          me={{ login: 'dana', name: 'Dana Whitfield' }}
          workspace="net"
          project="core"
          file={FILE}
          theme={theme}
        />
      );
      const { rerender } = render(page('dark'));
      fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
      await screen.findByRole('button', { name: 'Stop editing' });
      const before = document.querySelector('iframe');
      typing('typed');
      rerender(page('light'));
      expect(document.querySelector('iframe')).toBe(before);
      expect(before?.getAttribute('src')).toContain('theme=dark');
      typing();
      expect(document.querySelector('iframe')?.getAttribute('src')).toContain('theme=light');
    });
  });

  it('names what others did on one line, and the earlier ones open on asking', async () => {
    routes = base();
    await editing();
    tell({ type: 'afs-draft-edit', by: 'Mia Ortega', steps: ['a2 ping'], what: 'removed a2 ping' });
    tell({
      type: 'afs-draft-edit',
      by: 'Mia Ortega',
      steps: ['Backup'],
      what: 'changed Backup (timeout)',
    });
    // AFS-186: the same again (a burst of typing) is one entry, counted.
    tell({
      type: 'afs-draft-edit',
      by: 'Mia Ortega',
      steps: ['Backup'],
      what: 'changed Backup (timeout)',
    });
    const line = screen.getByRole('region', { name: 'Editing together' });
    // AFS-186: in the head, beside Save: nothing above the canvas.
    expect(line.closest('.page-head')).toBeTruthy();
    expect(line.textContent).toContain('Mia Ortega changed Backup (timeout), 2 times');
    fireEvent.click(within(line).getByRole('button', { name: '1 earlier' }));
    expect(within(line).getByRole('list').textContent).toContain('Mia Ortega removed a2 ping');
    // AFS-209: it closes on Escape, and on a click elsewhere.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(within(line).queryByRole('list')).toBeNull();
    fireEvent.click(within(line).getByRole('button', { name: '1 earlier' }));
    expect(within(line).getByRole('list')).toBeTruthy();
    fireEvent.mouseDown(document.body);
    expect(within(line).queryByRole('list')).toBeNull();
  });

  it('says "you" for a save made in another tab of the same person, with its commit', async () => {
    routes = base();
    await editing();
    tell({ type: 'afs-draft-saving', by: 'Dana Whitfield', sent: true, mine: true });
    expect(
      await screen.findByText(
        'You are saving the draft in another tab: what you were typing here is in it.',
      ),
    ).toBeTruthy();
    tell({
      type: 'afs-draft-saved',
      by: 'Dana Whitfield',
      mine: true,
      commit: SAVED,
      coAuthors: [],
    });
    const said = await screen.findByText(/You saved the draft in another tab/);
    expect(said.textContent).not.toContain('Dana Whitfield');
    expect(said.textContent).toContain('What you were typing here is in it.');
    expect(within(said).getByRole('link').textContent).toBe(SAVED.slice(0, 12));
    expect(screen.queryByRole('button', { name: 'Stop editing' })).toBeNull();
  });

  it('puts the canvas under the head; who is here is a line in the head (AFS-165, AFS-186)', async () => {
    routes = base();
    await editing();
    // No message field, no lead with the commit; who is here sits in the head, beside Save.
    const together = screen.getByRole('region', { name: 'Editing together' });
    expect(together.closest('.page-head')).toBeTruthy();
    expect(together.textContent).toContain('Only you here');
    expect(screen.queryByLabelText("What changed (the commit's message)")).toBeNull();
    expect(document.querySelector('.page-head p')).toBeNull();
    // The commit and how saving goes, behind "i" beside Full screen.
    fireEvent.click(screen.getByRole('button', { name: 'About this draft' }));
    const info = document.querySelector('.draft-info') as HTMLElement;
    expect(info.textContent).toContain(`A draft of main at ${COMMIT.slice(0, 12)}`);
    expect(info.textContent).toContain('Ctrl+Z');
    // Another tab of the same person: the line shows.
    tell({
      type: 'afs-draft-people',
      people: [{ login: 'dana', name: 'Dana Whitfield', tabs: 2 }],
    });
    await vi.waitFor(() =>
      expect(together.textContent).toContain('Only you here (and your other tabs)'),
    );
  });

  it('gives focus back to Save when its dialog is closed by Escape (AFS-195)', async () => {
    routes = base();
    await editing();
    const save = screen.getByRole('button', { name: 'Save' });
    save.focus();
    fireEvent.click(save);
    const field = within(saveForm()).getByLabelText("What changed (the commit's message)");
    field.focus();
    const dialog = field.closest('dialog') as HTMLDialogElement;
    // AFS-294: a modal dialog named for screen readers (the element's own role).
    expect(screen.getByRole('dialog', { name: 'Save the draft' })).toBe(dialog);
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    fireEvent(dialog, new Event('cancel', { cancelable: true }));
    await vi.waitFor(() =>
      expect(screen.queryByRole('form', { name: 'Save the draft' })).toBeNull(),
    );
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Save' }));
  });

  it('tells the others a save is coming while Save is open, and says so when someone else opens it (AFS-171)', async () => {
    routes = { ...base(), 'POST /drafts/d1/here': () => ({ body: { people: [] } }) };
    await editing();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await vi.waitFor(() =>
      expect(bodies['POST /drafts/d1/here']).toEqual([{ tab: expect.any(String), saving: true }]),
    );
    fireEvent.click(within(saveForm()).getByRole('button', { name: 'Cancel' }));
    await vi.waitFor(() =>
      expect(bodies['POST /drafts/d1/here']?.[1]).toMatchObject({ saving: false }),
    );
    // Mia opens Save in her page: Dana is told before her editing ends.
    tell({
      type: 'afs-draft-people',
      people: [
        { login: 'dana', name: 'Dana Whitfield' },
        { login: 'mia', name: 'Mia Ortega', saving: true },
      ],
    });
    // AFS-209: read whole, in a bar across the page (not cut in the head); her chip says it too.
    const coming = await screen.findByRole('alert');
    expect(coming.textContent).toBe(
      'Mia Ortega is about to save: your editing stops then; what you type is sent first.',
    );
    expect(coming.closest('.page-head')).toBeNull();
    expect(document.querySelector('.draft-chip.warn')?.getAttribute('title')).toBe(
      'Mia Ortega: about to save',
    );
    tell({
      type: 'afs-draft-people',
      people: [
        { login: 'dana', name: 'Dana Whitfield' },
        { login: 'mia', name: 'Mia Ortega' },
      ],
    });
    expect(screen.queryByText(/Mia Ortega is about to save/)).toBeNull();
  });

  it('saves on Ctrl+S, from the page and from the canvas (AFS-166)', async () => {
    routes = { ...base(), 'POST /drafts/d1/save': () => ({ body: { commit: SAVED } }) };
    await editing();
    const key = () =>
      act(() => {
        fireEvent.keyDown(window, { key: 's', ctrlKey: true });
      });
    key();
    // Asked for the message first; nothing is saved yet.
    expect(saveForm()).toBeTruthy();
    expect(bodies['POST /drafts/d1/save']).toBeUndefined();
    // Ctrl+S in the designer's frame comes as a message: it saves what is asked.
    tell({ type: SAVE_KEY });
    expect(await screen.findByText(/Saved as/)).toBeTruthy();
    expect(bodies['POST /drafts/d1/save']).toHaveLength(1);
    // Not editing now: Ctrl+S does nothing here (and the browser's dialog is kept away).
    const event = new KeyboardEvent('keydown', { key: 's', ctrlKey: true, cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(bodies['POST /drafts/d1/save']).toHaveLength(1);
  });

  it('drops the saved note when another commit of the flow is opened (AFS-188)', async () => {
    routes = { ...base(), 'POST /drafts/d1/save': () => ({ body: { commit: SAVED } }) };
    await editing();
    tell({ type: SAVE_KEY });
    tell({ type: SAVE_KEY });
    expect(await screen.findByText(/Saved as/)).toBeTruthy();
    act(() => navigate(`/?commit=${COMMIT}`));
    expect(screen.queryByText(/Saved as/)).toBeNull();
  });

  it('selects the step a link names on the canvas (AFS-164)', async () => {
    routes = base();
    window.history.replaceState(null, '', '/?step=01HSTEP&edit=1');
    render(
      <FlowPage
        me={{ login: 'dana', name: 'Dana Whitfield' }}
        workspace="net"
        project="core"
        file={FILE}
        theme="dark"
      />,
    );
    // Opened for editing, with the step asked for selected in the draft's frame.
    await screen.findByRole('button', { name: 'Stop editing' });
    const frame = screen.getByTitle(/on the designer/) as HTMLIFrameElement;
    const asked = new URL(frame.src, window.location.origin).searchParams;
    expect(asked.get('draft')).toBe('d1');
    expect(asked.get('node')).toBe('01HSTEP');
  });

  it('asks one Discard question naming whose edits go', () => {
    expect(
      discardQuestion(
        [
          { login: 'mia', name: 'Mia Ortega' },
          { login: 'dana', name: 'Dana Whitfield' },
          { login: 'mia', name: 'Mia Ortega' },
        ],
        'dana',
      ),
    ).toBe(
      'Discard the draft for everyone? The unsaved edits by you and Mia Ortega go (Bring back restores them for 15 minutes).',
    );
    // AFS-186: a draft that changes nothing loses nothing: no question, unless others are in it.
    expect(discardQuestion([{ login: 'dana', name: 'Dana Whitfield' }], 'dana', false)).toBe(
      undefined,
    );
    expect(discardQuestion([], 'dana', false, ['Mia Ortega'])).toBe(
      'Discard the draft? It changes nothing, but Mia Ortega is in it: their editing stops.',
    );
  });

  it('has nothing to save while the draft changes nothing (AFS-186)', async () => {
    routes = base();
    await editing();
    tell({ type: 'afs-draft-changed', changed: false });
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    act(() => {
      fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    });
    expect(screen.queryByRole('form', { name: 'Save the draft' })).toBeNull();
    expect(screen.getByRole('status').textContent).toBe(
      'Nothing to save: the draft changes nothing yet.',
    );
    tell({ type: 'afs-draft-changed', changed: true });
    expect(save.disabled).toBe(false);
  });

  it('says what the draft changes and who changed it, and makes the message of it (AFS-186)', async () => {
    routes = {
      ...base(),
      'GET /drafts/d1/summary': () => ({
        body: {
          changed: true,
          changes: [
            { step: 'a2 ios_banner', kind: 'added', fields: [], by: ['Mia Ortega'] },
            { step: 'Backup', kind: 'changed', fields: ['title'], by: ['Dana Whitfield'] },
          ],
          wires: 1,
        },
      }),
    };
    await editing();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const form = saveForm();
    expect(await within(form).findByText('added a2 ios_banner (Mia Ortega)')).toBeTruthy();
    expect(within(form).getByText('changed the name of Backup (Dana Whitfield)')).toBeTruthy();
    const input = within(form).getByLabelText(
      "What changed (the commit's message)",
    ) as HTMLInputElement;
    expect(input.value).toBe('Added a2 ios_banner; changed the name of Backup');
  });

  it('names the values an earlier version misread before Save, and says it did (AFS-513)', async () => {
    const at = 'n1/impl/params/mode';
    let sent: unknown;
    routes = {
      ...base(),
      'GET /drafts/d1/summary': () => ({
        body: {
          changed: true,
          changes: [],
          wires: 0,
          oldValues: {
            back: [{ at, step: 'Key', field: 'mode', had: '600', file: '0600' }],
            ask: [{ at: 'n2', step: 'Log', field: 'mode', had: '640', file: '0640' }],
          },
        },
      }),
      'POST /drafts/d1/save': (body: unknown) => {
        sent = body;
        return { body: { commit: 'c'.repeat(40) } };
      },
    };
    await editing();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const form = saveForm();
    expect(await within(form).findByText(/^Log: mode is 640\. If 0640 is meant/)).toBeTruthy();
    expect(within(form).getByText(/^Key: mode is 0600 again, as in the file/)).toBeTruthy();
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sent).toMatchObject({ seenValues: true }));
  });

  it('keeps the Save dialog current until typed in: moves, files, no "…" in the message (AFS-209)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let summary: unknown = {
      changed: true,
      changes: [],
      wires: 0,
      moves: { steps: 3, by: ['Mia Ortega'] },
    };
    routes = { ...base(), 'GET /drafts/d1/summary': () => ({ body: summary }) };
    await editing();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const form = saveForm();
    // A draft of moves only says so.
    expect(await within(form).findByText('moved 3 steps on the canvas (Mia Ortega)')).toBeTruthy();
    const input = within(form).getByLabelText(
      "What changed (the commit's message)",
    ) as HTMLInputElement;
    expect(input.value).toBe('Moved 3 steps');
    // Mia adds a note and a sample's role while the dialog is open: it says so, without reopening.
    summary = {
      changed: true,
      changes: [
        {
          note: 'Why the rollback restores the backup first',
          kind: 'added',
          fields: [],
          by: ['Mia Ortega'],
        },
        {
          step: 'Pre-checks of the edge switches',
          kind: 'changed',
          fields: ['outputs'],
          by: ['Mia Ortega'],
        },
        {
          step: 'Backup the running configuration',
          kind: 'added',
          fields: [],
          by: ['Dana Whitfield'],
        },
        { kind: 'changed', fields: ['imported_from'], by: ['Dana Whitfield'] },
      ],
      wires: 0,
      files: ['roles/netops_backup/tasks/main.yml', 'roles/netops_backup/defaults/main.yml'],
    };
    tell({ type: 'afs-draft-edit', by: 'Mia Ortega', steps: [], what: 'added a note' });
    expect(
      await within(form).findByText('adds 2 files from the sample: roles/netops_backup'),
    ).toBeTruthy();
    expect(
      within(form).getByText("changed the flow's import source (Dana Whitfield)"),
    ).toBeTruthy();
    // Whole changes only, then "and N more": git never gets a cut word or "…". AFS-369: in fewer
    // words when they do not all fit, so more of them are named.
    expect(input.value).toBe('Added a note; changed Pre-checks of the edge switches and 3 more');
    expect(input.value).not.toContain('…');
    // Typed in, the message stays as typed while the list goes on.
    fireEvent.change(input, { target: { value: 'Safer backup' } });
    summary = { changed: true, changes: [], wires: 2 };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3500);
    });
    expect(await within(form).findByText('changed 2 wires')).toBeTruthy();
    expect(input.value).toBe('Safer backup');
    vi.useRealTimers();
  });

  it("AFS-232: the page whose Discard it was keeps its own words, not another tab's", async () => {
    routes = base();
    await editing();
    tell({ type: 'afs-draft-gone', by: 'Dana Whitfield', mine: true, here: true });
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByText(/You discarded the draft in another tab/)).toBeNull();
    // The same person's other session says it was another tab.
    tell({ type: 'afs-draft-gone', by: 'Dana Whitfield', mine: true });
    expect(await screen.findByText(/You discarded the draft in another tab/)).toBeTruthy();
  });

  it('AFS-369 R3E4-1: Edit, Stop editing and Discard leave the focus on what comes in their place', async () => {
    // The draft's tab is the page's own: any Leave or Delete of d1 is answered.
    routes = new Proxy(base() as typeof routes, {
      get: (all, key: string) =>
        key.startsWith('POST /drafts/d1/leave') || key.startsWith('DELETE /drafts/d1')
          ? () => ({ body: {} })
          : all[key],
    });
    render(
      <FlowPage
        me={{ login: 'dana', name: 'Dana Whitfield' }}
        workspace="net"
        project="core"
        file={FILE}
        theme="dark"
      />,
    );
    const edit = await screen.findByRole('button', { name: 'Edit' });
    edit.focus();
    fireEvent.click(edit);
    // Edit is gone with the draft open: the editor has the focus, not the page's body.
    const stop = await screen.findByRole('button', { name: 'Stop editing' });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTitle(/on the designer/)));
    stop.focus();
    fireEvent.click(stop);
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Edit' })),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const discard = await screen.findByRole('button', { name: 'Discard' });
    discard.focus();
    vi.stubGlobal('confirm', () => true);
    fireEvent.click(discard);
    // The page says the draft is discarded, with Bring back: the focus is on Bring back.
    const back = await screen.findByRole('button', { name: 'Bring back' });
    await waitFor(() => expect(document.activeElement).toBe(back));
  });

  it('offers to bring back a draft someone else discarded (AFS-186)', async () => {
    const restore = 'POST /projects/p1/drafts/restore?path=flows%2Fupgrade.flow.yaml';
    routes = { ...base(), [restore]: () => ({ body: { ...draft, id: 'd2' } }) };
    await editing();
    tell({ type: 'afs-draft-gone', by: 'Mia Ortega' });
    const said = await screen.findByText(/Mia Ortega discarded the draft/);
    fireEvent.click(within(said).getByRole('button', { name: 'Bring back' }));
    await screen.findByRole('button', { name: 'Stop editing' });
    // AFS-365 R2E4-4: Bring back is gone with its line: the focus goes on to the editor.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTitle(/on the designer/)));
    expect(bodies[restore]).toEqual([{ draft: 'd1' }]);
    const frame = screen.getByTitle(/on the designer/) as HTMLIFrameElement;
    expect(new URL(frame.src, window.location.origin).searchParams.get('draft')).toBe('d2');

    // AFS-209: someone began a new draft meanwhile: the edits went into it, and the page says so.
    routes[restore] = () => ({
      body: { ...draft, id: 'd3', merged: true, kept: ['Ping: title'] },
    });
    tell({ type: 'afs-draft-gone', by: 'Mia Ortega' });
    fireEvent.click(
      within(await screen.findByText(/Mia Ortega discarded the draft/)).getByRole('button', {
        name: 'Bring back',
      }),
    );
    expect(
      (await screen.findByText(/The discarded edits are in the flow's new draft/)).textContent,
    ).toBe(
      "The discarded edits are in the flow's new draft, except where it changed the same places (its values stay): Ping: title.",
    );
  });
});

// AFS-304: one step put in is not "changed 3 wires".
describe('the wires of a step put in', () => {
  it('are said as the wires around it; wires alone keep their count', () => {
    expect(
      summaryWords({
        changed: true,
        changes: [{ step: 'Backup', kind: 'added', fields: [], by: ['Dana Whitfield'] }],
        wires: 3,
      }).lines,
    ).toEqual(['added Backup', 'changed the wires around Backup']);
    expect(summaryWords({ changed: true, changes: [], wires: 2 }).lines).toEqual([
      'changed 2 wires',
    ]);
  });

  // AFS-359 R1E4-5: one wire sent elsewhere is one change; who changed what is said only when
  // more than one person did.
  it('say a rewire as one, and name who only when several edited', () => {
    const one = summaryWords({
      changed: true,
      changes: [],
      wires: 2,
      rewired: 1,
      wiresBy: ['Dana Whitfield'],
    });
    expect(one.lines).toEqual(['sent 1 wire elsewhere']);
    expect(one.who).toBe(false);
    const two = summaryWords({
      changed: true,
      changes: [{ step: 'Backup', kind: 'changed', fields: ['title'], by: ['Mia Ortega'] }],
      wires: 3,
      rewired: 1,
      wiresBy: ['Dana Whitfield'],
    });
    expect(two.who).toBe(true);
    expect(two.lines).toEqual([
      'changed the name of Backup (Mia Ortega)',
      'sent 1 wire elsewhere and changed 1 wire (Dana Whitfield)',
    ]);
  });

  // AFS-365: Save's message named the rename and left the rewire out.
  it('name every change in the commit message', () => {
    expect(
      summaryWords({
        changed: true,
        changes: [{ step: 'Say hi', was: 'Say hello', kind: 'changed', fields: ['title'], by: [] }],
        wires: 2,
        rewired: 1,
      }).subject,
    ).toBe('Renamed Say hello to Say hi; sent 1 wire elsewhere');
    expect(
      summaryWords({
        changed: true,
        changes: [{ step: 'Backup', kind: 'added', fields: [], by: [] }],
        wires: 3,
        moves: { steps: 2, by: [] },
      }).subject,
    ).toBe('Added Backup; moved 2 steps');
  });

  // AFS-369: a Disconnect was "changed 1 wire", without the failure port it leaves open.
  it('say which port a Disconnect leaves without a wire, and that a failure port is open', () => {
    const cut = summaryWords({
      changed: true,
      changes: [],
      wires: 1,
      opened: [{ step: 'Check the host answers', port: 'failed_hosts', fail: true }],
    });
    expect(cut.lines).toEqual([
      'disconnected the failed hosts port of Check the host answers, leaving a failure port open',
    ]);
    expect(
      summaryWords({
        changed: true,
        changes: [],
        wires: 3,
        rewired: 1,
        opened: [{ step: 'Backup', port: 'ok_hosts', fail: false }],
      }).lines,
    ).toEqual(['sent 1 wire elsewhere and disconnected the ok hosts port of Backup']);
  });

  // AFS-369: two editors' changes, too long whole, said each in fewer words, not "and 1 more".
  it('names each of two long changes in fewer words before any goes into "and N more"', () => {
    const two = summaryWords(
      {
        changed: true,
        changes: [
          {
            step: 'Say hi (sw-edge-01)',
            was: 'Say hello',
            kind: 'changed',
            fields: ['title', 'intent'],
            by: ['Dana Whitfield'],
          },
          {
            step: 'Check the host answers',
            kind: 'changed',
            fields: ['settings', 'impl'],
            by: ['Mia Ortega'],
          },
        ],
        wires: 0,
      },
      'Dana Whitfield',
    );
    expect(two.subject).toBe(
      'Renamed Say hello to Say hi (sw-edge-01); changed Check the host answers',
    );
    expect(two.subject.length).toBeLessThanOrEqual(72);
    // The dialog's lines keep every field.
    expect(two.lines[1]).toBe(
      'changed the settings and binding of Check the host answers (Mia Ortega)',
    );
  });
});

describe('checking a draft before saving it (AFS-403)', () => {
  it('Check… keeps the draft as it is and offers its launch forms, in a new tab; Save is not asked', async () => {
    const KEPT = 'b7d1c2a4e5f60718293a4b5c6d7e8f9012345678';
    routes = {
      ...base(),
      'GET /projects/p1/operations': () => ({
        body: [
          { id: 'c1', name: 'Nightly check', flowFile: FILE },
          { id: 'c2', name: 'Lab', flowFile: FILE },
          { id: 'c9', name: 'Another flow', flowFile: 'flows/other.flow.yaml' },
        ],
      }),
      'POST /drafts/d1/dev-bundle': () => ({
        status: 201,
        body: {
          id: 'b1',
          commit: KEPT,
          base: COMMIT,
          file: FILE,
          expiresAt: '2026-11-19T10:00:00.000Z',
        },
      }),
    };
    await editing();
    fireEvent.click(screen.getByRole('button', { name: 'Check…' }));
    const ready = await waitFor(() => {
      const found = document.querySelector('[data-draft-check]');
      if (!found) throw new Error('not yet');
      return found as HTMLElement;
    });
    expect(ready.getAttribute('data-draft-check')).toBe(KEPT);
    expect(ready.textContent).toContain('Nothing is saved.');
    const links = [...ready.querySelectorAll('a')];
    expect(links.map((a) => a.textContent)).toEqual(['Check with Nightly check', 'Check with Lab']);
    expect(links[0]?.getAttribute('href')).toBe(`/w/net/core/launch/c1?draft=b1&commit=${KEPT}`);
    expect(links[0]?.getAttribute('target')).toBe('_blank');
    // The draft is still being edited: nothing was saved or left.
    expect(bodies['POST /drafts/d1/save']).toBeUndefined();
    expect(screen.getByRole('button', { name: 'Stop editing' })).toBeTruthy();
  });

  it("the canvas's Check run does what Check… does, and the canvas is told whether it may (AFD-602)", async () => {
    let asks = 0;
    routes = {
      ...base(),
      'GET /projects/p1/operations': () => ({
        body: [{ id: 'c1', name: 'Nightly check', flowFile: FILE }],
      }),
      'POST /drafts/d1/dev-bundle': () => {
        asks++;
        return { status: 201, body: { id: 'b1', commit: COMMIT, base: COMMIT, file: FILE } };
      },
    };
    await editing();
    const frame = screen.getByTitle(/on the designer's canvas/) as HTMLIFrameElement;
    const told: unknown[] = [];
    frame.contentWindow?.addEventListener('message', (e) => told.push(e.data));
    const from = (source: Window | null, type: string) =>
      window.dispatchEvent(
        new MessageEvent('message', { data: { type }, origin: window.location.origin, source }),
      );
    // The canvas loads after the page has the operations: it is told then.
    from(frame.contentWindow, 'afs-draft-ready');
    await waitFor(() => expect(told).toContainEqual({ type: 'afs-draft-check', may: true }));
    from(window, 'afs-check-draft');
    expect(asks).toBe(0);
    from(frame.contentWindow, 'afs-check-draft');
    expect(await screen.findByRole('link', { name: 'Check with Nightly check' })).toBeTruthy();
    expect(asks).toBe(1);
  });

  it('a flow with no operation says what a check run needs, and keeps nothing', async () => {
    routes = base();
    await editing();
    // AFD-602: the canvas's Run tab says the same instead of a button.
    const frame = screen.getByTitle(/on the designer's canvas/) as HTMLIFrameElement;
    const told: unknown[] = [];
    frame.contentWindow?.addEventListener('message', (e) => told.push(e.data));
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'afs-draft-ready' },
        origin: window.location.origin,
        source: frame.contentWindow,
      }),
    );
    await waitFor(() =>
      expect(told).toContainEqual({
        type: 'afs-draft-check',
        may: false,
        why: 'A check run needs an operation of this flow (its inventory and environment): add one first.',
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Check…' }));
    expect(await screen.findByText(/A check run needs an operation of this flow/)).toBeTruthy();
    expect(bodies['POST /drafts/d1/dev-bundle']).toBeUndefined();
  });
});

describe('another flow opened while one is edited', () => {
  it("shows that flow, not the first one's draft under its title", async () => {
    window.scrollTo = () => undefined;
    window.confirm = () => true;
    const OTHER = 'flows/reboot.flow.yaml';
    routes = {
      ...base(),
      'GET /session': () => ({
        body: { id: 'u1', login: 'dana', name: 'Dana Whitfield', admin: false, groups: [] },
      }),
      'GET /projects/p1/flows': () => ({
        body: { flows: [flow, { file: OTHER, key: 'reboot', name: 'Core reboot', version: 1 }] },
      }),
      'GET /projects/p1/access': () => ({
        body: {
          admin: false,
          workspace: 'rw',
          approve: false,
          flows: { [FILE]: 'rw', [OTHER]: 'rw' },
        },
      }),
      'POST /drafts/d1/save': () => ({ body: { commit: SAVED, coAuthors: [] } }),
    };
    window.history.replaceState(null, '', `/w/net/core/flow/${FILE}`);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    await screen.findByRole('button', { name: 'Stop editing' });
    act(() => navigate(`/w/net/core/flow/${OTHER}`));
    await screen.findByRole('heading', { name: /Core reboot/ });
    // Not the draft of the flow before: neither on the canvas, nor for Save.
    expect(await screen.findByRole('button', { name: 'Edit' })).toBeTruthy();
    expect(document.querySelector('iframe')?.getAttribute('src') ?? '').not.toContain('draft=d1');
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });
});
