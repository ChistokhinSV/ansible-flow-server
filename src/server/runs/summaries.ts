// AFS-395: what an approval or an end of a flow tells the person: a template the flow's playbook
// renders once and records in its stats (`afd_summaries`: node id -> Markdown, HTML allowed). The
// text holds values of the run, so it is masked like the run's output before it is kept, and the
// pages sanitise it before they show it.

/** How long one rendered summary may be; a longer one is cut there (the designer's limit). */
export const SUMMARY_MAX = 20_000;

/**
 * The summaries in a playbook's stats (the `custom` data of its `stats` event, which a segment
 * carries to the next one). Text only: a value Ansible read as data is given as its JSON, a blank
 * one is left out. A designer that renders none gives none.
 */
export function recordedSummaries(
  custom: unknown,
  // AFS-421: an approval's message, rendered the same way (designer 1.4.0-rc.9 on).
  key: 'afd_summaries' | 'afd_messages' = 'afd_summaries',
): Record<string, string> {
  const said = (custom as Record<string, unknown> | null | undefined)?.[key];
  const out: Record<string, string> = {};
  if (!said || typeof said !== 'object' || Array.isArray(said)) return out;
  for (const [node, value] of Object.entries(said)) {
    const text = (typeof value === 'string' ? value : (JSON.stringify(value) ?? '')).trim();
    if (text) out[node] = text.length > SUMMARY_MAX ? `${text.slice(0, SUMMARY_MAX)}…` : text;
  }
  return out;
}

/**
 * A run view with its summaries masked (`mask` replaces every secret value of the run), and what
 * its failed tasks said (AFS-499: the designer hides the values as written, not their base64).
 */
export function maskSummaries<V extends { summary?: unknown } | undefined>(
  view: V,
  mask: (text: string) => string,
): V {
  const summary = view?.summary as
    | {
        summaries?: Record<string, unknown>;
        messages?: Record<string, unknown>;
        problems?: Record<string, Record<string, { msg?: string }>>;
        failures?: { msg?: string }[];
      }
    | undefined;
  if (!view || !summary) return view;
  const { summaries, messages, problems, failures } = summary;
  if (!(summaries || messages || problems || failures)) return view;
  const said = <P extends { msg?: string }>(p: P): P =>
    typeof p?.msg === 'string' ? { ...p, msg: mask(p.msg) } : p;
  const masked = (texts: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(texts).map(([node, text]) => [node, mask(String(text))]));
  return {
    ...view,
    summary: {
      ...summary,
      ...(summaries ? { summaries: masked(summaries) } : {}),
      // AFS-421: the approvals' rendered messages hold values of the run too.
      ...(messages ? { messages: masked(messages) } : {}),
      ...(failures ? { failures: failures.map(said) } : {}),
      ...(problems
        ? {
            problems: Object.fromEntries(
              Object.entries(problems).map(([node, hosts]) => [
                node,
                Object.fromEntries(Object.entries(hosts).map(([host, p]) => [host, said(p)])),
              ]),
            ),
          }
        : {}),
    },
  };
}

/**
 * A summary for where no HTML is shown (a mail, a chat message, an agent's answer): its tags
 * taken out, its Markdown left as written (it reads as text), blank lines once, cut at `max`.
 */
export function summaryPlain(text: string, max = 2000): string {
  const plain = text
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6])\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return plain.length > max ? `${plain.slice(0, max)}…` : plain;
}
