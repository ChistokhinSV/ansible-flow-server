// AFS-395: what an approval or an end of a flow tells the person: text the flow's playbook
// rendered (Markdown, HTML allowed) from values of the run. It is somebody's text with somebody's
// values in it, so it becomes HTML here and nowhere else, through an allowlist: no script, no
// style, no form, no picture, no frame, no attribute but the few below; links only to http(s) and
// mailto, opened in a new tab. The pages' content policy blocks the rest twice over.
// AFS-419: a server whose flows come from its own sources may trust them more (AFS_SUMMARY_HTML):
// then also styles, and pictures. Still no script, form, frame or <style> element. AFS-485: and no
// classes: with no <style> element the only ones there are the pages' own, so a class could only
// make a summary look like the product (its buttons, its notices).
import DOMPurify from 'dompurify';
import { marked } from 'marked';
import { useEffect, useMemo, useState } from 'react';
import { api } from './api';

export type SummaryLevel = 'safe' | 'trusted';

const TAGS = [
  ...['p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'div', 'span'],
  ...['strong', 'b', 'em', 'i', 'u', 's', 'del', 'ins', 'code', 'kbd', 'sub', 'sup', 'small'],
  ...['mark', 'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'details', 'summary', 'a'],
  ...['table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td'],
];
/** Not addresses: the sanitiser must not hold their values to the link rule below. */
const PLAIN_ATTRS = ['title', 'colspan', 'rowspan', 'align', 'start', 'open'];
const ATTRS = ['href', ...PLAIN_ATTRS];

let hooked = false;
/** Links leave the page in a new tab, and tell the other site nothing about this one. */
function hook(): void {
  if (hooked) return;
  hooked = true;
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.nodeName !== 'A') return;
    if (node.hasAttribute('href')) {
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer');
    }
  });
}

/** AFS-419: what trusted summaries add: pictures, and styles on any allowed tag. */
const TRUSTED_TAGS = [...TAGS, 'img'];
const TRUSTED_PLAIN = [...PLAIN_ATTRS, 'style', 'alt', 'width', 'height'];
const TRUSTED_ATTRS = ['href', 'src', ...TRUSTED_PLAIN];

/** The summary as HTML that is safe to put in the page at `level` (safe unless said). */
export function summaryHtml(text: string, level: SummaryLevel = 'safe'): string {
  hook();
  const html = marked.parse(text, { async: false, gfm: true }) as string;
  const trusted = level === 'trusted';
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS: trusted ? TRUSTED_TAGS : TAGS,
    ALLOWED_ATTR: trusted ? TRUSTED_ATTRS : ATTRS,
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    ADD_URI_SAFE_ATTR: trusted ? TRUSTED_PLAIN : PLAIN_ATTRS,
    // A picture's data: address is DOMPurify's own allowance for img, never a link's.
    ALLOWED_URI_REGEXP: /^(?:https?|mailto):/i,
  });
}

let known: SummaryLevel | undefined;
let asking: Promise<SummaryLevel> | undefined;
/** The server's level, asked once per page load; safe until it answers, and if it cannot. */
function useSummaryLevel(): SummaryLevel {
  const [level, setLevel] = useState<SummaryLevel>(known ?? 'safe');
  useEffect(() => {
    if (known) return;
    let live = true;
    asking ??= api.meta().then(
      (m) => (known = m.summaryHtml === 'trusted' ? 'trusted' : 'safe'),
      () => 'safe' as const,
    );
    void asking.then((l) => live && setLevel(l));
    return () => {
      live = false;
    };
  }, []);
  return level;
}

/** Tests: forget the level asked of the server. */
export function forgetSummaryLevel(): void {
  known = undefined;
  asking = undefined;
}

export function SummaryText({ text, of }: { text: string; of?: string }) {
  const level = useSummaryLevel();
  const html = useMemo(() => summaryHtml(text, level), [text, level]);
  return (
    <div
      className="summary-text"
      data-summary={of ?? ''}
      // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitised by summaryHtml just above; this is the one place the flow's own HTML is shown
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

/**
 * The summaries of a run's ends: what the run's view has, less those of its approvals (their
 * cards show them). Nothing when the flow rendered none.
 */
export function EndSummaries({
  summaries,
  approvals,
}: {
  summaries: Record<string, string> | undefined;
  approvals?: Record<string, unknown> | undefined;
}) {
  const said = Object.entries(summaries ?? {}).filter(
    ([node, text]) => !approvals?.[node] && typeof text === 'string' && text.trim(),
  );
  if (said.length === 0) return null;
  return (
    <section className="run-summary" aria-labelledby="run-summary">
      <h2 id="run-summary">Summary</h2>
      {said.map(([node, text]) => (
        <SummaryText key={node} text={text} of={node} />
      ))}
    </section>
  );
}
