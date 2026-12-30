// AFS-359 R1E4-4: a step bound to a repository file that is not there (a script, or a module
// that reads a file by a relative path) is warned about while editing in the pages, as VS Code
// warns (the designer's repoFileFindings, which reads the disk). The pages have no checkout: the
// draft's editor reads the branch's file list once and checks the paths against it. Check runs
// and scenarios skip scripts, so nothing else says it before a real run.
import { LOCAL_FILES, localFileOf, REPO_ROOT_VAR } from '@ansible-flow/core/flow/localFiles';
import { modelOf } from '@ansible-flow/core/flow/model';
import { scriptPath, scriptPathProblem } from '@ansible-flow/core/flow/script';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import { shortName } from '@ansible-flow/core/import/builtins';
import type { Snapshot } from '@ansible-flow/core/protocol';

/** The designer's code for it: its Details and Problems name it the same as in VS Code. */
export const FILE_MISSING = 'binding-file-missing';

type Finding = Snapshot['findings'][number];

const ROOTED = new RegExp(`^\\{\\{\\s*${REPO_ROOT_VAR}\\s*\\}\\}/(?<path>[^{}%]+)$`);

/** The repository file a module step names, as written or from `{{ afd_repo_root }}/`. */
function moduleFile(
  module: string,
  params: unknown,
): { param: string; path: string; folder?: string; asWritten?: true } | undefined {
  const plain = localFileOf(module, params);
  if (plain) return plain;
  const spec = LOCAL_FILES[shortName(module).replace(/^ansible\.windows\./, '')];
  if (!spec || !params || typeof params !== 'object') return undefined;
  let value = (params as Record<string, unknown>)[spec.param];
  if (spec.param === 'cmd' && typeof value === 'string') value = value.trim().split(/\s+/)[0];
  const path = typeof value === 'string' ? ROOTED.exec(value.trim())?.groups?.path : undefined;
  return path ? { param: spec.param, path } : undefined;
}

/** "a/./b/../c" as git lists it ("a/c"); undefined when it leaves the repository. */
function normal(path: string): string | undefined {
  const out: string[] = [];
  for (const part of path.replace(/^\.\//, '').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!out.length) return undefined;
      out.pop();
    } else out.push(part);
  }
  return out.join('/');
}

/**
 * Warnings for the steps whose repository file is not in `files` (the repository's paths), in
 * the words VS Code uses. A path that leaves the repository leads nowhere in a run's checkout; one
 * Ansible takes from the generated code's folder (`asWritten`, designers after 2.0.0-rc.10) is not
 * judged here.
 */
export function repoFileFindings(doc: FlowDocument, files: ReadonlySet<string>): Finding[] {
  const out: Finding[] = [];
  for (const { node, path } of modelOf(doc).nodes.values()) {
    const impl = node.impl;
    if (!impl?.ref) continue;
    const file =
      impl.kind === 'script'
        ? scriptPathProblem(impl.ref)
          ? undefined
          : { param: '', path: scriptPath(impl.ref) }
        : impl.kind === 'module'
          ? moduleFile(impl.ref, impl.params)
          : undefined;
    if (!file) continue;
    // `configs/{{ inventory_hostname }}.cfg`: only the folder is known (designers after 2.0.0-rc.10).
    const folder = 'folder' in file ? file.folder : undefined;
    const at = normal(folder ?? file.path);
    if (at !== undefined && files.has(at)) continue;
    if (at === undefined) {
      if (('asWritten' in file && file.asWritten) || impl.kind !== 'module') continue;
      const inside = file.path.replace(/^(\.\.\/)+/, '');
      out.push({
        code: FILE_MISSING,
        severity: 'warning',
        message: `"${node.title}" reads ${file.path}, which is outside the repository: a relative path is from the repository root when the flow runs`,
        path: [...path, 'impl', 'params', file.param],
        node: node.id,
        ...(files.has(inside)
          ? { fix: `Write the path from the repository root: ${inside}.` }
          : {}),
      } as Finding);
      continue;
    }
    if (folder && (!at || [...files].some((f) => f.startsWith(`${at}/`)))) continue;
    out.push({
      code: FILE_MISSING,
      severity: 'warning',
      message: `"${node.title}" reads ${file.path}, ${folder ? `but the folder ${folder}` : 'which'} is not in the repository: a relative path is from the repository root when the flow runs`,
      path: file.param ? [...path, 'impl', 'params', file.param] : [...path, 'impl', 'ref'],
      node: node.id,
    } as Finding);
  }
  return out;
}

/** A snapshot with these warnings in place of any earlier ones of the same code. */
export function withFileFindings(snapshot: Snapshot, files: ReadonlySet<string> | undefined) {
  if (!files || !snapshot.doc) return snapshot;
  return {
    ...snapshot,
    findings: [
      ...(snapshot.findings ?? []).filter((f) => f.code !== FILE_MISSING),
      ...repoFileFindings(snapshot.doc as FlowDocument, files),
    ],
  };
}
