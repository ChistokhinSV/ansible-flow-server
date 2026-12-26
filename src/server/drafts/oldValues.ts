// AFS-513: a draft begun by a version that read YAML another way than Ansible (before 2.0.0) holds
// values nobody typed: `mode: 0600` was read as the number 600 (Ansible: octal, 384) and `yes` as
// text, and an edit of a step wrote its whole binding again with them. Such a draft is compared
// once with its commit. A value that is exactly the old misreading of the file's goes back to what
// the file says; one the person may have typed is never changed, but named, to look at before Save.
import { readFlowValues } from '@ansible-flow/core/yaml/ansible';
import { type Document, isAlias, isMap, isScalar, isSeq, parseDocument, type Scalar } from 'yaml';

/** One value of a draft an earlier version wrote. */
export interface OldValue {
  /** Where it is, for `stillThere`. */
  at: string;
  /** The step's title; none for the flow's own inputs. */
  step?: string;
  field: string;
  /** What the draft had, as written. */
  had: string;
  /** What the file says, which the draft has again; or, for one to look at, what may be meant. */
  file: string;
}
/** What the look at a draft found (flow_draft.reads_json). */
export interface OldValues {
  back?: OldValue[];
  ask?: OldValue[];
  /** A role that can no longer be compared: every value the draft changed is to be looked at. */
  unchecked?: boolean;
}

interface Place {
  value: unknown;
  /** As written in the file. */
  source: string;
  /** Unquoted: a number, a boolean or a word. */
  plain: boolean;
  range: [number, number];
  key: string;
  step?: string;
}

const TEXT_TYPES = new Set(['string', 'host_list']);

/** The values Ansible gets (parameters, keywords, defaults), by the step and the way to them. */
function placesOf(text: string, doc: Document): Map<string, Place> {
  const out = new Map<string, Place>();
  const values = (node: unknown, at: string, key: string, step?: string) => {
    const real = isAlias(node) ? node.resolve(doc) : node;
    if (isMap(real))
      for (const p of real.items) {
        const k = isScalar(p.key) ? String(p.key.value) : '';
        values(p.value, `${at}/${k}`, k, step);
      }
    // A list that got longer or shorter pairs with nothing: its items may have moved.
    else if (isSeq(real))
      for (const [i, item] of real.items.entries())
        values(item, `${at}/${i}of${real.items.length}`, key, step);
    else if (isScalar(real) && real.range) {
      const [from, to] = real.range;
      out.set(at, {
        value: real.value,
        source: text.slice(from, to),
        plain: (real as Scalar).type === 'PLAIN',
        range: [from, to],
        key,
        ...(step ? { step } : {}),
      });
    }
  };
  const walk = (node: unknown, at: string, up: string, upper: string, step?: string) => {
    if (isSeq(node))
      for (const [i, item] of node.items.entries()) walk(item, `${at}/${i}`, '', up, step);
    if (!isMap(node)) return;
    // A step is the same one wherever it stands: its id begins the way.
    const id = node.get('id');
    const title = node.get('title');
    const here = typeof id === 'string' ? id : at;
    const named = typeof id === 'string' && typeof title === 'string' ? title : step;
    for (const p of node.items) {
      const key = isScalar(p.key) ? String(p.key.value) : '';
      const way = `${here}/${key}`;
      const binding = (key === 'params' || key === 'keywords') && (up === 'impl' || up === 'undo');
      const contract = key === 'default' && (upper === 'inputs' || upper === 'outputs');
      if (binding || (contract && !TEXT_TYPES.has(String(node.get('type')))))
        values(p.value, way, contract ? up : key, named);
      else walk(p.value, way, key, up, named);
    }
  };
  walk(doc.contents, '', '', '');
  return out;
}

const read = (text: string, asAnsible: boolean) => {
  const doc = parseDocument(text, { logLevel: 'silent' });
  if (asAnsible) readFlowValues(doc, text);
  return placesOf(text, doc);
};

/** Digits of file rights whose leading zero may be lost: 640 for 0640. */
const RIGHTS = /^[0-7]{3,4}$/;
const RIGHTS_KEY = /(?:^|_)(?:mode|umask)$/;

/**
 * The draft with the misread values put back, and what to tell. `base`: the flow at the draft's
 * commit; `was`: the same as the old version had it, when that is another text (a role's flow).
 */
export function putBackOldValues(
  draft: string,
  base: string,
  was = base,
): { text: string; found: OldValues } {
  const now = read(draft, true);
  const file = read(base, true);
  const old = read(was, false);
  const back: OldValue[] = [];
  const ask: OldValue[] = [];
  const edits: { range: [number, number]; text: string }[] = [];
  const misread = [...file].filter(([at, f]) => old.has(at) && old.get(at)?.value !== f.value);
  for (const [at, d] of now) {
    const f = file.get(at);
    if (f && f.value === d.value) continue;
    const told = { at, ...(d.step ? { step: d.step } : {}), field: d.key, had: d.source };
    if (f && old.get(at)?.value === d.value) {
      // The text as the file has it; a value read through an alias has it at its anchor.
      edits.push({ range: d.range, text: f.source });
      back.push({ ...told, file: f.source });
      continue;
    }
    // A copy of a step, a list that changed: the same misreading, but maybe typed.
    const like = f
      ? undefined
      : misread.find(([o, m]) => m.key === d.key && old.get(o)?.value === d.value);
    if (like) ask.push({ ...told, file: like[1].source });
    else if (
      d.plain &&
      RIGHTS.test(d.source) &&
      !d.source.startsWith('0') &&
      (RIGHTS_KEY.test(d.key) || /^0[0-7]+$/.test(f?.source ?? ''))
    )
      ask.push({ ...told, file: `0${d.source}` });
  }
  let text = draft;
  const seen = new Set<number>();
  for (const e of edits.sort((a, b) => b.range[0] - a.range[0])) {
    // An anchor's value has several ways to it, and is one text.
    if (seen.has(e.range[0])) continue;
    seen.add(e.range[0]);
    text = text.slice(0, e.range[0]) + e.text + text.slice(e.range[1]);
  }
  return {
    text,
    found: { ...(back.length ? { back } : {}), ...(ask.length ? { ask } : {}) },
  };
}

/** Of what was found, what the draft still has: a value changed since is the person's own. */
export function stillThere(found: OldValues, draft: string): OldValues {
  if (!found.back && !found.ask) return found;
  const now = read(draft, true);
  const back = found.back?.filter((v) => now.get(v.at)?.source === v.file);
  const ask = found.ask?.filter((v) => now.get(v.at)?.source === v.had);
  return {
    ...(back?.length ? { back } : {}),
    ...(ask?.length ? { ask } : {}),
    ...(found.unchecked ? { unchecked: true } : {}),
  };
}
