// The room between a control and what is beside, over or under it. Runs in the page.
export interface Gap {
  gap: number;
  side: 'under' | 'beside';
  a: string;
  b: string;
}

export function gaps(least: number): Gap[] {
  const CONTROL = 'button,a.button,input,select,textarea,summary';
  /** Controls that are one thing together: they touch on purpose. */
  const JOINED =
    '[role=tablist],[role=menu],[role=listbox],[role=radiogroup],[role=toolbar],[role=tree],[role=grid],.monaco-editor,.cm-editor,nav,.side,.picker-list,.segmented';
  const name = (e: Element) =>
    `${e.tagName.toLowerCase()}${e.classList.length ? `.${[...e.classList].slice(0, 2).join('.')}` : ''} "${(e.textContent || e.getAttribute('aria-label') || e.getAttribute('placeholder') || '').trim().replace(/\s+/g, ' ').slice(0, 32)}"`;
  const seen = (e: Element) => {
    if (e.closest('[hidden],.sr-only,.visually-hidden,details:not([open]) > :not(summary)'))
      return false;
    const s = getComputedStyle(e);
    return (
      s.visibility !== 'hidden' &&
      s.display !== 'none' &&
      s.opacity !== '0' &&
      s.position !== 'fixed' &&
      s.position !== 'sticky'
    );
  };
  interface Item {
    e: Element;
    r: DOMRect;
    kind: 'control' | 'text' | 'box';
  }
  const items: Item[] = [];
  for (const e of document.querySelectorAll('main *')) {
    if (!seen(e)) continue;
    const r = e.getBoundingClientRect();
    if (r.width < 6 || r.height < 6) continue;
    if (e.matches(CONTROL)) {
      items.push({ e, r, kind: 'control' });
      continue;
    }
    if (e.closest(CONTROL) || e.closest('svg,pre,code')) continue;
    const s = getComputedStyle(e);
    const edged =
      ['Top', 'Bottom'].every(
        (x) => Number.parseFloat(s[`border${x}Width` as 'borderTopWidth']) > 0,
      ) &&
      s.borderTopStyle !== 'none' &&
      s.borderTopColor !== 'rgba(0, 0, 0, 0)';
    if (edged) items.push({ e, r, kind: 'box' });
    for (const n of e.childNodes) {
      if (n.nodeType !== 3 || !(n.textContent ?? '').trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      const t = range.getBoundingClientRect();
      if (t.width > 3 && t.height > 6) items.push({ e, r: t, kind: 'text' });
    }
  }
  const out: Gap[] = [];
  const done = new Set<string>();
  for (const a of items) {
    if (a.kind !== 'control') continue;
    for (const b of items) {
      if (a === b || a.e.contains(b.e) || (b.kind !== 'text' && b.e.contains(a.e))) continue;
      const joined = a.e.closest(JOINED);
      if (joined && joined === b.e.closest(JOINED)) continue;
      // A box or a radio with its own label, a field inside its frame.
      const label = a.e.closest('label');
      if (label && label.contains(b.e)) continue;
      const wide = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
      const tall = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
      const down = Math.max(b.r.top - a.r.bottom, a.r.top - b.r.bottom);
      const across = Math.max(b.r.left - a.r.right, a.r.left - b.r.right);
      let side: Gap['side'] | undefined;
      let gap = 0;
      if (wide > 6 && down >= -2 && down < least) [side, gap] = ['under', down];
      else if (tall > 6 && across >= -2 && across < least) [side, gap] = ['beside', across];
      if (!side) continue;
      const key = [name(a.e), name(b.e)].sort().join('|');
      if (done.has(key)) continue;
      done.add(key);
      out.push({ gap: Math.round(gap * 10) / 10, side, a: name(a.e), b: `${b.kind} ${name(b.e)}` });
    }
  }
  return out;
}

/** Rows of many controls, and how much of the page's width beside them is empty. */
export function crowds(): string[] {
  const out: string[] = [];
  for (const e of document.querySelectorAll('main *')) {
    if (e.closest('table,[role=toolbar],[role=tablist]')) continue;
    const own = [...e.children].filter(
      (c) =>
        c.matches('button,a.button,select,input,label,details') &&
        c.getBoundingClientRect().width > 0,
    );
    if (own.length < 5) continue;
    const r = e.getBoundingClientRect();
    const right = Math.max(...own.map((c) => c.getBoundingClientRect().right));
    const lines = new Set(own.map((c) => Math.round(c.getBoundingClientRect().top / 12))).size;
    out.push(
      `${own.length} controls, ${lines} lines, ${Math.round((100 * (r.right - right)) / r.width)}% empty: ${e.tagName.toLowerCase()}.${[...e.classList].join('.')}`,
    );
  }
  return out;
}
