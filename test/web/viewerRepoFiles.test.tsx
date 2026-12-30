// AFS-359 R1E4-4: a step bound to a repository file that is not there is warned about while the
// flow is edited in the pages, as VS Code warns.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseFlow } from '@ansible-flow/core/flow/document';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import type { Snapshot } from '@ansible-flow/core/protocol';
import { describe, expect, it } from 'vitest';
import { FILE_MISSING, repoFileFindings, withFileFindings } from '../../src/web/viewerRepoFiles';

const hello = () =>
  parseFlow(readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8'))
    .doc as FlowDocument;

/** The fixture with its first step bound to a script, and its second copying a file. */
function bound(script: string, src: string): FlowDocument {
  const doc = hello();
  const steps = doc.nodes.filter((n) => n.impl);
  (steps[0] as { impl: unknown }).impl = { kind: 'script', ref: script };
  (steps[1] as { impl: unknown }).impl = {
    kind: 'module',
    ref: 'ansible.builtin.copy',
    params: { src, dest: '/etc/motd' },
  };
  return doc;
}

describe('repository files of a flow edited in the pages', () => {
  it('warns about a script or a copied file that is not in the repository', () => {
    const found = repoFileFindings(
      bound('scripts/hello.sh', 'files/motd'),
      new Set(['files/motd', 'site.yml']),
    );
    expect(found.map((f) => [f.code, f.severity, f.path.slice(-2)])).toEqual([
      [FILE_MISSING, 'warning', ['impl', 'ref']],
    ]);
    expect(found[0]?.message).toContain('reads scripts/hello.sh, which is not in the repository');
  });

  it('says nothing of files that are there, written as the repository root names them', () => {
    expect(
      repoFileFindings(
        bound('./scripts/hello.sh', '{{ afd_repo_root }}/files/motd'),
        new Set(['scripts/hello.sh', 'files/motd']),
      ),
    ).toEqual([]);
  });

  it('warns about a copied file outside the repository, and names the one inside', () => {
    const files = new Set(['scripts/hello.sh', 'configs/fw-01.cfg']);
    const said = (src: string) =>
      repoFileFindings(bound('scripts/hello.sh', src), files).map((f) => f.fix);
    expect(said('../../../configs/fw-01.cfg')).toEqual([
      'Write the path from the repository root: configs/fw-01.cfg.',
    ]);
    expect(said('../common/motd')).toEqual([undefined]);
    // Taken from the generated code's folder, in designers that say so and in those before.
    expect(said('../../../configs/{{ inventory_hostname }}.cfg')).toEqual([]);
  });

  it('replaces the warnings of a snapshot, and leaves it alone without the file list', () => {
    const doc = bound('scripts/hello.sh', 'files/motd');
    const snapshot = {
      doc,
      findings: [{ code: FILE_MISSING, severity: 'warning', message: 'old', path: [] }],
    } as unknown as Snapshot;
    expect(withFileFindings(snapshot, undefined)).toBe(snapshot);
    const now = withFileFindings(snapshot, new Set(['scripts/hello.sh']));
    expect(now.findings.map((f) => f.message)).toEqual([
      expect.stringContaining('reads files/motd'),
    ]);
  });
});
