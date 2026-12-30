// The YAML of a workspace inventory, with the server played by the test: what is typed stays when a
// colleague saves another version, when the page cannot read it again, and until it is saved.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mayLeave } from '../../src/web/router';
import { WorkspaceInventoryPage } from '../../src/web/workspaceInventories';

const FIRST = 'all:\n  hosts:\n    fw-01:\n';
const THEIRS = 'all:\n  hosts:\n    fw-01:\n    fw-02:\n';
const MINE = 'all:\n  hosts:\n    fw-01:\n    sw-edge-01:\n';
const EMPTY = { hosts: [], groups: [], sources: [], problems: [] };

let version: number;
let text: string;
let failing: boolean;
let sent: { base: number; text: string; begun?: number }[];
let checked: { base: number; begun?: number }[];
let questions: string[];
let answer: boolean;
let duringSave: (() => void) | undefined;
/** The text as it is kept, a secret in it not hidden. */
let stored: string | undefined;
beforeEach(() => {
  version = 3;
  text = FIRST;
  failing = false;
  sent = [];
  checked = [];
  questions = [];
  answer = false;
  duringSave = undefined;
  stored = undefined;
  vi.stubGlobal('confirm', (question: string) => {
    questions.push(question);
    return answer;
  });
  const inventory = () => ({
    id: 'i1',
    workspace: 'w1',
    name: 'Branch lab',
    kind: 'static',
    version,
    hosts: 1,
    groups: 0,
    createdBy: 'dana',
    createdAt: '2026-11-23T09:00:00.000Z',
    updatedBy: 'dana',
    updatedAt: '2026-11-23T09:00:00.000Z',
    usedBy: [],
  });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${url.replace('/api/v2', '')}`;
    const reply = (status: number, body: unknown) =>
      ({ ok: status < 300, status, json: async () => body }) as Response;
    if (failing) return reply(503, { error: 'busy', message: 'The server is busy' });
    if (key === 'GET /inventories/i1')
      return reply(200, { inventory: inventory(), text, model: EMPTY, mayChange: true });
    if (key === 'POST /inventories/i1/changes') {
      const body = JSON.parse(String(init.body));
      if (body.preview && body.base < version && body.text === stored)
        return reply(200, { base: version, lines: [], files: [], model: EMPTY });
      if (body.base !== version)
        return reply(409, { error: 'changed', message: 'Somebody else saved it' });
      const begun = body.begun === undefined ? {} : { begun: body.begun };
      if (body.preview) {
        checked.push({ base: body.base, ...begun });
        const lines = [{ type: '-', text: '    fw-02:' }];
        return reply(200, {
          base: version,
          lines: body.begun ? ['Remove host fw-02: this undoes what was saved.'] : [],
          files: [{ path: 'inventory.yml', lines }],
          model: EMPTY,
        });
      }
      sent.push({ base: body.base, text: body.text, ...begun });
      duringSave?.();
      version++;
      text = body.text;
      return reply(201, { inventory: inventory(), lines: ['Remove host fw-02.'] });
    }
    return reply(404, { error: 'not_found', message: key });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const area = () => screen.getByRole('textbox', { name: 'inventory.yml' }) as HTMLTextAreaElement;
const open = async () => {
  render(<WorkspaceInventoryPage workspace="net" id="i1" part="yaml" />);
  await screen.findByRole('textbox', { name: 'inventory.yml' });
};
const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;
/** The page reads again when its window is looked at again. */
const lookedAt = () =>
  act(async () => {
    window.dispatchEvent(new Event('focus'));
    await new Promise((done) => setTimeout(done, 50));
  });

describe('the YAML of a workspace inventory', () => {
  it('stays as typed when a colleague saves, says so, and does not undo theirs unasked', async () => {
    await open();
    fireEvent.change(area(), { target: { value: MINE } });
    version = 4;
    text = THEIRS;
    // The save is refused, and the page reads the version that came.
    fireEvent.click(button('Save as a new version'));
    const note = await waitFor(() => {
      const found = document.querySelector('[data-newer-version]');
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    expect(note.textContent).toContain('Version 4 was saved since you began from version 3');
    expect(area().value).toBe(MINE);
    expect(sent).toEqual([]);
    expect(button('Save as a new version').disabled).toBe(true);
    fireEvent.click(button('Go on from version 4 with my text'));
    expect(area().value).toBe(MINE);
    // AFS-569: the server hears what the text was begun from, and its words are shown.
    fireEvent.click(button('Check'));
    expect(await screen.findByText(/Remove host fw-02: this undoes/)).toBeTruthy();
    expect(checked).toEqual([{ base: 4, begun: 3 }]);
    expect(document.querySelector('.inv-diff-lines')?.textContent).toContain('fw-02:');
    fireEvent.click(button('Save as a new version'));
    await waitFor(() => expect(sent).toEqual([{ base: 4, text: MINE, begun: 3 }]));
    const done = await waitFor(() => {
      const found = document.querySelector('[data-saved-lines]');
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    expect(done.textContent).toContain('Saved as version 5:');
    expect(done.textContent).toContain('Remove host fw-02.');
    await waitFor(() => expect(button('Save as a new version').disabled).toBe(true));
    expect(area().value).toBe(MINE);
  });

  it('stays as typed when the page reads the colleague’s version by itself', async () => {
    await open();
    fireEvent.change(area(), { target: { value: MINE } });
    version = 4;
    text = THEIRS;
    await lookedAt();
    expect(area().value).toBe(MINE);
    expect(document.querySelector('[data-newer-version]')).toBeTruthy();
  });

  it.each([
    ['as typed', MINE, MINE],
    [
      'with a secret in it',
      `${MINE}      token: fictional-one\n`,
      `${MINE}      token: (hidden)\n`,
    ],
  ])('AFS-575: %s, saved with its answer lost: it says it is saved', async (_n, mine, shown) => {
    await open();
    fireEvent.change(area(), { target: { value: mine } });
    version = 4;
    text = shown;
    stored = mine;
    await lookedAt();
    await waitFor(() => expect(area().value).toBe(shown));
    expect(document.querySelector('[data-newer-version]')).toBeNull();
    expect(button('Save as a new version').disabled).toBe(true);
    expect(await mayLeave()).toBe(true);
  });

  it('take back shows the newest version', async () => {
    await open();
    fireEvent.change(area(), { target: { value: MINE } });
    version = 4;
    text = THEIRS;
    fireEvent.click(button('Check'));
    await waitFor(() => expect(document.querySelector('[data-newer-version]')).toBeTruthy());
    fireEvent.click(button('Take back'));
    expect(area().value).toBe(THEIRS);
    expect(document.querySelector('[data-newer-version]')).toBeNull();
  });

  it('asks before leaving with typing, and not once it is saved', async () => {
    await open();
    expect(await mayLeave()).toBe(true);
    fireEvent.change(area(), { target: { value: MINE } });
    expect(await mayLeave()).toBe(false);
    expect(questions).toHaveLength(1);
    fireEvent.click(button('Save as a new version'));
    await waitFor(() => expect(sent).toHaveLength(1));
    await waitFor(() => expect(button('Save as a new version').disabled).toBe(true));
    expect(await mayLeave()).toBe(true);
  });

  it('keeps what is typed while it is being saved', async () => {
    await open();
    fireEvent.change(area(), { target: { value: MINE } });
    duringSave = () => fireEvent.change(area(), { target: { value: `${MINE}    sw-02:\n` } });
    fireEvent.click(button('Save as a new version'));
    await waitFor(() => expect(sent).toEqual([{ base: 3, text: MINE }]));
    await waitFor(() => expect(button('Save as a new version').disabled).toBe(false));
    expect(area().value).toContain('sw-02');
    expect(document.querySelector('[data-newer-version]')).toBeNull();
  });

  it('stays when the page cannot be read again', async () => {
    await open();
    fireEvent.change(area(), { target: { value: MINE } });
    failing = true;
    await lookedAt();
    expect(area().value).toBe(MINE);
  });
});
