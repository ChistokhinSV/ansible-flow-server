// AFS-303: an AWX template whose playbook (or a role a playbook names) the repository does not
// have becomes a draft step in the flow file, not only in the import's notes, and the preview's
// counts are the file's: a step left without its binding is not counted as implemented.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  jobTemplateFromExport,
  type WorkflowNodeSource,
  type WorkflowSource,
} from '@ansible-flow/core/awx/workflow';
import { parseFlow } from '@ansible-flow/core/flow/document';
import { createIdFactory } from '@ansible-flow/core/flow/ids';
import { buildModel } from '@ansible-flow/core/flow/model';
import { newFlowText } from '@ansible-flow/core/flow/template';
import type { SourceIO } from '@ansible-flow/core/import/read';
import { describe, expect, it } from 'vitest';
import { draftReasons } from '../../src/server/awx/draftWords';
import { countsOf, freeBranch } from '../../src/server/awx/imports';
import { flowOfSource } from '../../src/server/drafts/startFrom';
import { freeConfigName } from '../../src/server/firstCheck/names';

const exported = JSON.parse(
  readFileSync(join(__dirname, '../fixtures/awx/export.json'), 'utf8'),
) as Parameters<typeof jobTemplateFromExport>[0];

/** A repository of these files, as the import reads one. */
function repo(files: Record<string, string>): SourceIO {
  const paths = Object.keys(files);
  return {
    read: async (path) => files[path.replace(/^\.?\//, '')],
    list: async (dir) => {
      const prefix = dir ? `${dir}/` : '';
      const names = new Map<string, boolean>();
      for (const p of paths.filter((x) => x.startsWith(prefix))) {
        const rest = p.slice(prefix.length);
        names.set(rest.split('/')[0] as string, rest.includes('/'));
      }
      return [...names].map(([name, isDir]) => ({ name, dir: isDir }));
    },
    exists: async (path) => paths.some((p) => p === path || p.startsWith(`${path}/`)),
  };
}

async function imported(io: SourceIO) {
  const src = jobTemplateFromExport(exported, 'Firewall baseline');
  const newId = createIdFactory();
  const made = await flowOfSource(
    src,
    { kind: 'job' },
    io,
    newFlowText(src.name, 'firewall-baseline', newId),
    newId,
  );
  const doc = parseFlow(made.text).doc;
  if (!doc) throw new Error('The flow does not read');
  const steps = [...buildModel(doc).nodes.values()]
    .map((n) => n.node)
    .filter((n) => n.type !== 'start' && n.type !== 'end');
  return { made, steps, counts: countsOf(made.text) };
}

describe('AWX steps whose playbook or role is missing', () => {
  it('writes a step without its playbook as a draft, and counts it as one', async () => {
    const { made, steps, counts } = await imported(repo({ 'site.yml': '- hosts: all\n' }));
    expect(steps).toHaveLength(1);
    expect(steps[0]?.status).toBe('draft');
    expect(steps[0]?.impl).toBeUndefined();
    expect(steps[0]?.intent).toMatch(
      /playbooks\/fw-baseline\.yml, which is not in this repository/,
    );
    expect(counts).toMatchObject({ steps: 1, implemented: 0, drafts: 1 });
    expect(made.missing).toEqual(['playbooks/fw-baseline.yml']);
  });

  it('a role the playbook names that the repository has not is a draft too', async () => {
    const book = [
      '- name: Firewall baseline',
      '  hosts: all',
      '  gather_facts: false',
      '  roles:',
      '    - ntp_client',
      '    - acme.net.banner',
      '  tasks:',
      '    - name: Say hello',
      '      ansible.builtin.debug:',
      '        msg: hello',
      '',
    ].join('\n');
    const { made, steps, counts } = await imported(repo({ 'playbooks/fw-baseline.yml': book }));
    const role = steps.find((s) => /ntp_client/.test(`${s.title} ${s.intent ?? ''}`));
    expect(role?.status).toBe('draft');
    expect(role?.impl).toBeUndefined();
    // A collection's role is not looked for in the repository: it keeps its binding.
    const fqcn = steps.find((s) => s.impl?.ref === 'acme.net.banner');
    expect(fqcn?.status).toBe('implemented');
    expect(made.missing).toEqual(['ntp_client']);
    expect(counts.drafts).toBeGreaterThan(0);
    expect(counts.implemented + counts.drafts).toBeLessThanOrEqual(counts.steps);
  });

  it('keeps a step whose playbook and roles are in the repository implemented', async () => {
    const { made, counts } = await imported(
      repo({
        'playbooks/fw-baseline.yml':
          '- name: Firewall baseline\n  hosts: all\n  roles:\n    - ntp_client\n',
        'roles/ntp_client/tasks/main.yml': '- ansible.builtin.debug:\n    msg: ntp\n',
      }),
    );
    expect(made.missing).toEqual([]);
    expect(counts.drafts).toBe(0);
    expect(counts.implemented).toBeGreaterThan(0);
  });
});

describe('an AWX workflow with a sync, parallel steps and a join (AFS-308)', () => {
  const node = (
    identifier: string,
    kind: WorkflowNodeSource['kind'],
    name: string,
    success: string[],
    more: Partial<WorkflowNodeSource> = {},
  ): WorkflowNodeSource => ({
    identifier,
    kind,
    name,
    converge: false,
    success,
    failure: [],
    always: [],
    ...more,
  });
  const job = (playbook: string, description?: string) => ({
    job: { playbook, credentials: [], ...(description ? { description } : {}) },
  });
  const src: WorkflowSource = {
    name: 'Upgrade steps',
    nodes: [
      node('sync', 'project_update', 'Lab project', ['backup', 'precheck']),
      node(
        'backup',
        'job',
        'Backup',
        ['upgrade'],
        job('backup.yml', 'Save the running configuration'),
      ),
      node('precheck', 'job', 'Precheck', ['upgrade'], job('precheck.yml')),
      node('upgrade', 'job', 'Upgrade', [], { converge: true, ...job('upgrade.yml') }),
    ],
  };
  const made = async () => {
    const newId = createIdFactory();
    return flowOfSource(
      src,
      { kind: 'workflow' },
      repo({}),
      newFlowText(src.name, 'upgrade-steps', newId),
      newId,
    );
  };

  it('counts the parallel and the join as the file has them, and the sync apart', async () => {
    const counts = countsOf((await made()).text);
    expect(counts).toMatchObject({ steps: 6, implemented: 2, drafts: 4, awxOnly: 1 });
    expect(
      draftReasons({ drafts: counts.drafts, awxOnly: counts.awxOnly, missing: ['backup.yml'] }),
    ).toBe(
      '3 need backup.yml, not in the repository; 1 is an AWX sync or system job, which a flow does not run',
    );
  });

  it("keeps AWX's description and the missing playbook as two sentences", async () => {
    const doc = parseFlow((await made()).text).doc;
    const backup = doc?.nodes.find((n) => n.title === 'Backup');
    expect(backup?.intent).toMatch(
      /^Save the running configuration\. AWX ran the playbook backup\.yml/,
    );
  });
});

describe('names an import or a first check offers (AFS-308)', () => {
  it('a branch name that is free', () => {
    expect(freeBranch('awx-import-2026-11-30', ['main'])).toBe('awx-import-2026-11-30');
    expect(
      freeBranch('awx-import-2026-11-30', ['awx-import-2026-11-30', 'awx-import-2026-11-30-2']),
    ).toBe('awx-import-2026-11-30-3');
  });

  it('a launch configuration name that is free', () => {
    expect(freeConfigName('Rollback', ['Rollback (check)'])).toBe('Rollback (check 2)');
    expect(freeConfigName('Rollback', [])).toBe('Rollback (check)');
  });
});
