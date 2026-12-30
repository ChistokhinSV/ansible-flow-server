// AFS-569: files beside the inventories of a folder that are none (a README, a Makefile, a template).
// Ansible tries to read each, says it cannot and goes on. A run passes over them, so the check
// before the launch has to: the lists and the order are those of the run's own check
// (runs/inventoryCheck.ts, `_is_other`). Change both together.
import type { InventoryData } from '@ansible-flow/core/inventory/files';
import { readSource } from '@ansible-flow/core/inventory/origins';
import { isMap, parseDocument } from 'yaml';
import { rangeProblems } from './ranges';
import { marked, type Said } from './reads';

const PAPERS =
  /^(readme|licen[cs]e|copying|notice|authors|changelog|changes|codeowners|contribut(ing|ors)|maintainers|todo|makefile|gnumakefile|justfile|taskfile|dockerfile|containerfile|vagrantfile|jenkinsfile|pyproject|pipfile|requirements|galaxy)\b/i;
const OTHER =
  /(\.(py|pyc|pyo|sh|bash|ps1|js|ts|rb|go|j2|jinja2?|md|rst|adoc|csv|tsv|xlsx?|docx?|pdf|html?|xml|sql|tf|tfvars|tfstate|log|lock|pem|key|crt|cer|csr|pub|p12|png|jpe?g|gif|svg|drawio|vsdx?|zip|gz|tgz|tar|rpm|env|example|sample|template|tmpl|tpl|dist|disabled|off|tmp|swp|swo|bak|backup|old|orig|rej|retry|save|cfg|sha256|sig|asc)|~|#)$/i;
const INVENTORY_LINE = /^\s*\[[^\]]+\]\s*([#;].*)?$|^\s*[\w.-]+\[[^\]\s]+\]|\bansible_\w+\s*=/m;
const INVENTORY_NAME = /host|invent/i;
// \w of the run's own check takes letters of every language.
const W = '[\\p{L}\\p{N}_]';
const NAME = `${W}([\\p{L}\\p{N}_.:-]*${W})?`;
const HOST_LINE = new RegExp(
  `^(${NAME}(\\s+[\\p{L}\\p{N}_.-]+=("[^"]*"|'[^']*'|\\S*))+|(?=.*[\\p{Nd}.-])${NAME})\\s*(#.*)?$`,
  'u',
);

/** The file as one YAML document; undefined where Ansible does not read it as data. */
function dataOf(text: string) {
  // Not silent: that would keep quiet about a second document.
  const doc = parseDocument(text, { uniqueKeys: false, logLevel: 'error' });
  const tag = doc.warnings.some(
    (w) => w.code === 'TAG_RESOLVE_FAILED' && !/!(vault|vault-encrypted|unsafe)\b/.test(w.message),
  );
  return doc.errors.length || tag || text.includes('\0') ? undefined : doc;
}

/** Whether the file of an inventory folder is no inventory. In doubt it is one. */
export function isPaper(path: string, text: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1);
  if (PAPERS.test(name) || OTHER.test(name)) return true;
  const ending = /.(\.[^.]*)$/.exec(name)?.[1]?.toLowerCase() ?? '';
  if (!ending || ['.yml', '.yaml', '.json'].includes(ending)) {
    const doc = dataOf(text);
    if (doc ? isMap(doc.contents) : ending) return false;
    // A list (requirements.yml) or a text: never hosts.
    if (ending) return true;
  }
  if (ending === '.ini' || ending === '.toml') return false;
  if (text.includes('\0')) return true;
  if (INVENTORY_LINE.test(text) || INVENTORY_NAME.test(name)) return false;
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^[#;]/.test(l));
  return !lines.length || 2 * lines.filter((l) => HOST_LINE.test(l)).length < lines.length;
}

/**
 * The text of such a file as far as Ansible gets with it, with the line where it gives up; undefined
 * when it reads it all: then what it holds counts, whatever its name.
 */
export function paperText(
  path: string,
  kind: string,
  text: string,
): { text: string; line: number } | undefined {
  if ((kind !== 'ini' && kind !== 'yaml') || !isPaper(path, text)) return undefined;
  const { problems } = readSource(path, text, kind);
  const line = Math.min(
    ...[...problems, ...rangeProblems([{ path, kind, text }], problems)]
      .filter((p) => !marked(p).goesOn)
      .map((p) => p.line),
  );
  if (!Number.isFinite(line)) return undefined;
  if (kind === 'ini') return { text: text.split('\n').slice(0, line).join('\n'), line };
  // What a YAML file names before it goes wrong is not told apart: one that is no mapping has none.
  return { text: isMap(dataOf(text)?.contents) ? text : '', line };
}

const NOT_ONE =
  'Ansible gives up on this file here and goes on: it is no inventory. A run starts all the same';

/** An inventory without what the files beside it seem to say, and one note for each of them. */
export function withoutPapers(data: InventoryData): { data: InventoryData; notes: Said[] } {
  const named = new Set(data.named.map((p) => p.replace(/^\.\//, '').replace(/\/+$/, '')));
  const cut = new Map(
    data.texts.flatMap((t) => {
      const read = named.has(t.path) ? undefined : paperText(t.path, t.kind, t.text);
      return read ? [[t.path, read] as const] : [];
    }),
  );
  if (!cut.size) return { data, notes: [] };
  const texts = data.texts.map((t) => ({ ...t, text: cut.get(t.path)?.text ?? t.text }));
  return {
    data: {
      ...data,
      texts,
      entries: data.sources.flatMap((s) => {
        const t = cut.has(s.path) && texts.find((x) => x.path === s.path);
        return t
          ? readSource(t.path, t.text, t.kind).entries
          : data.entries.filter((e) => e.file === s.path);
      }),
      problems: data.problems.filter((p) => !cut.has(p.file)),
    },
    notes: [...cut].map(([file, { line }]) => ({ file, line, message: NOT_ONE, goesOn: true })),
  };
}
