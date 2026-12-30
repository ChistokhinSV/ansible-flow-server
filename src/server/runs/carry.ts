// What a run may take past an approval. While it waits, the values its later steps read are kept
// with the approval, and a secret must not be: neither it nor the ******** in its place may reach a
// device. The engine leaves such values out and says where (`afd_held`); the engine of an earlier
// designer masked them, and the names of hosts with them. A run whose later steps read such a value
// ends before anybody is asked. What nothing reads is only left out.
// The designer's packages have the same from the version after 2.0.0-rc.10 (core/run/carry): when
// the server moves to it, this file goes.
import { withoutDisabled } from '@ansible-flow/core/engine/bypass';
import { outputVar, registerName, registersResult } from '@ansible-flow/core/flow/dataNames';
import { resolveFrom } from '@ansible-flow/core/flow/dataRefs';
import { type FlowModel, modelOf, ROOT } from '@ansible-flow/core/flow/model';
import { planSegments, type Segment } from '@ansible-flow/core/flow/segments';
import type { FlowDocument, FlowNode, Ulid } from '@ansible-flow/core/flow/types';
import { REDACTED } from '@ansible-flow/core/run/redact';

/** A step's read of a host variable: its name and the way into it that the text shows. */
interface CarriedRead {
  node: FlowNode;
  name: string;
  path: string[];
}

type Place = { name: string; path: string[]; host: boolean };

/** `build_result.items[0]['line']` in parts; what follows a call or a filter is not a part. */
function parts(expr: string): string[] {
  const out: string[] = [];
  const re = /\s*(?:\.\s*(\w+)(?!\w*\s*\()|\[\s*(?:(\d+)|'([^']*)'|"([^"]*)")\s*\])/y;
  for (let m = re.exec(expr); m; m = re.exec(expr)) out.push(m[1] ?? m[2] ?? m[3] ?? m[4] ?? '');
  return out;
}

/** The variable a `from:` reads, as the generated code names it. */
function place(
  model: FlowModel,
  node: FlowNode,
  level: string,
  from: string,
  depth = 0,
): Place | undefined {
  const src = resolveFrom(model, node, level, 'inputs', from);
  const at = (expr: string, more: string[], host: boolean): Place => {
    const name = /^\w+/.exec(expr)?.[0] ?? expr;
    const inside = parts(expr.slice(name.length));
    // Behind something that is not a plain way into the value, the rest says nothing.
    const plain = /^[\w.]*$/.test(expr) && more.every((p) => /^\w+$/.test(p));
    return { name, path: plain ? [...inside, ...more] : inside, host };
  };
  if (src.kind === 'flow') return at(src.name, src.path, false);
  if (src.kind === 'output') return at(outputVar(model, src.node, src.name), src.path, true);
  if (src.kind !== 'subflowInput') return undefined;
  const up = src.field.from?.trim();
  const above = model.nodes.get(src.node.id)?.level;
  const inner =
    up && above && depth < 16 ? place(model, src.node, above, up, depth + 1) : undefined;
  return inner ? { ...inner, path: [...inner.path, ...src.path] } : at(src.name, src.path, false);
}

/** Keys whose text is an expression without braces. */
const BARE = /^(condition|until|when|that|failed_when|changed_when|var|loop|with_\w+)$/;

/** The Jinja a node runs, piece by piece: its own, not that of the steps inside it. */
function expressions(value: unknown, bare = false): string[] {
  if (typeof value === 'string') {
    if (!/\{[{%]/.test(value)) return bare ? [value] : [];
    return value.match(/\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}/g) ?? [value];
  }
  if (Array.isArray(value)) return value.flatMap((v) => expressions(v, bare));
  if (value && typeof value === 'object')
    return Object.entries(value).flatMap(([k, v]) => expressions(v, BARE.test(k)));
  return [];
}

const jinjaOf = (n: FlowNode): string[] =>
  expressions({
    impl: { params: n.impl?.params, keywords: n.impl?.keywords },
    undo: { params: n.undo?.params, keywords: n.undo?.keywords },
    condition: n.condition,
    settings: n.settings,
    summary: n.summary,
    approval: n.approval,
  });

/** Whether files the flow does not show read the node's variables: a role, a template, tasks. */
function readsElsewhere(n: FlowNode): boolean {
  return [n.impl, n.undo].some(
    (b) =>
      !!b &&
      (b.kind === 'role' ||
        b.kind === 'playbook' ||
        /(^|\.)(win_)?(template|include_\w+|import_\w+)$/.test(b.ref ?? '') ||
        /\.j2\b|\bvars\b|\bhostvars\b|lookup\(/.test(JSON.stringify(b.params ?? {}))),
  );
}

/** The ways into the variable `name` that the expressions show. */
function mentions(texts: string[], name: string, anywhere: boolean): string[][] {
  // An input is a name by itself; a host variable can also be read as hostvars[…].name.
  const re = new RegExp(`(?<!${anywhere ? '\\w' : '[\\w.\'"]'})${name}(?!\\w)['"]?\\]?`, 'g');
  return texts.flatMap((t) =>
    [...t.matchAll(re)].map((m) => parts(t.slice(m.index + m[0].length))),
  );
}

/** What the step reads of the values the hosts have from steps before it. */
function readsOf(model: FlowModel, node: FlowNode, level: string, names: string[]): CarriedRead[] {
  const out: CarriedRead[] = [];
  const texts = jinjaOf(node);
  const all = readsElsewhere(node);
  for (const [input, field] of Object.entries(node.inputs ?? {})) {
    const from = field?.from?.trim();
    const src = from ? place(model, node, level, from) : undefined;
    if (!src?.host) continue;
    const ways = all ? [[]] : mentions(texts, input, false);
    out.push(...ways.map((w) => ({ node, name: src.name, path: [...src.path, ...w] })));
  }
  for (const name of names)
    out.push(...mentions(texts, name, true).map((path) => ({ node, name, path })));
  return out;
}

/** The variables that hold what steps give: a result, or an output kept under its own name. */
function outputPlaces(model: FlowModel): { node: FlowNode; output: string; at: Place }[] {
  const out: { node: FlowNode; output: string; at: Place }[] = [];
  for (const { node } of model.nodes.values()) {
    if (node.type !== 'task') continue;
    const put = (output: string, expr: string) => {
      const name = /^\w+/.exec(expr)?.[0];
      if (name)
        out.push({ node, output, at: { name, path: parts(expr.slice(name.length)), host: true } });
    };
    for (const o of Object.keys(node.outputs ?? {})) put(o, outputVar(model, node, o));
    if (registersResult(node.impl)) put('', registerName(node));
  }
  return out;
}

/**
 * The segment of a run (`start`, `<gate>-approved`, …) and everything its approval leads to,
 * whatever is decided there and at the approvals behind it: undefined when the flow has none.
 */
function behind(segments: Segment[], name: string): Set<Ulid> | undefined {
  if (!segments.some((s) => s.name === name)) return undefined;
  const out = new Set<Ulid>();
  const names = [name];
  for (let at = names.pop(); at; at = names.pop())
    for (const s of segments)
      if (s.parent === at) {
        for (const id of s.nodes) out.add(id);
        names.push(s.name);
      }
  return out;
}

/** What the steps after a segment's approval read (every step's, when the segment is not known). */
function carriedReads(model: FlowModel, segment: string, names: string[]): CarriedRead[] {
  const after = behind(planSegments(model)?.segments ?? [], segment);
  const inside = (id: Ulid): boolean => {
    if (!after || after.has(id)) return true;
    const level = model.nodes.get(id)?.level;
    return !!level && level !== ROOT && inside(level);
  };
  return [...model.nodes.values()]
    .filter(({ node }) => inside(node.id))
    .flatMap(({ node, level }) => readsOf(model, node, level, names));
}

/** Whether one is on the way to the other: a value read whole is also read in its parts. */
const overlaps = (a: readonly unknown[], b: readonly unknown[]): boolean =>
  a.every((p, i) => i >= b.length || String(p) === String(b[i]));

type Fields = Record<string, unknown>;
const isFields = (v: unknown): v is Fields => !!v && typeof v === 'object' && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** Shown to people, and read by no later part of the run. */
const SAID = ['afd_outputs', 'afd_summaries', 'afd_messages'];

const masked = (text: string) => text.includes(REDACTED);

/**
 * `value` without the parts that hold a secret (by default: that were masked); their places go to
 * `held`. Undefined: nothing is left.
 */
export function without(
  value: unknown,
  at: string[],
  held: string[][],
  secret: (text: string) => boolean = masked,
): unknown {
  if (typeof value === 'string' || typeof value === 'number')
    return secret(String(value)) ? undefined : value;
  if (Array.isArray(value)) {
    const inside: string[][] = [];
    const out = value.map((v, i) => without(v, [...at, String(i)], inside, secret));
    // Without one of its items, the others would stand at other places.
    if (out.some((v, i) => v === undefined && value[i] !== undefined)) return undefined;
    held.push(...inside);
    return out;
  }
  if (!isFields(value)) return value;
  if (Object.keys(value).some(secret)) return undefined;
  const out: Fields = {};
  for (const [k, v] of Object.entries(value)) {
    const kept = without(v, [...at, k], held, secret);
    if (kept === undefined && v !== undefined) held.push([...at, k]);
    else out[k] = kept;
  }
  return out;
}

/**
 * AFD-560: a value the engine also carries as YAML (`afd_exact`), for its number keys and dates, goes
 * whole when a part of it holds a secret: the YAML has the secret in it, and without the YAML the
 * rest would be read with other keys.
 */
export function wholeExact(host: string, vars: Fields, was: Fields, held: string[][]): void {
  const exact = isFields(vars.afd_exact) ? { ...vars.afd_exact } : {};
  for (const name of Object.keys(isFields(was.afd_exact) ? was.afd_exact : {})) {
    const of = (p: string[]) =>
      p[0] === host &&
      (p[1] === name || (p[1] === 'afd_exact' && (p[2] === undefined || p[2] === name)));
    if (!held.some(of)) continue;
    delete vars[name];
    delete exact[name];
    held.splice(
      0,
      held.length,
      ...held.filter((p) => !of(p) || (p.length === 2 && p[1] === 'afd_exact')),
      [host, name],
    );
  }
  if ('afd_exact' in vars) vars.afd_exact = exact;
}

export interface Vetted {
  /** What the next part of the run starts with. */
  carried: Record<string, unknown>;
  /** Why the run cannot go past the approval. */
  stop?: string;
}

const named = (n: { title: string; key: string }) => `"${n.title}" (${n.key})`;

/**
 * What `segment` carried, fit to be read by the steps behind its approval, or why it is not.
 * `empty`: nobody waits there, so no step behind it runs. With no flow to read, any step may read it.
 */
export function vetCarried(
  doc: FlowDocument | undefined,
  segment: string,
  carried: Fields,
  empty = false,
): Vetted {
  const told = isFields(carried.afd_held) ? carried.afd_held : undefined;
  // Its being there says that nothing in the rest was masked.
  const out: Fields = { afd_held: { carried: [], stats: [], hosts: [] } };
  const held: string[][] = [];
  const stats: string[] = [];
  const changed = list(told?.changed).map(String);
  const hosts = new Set(list(told?.hosts).map(String));
  if (told) {
    held.push(...list(told.carried).map((p) => list(p).map(String)));
    stats.push(...list(told.stats).map(String));
  }
  const real = (name: unknown): boolean => {
    if (told || !String(name).includes(REDACTED)) return true;
    hosts.add(String(name));
    return false;
  };
  for (const [key, value] of Object.entries(carried)) {
    if (key === 'afd_held' || SAID.includes(key)) continue;
    if (key === 'afd_hostsets' && isFields(value))
      out[key] = Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, Array.isArray(v) ? v.filter(real) : v]),
      );
    else if (told) out[key] = value;
    else if (key === 'afd_carried' && isFields(value))
      out[key] = Object.fromEntries(
        Object.entries(value)
          .filter(([host]) => real(host))
          .map(([host, vars]) => {
            const kept = without(vars, [host], held);
            if (kept === undefined) held.push([host]);
            return [host, kept ?? {}];
          }),
      );
    else {
      const before = held.length;
      const kept = without(value, [], held);
      if (kept === undefined || held.length > before) stats.push(key);
      else out[key] = value;
      held.length = before;
    }
  }
  if (hosts.size > 0)
    return {
      carried: out,
      stop: `The run stops before the approval: the name of a host it works on (${[...hosts].slice(0, 3).join(', ')}) holds the text of a secret and is not one of the inventory's as the run started, so the run cannot keep it while it waits. Give a host that is added during a run a name without the secret`,
    };
  if (empty || (held.length === 0 && stats.length === 0 && changed.length === 0))
    return { carried: out };
  if (!doc && held.length === 0 && stats.length === 0)
    return { carried: out, stop: otherKeys('a step', changed.join(', ')) };
  if (!doc)
    return {
      carried: out,
      stop: 'The run stops before the approval: a value kept for the steps after it holds the text of a secret, and which steps read it could not be looked up. A secret is not kept while a run waits, and its masked text must not reach a device',
    };
  const model = modelOf(withoutDisabled(doc));
  const reads = carriedReads(model, segment, [
    ...new Set([...held.flatMap((h) => h[1] ?? []), ...stats, ...changed]),
  ]);
  for (const [host = '', name, ...path] of held) {
    const by = reads.find((r) => (name === undefined || r.name === name) && overlaps(r.path, path));
    if (!by) continue;
    const from = outputPlaces(model).filter((o) => o.at.name === by.name);
    const of =
      from.find((o) => o.output && overlaps(o.at.path, path)) ?? from.find((o) => !o.output);
    const what = of
      ? `${of.output ? `the output ${of.output}` : `the result (${[by.name, ...path].join('.')})`} of ${named(of.node)}`
      : [by.name, ...path].join('.');
    return { carried: out, stop: refusal(named(by.node), what, host) };
  }
  for (const name of stats) {
    const by = reads.find((r) => r.name === name);
    if (by) return { carried: out, stop: refusal(named(by.node), `the value ${name}`) };
  }
  for (const name of changed) {
    const by = reads.find((r) => r.name === name);
    if (by) return { carried: out, stop: otherKeys(named(by.node), name) };
  }
  return { carried: out };
}

/** What was kept at an approval that is decided, for the part of the run behind it. */
export function resumedCarry(
  doc: FlowDocument | undefined,
  segment: string,
  carried: Fields,
): Vetted {
  if ('afd_held' in carried) return { carried };
  const vetted = vetCarried(doc, segment, carried);
  return vetted.stop
    ? {
        ...vetted,
        stop: vetted.stop.replace(
          'before the approval:',
          'after the approval, with no later step started:',
        ),
      }
    : vetted;
}

/**
 * AFD-557: such a refusal with the names of the secrets the run had, never their values: which of
 * them it was is not known, as the engine leaves out the value and says only where it stood.
 */
export function withSecretsNamed(
  error: string,
  inputs: readonly string[],
  credentials: readonly string[],
): string {
  if (!/^The run stops (before|after) the approval[:,]/.test(error)) return error;
  const of = (one: string, many: string, names: readonly string[]) =>
    names.length ? [`the ${names.length > 1 ? many : one} ${names.join(', ')}`] : [];
  const had = [
    ...of('input', 'inputs', inputs),
    ...of('credential', 'credentials', credentials),
  ].join(' and ');
  return had
    ? `${error}. The secrets this run was given: ${had}. A vaulted file or the inventory can hold others`
    : `${error}. This run was given no secret input and no credential: look for the secret in vaulted files and in the inventory`;
}

/**
 * AFD-560: data of a set_stats step is kept as JSON, whose keys are all text. An output is carried as
 * it is; a value only set_stats has is not, so a step that reads it would find other keys.
 */
const otherKeys = (reader: string, name: string) =>
  `The run stops before the approval: ${reader} comes after it and reads ${name}, which a set_stats step gives with keys that are numbers, or with a date. Kept while a run waits, they would be texts, and the step would not find them. Keep the value with set_fact and declare it as an output of that step, or make it after the approval`;

const refusal = (reader: string, what: string, host?: string) =>
  `The run stops before the approval: ${reader} comes after it and reads ${what}, which holds the text of a secret${host ? ` on ${host}` : ''}. A secret is not kept while a run waits, and its masked text must not reach a device. Give the secret to ${reader} as an input of its own, or make the value after the approval. If the text is no secret and only the same as one by chance, read a part of the value without it`;
