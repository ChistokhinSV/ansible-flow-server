// AFS-413: the sheet that makes an operation of a playbook, a script or a flow: a script's fields
// read from its text are listed for the author to confirm (unticked ones are not sent), where it
// runs is one of three sentences; the page goes to the operation. A flow's one Operations button:
// none opens the sheet, one is that operation, several a list with Create another.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FirstCheckOffer } from '../../src/web/firstCheck';
import {
  MakeOperationButton,
  MakeOperationSheet,
  OperationsButton,
} from '../../src/web/makeOperation';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const OFFER: FirstCheckOffer = {
  branch: 'main',
  commit: 'a'.repeat(40),
  playbooks: ['site.yml'],
  inventories: ['inventories/lab.yml'],
  credentials: [{ id: 'k1', name: 'edge-ssh', kind: 'ssh_key' }],
  environments: [{ id: 'e1', name: 'Network EE' }],
  defaultImage: 'ghcr.io/ansible/community-ansible-dev-tools:latest',
  flows: ['flows/site/site.flow.yaml'],
  operations: ['Check bgp'],
  scripts: ['scripts/check_bgp.py'],
};
const PROJECT = { id: 'p1', key: 'edge', gitRef: 'main' };
const FIELDS = [
  { name: 'site', type: 'string', from: 'argument', flag: '--site', required: true },
  { name: 'peer_count', type: 'integer', from: 'argument', flag: '--peer-count', default: 2 },
];

/** fetch answering the script's fields, and the operation made. */
function stub(fields: unknown[] = FIELDS) {
  const fetch = vi.fn(async (url: string, init?: RequestInit) =>
    String(url).includes('/script-fields')
      ? Response.json({ path: 'scripts/check_bgp.py', fields })
      : init?.method === 'POST'
        ? Response.json(
            {
              flow: { file: 'flows/check-bgp/check-bgp.flow.yaml', key: 'check-bgp', name: 'x' },
              commit: 'b'.repeat(40),
              branch: 'main',
              operation: { id: 'c7', name: 'Check bgp 2' },
            },
            { status: 201 },
          )
        : Response.json({}),
  );
  vi.stubGlobal('fetch', fetch);
  return fetch;
}
const posted = (fetch: ReturnType<typeof stub>) =>
  JSON.parse(
    (
      fetch.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === 'POST') as [
        string,
        RequestInit,
      ]
    )[1].body as string,
  );

describe('the sheet that makes an operation (AFS-413)', () => {
  it('lists a script fields to confirm, and sends the ticked ones and where it runs', async () => {
    const fetch = stub();
    render(
      <MakeOperationSheet
        workspace="network"
        project={PROJECT}
        from={{ script: 'scripts/check_bgp.py' }}
        offer={OFFER}
        onClose={() => undefined}
      />,
    );
    const fields = await screen.findByRole('group', { name: 'Fields found in the script' });
    expect(within(fields).getByText(/--site \(string\) · required/)).toBeTruthy();
    // The name the server will make, when the plain one is taken.
    expect(document.querySelector('[data-make-operation-name]')?.textContent).toBe('Check bgp 2');
    fireEvent.click(within(fields).getAllByRole('checkbox')[1] as HTMLElement);
    const runs = screen.getByRole('group', { name: 'Where and how often it runs' });
    fireEvent.click(within(runs).getByLabelText(/once, for all the devices/));
    fireEvent.click(screen.getByRole('button', { name: 'Make the operation' }));
    await waitFor(() => expect(window.location.pathname).toBe('/w/network/edge/launch/c7'));
    expect(posted(fetch)).toEqual({
      script: 'scripts/check_bgp.py',
      name: 'Check bgp',
      fields: ['site'],
      runs: 'once',
      inventory: 'inventories/lab.yml',
      credentials: ['k1'],
      environment: 'e1',
    });
  });

  it('says when a script shows no fields', async () => {
    stub([]);
    render(
      <MakeOperationSheet
        workspace="network"
        project={PROJECT}
        from={{ script: 'scripts/check_bgp.py' }}
        offer={OFFER}
        onClose={() => undefined}
      />,
    );
    expect(await screen.findByText(/Its text shows no fields/)).toBeTruthy();
  });

  it('offers Create operation from playbook on a playbook, Make an operation on a script', () => {
    const { unmount } = render(
      <MakeOperationButton workspace="network" project={PROJECT} path="site.yml" offer={OFFER} />,
    );
    expect(screen.getByRole('button', { name: 'Create operation from playbook' })).toBeTruthy();
    unmount();
    render(
      <MakeOperationButton
        workspace="network"
        project={PROJECT}
        path="scripts/check_bgp.py"
        offer={OFFER}
      />,
    );
    expect(screen.getByRole('button', { name: 'Make an operation' })).toBeTruthy();
    cleanup();
    render(
      <MakeOperationButton workspace="network" project={PROJECT} path="README.md" offer={OFFER} />,
    );
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe("a flow's Operations button (AFS-413)", () => {
  const flow = { file: 'flows/site/site.flow.yaml', name: 'Site' };
  it('none: opens the sheet, which makes the operation of the flow', async () => {
    const fetch = stub();
    render(
      <OperationsButton
        workspace="network"
        project={PROJECT}
        flow={flow}
        configs={[]}
        offer={OFFER}
        newAddress="/w/network/edge/launch/new"
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Operations' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Make the operation' }));
    await waitFor(() => expect(window.location.pathname).toBe('/w/network/edge/launch/c7'));
    expect(posted(fetch)).toMatchObject({ flow: 'flows/site/site.flow.yaml' });
  });

  it('one: that operation; several: the list with Create another', () => {
    const { unmount } = render(
      <OperationsButton
        workspace="network"
        project={PROJECT}
        flow={flow}
        configs={[{ id: 'c1', name: 'Nightly' }]}
        offer={OFFER}
        newAddress="/w/network/edge/launch/new"
      />,
    );
    expect(screen.getByRole('link', { name: 'Operations: Nightly' }).getAttribute('href')).toBe(
      '/w/network/edge/launch/c1',
    );
    unmount();
    render(
      <OperationsButton
        workspace="network"
        project={PROJECT}
        flow={flow}
        configs={[
          { id: 'c1', name: 'Nightly' },
          { id: 'c2', name: 'Weekly' },
        ]}
        offer={OFFER}
        newAddress="/w/network/edge/launch/new"
      />,
    );
    expect(screen.getByText('Operations (2)')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Weekly' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Create another' })).toBeTruthy();
  });
});
