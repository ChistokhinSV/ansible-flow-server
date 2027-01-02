// AFS-409: the menu and the home follow rights; the home is the person's choice among the homes
// they can reach, and a new grant does not change it.
import { describe, expect, it } from 'vitest';
import type { MyAccess } from '../../src/web/api';
import { reachOf } from '../../src/web/reach';

type Row = MyAccess['workspaces'][number];
const row = (level: Row['level'], more: Partial<Row> = {}): Row => ({
  workspace: { id: 'w1', key: 'net', name: 'Network team' },
  level,
  approve: false,
  flows: [],
  published: [],
  through: [],
  ...more,
});
const access = (...workspaces: Row[]) => ({ workspaces });

describe('reach', () => {
  it('an operator with operations and read on a workspace lands on Operations, without Build', () => {
    const r = reachOf({ admin: false, workspaces: 1, access: access(row('ro')), actions: 2 });
    expect(r).toMatchObject({ home: 'operations', edits: false, actionOnly: false });
    expect(r.homes).toEqual(['inbox', 'operations']);
  });

  it('someone who may edit lands on Inbox; a manager is said to manage their workspace', () => {
    const r = reachOf({
      admin: false,
      workspaces: 1,
      access: access(row('ro', { manage: true })),
      actions: 2,
    });
    expect(r).toMatchObject({ home: 'inbox', edits: true, manages: ['net'] });
    // rw on one flow is editing too.
    expect(
      reachOf({
        admin: false,
        workspaces: 1,
        access: access(
          row('ro', {
            flows: [{ project: 'edge', projectId: 'p1', file: 'a.flow.yaml', level: 'rw' }],
          }),
        ),
        actions: 1,
      }).edits,
    ).toBe(true);
  });

  it('AFS-620: who may launch one has Operations in the menu, published or not; a reader not', () => {
    const of = (level: Row['level'], more: Partial<Row> = {}) =>
      reachOf({ admin: false, workspaces: 1, access: access(row(level, more)), actions: 0 });
    expect(of('operator')).toMatchObject({ operations: true, home: 'inbox', homes: ['inbox'] });
    expect(
      of('ro', {
        flows: [{ project: 'edge', projectId: 'p1', file: 'a.flow.yaml', level: 'operator' }],
      }).operations,
    ).toBe(true);
    expect(of('ro').operations).toBe(false);
  });

  it('a choice survives a new grant', () => {
    const before = reachOf({
      admin: false,
      workspaces: 1,
      access: access(row('ro')),
      actions: 2,
      chosen: 'inbox',
    });
    expect(before.home).toBe('inbox');
    const after = reachOf({
      admin: false,
      workspaces: 1,
      access: access(row('rw')),
      actions: 2,
      chosen: 'operations',
    });
    expect(after.home).toBe('operations');
  });

  it('a choice that cannot be reached falls back, and is kept for when it can', () => {
    const r = reachOf({
      admin: false,
      workspaces: 1,
      access: access(row('ro')),
      actions: 0,
      chosen: 'operations',
    });
    expect(r).toMatchObject({ home: 'inbox', chosen: 'operations', homes: ['inbox'] });
  });

  it('an approver with nothing to run has Inbox; operations alone are the whole Work', () => {
    expect(
      reachOf({
        admin: false,
        workspaces: 0,
        access: { workspaces: [], approves: true },
        actions: 0,
      }).home,
    ).toBe('inbox');
    const only = reachOf({ admin: false, workspaces: 0, access: access(), actions: 1 });
    expect(only).toMatchObject({ home: 'operations', actionOnly: true, homes: ['operations'] });
  });
});
