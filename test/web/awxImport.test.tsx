// AFS-46: the AWX import's words: a schedule as the server will run it (made off), or why it is
// not imported.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../src/web/app';
import {
  awxInventoryName,
  inventoryChoices,
  inventoryValue,
  inventoryWait,
  notesOnce,
  scheduleOwnWords,
  scheduleWords,
  unpickedInventories,
} from '../../src/web/awxImport';

describe('AWX import words', () => {
  it("offers ansible.cfg's inventory once, picked when nothing else is (AFS-303)", () => {
    const choices = inventoryChoices(['inventory.ini', 'inventories/lab.yml'], 'inventory.ini', '');
    expect(choices).toEqual([
      { path: 'inventory.ini', label: "inventory.ini (ansible.cfg's)" },
      { path: 'inventories/lab.yml', label: 'inventories/lab.yml' },
    ]);
    expect(inventoryValue('', 'inventory.ini')).toBe('inventory.ini');
    expect(inventoryValue('inventories/lab.yml', 'inventory.ini')).toBe('inventories/lab.yml');
    expect(inventoryChoices(['hosts'], undefined, 'hosts')).toEqual([
      { path: 'hosts', label: 'hosts' },
    ]);
    expect(inventoryValue('', undefined)).toBe('');
  });

  it('waits for an inventory pick when no ansible.cfg names one (AFS-313)', () => {
    const items = [{ inventory: { awx: 'Lab', why: 'pick one' } }, {}];
    const repo = { inventories: ['a.ini', 'b.ini'] };
    expect(unpickedInventories(items, { Lab: '' }, repo)).toEqual({
      awx: ['Lab'],
      pickable: true,
    });
    expect(unpickedInventories(items, { Lab: 'a.ini' }, repo).awx).toEqual([]);
    // ansible.cfg's inventory is what a configuration without one runs with.
    expect(unpickedInventories(items, {}, { ...repo, cfgInventory: 'a.ini' }).awx).toEqual([]);
    // Nothing to pick: Import goes on and says so.
    expect(unpickedInventories(items, {}, { inventories: [] })).toEqual({
      awx: ['Lab'],
      pickable: false,
    });
  });

  it('waits for a pick for a template with no AWX inventory too (AFS-318)', () => {
    const items = [{ inventory: { awx: '', suggested: 'a.ini', why: 'the only inventory' } }];
    expect(unpickedInventories(items, { '': '' }, { inventories: ['a.ini'] })).toEqual({
      awx: [''],
      pickable: true,
    });
    expect(unpickedInventories(items, { '': 'a.ini' }, { inventories: ['a.ini'] }).awx).toEqual([]);
    expect(awxInventoryName('')).toBe('none in AWX');
    expect(awxInventoryName('Lab')).toBe('AWX “Lab”');
  });

  // AFS-315: a failed read of the repository's inventories left only "Pick one" and Import on; the
  // server then refused an import that named no inventory.
  it('waits while the inventories are read, and when their read failed (AFS-315)', () => {
    const items = [{ inventory: { awx: 'Lab', why: 'pick one' } }];
    const none = { awx: [], pickable: false };
    expect(inventoryWait(items, none, { error: 'The server did not answer' })).toBe('failed');
    expect(inventoryWait(items, none, {})).toBe('reading');
    expect(inventoryWait(items, { awx: ['Lab'], pickable: true }, { data: {} })).toBe('pick');
    expect(inventoryWait(items, none, { data: {} })).toBeUndefined();
    // No template maps an inventory: the read does not hold Import back.
    expect(inventoryWait([{}], none, { error: 'The server did not answer' })).toBeUndefined();
  });

  it('says a schedule as the server runs it, or why not', () => {
    const base = { name: 'Nightly', enabledInAwx: true };
    expect(scheduleWords({ ...base, cron: '0 2 * * *', timezone: 'Europe/Berlin' })).toBe(
      'every day at 02:00, Europe/Berlin',
    );
    expect(scheduleWords({ ...base, cron: '0 2 * * 6', timezone: 'Europe/Berlin' })).toBe(
      'every Saturday at 02:00, Europe/Berlin',
    );
    expect(scheduleWords({ ...base, cron: '*/15 * * * *', timezone: 'UTC' })).toBe(
      '*/15 * * * *, UTC',
    );
    expect(scheduleWords({ ...base, onceAt: '2026-12-05T23:00:00', timezone: 'UTC' })).toBe(
      'once, at 2026-12-05 23:00:00, UTC',
    );
    expect(scheduleWords({ ...base, unsupported: 'cron cannot say BYSETPOS' })).toBe(
      'cron cannot say BYSETPOS',
    );
  });

  it('says what a schedule has of its own, and what of it is left out (AFS-569)', () => {
    const base = { name: 'Nightly', enabledInAwx: true, limit: 'fw-01', vars: ['site'] };
    expect(scheduleOwnWords({ ...base, cron: '0 2 * * *', notInputs: ['dry_run'] }, 'edge')).toBe(
      'on an operation of its own, limited to fw-01; with site; dry_run left out (not an input of the flow)',
    );
    expect(scheduleOwnWords({ ...base, cron: '0 2 * * *' }, 'fw-01')).toBe('with site');
    expect(scheduleOwnWords({ ...base, unsupported: 'x', secretVars: ['token'] })).toBe(
      'its limit is fw-01; it sets site; token left out (looks like a secret)',
    );
    // AFS-569: one AWX runs as a check, on the template's limit.
    expect(
      scheduleOwnWords(
        { ...base, cron: '0 2 * * *', vars: [], check: true, leftSettings: ['verbosity 2'] },
        'fw-01',
      ),
    ).toBe('on an operation of its own, in mode Check as in AWX; verbosity 2 left out');
  });
});

// AFS-357 R1E2-7: one sentence per missing playbook, the steps it is about named together; the
// template's own notes (a secret imported by name) first.
describe("an import's notes", () => {
  it('say a shared sentence once, naming its steps', () => {
    const missing =
      'flows/edge/site.yml (project Edge) is not in this repository: draft; import again to get its steps.';
    expect(
      notesOnce([
        `"precheck": ${missing}`,
        `"backup": ${missing}`,
        '"report": hello.yml (project Demo) is not in this repository.',
        `"rollback": ${missing}`,
        'Imported by name only (encrypted or secret-looking): lab_enable_password',
      ]),
    ).toEqual([
      'Imported by name only (encrypted or secret-looking): lab_enable_password',
      `"precheck", "backup" and "rollback": ${missing}`,
      '"report": hello.yml (project Demo) is not in this repository.',
    ]);
  });
});

// AFS-367 (R3E2-4): Next and Back go with the step they leave: the focus goes to the step reached.
describe('the AWX import steps', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('puts the focus on the step reached, not on the page body', async () => {
    const dana = { id: 'u1', login: 'dana', name: 'Dana Whitfield', admin: true, groups: [] };
    const routes: Record<string, () => unknown> = {
      'GET /session': () => dana,
      'GET /workspaces/net/projects': () => [
        {
          id: 'p1',
          workspace: 'w1',
          key: 'core',
          name: 'Core',
          gitRef: 'main',
          commit: 'a'.repeat(40),
        },
      ],
      'GET /projects/p1/access': () => ({ admin: true, workspace: 'rw', approve: true, flows: {} }),
      'GET /workspaces/net/credentials': () => [{ id: 'k1', name: 'awx-lab', kind: 'awx' }],
      'GET /projects/p1/awx/templates?credential=k1': () => ({
        awx: { host: 'awx.example.com', base: 'https://awx.example.com' },
        templates: [{ kind: 'job', id: 7, name: 'Patch web servers' }],
        count: 1,
        page: 1,
      }),
    };
    window.scrollTo = () => undefined;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      const key = `${init.method ?? 'GET'} ${url.replace('/api/v2', '')}`;
      const body = routes[key]?.();
      const status = body === undefined ? 404 : 200;
      return {
        ok: status < 300,
        status,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => body ?? { error: 'not_found', message: key },
      } as Response;
    });
    window.history.replaceState(null, '', '/w/net/core/awx-import');
    render(<App />);
    const next = await screen.findByRole('button', { name: 'Next: templates' });
    await waitFor(() => expect((next as HTMLButtonElement).disabled).toBe(false));
    next.focus();
    fireEvent.click(next);
    await waitFor(() => expect(document.activeElement?.textContent).toBe('2 · Templates'));
    const back = screen.getByRole('button', { name: 'Back' });
    back.focus();
    fireEvent.click(back);
    await waitFor(() => expect(document.activeElement?.textContent).toMatch(/^1 · /));
  });
});
