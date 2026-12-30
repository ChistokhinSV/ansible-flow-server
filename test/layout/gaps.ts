// The room between a control and what is beside, over or under it. Runs in the page.

/** The least room, in px, between a control and anything it is not part of. */
export const LEAST = 4;

/**
 * What touches on purpose, and why. Two items inside the same element of one of these are one
 * thing together. Add to it only what a person would call one thing, and say why.
 */
export const ON_PURPOSE: { what: string; why: string }[] = [
  {
    what: '[role=tablist],[role=menu],[role=listbox],[role=radiogroup],[role=toolbar],[role=grid],.segmented,.picker-list',
    why: 'the parts of one control: tabs, a menu, a list to pick from, joined buttons',
  },
  { what: 'nav,.side', why: 'the rows of a menu, close together as in any menu' },
  { what: '.monaco-editor,.cm-editor', why: "the text editor's own parts" },
  {
    what: '.inv-tree-list,.inv-list,.file-tree',
    why: 'the rows of a tree: the whole row is pressed, and a gap would be a dead strip',
  },
  { what: '.scenario-commit-list', why: 'the rows of the list of commits, pressed as rows' },
  {
    what: '.wb-hosts,.hosts > .list',
    why: "the hosts of a paused run: rows of 22 px, a code editor's density",
  },
  { what: '.wk-tag', why: 'a tag and the x that takes it off' },
];

export interface Gap {
  gap: number;
  side: 'under' | 'beside';
  a: string;
  b: string;
}

export function gaps([least, purposes]: [number, string[]]): Gap[] {
  const CONTROL = 'button,a.button,input,select,textarea,summary';
  const name = (e: Element) =>
    `${e.tagName.toLowerCase()}${e.classList.length ? `.${[...e.classList].slice(0, 2).join('.')}` : ''} "${(e.textContent || e.getAttribute('aria-label') || e.getAttribute('placeholder') || '').trim().replace(/\s+/g, ' ').slice(0, 32)}"`;
  const seen = (e: Element) => {
    if (e.closest('[hidden],.sr-only,.visually-hidden,details:not([open]) > :not(summary)'))
      return false;
    const s = getComputedStyle(e);
    return s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0';
  };
  /** What stays in place while the page scrolls under it: a bar, a dialog. */
  const layer = (e: Element) => {
    for (let p: Element | null = e; p; p = p.parentElement)
      if (['fixed', 'sticky'].includes(getComputedStyle(p).position)) return p;
    return null;
  };
  /** The part of a rectangle that shows: text cut with an ellipsis ends at its box. */
  const shown = (e: Element, r: DOMRect) => {
    let [left, top, right, bottom] = [r.left, r.top, r.right, r.bottom];
    for (let p: Element | null = e; p && p !== document.body; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (s.overflowX === 'visible' && s.overflowY === 'visible') continue;
      const c = p.getBoundingClientRect();
      if (s.overflowX !== 'visible')
        [left, right] = [Math.max(left, c.left), Math.min(right, c.right)];
      if (s.overflowY !== 'visible')
        [top, bottom] = [Math.max(top, c.top), Math.min(bottom, c.bottom)];
    }
    return new DOMRect(left, top, Math.max(0, right - left), Math.max(0, bottom - top));
  };
  interface Item {
    e: Element;
    r: DOMRect;
    kind: 'control' | 'text' | 'box';
  }
  const items: Item[] = [];
  for (const e of document.querySelectorAll('main *')) {
    if (!seen(e)) continue;
    const r = shown(e, e.getBoundingClientRect());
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
      const t = shown(e, range.getBoundingClientRect());
      if (t.width > 3 && t.height > 6) items.push({ e, r: t, kind: 'text' });
    }
  }
  const layers = new Map(items.map((i) => [i, layer(i.e)]));
  const together = (a: Element, b: Element) =>
    purposes.some((p) => {
      for (let one = a.closest(p); one; one = one.parentElement?.closest(p) ?? null)
        if (one.contains(b)) return true;
      return false;
    });
  const out: Gap[] = [];
  const done = new Set<string>();
  for (const a of items) {
    if (a.kind !== 'control') continue;
    // A press that is a word of a sentence stands among its words, as a link does.
    const sentence = a.e.matches('button.link') ? a.e.closest('p,li,dd') : null;
    for (const b of items) {
      if (a === b || a.e.contains(b.e) || (b.kind !== 'text' && b.e.contains(a.e))) continue;
      const wide = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
      const tall = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
      const down = Math.max(b.r.top - a.r.bottom, a.r.top - b.r.bottom);
      const across = Math.max(b.r.left - a.r.right, a.r.left - b.r.right);
      let side: Gap['side'] | undefined;
      let gap = 0;
      if (wide > 6 && down >= -2 && down < least) [side, gap] = ['under', down];
      else if (tall > 6 && across >= -2 && across < least) [side, gap] = ['beside', across];
      if (!side) continue;
      if (layers.get(a) !== layers.get(b) || together(a.e, b.e)) continue;
      if (b.kind === 'text' && sentence?.contains(b.e)) continue;
      // A box or a radio with its own label, a field inside its frame.
      if (a.e.closest('label')?.contains(b.e)) continue;
      const key = [name(a.e), name(b.e)].sort().join('|');
      if (done.has(key)) continue;
      done.add(key);
      out.push({ gap: Math.round(gap * 10) / 10, side, a: name(a.e), b: `${b.kind} ${name(b.e)}` });
    }
  }
  return out;
}
