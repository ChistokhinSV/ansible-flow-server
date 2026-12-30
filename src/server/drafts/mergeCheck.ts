// What a merge of a draft with its branch may not do unsaid: break the flow, lose a wire or cut the
// main line, or drop a comment. Read from the texts, so it holds whatever the pinned designer's merge does.
import { implementedAgain } from '@ansible-flow/core/flow/commands';
import { parseFlow } from '@ansible-flow/core/flow/document';
import type { MergeConflict } from '@ansible-flow/core/flow/merge';
import { isFailPort } from '@ansible-flow/core/flow/ports';
import { nodeDesigns } from '@ansible-flow/core/flow/semantic';
import type { FlowNode } from '@ansible-flow/core/flow/types';
import { type Finding, validateFlow } from '@ansible-flow/core/flow/validate';
import { walkNodes } from '@ansible-flow/core/flow/walk';
import { parseYaml } from '@ansible-flow/core/yaml/parse';
import { YamlTransaction } from '@ansible-flow/core/yaml/transaction';

/**
 * AFD-561: a name read that is gone is a warning while a flow is drawn. New in a merge, it is a
 * rename on one side and a reader on the other: hosts would fail there.
 */
const LOST_NAMES = new Set(['from-unresolved', 'binding-unknown-var']);
const errorsOf = (text: string) => {
  const { doc } = parseFlow(text);
  return doc
    ? validateFlow(doc).findings.filter(
        (f) => f.severity === 'error' || (f.severity === 'warning' && LOST_NAMES.has(f.code)),
      )
    : [];
};
const placeOf = (f: Finding) =>
  `${f.code}|${f.node}${LOST_NAMES.has(f.code) ? `|${f.subject}` : ''}`;

/** Findings of the merged flow neither side has. One worded with a title the other side changed is not new. */
function fresh(draft: string, branch: string, merged: string): Finding[] {
  const had = [...errorsOf(draft), ...errorsOf(branch)];
  const words = new Set(had.map((f) => f.message));
  const places = new Set(had.flatMap((f) => (f.node ? [placeOf(f)] : [])));
  return errorsOf(merged).filter((f) => !words.has(f.message) && !places.has(placeOf(f)));
}

/** What breaks the merged flow and neither side, in words. */
export function newErrors(draft: string, branch: string, merged: string): string[] {
  return [...new Set(fresh(draft, branch, merged).map((f) => f.message))];
}

/** Only the names a step of it reads and nobody gives any more. */
export function newLostNames(draft: string, branch: string, merged: string): string[] {
  const lost = fresh(draft, branch, merged).filter((f) => LOST_NAMES.has(f.code));
  return [...new Set(lost.map((f) => f.message))];
}

/**
 * AFD-561: tested says that this very step ran. A step tested on one side and changed on the other is
 * a third one, which nobody ran: implemented again, with the subflows around it.
 */
export function testedAsMerged(sides: readonly string[], merged: string): string {
  if (sides.includes(merged)) return merged;
  const { doc } = parseFlow(merged);
  if (!doc) return merged;
  const ran = new Set<string>();
  for (const side of sides) {
    const flow = parseFlow(side).doc;
    if (!flow) continue;
    const designs = nodeDesigns(flow);
    for (const n of walkNodes(flow.nodes))
      if (n.status === 'tested') ran.add(`${n.id}|${designs[n.id]}`);
  }
  const designs = nodeDesigns(doc);
  const again: string[] = [];
  const isTested = (n: FlowNode): boolean => {
    const inner = (n.subflow?.nodes ?? []).filter((x) => x.type !== 'start' && x.type !== 'end');
    const steps = inner.map(isTested);
    const own = ran.has(`${n.id}|${designs[n.id]}`) || (inner.length > 0 && steps.every(Boolean));
    if (n.status === 'tested' && !own) again.push(n.id);
    return n.status === 'tested' && own;
  };
  for (const n of doc.nodes) isTested(n);
  if (!again.length) return merged;
  const tx = new YamlTransaction(merged);
  implementedAgain(tx, again);
  return tx.text;
}

/** The wires of a flow through all its levels: where hosts that take a step's port go. */
interface Wires {
  nodes: Map<string, { node: FlowNode; parent?: string }>;
  ports: Set<string>;
  /**
   * What they meet: the subflows they enter, then the step they arrive at; and the subflow ports
   * they leave by, `self` the subflows they leave by themselves (a fail port nothing is tied to).
   * Nothing met: the way ends at such a port.
   */
  follow: (port: string) => { meets: string[]; by: string[]; self: string[] } | undefined;
}

function wiresOf(text: string): Wires {
  const nodes: Wires['nodes'] = new Map();
  const out = new Map<string, string>();
  const exits = new Map<string, string>();
  const visit = (
    level: Pick<NonNullable<FlowNode['subflow']>, 'nodes' | 'edges' | 'boundary'>,
    parent?: string,
  ) => {
    for (const e of level.edges ?? []) {
      const port = `${e.from.node}|${e.from.port}`;
      if (!out.has(port)) out.set(port, e.to.node);
    }
    for (const [exit, refs] of Object.entries(level.boundary?.outputs ?? {}))
      for (const r of refs ?? []) {
        // A merge can leave the name of a step that stands elsewhere: no hosts leave by that.
        if (!level.nodes?.some((n) => n.id === r.node)) continue;
        const port = `${r.node}|${r.port}`;
        if (!exits.has(port)) exits.set(port, `${parent}|${exit}`);
      }
    for (const node of level.nodes ?? []) {
      nodes.set(node.id, { node, parent });
      if (node.subflow) visit(node.subflow, node.id);
    }
  };
  const { doc } = parseFlow(text);
  if (doc) visit(doc);
  const follow: Wires['follow'] = (port) => {
    const by: string[] = [];
    const self: string[] = [];
    for (let at = port; ; ) {
      const to = out.get(at);
      if (to !== undefined) {
        const meets: string[] = [];
        for (let id: string | undefined = to; id && nodes.has(id) && !meets.includes(id); ) {
          meets.push(id);
          id = nodes.get(id)?.node.subflow?.boundary?.in;
        }
        return meets.length ? { meets, by, self } : undefined;
      }
      const [step = '', name = ''] = at.split('|');
      const parent = nodes.get(step)?.parent;
      // A fail port nothing takes leaves by the subflow's port of its name.
      const has =
        name === 'failed_hosts' || !!(parent && nodes.get(parent)?.node.ports?.includes(name));
      const up =
        exits.get(at) ?? (parent && isFailPort(name) && has ? `${parent}|${name}` : undefined);
      if (!up || by.includes(up)) return by.length ? { meets: [], by, self } : undefined;
      if (parent && !exits.has(at)) self.push(parent);
      by.push(up);
      at = up;
    }
  };
  return { nodes, ports: new Set([...out.keys(), ...exits.keys()]), follow };
}

/** Whether hosts come from start to an end step by success ports. */
function reachesEnd({ nodes, ports, follow }: Wires): boolean {
  const start = [...nodes.values()].find((n) => n.node.type === 'start' && !n.parent)?.node.id;
  const seen = new Set(start ? [start] : []);
  for (const id of seen) {
    if (nodes.get(id)?.node.type === 'end') return true;
    for (const port of ports) {
      const [step, name = ''] = port.split('|');
      if (step !== id || isFailPort(name)) continue;
      const next = follow(port)?.meets.at(-1);
      if (next) seen.add(next);
    }
  }
  return false;
}

/**
 * What the merged flow lost of how the steps are wired, in words: a wire one side added or changed,
 * or that neither side removed, which leads elsewhere or nowhere; the main line that reached an end
 * step in both versions. `asked`: the merge's questions; the steps they are about are answered for.
 * A step is the same step on any level: a wire that leaves a subflow by its port is still there.
 */
export function wiresLeftOut(
  base: string,
  draft: string,
  branch: string,
  merged: string,
  asked: readonly MergeConflict[] = [],
): string[] {
  const all = [base, draft, branch, merged].map(wiresOf) as [Wires, Wires, Wires, Wires];
  const [b, d, h, m] = all;
  const about = new Set(asked.flatMap((c) => (c.node ? [c.node] : [])));
  for (const c of asked)
    for (const value of [c.base, c.ours, c.theirs]) {
      const edge = (value as { edge?: { from?: { node?: string }; to?: { node?: string } } } | null)
        ?.edge;
      for (const id of [edge?.from?.node, edge?.to?.node]) if (id) about.add(id);
    }
  const isAsked = (id: string) =>
    all.some(({ nodes }) => {
      for (let at: string | undefined = id; at; at = nodes.get(at)?.parent)
        if (about.has(at)) return true;
      return false;
    });
  type Way = ReturnType<Wires['follow']>;
  const same = (x: Way, y: Way) =>
    x?.meets.length ? x.meets.some((id) => y?.meets.includes(id)) : !y?.meets.length;
  // Past a subflow's port that was there before, a change is that port's own.
  const shares = (x: Way, y: Way) =>
    !!x && !!y && x.by.some((p) => y.by.includes(p) && b.nodes.has(p.split('|')[0] ?? ''));
  const title = (id: string) =>
    [m, d, h, b].map((v) => v.nodes.get(id)?.node.title).find(Boolean) ?? 'a step';
  /** Whether hosts come to one of `ids` past steps `side` does not have: put in by the other. */
  const comesTo = (way: Way, ids: string[], side: Wires) => {
    const seen = new Set(way?.meets.slice(-1));
    for (const id of seen) {
      if (side.nodes.has(id)) continue;
      for (const port of m.ports) {
        const next = port.startsWith(`${id}|`) ? m.follow(port) : undefined;
        if (next?.meets.some((x) => ids.includes(x))) return true;
        const last = next?.meets.at(-1);
        if (last) seen.add(last);
      }
    }
    return false;
  };
  const gone = (from: string, port: string, to: string) =>
    `the wire from "${title(from)}" (${port}) to "${title(to)}" would be gone`;
  const lost: string[] = [];
  for (const port of new Set(all.flatMap((v) => [...v.ports]))) {
    const [id = '', name = ''] = port.split('|');
    const step = m.nodes.get(id);
    // A port of a subflow one side made stands for its steps' ports, which are looked at.
    if (!step || (step.node.subflow && !b.nodes.has(id))) continue;
    const [wb, wd, wh, wm] = all.map((v) => v.follow(port)) as [Way, Way, Way, Way];
    if (isAsked(id)) {
      // Whichever side is picked, hosts go on from here.
      const [toD, toH] = [wd, wh].map((way) => way?.meets.find((x) => m.nodes.has(x)));
      if (toD && toH && !wm?.meets.length) lost.push(gone(id, name, toD));
      continue;
    }
    // An open fail port a side put into a subflow leaves with the subflow's: nobody wired it.
    const byItself = (way: Way) => !wb && !!way?.self.some((x) => !b.nodes.has(x));
    const changed = (v: Wires, way: Way) =>
      v.nodes.has(id) &&
      !byItself(way) &&
      (!b.nodes.has(id) || !(same(way, wb) || shares(way, wb)));
    const [byDraft, byBranch] = [changed(d, wd), changed(h, wh)];
    const wanted: [Way, Wires][] = [
      ...(byDraft ? [[wd, d] as [Way, Wires]] : []),
      ...(byBranch ? [[wh, h] as [Way, Wires]] : []),
    ];
    // Neither moved the port itself; one may have moved or cut the subflow port it leaves by.
    const kept = (v: Wires, way: Way) => v.nodes.has(id) && same(way, wm);
    if (!wanted.length && !kept(d, wd) && !kept(h, wh)) wanted.push([wb, b]);
    for (const [way, side] of wanted) {
      const there = way?.meets.filter((x) => m.nodes.has(x)) ?? [];
      if (!there.length || same(way, wm) || shares(way, wm) || way?.meets.some(isAsked)) continue;
      if (wm?.meets.some(isAsked) || comesTo(wm, there, side)) continue;
      lost.push(gone(id, name, there[0] as string));
      break;
    }
  }
  if (!lost.length && reachesEnd(d) && reachesEnd(h) && !reachesEnd(m))
    lost.push('the main line would no longer reach an end step');
  return [...new Set(lost)];
}

/** How often each comment stands in a YAML text (as `# words`). */
function comments(text: string): Map<string, number> {
  const out = new Map<string, number>();
  if (!text.includes('#')) return out;
  const add = (value: unknown) => {
    if (typeof value !== 'string') return;
    for (const line of value.split('\n')) {
      const words = line.trim();
      if (words) out.set(`# ${words}`, (out.get(`# ${words}`) ?? 0) + 1);
    }
  };
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const n = node as Record<string, unknown>;
    add(n.commentBefore);
    add(n.comment);
    if (Array.isArray(n.items)) for (const item of n.items) visit(item);
    // A pair: its key and its value. (A scalar's `value` is no node.)
    visit(n.key);
    visit(n.value);
  };
  const { doc } = parseYaml(text);
  add(doc.commentBefore);
  add(doc.comment);
  visit(doc.contents);
  return out;
}

/** Comments the draft or the branch has or added that the merged text has not. */
export function commentsLeftOut(
  base: string,
  draft: string,
  branch: string,
  merged: string,
): string[] {
  const [b, d, h, m] = [base, draft, branch, merged].map(comments) as [
    Map<string, number>,
    Map<string, number>,
    Map<string, number>,
    Map<string, number>,
  ];
  return [...new Set([...d.keys(), ...h.keys()])].filter((c) => {
    const was = b.get(c) ?? 0;
    const [byDraft, byBranch] = [(d.get(c) ?? 0) - was, (h.get(c) ?? 0) - was];
    const change =
      byDraft >= 0 && byBranch >= 0
        ? Math.max(byDraft, byBranch)
        : byDraft < 0 && byBranch < 0
          ? Math.min(byDraft, byBranch)
          : byDraft + byBranch;
    return (m.get(c) ?? 0) < was + change;
  });
}
