// AFS-569: what a text edit of an inventory changes is said whole: each value by name, a secret's
// value never, and what it undoes of a colleague's version first.
import { describe, expect, it } from 'vitest';
import { textLines } from '../../src/server/inventories/said';
import { modelOfText } from '../../src/server/inventories/store';

const lab = (address: string, more = '', password = 'fictional-one') => `all:
  vars:
    ntp: 192.0.2.1
  hosts:
    fw-01:
      ansible_host: ${address}
      ansible_password: ${password}
${more}  children:
    edge:
      hosts:
        fw-01: {}
`;
const read = async (text: string) => ({ text, model: (await modelOfText(text)).model });
const said = async (was: string, next: string, begun?: string) =>
  textLines(
    await read(was),
    await read(next),
    begun === undefined ? undefined : { ...(await read(begun)), version: 1 },
  );

describe('what a text edit changes', () => {
  const HOST = '    fw-02:\n      ansible_host: 192.0.2.11\n';
  it('names a changed value beside an added host', async () => {
    expect(await said(lab('192.0.2.10'), lab('192.0.2.77', HOST))).toEqual([
      'Change ansible_host of fw-01 from 192.0.2.10 to 192.0.2.77.',
      'Add host fw-02.',
      'Set ansible_host of fw-02 to 192.0.2.11.',
    ]);
  });

  it('puts what it undoes of a colleague first', async () => {
    const [mine, theirs] = [lab('192.0.2.10', HOST), lab('192.0.2.77')];
    const lines = await said(theirs, mine, lab('192.0.2.10'));
    expect(lines[0]).toBe(
      'Change ansible_host of fw-01 from 192.0.2.77 to 192.0.2.10: this undoes what was saved after version 1.',
    );
    expect(lines).toContain('Add host fw-02.');
    // A host they added and mine does not have.
    expect((await said(lab('192.0.2.10', HOST), lab('192.0.2.12'), lab('192.0.2.10')))[0]).toBe(
      'Remove host fw-02: this undoes what was saved after version 1.',
    );
  });

  it('says a secret by its name only', async () => {
    const lines = await said(
      lab('192.0.2.10'),
      lab('192.0.2.10', '      api_token: fictional-three\n', 'fictional-two'),
    );
    expect(lines).toEqual(['Change ansible_password of fw-01.', 'Set api_token of fw-01.']);
  });

  it('names groups, their values, where a host goes, and lists', async () => {
    const before = `all:
  children:
    edge:
      vars: { dns: [192.0.2.1], site: lab-a }
      hosts: { sw-edge-01: {} }
    core:
      hosts: { sw-core-01: {} }
`;
    const after = `all:
  children:
    edge:
      vars: { dns: [192.0.2.2] }
      hosts: {}
    core:
      hosts: { sw-core-01: {}, sw-edge-01: {} }
`;
    const lines = await said(before, after);
    expect(lines.slice(0, 1)).toEqual(['Take sw-edge-01 out of edge.']);
    expect(lines).toContain('Put sw-edge-01 in core.');
    expect(lines.some((l) => /^Change dns of group edge from .*2\.1.* to .*2\.2/.test(l))).toBe(
      true,
    );
    expect(lines.some((l) => /^Remove site of group edge \(it is lab-a\)/.test(l))).toBe(true);
  });

  it('reads as Ansible does, and says when only the layout changes', async () => {
    const one = (v: string) => `all:\n  hosts:\n    fw-01: { mode: ${v} }\n`;
    expect(await said(one('0644'), one('0600'))).toHaveLength(1);
    expect(await said(one('5'), one('"5"'))).toEqual(['Change mode of fw-01.']);
    expect(await said(one('5'), `# why\n${one('5')}`)).toEqual([
      'Edit the text: comments, tags or layout.',
    ]);
  });

  it('counts what is too much to list', async () => {
    const many = Array.from({ length: 300 }, (_, i) => `    sw-${i}: {}\n`).join('');
    const lines = await said('all:\n  hosts:\n    fw-01: {}\n', `all:\n  hosts:\n${many}`);
    expect(lines).toHaveLength(201);
    expect(lines[0]).toBe('Remove host fw-01.');
    expect(lines.at(-1)).toBe('And 101 more changes.');
  });
});
