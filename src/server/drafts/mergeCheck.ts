// R3T5-4, R3T5-6: what a merge of a draft with its branch may not do unsaid: break the flow, or
// drop a comment. Read from the texts, so it holds whatever the pinned designer's merge does.
import { parseFlow } from '@ansible-flow/core/flow/document';
import { validateFlow } from '@ansible-flow/core/flow/validate';
import { parseYaml } from '@ansible-flow/core/yaml/parse';

const errorsOf = (text: string) => {
  const { doc } = parseFlow(text);
  return doc ? validateFlow(doc).findings.filter((f) => f.severity === 'error') : [];
};

/** Errors of the merged flow neither side has. One worded with a title the other side changed is not new. */
export function newErrors(draft: string, branch: string, merged: string): string[] {
  const had = [...errorsOf(draft), ...errorsOf(branch)];
  const words = new Set(had.map((f) => f.message));
  const places = new Set(had.flatMap((f) => (f.node ? [`${f.code}|${f.node}`] : [])));
  const fresh = errorsOf(merged).filter(
    (f) => !words.has(f.message) && !places.has(`${f.code}|${f.node}`),
  );
  return [...new Set(fresh.map((f) => f.message))];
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
