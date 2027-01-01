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
      step('show-version', { kind: 'module', ref: 'cisco.ios.ios_command' }),
      step('backup', {
        kind: 'module',
        ref: 'cisco.ios.ios_config',
        keywords: { check_mode: false },
      }),
      step('verify', {
        kind: 'module',
        ref: 'cisco.ios.ios_command',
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
    expect(said).toMatchObject({
      contact: 'unknown',
      realInCheck: [],
      unknowable: ['vendor upgrade'],
    });
  });

  it('AFS-611: names where Ansible can end a real run, unless it was accepted', () => {
    const wire = (from: string, port: string, to: string) => ({
      id: `${from}-${port}`,
      from: { node: from, port },
      to: { node: to, port: 'in' },
    });
    const doc = flow(
      {
        id: 'branches',
        key: 'branches',
        title: 'Branches',
        type: 'parallel',
        branches: ['a', 'b'],
      },
      step('upgrade', { kind: 'playbook', ref: 'playbooks/upgrade.yml' }),
      step('recover', { kind: 'module', ref: 'ansible.builtin.ping' }),
      step('change', { kind: 'module', ref: 'ansible.builtin.ping' }),
    );
    doc.edges = [
      wire('start', 'ok_hosts', 'branches'),
      wire('branches', 'branch_1', 'upgrade'),
      wire('branches', 'branch_2', 'change'),
      wire('upgrade', 'failed_hosts', 'recover'),
    ] as unknown as Doc['edges'];
    const said = happensOf(doc);
    expect(said.cutShort).toHaveLength(2);
    expect(said.cutShort?.[0]).toMatch(/recover never runs|cut short at upgrade/);
    expect(said.lines.real).toEqual(expect.arrayContaining(said.cutShort ?? ['-']));
    expect(said.lines.check.join()).not.toContain('cut short');
    const safe = flow(step('change', { kind: 'module', ref: 'ansible.builtin.ping' }));
    expect(happensOf(safe).cutShort).toBeUndefined();
    // AFS-612: beside a playbook step, a role step cannot keep the run going either.
    const mixed = structuredClone(doc);
    for (const n of mixed.nodes) if (n.id === 'change') n.impl = { kind: 'role', ref: 'change' };
    expect(happensOf(mixed).cutShort?.join()).toContain(
      'cut short at change: if all its hosts become unreachable there',
    );
  });

  it('steps on the server do not connect to any device', () => {
    const said = happensOf(
      flow(
        step('render', {
          kind: 'module',
          ref: 'ansible.builtin.template',
          keywords: { delegate_to: 'localhost' },
        }),
        step('notify', {
          kind: 'module',
          ref: 'ansible.builtin.uri',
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

  it('AFS-575: a step that changes devices in a check is not also said to be unknown', () => {
    const said = happensOf(
      flow(
        step('verify', {
          kind: 'module',
          ref: 'ansible.builtin.shell',
          keywords: { check_mode: false },
        }),
      ),
    );
    expect(said.lines.check).toContain('These steps change devices even in a check: verify');
    expect(said.lines.check.join(' ')).not.toMatch(/cannot be known/);
    expect(said.lines.real.join(' ')).toMatch(/cannot be known/);
  });

  // AFS-439: the designer's impact, so the form, the action pages, the API and MCP say what the
  // editor says, and a check never says it changes nothing.
  it("words a check and a real run in the designer's words", () => {
    const said = happensOf(
      flow(
        step('set-ntp', { kind: 'module', ref: 'cisco.ios.ios_ntp_global' }),
        step('save', {
          kind: 'module',
          ref: 'cisco.ios.ios_command',
          keywords: { check_mode: false },
        }),
        step('tidy', { kind: 'module', ref: 'ansible.builtin.shell' }),
      ),
    );
    expect(said.unknowable).toEqual(['tidy']);
    expect(said.codes.check).toEqual(['may-change', 'runs-in-check', 'unknown']);
    expect(said.lines.check).toEqual([
      // The designer's words: "where a step supports it" comes with its next version (AFD-522).
      expect.stringMatching(/^It reports what would change/),
      'These steps change devices even in a check: save',
      'It cannot be known from the flow whether tidy changes anything',
    ]);
    expect(said.lines.real[0]).toBe('It may change the devices');
    expect(said.codes.real).not.toContain('runs-in-check');
    for (const line of [...said.lines.check, ...said.lines.real])
      expect(line).not.toMatch(/changes nothing/);
  });

  it('a flow bound to no code says so', () => {
    expect(happensOf(flow(step('draft'))).lines.check[0]).toMatch(/No step is bound to code yet/);
  });
});
