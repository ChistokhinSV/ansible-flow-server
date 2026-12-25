// AFS-109: a flow made, copied or deleted in the pages, each one commit (the files save).
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../src/web/api';
import {
  copiedFlowText,
  FlowFileActions,
  FlowFileMenu,
  flowFileFor,
  keyOf,
  NewFlowForm,
} from '../../src/web/flowFiles';

const project = {
  id: 'p1',
  workspace: 'w1',
  key: 'edge',
  name: 'Edge switches',
  gitRef: 'main',
  commit: 'a'.repeat(40),
} as unknown as Project;
const FLOW = `schema_version: 2
flow:
  id: 01M7JQ53Z6FGM544A25BK8ZHMZ
  key: patch-web
  name: Patch web servers
  version: 4
  inputs:
    devices:
      type: host_list
nodes:
- id: 01M7JQ53Z73PPGSK4K54EEM7BN
  key: start
  type: start
`;

/** The flow page's part: the menu, and the form it opens. */
function Page() {
  const [doing, setDoing] = useState<'copy' | 'delete'>();
  return (
    <>
      <FlowFileMenu onPick={(what) => what !== 'history' && setDoing(what)} />
      {doing && (
        <FlowFileActions
          workspace="net"
          project={project}
          file="flows/patch-web.flow.yaml"
          name="Patch web servers"
          commit={project.commit as string}
          usedBy={['Nightly patch']}
          doing={doing}
          onDone={() => setDoing(undefined)}
        />
      )}
    </>
  );
}

let saved: unknown[];
let flowBytes: Uint8Array<ArrayBuffer>;
beforeEach(() => {
  flowBytes = new TextEncoder().encode(FLOW);
  saved = [];
  window.history.replaceState(null, '', '/w/net/edge');
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    if (url.includes('/files/content')) return new Response(flowBytes);
    saved.push(JSON.parse(String(init.body)));
    return {
      ok: true,
      status: 200,
      json: async () => ({ branch: 'main', commit: 'b'.repeat(40), files: [] }),
    } as Response;
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('flows in the pages', () => {
  it('a copy gets its own id, key, name and version 1; the nodes stay', () => {
    const copy = copiedFlowText(FLOW, 'Patch db servers', 'patch-db', '01M7NEWIDNEWIDNEWIDNEWIDNE');
    expect(copy).toContain(
      '  id: 01M7NEWIDNEWIDNEWIDNEWIDNE\n  key: patch-db\n  name: "Patch db servers"\n  version: 1',
    );
    expect(copy).toContain('- id: 01M7JQ53Z73PPGSK4K54EEM7BN');
    expect(keyOf('Patch DB servers!')).toBe('patch-db-servers');
  });

  it('AFS-364: New flow says a name or a file it would refuse while it is typed', () => {
    render(<NewFlowForm workspace="net" project={project} onCancel={() => undefined} />);
    const name = screen.getByLabelText('Name');
    fireEvent.change(name, { target: { value: '!!!' } });
    expect(name.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByText('A name with letters or digits is needed.')).toBeTruthy();
    fireEvent.change(name, { target: { value: 'Patch web servers' } });
    expect(name.getAttribute('aria-invalid')).toBeNull();
    const file = screen.getByLabelText('File');
    fireEvent.change(file, { target: { value: 'flows/patch-web.yaml' } });
    expect(file.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByText('A flow file ends in .flow.yaml.')).toBeTruthy();
  });

  it('New flow writes the template at flows/<key>/<key>.flow.yaml and opens it', async () => {
    render(<NewFlowForm workspace="net" project={project} onCancel={() => undefined} />);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Patch web servers' } });
    // AFS-144: a folder of its own, as the samples have.
    expect((screen.getByLabelText('File') as HTMLInputElement).value).toBe(
      'flows/patch-web-servers/patch-web-servers.flow.yaml',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Make the flow' }));
    await waitFor(() =>
      expect(window.location.pathname).toBe(
        '/w/net/edge/flow/flows/patch-web-servers/patch-web-servers.flow.yaml',
      ),
    );
    const body = saved[0] as {
      branch: string;
      message: string;
      changes: { op: string; path: string; text: string }[];
    };
    expect(body.branch).toBe('main');
    expect(body.message).toBe('Add the flow Patch web servers');
    expect(body.changes[0]).toMatchObject({
      op: 'write',
      path: 'flows/patch-web-servers/patch-web-servers.flow.yaml',
    });
    expect(body.changes[0]?.text).toMatch(/key: patch-web-servers\n {2}name: Patch web servers/);
  });

  it('a copy of a flow in a folder of its own gets one too; others stay beside the flow', () => {
    expect(flowFileFor('patch-db')).toBe('flows/patch-db/patch-db.flow.yaml');
    expect(flowFileFor('patch-db', 'flows/hello/hello.flow.yaml')).toBe(
      'flows/patch-db/patch-db.flow.yaml',
    );
    expect(flowFileFor('patch-db', 'flows/patch-web.flow.yaml')).toBe('flows/patch-db.flow.yaml');
    expect(flowFileFor('patch-db', 'site.flow.yaml')).toBe('patch-db.flow.yaml');
    expect(flowFileFor('b', 'flows/a/other.flow.yaml')).toBe('flows/a/b.flow.yaml');
  });

  it('More is a menu for the keyboard: first item focused, arrows move, Escape returns (AFS-195)', () => {
    render(<FlowFileMenu onPick={() => undefined} />);
    const more = screen.getByRole('button', { name: 'More' });
    fireEvent.click(more);
    const item = (name: string) => screen.getByRole('menuitem', { name });
    expect(document.activeElement).toBe(item('History'));
    const menu = screen.getByRole('menu');
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(item('Copy the flow…'));
    fireEvent.keyDown(menu, { key: 'End' });
    expect(document.activeElement).toBe(item('Delete the flow…'));
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(item('History'));
    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(item('Delete the flow…'));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(more);
  });

  it('Copy writes the copy beside it; Delete says who runs it and deletes the file', async () => {
    render(<Page />);
    // AFS-110: Copy and Delete are in the head's More menu.
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy the flow…' }));
    const copy = screen.getByRole('region', { name: 'Copy the flow' });
    fireEvent.change(within(copy).getByLabelText('Name'), {
      target: { value: 'Patch db servers' },
    });
    expect((within(copy).getByLabelText('File') as HTMLInputElement).value).toBe(
      'flows/patch-db-servers.flow.yaml',
    );
    fireEvent.click(within(copy).getByRole('button', { name: 'Make the copy' }));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toMatchObject({
      changes: [{ op: 'write', path: 'flows/patch-db-servers.flow.yaml' }],
    });

    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete the flow…' }));
    const del = screen.getByRole('region', { name: 'Delete the flow' });
    expect(del.classList.contains('danger-zone')).toBe(true);
    expect(del.textContent).toContain('Nightly patch');
    fireEvent.click(within(del).getByRole('button', { name: 'Delete the flow' }));
    await waitFor(() => expect(saved).toHaveLength(2));
    expect(saved[1]).toMatchObject({
      message: 'Delete the flow Patch web servers',
      changes: [{ op: 'delete', path: 'flows/patch-web.flow.yaml' }],
    });
  });
  it('AFS-503: a flow that is not UTF-8 is not copied: the copy would lose characters', async () => {
    flowBytes = Uint8Array.from(Buffer.from(FLOW.replace('Patch', 'Caf\u00e9'), 'latin1'));
    render(<Page />);
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy the flow…' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Patch db servers' } });
    const answer = globalThis.fetch;
    // The form reads the branch's newest commit when the first read fails.
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) =>
      (init.method ?? 'GET') === 'GET' && url.endsWith('/projects')
        ? Response.json([project])
        : answer(url, init),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Make the copy' }));
    expect(await screen.findByText(/patch-web\.flow\.yaml is not UTF-8 text/)).toBeTruthy();
    expect(saved).toHaveLength(0);
  });

  it('AFS-150: Delete names the schedules that fire it and turns them off with it', async () => {
    const asked: { key: string; body?: unknown }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      const key = `${init.method ?? 'GET'} ${url.replace('/api/v2', '')}`;
      asked.push({ key, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
      const body =
        key === 'GET /operations/c1'
          ? { id: 'c1', name: 'Nightly patch', flowFile: 'flows/patch-web.flow.yaml' }
          : key === 'GET /operations/c2'
            ? { id: 'c2', name: 'Pinned', commit: 'c'.repeat(40) }
            : key === 'GET /operations/c1/schedules'
              ? [
                  { id: 's1', operation: 'c1', name: 'Every night', enabled: true },
                  { id: 's2', operation: 'c1', name: 'Paused one', enabled: false },
                ]
              : key === 'GET /operations/c2/schedules'
                ? [{ id: 's3', operation: 'c2', name: 'On the pin', enabled: true }]
                : { branch: 'main', commit: 'b'.repeat(40), files: [] };
      return { ok: true, status: 200, json: async () => body } as Response;
    });
    render(
      <FlowFileActions
        workspace="net"
        project={project}
        file="flows/patch-web.flow.yaml"
        name="Patch web servers"
        commit={project.commit as string}
        usedBy={['Nightly patch', 'Pinned']}
        configIds={['c1', 'c2']}
        doing="delete"
        onDone={() => undefined}
      />,
    );
    const del = screen.getByRole('region', { name: 'Delete the flow' });
    // Only the one that would fire and fail: a paused one, or one on a pinned commit, stays.
    await waitFor(() =>
      expect(del.querySelector('[data-schedules]')?.textContent).toMatch(
        /The schedule Every night fires it: it is turned off with it/,
      ),
    );
    fireEvent.click(within(del).getByRole('button', { name: 'Delete the flow' }));
    // AFS-187: the server turns them off in the same save; the page asks nothing more.
    await waitFor(() => expect(asked.some((a) => a.key === 'POST /projects/p1/files')).toBe(true));
    expect(asked.filter((a) => a.key.startsWith('PATCH'))).toEqual([]);
  });
});
