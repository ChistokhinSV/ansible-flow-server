// AFS-217: the first-check sheet asks only what it cannot guess: the flow's name (its file, -2
// when taken), the inventory (the only one preselected; none: a link to add one, and it stops),
// credentials (none allowed, said), the image; what a first check could not finish is listed.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type FirstCheckOffer,
  FirstCheckSheet,
  freeFlowFile,
  inventoryStart,
  nameOfPlaybook,
  SameAsLine,
} from '../../src/web/firstCheck';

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
};
const PROJECT = { id: 'p1', key: 'edge', gitRef: 'main' };

describe('the first-check sheet', () => {
  it('guesses the name, file, inventory and image, and says no credential is allowed', () => {
    render(
      <FirstCheckSheet
        workspace="network"
        project={PROJECT}
        playbook="site.yml"
        offer={OFFER}
        onClose={() => undefined}
      />,
    );
    expect((screen.getByLabelText('Flow name') as HTMLInputElement).value).toBe('Site');
    expect(screen.getByText('flows/site-2/site-2.flow.yaml')).toBeTruthy();
    expect((screen.getByLabelText('Inventory') as HTMLSelectElement).value).toBe(
      'inventories/lab.yml',
    );
    expect(screen.getByText("The repository's only inventory.")).toBeTruthy();
    expect(screen.getByText(/None is allowed: hosts that need a password or key/)).toBeTruthy();
    expect((screen.getByLabelText('Image') as HTMLInputElement).value).toBe(
      "Network EE (the workspace's environment)",
    );
    expect(screen.getByText('Site (check)')).toBeTruthy();
  });

  it('says the launch configuration name the server will make, when one is taken (AFS-308)', () => {
    render(
      <FirstCheckSheet
        workspace="network"
        project={PROJECT}
        playbook="site.yml"
        offer={{ ...OFFER, configs: ['Site (check)'] }}
        onClose={() => undefined}
      />,
    );
    expect(screen.getByText('Site (check 2)')).toBeTruthy();
    expect(screen.queryByText('Site (check)')).toBeNull();
  });

  it('stops at no inventory with a link to make one', () => {
    render(
      <FirstCheckSheet
        workspace="network"
        project={PROJECT}
        playbook="site.yml"
        offer={{ ...OFFER, inventories: [] }}
        onClose={() => undefined}
      />,
    );
    expect(screen.getByRole('link', { name: 'Inventory › New inventory' })).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'Make it and check' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('lists what is left when the run could not start', async () => {
    const fetch = vi.fn(async () =>
      Response.json(
        {
          flow: {
            file: 'flows/site-2/site-2.flow.yaml',
            key: 'site-2',
            name: 'Site',
            steps: 1,
            notes: [],
          },
          commit: 'b'.repeat(40),
          branch: 'main',
          config: { id: 'c9', name: 'Site (check)' },
          left: ['The check run did not start: devices needs a value.'],
        },
        { status: 201 },
      ),
    );
    vi.stubGlobal('fetch', fetch);
    render(
      <FirstCheckSheet
        workspace="network"
        project={PROJECT}
        playbook="site.yml"
        offer={OFFER}
        onClose={() => undefined}
      />,
    );
    fireEvent.change(screen.getByLabelText('Credentials'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Make it and check' }));
    await waitFor(() => expect(screen.getByText(/devices needs a value/)).toBeTruthy());
    const sent = JSON.parse(
      (fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body as string,
    );
    expect(sent).toEqual({
      playbook: 'site.yml',
      name: 'Site',
      inventory: 'inventories/lab.yml',
      credentials: [],
      environment: 'e1',
    });
    expect(screen.getByRole('link', { name: 'Open the launch configuration' })).toBeTruthy();
  });

  it('words names, files and inventories as the server does', () => {
    expect(nameOfPlaybook('playbooks/edge_backup.yml')).toBe('Edge backup');
    expect(
      freeFlowFile('Site', ['flows/site/site.flow.yaml', 'flows/site-2/site-2.flow.yaml']),
    ).toBe('flows/site-3/site-3.flow.yaml');
    expect(inventoryStart({ inventories: ['a.ini', 'b.ini'] })).toMatchObject({ value: '' });
    expect(inventoryStart({ inventories: [], cfgInventory: 'hosts' }).hint).toMatch(/ansible.cfg/);
  });

  it('says where a first configuration starts from, and starts empty when asked', () => {
    const onEmpty = vi.fn();
    render(
      <SameAsLine
        from={
          {
            name: 'Edge baseline (check)',
            inventory: 'inventory.ini',
            credentials: ['k1'],
            environment: 'e1',
          } as never
        }
        onEmpty={onEmpty}
      />,
    );
    expect(
      screen.getByText(/Same as Edge baseline \(check\): inventory, credentials, image/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Start empty' }));
    expect(onEmpty).toHaveBeenCalled();
  });
});
