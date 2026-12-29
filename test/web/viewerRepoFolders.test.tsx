// A step's path with a template after its folder: later designers give the folder with it, and the
// pages must not look for a file named by the template.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseFlow } from '@ansible-flow/core/flow/document';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import { expect, it, vi } from 'vitest';
import { repoFileFindings } from '../../src/web/viewerRepoFiles';

vi.mock('@ansible-flow/core/flow/localFiles', () => ({
  LOCAL_FILES: {},
  REPO_ROOT_VAR: 'afd_repo_root',
  localFileOf: () => ({
    param: 'src',
    path: 'configs/{{ inventory_hostname }}.cfg',
    folder: 'configs',
  }),
}));

it('warns only when the folder is not in the repository', () => {
  const text = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8');
  const doc = parseFlow(text).doc as FlowDocument;
  const [step, ...rest] = doc.nodes.filter((n) => n.impl);
  for (const n of rest) n.impl = undefined;
  (step as { impl: unknown }).impl = { kind: 'module', ref: 'cisco.ios.ios_config', params: {} };
  const said = (...files: string[]) =>
    repoFileFindings(doc, new Set(files)).map((f) => f.message.replace(/^"[^"]*" /, ''));
  expect(said('configs/fw-01.cfg')).toEqual([]);
  expect(said('configs-old/fw-01.cfg')).toEqual([
    'reads configs/{{ inventory_hostname }}.cfg, but the folder configs is not in the repository: a relative path is from the repository root when the flow runs',
  ]);
});
