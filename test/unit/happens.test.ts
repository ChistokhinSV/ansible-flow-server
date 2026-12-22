// AFS-410: what a launch does to the devices, as the launch page's "What will happen" says it.
import { describe, expect, it } from 'vitest';
import { happensOf } from '../../src/server/launch/happens';

type Doc = Parameters<typeof happensOf>[0];
const step = (id: string, impl?: object) => ({
  id,
  key: id,
  title: id.replace(/-/g, ' '),
  type: 'task',
  ...(impl ? { impl } : {}),
});
const flow = (...nodes: object[]) =>
  ({
    format: 2,
    flow: { name: 'Firewall upgrade', version: 1 },
    nodes: [{ id: 'start', key: 'start', title: 'Start', type: 'start' }, ...nodes],
    edges: [],
  }) as unknown as Doc;

describe('AFS-410: what will happen', () => {
  it('names the steps that change devices even in a check', () => {
    const doc = flow(
      step('show-version', { kind: 'module', name: 'cisco.ios.ios_command' }),
      step('backup', {
        kind: 'module',
        name: 'cisco.ios.ios_config',
        keywords: { check_mode: false },
      }),
      step('verify', {
        kind: 'module',
        name: 'cisco.ios.ios_command',
        keywords: { check_mode: true },
      }),
    );
    const said = happensOf(doc);
    expect(said.contact).toBe('yes');
    expect(said.realInCheck).toEqual(['backup']);
    expect(said.unknowable).toEqual([]);
  });

  it('a wrapped playbook cannot be known, nor whether it reaches the devices', () => {
    const said = happensOf(flow(step('vendor-upgrade', { kind: 'playbook', path: 'upgrade.yml' })));
    expect(said).toEqual({ contact: 'unknown', realInCheck: [], unknowable: ['vendor upgrade'] });
  });

  it('steps on the server do not connect to any device', () => {
    const said = happensOf(
      flow(
        step('render', {
          kind: 'module',
          name: 'ansible.builtin.template',
          keywords: { delegate_to: 'localhost' },
        }),
        step('notify', {
          kind: 'module',
          name: 'ansible.builtin.uri',
          keywords: { connection: 'local' },
        }),
        step('report', { kind: 'script', params: { run_on: 'controller' } }),
        step('unbound'),
      ),
    );
    expect(said.contact).toBe('no');
    expect(said.unknowable).toEqual(['report']);
  });

  it('a script on the targets connects to them', () => {
    expect(happensOf(flow(step('collect', { kind: 'script', params: {} }))).contact).toBe('yes');
  });
});
