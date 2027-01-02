// The draft's frame (AFS-149): told someone is saving (the same person in another tab too), it
// leaves the field being typed in, waits for the edit that sends to reach the server, and then
// says it is done, so the save takes the typing in; what others did is said in a few words.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Transport = {
  post(message: Record<string, unknown>): void;
  subscribe?(listener: (message: Record<string, unknown>) => void): void;
};
let transport: Transport | undefined;
vi.mock('@ansible-flow/designer', () => ({
  mount: (_root: HTMLElement, options: { transport: Transport }) => {
    transport = options.transport;
  },
}));

const { clearRefused, refusedNow } = await import('../../src/web/refused');
const { editDraft, editWords, redoOrUndo, redoWords } = await import('../../src/web/viewerDraft');

class FakeSource {
  static last: FakeSource | undefined;
  readonly listeners = new Map<string, ((e: MessageEvent) => void)[]>();
  constructor(readonly url: string) {
    FakeSource.last = this;
  }
  addEventListener(kind: string, listener: (e: MessageEvent) => void) {
    this.listeners.set(kind, [...(this.listeners.get(kind) ?? []), listener]);
  }
  emit(kind: string, data: unknown) {
    for (const l of this.listeners.get(kind) ?? [])
      l(new MessageEvent(kind, { data: JSON.stringify(data) }));
  }
  close() {}
}

let calls: { at: number; key: string; body: unknown }[];
let commandDone: () => void;
beforeEach(() => {
  calls = [];
  vi.stubGlobal('EventSource', FakeSource);
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${url}`;
    calls.push({
      at: calls.length,
      key,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (key.endsWith('/commands'))
      await new Promise<void>((resolve) => {
        commandDone = resolve;
      });
    return { ok: true, status: 200, json: async () => ({ revision: 2 }) } as Response;
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe("the draft's frame", () => {
  it('sends what is being typed when this person saves in another tab, then says it is done', async () => {
    const root = document.createElement('div');
    document.body.append(root);
    editDraft({ root, draft: 'd1', me: 'dana', theme: 'dark', stateKey: 'k', tab: 'tab-b' });
    const source = FakeSource.last as FakeSource;
    expect(source.url).toBe('/api/v2/drafts/d1/events?tab=tab-b');
    expect(calls.find((c) => c.key.endsWith('/here'))?.body).toEqual({ tab: 'tab-b' });
    // A field being typed in commits when it is left: the designer sends its command then.
    const field = document.createElement('input');
    root.append(field);
    field.addEventListener('blur', () =>
      transport?.post({ type: 'command', reqId: 1, command: { kind: 'updateFlow' } }),
    );
    field.focus();
    source.emit('saving', {
      by: { login: 'dana', name: 'Dana Whitfield' },
      flush: 'f1',
      stream: 's2',
    });
    expect(document.activeElement).not.toBe(field);
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Not done while the edit is on its way.
    expect(calls.some((c) => c.key.endsWith('/flushed'))).toBe(false);
    commandDone();
    await vi.waitFor(() => expect(calls.some((c) => c.key.endsWith('/flushed'))).toBe(true));
    const keys = calls.map((c) => c.key);
    expect(keys.indexOf('POST /api/v2/drafts/d1/commands')).toBeLessThan(
      keys.indexOf('POST /api/v2/drafts/d1/flushed'),
    );
    expect(calls.find((c) => c.key.endsWith('/flushed'))?.body).toEqual({
      flush: 'f1',
      stream: 's2',
    });
  });

  it('sends the edits in the order they were made, one after the other', async () => {
    const root = document.createElement('div');
    document.body.append(root);
    editDraft({ root, draft: 'd1', me: 'dana', theme: 'dark', stateKey: 'k', tab: 'tab-b' });
    const sent = () => calls.filter((c) => c.key.endsWith('/commands')).map((c) => c.body);
    transport?.post({ type: 'command', reqId: 1, command: { kind: 'updateFlow' } });
    transport?.post({ type: 'command', reqId: 2, command: { kind: 'updateNode' } });
    expect(sent()).toEqual([{ command: { kind: 'updateFlow' } }]);
    commandDone();
    await vi.waitFor(() => expect(sent()).toHaveLength(2));
    expect(sent()[1]).toEqual({ command: { kind: 'updateNode' } });
    commandDone();
  });

  it('offers Check run as the page says it may, and hands it to the page (AFD-602)', async () => {
    const told: { type: string }[] = [];
    const page = { postMessage: (m: { type: string }) => told.push(m) };
    vi.stubGlobal('parent', page);
    const root = document.createElement('div');
    document.body.append(root);
    editDraft({ root, draft: 'd1', me: 'dana', theme: 'dark', stateKey: 'k', tab: 'tab-b' });
    const embeds: unknown[] = [];
    transport?.subscribe?.((m) => m.type === 'config' && embeds.push(m.embed));
    const say = (data: object, source: unknown = page) => {
      const event = new MessageEvent('message', { data, origin: window.location.origin });
      Object.defineProperty(event, 'source', { value: source });
      window.dispatchEvent(event);
    };
    const sent = () => new Promise((resolve) => setTimeout(resolve, 5));
    const asks = () => told.filter((m) => m.type === 'afs-check-draft').length;
    transport?.post({ type: 'ready' });
    expect(told).toContainEqual({ type: 'afs-draft-ready' });
    await sent();
    expect(embeds.at(-1)).toMatchObject({ mayRun: false, mayCheckDraft: false });
    transport?.post({ type: 'checkDraft' });
    expect(asks()).toBe(0);
    say({ type: 'afs-draft-check', may: false, why: 'Add an operation first.' });
    await sent();
    expect(embeds.at(-1)).toMatchObject({
      mayCheckDraft: false,
      whyNoDraftCheck: 'Add an operation first.',
    });
    // Only the page around the frame is listened to.
    say({ type: 'afs-draft-check', may: true }, {});
    await sent();
    expect(embeds.at(-1)).toMatchObject({ mayCheckDraft: false });
    say({ type: 'afs-draft-check', may: true });
    await sent();
    expect(embeds.at(-1)).toMatchObject({ mayRun: false, mayCheckDraft: true });
    transport?.post({ type: 'checkDraft' });
    expect(asks()).toBe(1);
  });

  it('hands what a paste left to look at to the page, where it stays (AFS-525)', async () => {
    const told: Record<string, unknown>[] = [];
    vi.stubGlobal('parent', { postMessage: (m: Record<string, unknown>) => told.push(m) });
    let answer: Record<string, unknown> = { revision: 2, notes: ['Kept as written: files/a.txt'] };
    vi.stubGlobal(
      'fetch',
      async () => ({ ok: true, status: 200, json: async () => answer }) as Response,
    );
    const root = document.createElement('div');
    document.body.append(root);
    editDraft({ root, draft: 'd1', me: 'dana', theme: 'dark', stateKey: 'k', tab: 'tab-b' });
    const paste = () =>
      transport?.post({ type: 'command', reqId: 1, command: { kind: 'pasteNodes', text: 'x' } });
    const pasted = () => told.filter((m) => m.type === 'afs-draft-pasted');
    paste();
    await vi.waitFor(() =>
      expect(pasted()).toEqual([
        { type: 'afs-draft-pasted', notes: ['Kept as written: files/a.txt'] },
      ]),
    );
    // A paste with nothing to say clears the notes of the one before.
    answer = { revision: 3 };
    paste();
    await vi.waitFor(() =>
      expect(pasted().at(-1)).toEqual({ type: 'afs-draft-pasted', notes: [] }),
    );
  });

  it('tells the page which fields hold text the draft does not, and never says it is in (AFD-505)', async () => {
    const told: Record<string, unknown>[] = [];
    const page = { postMessage: (m: Record<string, unknown>) => told.push(m) };
    vi.stubGlobal('parent', page);
    const root = document.createElement('div');
    document.body.append(root);
    editDraft({ root, draft: 'd1', me: 'dana', theme: 'dark', stateKey: 'k', tab: 'tab-b' });
    expect(told.at(-1)).toEqual({ type: 'afs-draft-typing', texts: [] });
    const source = FakeSource.last as FakeSource;
    source.emit('draft', {
      snapshot: { doc: { nodes: [{ id: 'n1', title: 'Read the version' }] } },
    });
    const list = (state: string) =>
      transport?.post({
        type: 'unsavedText',
        texts: [{ field: 'What it does', node: 'n1', state }],
      });
    list('typed');
    expect(told.at(-1)).toEqual({
      type: 'afs-draft-typing',
      texts: [{ field: 'What it does', step: 'Read the version', state: 'typed' }],
    });
    // Mia saves: the field is left, and the server refuses its text.
    list('refused');
    source.emit('saving', { by: { login: 'mia', name: 'Mia Ortega' }, flush: 'f1', stream: 's2' });
    const saving = () => told.filter((m) => m.type === 'afs-draft-saving');
    expect(saving()).toEqual([expect.objectContaining({ sent: false })]);
    await vi.waitFor(() => expect(saving()).toHaveLength(2));
    expect(saving()[1]).toMatchObject({
      sent: false,
      fields: ['What it does of Read the version'],
    });
    // Taken in this time: said only once it is.
    list('saving');
    source.emit('saving', { by: { login: 'mia', name: 'Mia Ortega' }, flush: 'f2', stream: 's2' });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(saving()).toHaveLength(3);
    transport?.post({ type: 'unsavedText', texts: [] });
    await vi.waitFor(() => expect(saving()).toHaveLength(4));
    expect(saving()[3]).toMatchObject({ sent: true });
    list('refused');
    source.emit('saved', { by: { login: 'mia', name: 'Mia Ortega' }, commit: 'c1' });
    expect(told.at(-1)).toMatchObject({
      type: 'afs-draft-saved',
      unsent: true,
      fields: ['What it does of Read the version'],
    });
  });

  it('selects the step it was opened at once the flow shows (AFS-164)', async () => {
    const root = document.createElement('div');
    document.body.append(root);
    editDraft({ root, draft: 'd1', me: 'dana', theme: 'dark', stateKey: 'k', reveal: 'n7' });
    const heard: Record<string, unknown>[] = [];
    transport?.subscribe?.((m) => heard.push(m));
    transport?.post({ type: 'ready' });
    (FakeSource.last as FakeSource).emit('draft', { snapshot: { doc: { nodes: [] } } });
    (FakeSource.last as FakeSource).emit('draft', { snapshot: { doc: { nodes: [] } } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const types = heard.map((m) => m.type).filter((t) => t === 'snapshot' || t === 'reveal');
    // Once, after the first flow it shows.
    expect(types).toEqual(['snapshot', 'reveal', 'snapshot']);
    expect(heard.find((m) => m.type === 'reveal')).toEqual({ type: 'reveal', node: 'n7' });
  });

  it('says what an edit did in a few words', () => {
    expect(editWords({ changes: [{ step: 'a2 ping', kind: 'removed', fields: [] }] })).toBe(
      'removed a2 ping',
    );
    expect(
      editWords({
        changes: [{ step: 'Backup', kind: 'changed', fields: ['title', 'settings.timeout'] }],
      }),
    ).toBe('changed the name and timeout of Backup');
    expect(editWords({ changes: [{ kind: 'changed', fields: ['goal'] }] })).toBe(
      "changed the flow's goal",
    );
    expect(editWords({ changes: [], wires: 1 })).toBe('changed the wires');
    // AFS-209: the forms' words, not the file's field names; the wires changed with it are said.
    expect(
      editWords({
        changes: [{ step: 'Backup config', kind: 'changed', fields: ['accepted'] }],
        wires: 1,
      }),
    ).toBe('changed the accepted findings of Backup config and 1 wire');
    expect(editWords({ changes: [{ kind: 'changed', fields: ['inputs', 'imported_from'] }] })).toBe(
      "changed the flow's run inputs and import source",
    );
    expect(
      editWords({ changes: [{ step: 'Rollback', kind: 'changed', fields: ['intent'] }] }),
    ).toBe('changed the description of Rollback');
    // AFS-310: a step renamed names its old name, not "changed the name of" the new one.
    expect(
      editWords({
        changes: [
          { step: 'Validate (e4 test)', was: 'Validate', kind: 'changed', fields: ['title'] },
        ],
      }),
    ).toBe('renamed Validate to Validate (e4 test)');
    expect(
      editWords({
        changes: [{ step: 'Backup', was: 'Back up', kind: 'changed', fields: ['title', 'intent'] }],
      }),
    ).toBe('renamed Back up to Backup and changed its description');
  });

  it('Ctrl+Z undoes; Ctrl+Shift+Z and Ctrl+Y redo, and say what came back (AFS-172)', async () => {
    const key = (k: string, more: Partial<KeyboardEvent> = {}) => ({
      ctrlKey: true,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      key: k,
      ...more,
    });
    expect(redoOrUndo(key('z'))).toBe('undo');
    expect(redoOrUndo(key('Z', { shiftKey: true }))).toBe('redo');
    expect(redoOrUndo(key('y'))).toBe('redo');
    expect(redoOrUndo(key('y', { ctrlKey: false, metaKey: true }))).toBe('redo');
    expect(redoOrUndo(key('y', { ctrlKey: false }))).toBeUndefined();
    expect(redoOrUndo(key('z', { altKey: true }))).toBeUndefined();
    expect(redoWords({ steps: ['Ping'] })).toBe('Redid your change to Ping');
    expect(redoWords({ steps: [] })).toBe('Redid your last move on the canvas');
    expect(redoWords({ started: { what: 'the sample flow', steps: 1 } })).toBe(
      'Brought back the sample flow (1 step)',
    );

    const root = document.createElement('div');
    document.body.append(root);
    editDraft({ root, draft: 'd9', me: 'dana', theme: 'dark', stateKey: 'k' });
    const sent = () => calls.filter((c) => c.key.includes('/drafts/d9/')).map((c) => c.key);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', ctrlKey: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Z', ctrlKey: true, shiftKey: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true }));
    expect(sent().filter((k) => /\/(undo|redo)$/.test(k))).toEqual([
      'POST /api/v2/drafts/d9/redo',
      'POST /api/v2/drafts/d9/redo',
      'POST /api/v2/drafts/d9/undo',
    ]);
  });

  it('names a note or a field taken back, not "a move on the canvas" (AFS-186)', () => {
    expect(
      redoWords(
        { steps: [], changes: [{ note: 'Why this order', kind: 'changed', fields: ['text'] }] },
        true,
      ),
    ).toBe('Took back your change: changed the note “Why this order”');
    expect(redoWords({ steps: [], changes: [{ kind: 'changed', fields: ['goal'] }] })).toBe(
      "Redid your change: changed the flow's goal",
    );
    expect(redoWords({ steps: [] }, true)).toBe('Took back your last move on the canvas');
  });

  it('stops saying "I am here" once the draft is saved or gone (AFS-186)', async () => {
    vi.useFakeTimers();
    try {
      const root = document.createElement('div');
      document.body.append(root);
      editDraft({ root, draft: 'd5', me: 'dana', theme: 'dark', stateKey: 'k', tab: 't' });
      const source = FakeSource.last as FakeSource;
      // It answered: one that does not is opened again after 20 s (AFS-575).
      source.emit('open', null);
      const beats = () => calls.filter((c) => c.key === 'POST /api/v2/drafts/d5/here').length;
      expect(beats()).toBe(1);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(beats()).toBe(2);
      source.emit('saved', { commit: 'c1', by: { login: 'mia', name: 'Mia Ortega' } });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(beats()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('says so when the draft ended while the tab was not told (AFS-483)', async () => {
    const told: unknown[] = [];
    // In a frame of the flow's page.
    const parent = vi
      .spyOn(window, 'parent', 'get')
      .mockReturnValue({ postMessage: (m: unknown) => told.push(m) } as never);
    const root = document.createElement('div');
    document.body.append(root);
    editDraft({ root, draft: 'd6', me: 'dana', theme: 'dark', stateKey: 'k', tab: 't' });
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 404, json: async () => ({}) }));
    // Opened again, the draft is not there: the stream is refused.
    const source = FakeSource.last as FakeSource & { readyState?: number };
    source.readyState = 2;
    source.emit('error', null);
    await vi.waitFor(() => expect(told).toContainEqual({ type: 'afs-draft-gone', away: true }));
    parent.mockRestore();
  });

  it.each(['its stream', 'its "I am here"'])(
    'is left alone once %s was refused (AFS-461)',
    async (what) => {
      vi.useFakeTimers();
      try {
        const root = document.createElement('div');
        document.body.append(root);
        editDraft({ root, draft: 'd7', me: 'dana', theme: 'dark', stateKey: 'k', tab: 't' });
        const source = FakeSource.last as FakeSource;
        const beats = () => calls.filter((c) => c.key === 'POST /api/v2/drafts/d7/here').length;
        if (what === 'its stream')
          source.emit('refused', { error: 'forbidden', message: 'Taken away.' });
        else {
          const before = globalThis.fetch;
          vi.stubGlobal('fetch', async (...a: Parameters<typeof fetch>) => {
            await before(...a);
            return { ok: false, status: 403, json: async () => ({}) };
          });
          await vi.advanceTimersByTimeAsync(20_000);
        }
        const then = beats();
        await vi.advanceTimersByTimeAsync(120_000);
        expect(beats()).toBe(then);
        // Not opened again (the drafts of the tests before are still followed).
        expect(FakeSource.last?.url).not.toBe(source.url);
        expect(refusedNow()?.error).toBe('forbidden');
      } finally {
        clearRefused();
        vi.useRealTimers();
      }
    },
  );

  it('AFS-224: tells the designer who an approval with an empty Approvers asks', async () => {
    vi.stubGlobal('fetch', async (url: string) => {
      const body = url.includes('/approvers?')
        ? { approvers: ['change-board', 'Sam Reyes'], selfApprove: false }
        : {};
      return { ok: true, status: 200, json: async () => body } as Response;
    });
    const root = document.createElement('div');
    document.body.append(root);
    editDraft({ root, draft: 'd1', me: 'dana', theme: 'dark', stateKey: 'k', tab: 'tab-a' });
    const told: Record<string, unknown>[] = [];
    transport?.subscribe?.((m) => told.push(m));
    transport?.post({ type: 'ready' });
    (FakeSource.last as FakeSource).emit('draft', {
      draft: { project: 'p1', file: 'flows/change.flow.yaml', baseCommit: 'c'.repeat(40) },
      snapshot: { doc: { nodes: [] } },
    });
    await vi.waitFor(() =>
      expect(told.filter((m) => m.type === 'config').at(-1)).toMatchObject({
        embed: { mayRun: false },
        impliedApprovers: ['change-board', 'Sam Reyes'],
      }),
    );
  });
  it("AFS-365: answers Code mode's Re-sync from Git: it runs in VS Code, not here", async () => {
    const root = document.createElement('div');
    document.body.append(root);
    editDraft({ root, draft: 'd1', me: 'dana', theme: 'dark', stateKey: 'k' });
    const told: Record<string, unknown>[] = [];
    transport?.subscribe?.((m) => told.push(m));
    transport?.post({ type: 'sync' });
    // Before, nothing answered: the canvas waited with every step "not synced" and no word.
    await vi.waitFor(() => expect(told.some((m) => m.type === 'sync')).toBe(true));
    expect(told.filter((m) => m.type === 'sync')).toEqual([
      {
        type: 'sync',
        state: 'error',
        error: expect.stringMatching(/^Re-sync from Git runs in VS Code/),
      },
    ]);
  });
  it('AFS-416: the canvas menu offers only the host actions this editor carries out', async () => {
    const root = document.createElement('div');
    document.body.append(root);
    editDraft({ root, draft: 'd1', me: 'dana', theme: 'dark', stateKey: 'k' });
    const told: Record<string, unknown>[] = [];
    transport?.subscribe?.((m) => told.push(m));
    transport?.post({ type: 'ready' });
    // Without hostActions the designer offers every one: Open in Text Editor did nothing here.
    await vi.waitFor(() =>
      expect(told.filter((m) => m.type === 'config').at(-1)).toMatchObject({
        hostActions: ['expandRole', 'expandPlaybook', 'insertShared', 'openRole'],
      }),
    );
  });
  it('AFS-369 R3E4-2: offers no Generate Code, and answers one asked anyway', async () => {
    const root = document.createElement('div');
    document.body.append(root);
    editDraft({ root, draft: 'd1', me: 'dana', theme: 'dark', stateKey: 'k' });
    const told: Record<string, unknown>[] = [];
    transport?.subscribe?.((m) => told.push(m));
    transport?.post({ type: 'ready' });
    // The draft editor sends no hostToolbar (which implies it): without codegen: false the canvas
    // offered a Generate Code that did nothing.
    await vi.waitFor(() =>
      expect(told.filter((m) => m.type === 'config').at(-1)).toMatchObject({ codegen: false }),
    );
    transport?.post({ type: 'generate' });
    await vi.waitFor(() =>
      expect(told).toContainEqual({
        type: 'notify',
        level: 'info',
        text: expect.stringMatching(/^Generate Code runs in VS Code/),
      }),
    );
  });
  it('offers Save to Library only to who may write a library, and hands the ask to the page (AFS-202)', async () => {
    const answer = (projects: unknown[]) =>
      vi.stubGlobal('fetch', async (url: string) => ({
        ok: true,
        status: 200,
        json: async () => (url.endsWith('/library/subflows') ? { subflows: [], projects } : {}),
      }));
    const told: unknown[] = [];
    const parent = { postMessage: (m: unknown) => told.push(m) };
    vi.stubGlobal('parent', parent);
    const configs = async (projects: unknown[]) => {
      answer(projects);
      const root = document.createElement('div');
      document.body.append(root);
      editDraft({ root, draft: 'd1', me: 'dana', theme: 'dark', stateKey: 'k' });
      const heard: Record<string, unknown>[] = [];
      transport?.subscribe?.((m) => heard.push(m));
      transport?.post({ type: 'ready' });
      await new Promise((resolve) => setTimeout(resolve, 20));
      transport?.post({ type: 'saveToLibrary', node: 'n4' });
      return heard.filter((m) => m.type === 'config');
    };
    const reader = await configs([{ workspace: 'platform', project: 'patterns', mayWrite: false }]);
    expect(reader.some((c) => c.saveToLibrary)).toBe(false);
    expect(told).not.toContainEqual({ type: 'afs-draft-save-to-library', node: 'n4' });
    const writer = await configs([{ workspace: 'platform', project: 'patterns', mayWrite: true }]);
    expect(writer.at(-1)).toMatchObject({ saveToLibrary: true });
    expect(told).toContainEqual({ type: 'afs-draft-save-to-library', node: 'n4' });
  });
  it("AFS-404: Edit Role as Flow on a role step: the page opens the role's folder; a refusal is said", async () => {
    const asked: { url: string; body: unknown }[] = [];
    const answer = (status: number, data: unknown) =>
      vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
        if (url.endsWith('/open-role')) asked.push({ url, body: JSON.parse(String(init.body)) });
        return {
          ok: status < 300,
          status,
          json: async () => (url.endsWith('/open-role') ? data : {}),
        };
      });
    const told: unknown[] = [];
    vi.stubGlobal('parent', { postMessage: (m: unknown) => told.push(m) });
    answer(200, { path: 'roles/edge_baseline' });
    const root = document.createElement('div');
    document.body.append(root);
    editDraft({ root, draft: 'd1', me: 'dana', theme: 'dark', stateKey: 'k' });
    const heard: Record<string, unknown>[] = [];
    transport?.subscribe?.((m) => heard.push(m));
    transport?.post({ type: 'ready' });
    transport?.post({ type: 'openRole', node: 'n4' });
    await vi.waitFor(() =>
      expect(told).toContainEqual({ type: 'afs-draft-open-role', path: 'roles/edge_baseline' }),
    );
    expect(asked).toEqual([{ url: '/api/v2/drafts/d1/open-role', body: { node: 'n4' } }]);
    answer(422, { message: 'The role acme.net.base is not in this repository' });
    transport?.post({ type: 'openRole', node: 'n5' });
    await vi.waitFor(() =>
      expect(heard).toContainEqual(
        expect.objectContaining({
          type: 'notify',
          text: 'The role acme.net.base is not in this repository',
        }),
      ),
    );
  });
});
