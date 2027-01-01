// The same file serves both sites (ansible-flow-designer, ansible-flow-server): change both. Draws the page as a run: one wire from the start button through every step to the end, with the
// hosts going down it as the visitor scrolls. One host leaves by a fail port (data-fail), and an
// approval (data-gate) holds all of them until the visitor decides. Nothing here is needed to read
// the page, and nothing is sent or stored.
(() => {
  const flow = document.getElementById('flow');
  const start = flow?.querySelector('.hero .start');
  if (!flow || !start) return;
  const NS = 'http://www.w3.org/2000/svg';
  const still = matchMedia('(prefers-reduced-motion: reduce)');
  const pills = [...flow.querySelectorAll('main .pill[data-on-wire]')];
  const failFrom = flow.querySelector('[data-fail-from]');
  const failTo = flow.querySelector('[data-fail-to]');
  const gate = flow.querySelector('[data-gate]');
  const names = (flow.dataset.hosts ?? '').split(' ').filter(Boolean);
  const failing = flow.dataset.failing;
  let decision = gate ? 'waiting' : 'approved';

  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', 'wire');
  svg.setAttribute('aria-hidden', 'true');
  const make = (cls) => {
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('class', cls);
    svg.append(p);
    return p;
  };
  const pend = make('w-pend');
  const fail = make('w-fail');
  const done = make('w-done');
  const top = make('w-hero');
  flow.prepend(svg);
  const hosts = names.map((name) => {
    const el = document.createElement('span');
    el.className = 'host';
    el.textContent = name;
    el.setAttribute('aria-hidden', 'true');
    flow.append(el);
    return { name, el };
  });

  let total = 0;
  let heroEnd = 0;
  let pin = 0;
  let marks = [];
  let gateAt = Number.POSITIVE_INFINITY;
  let failAt = Number.POSITIVE_INFINITY;
  let failLength = 0;

  const box = (el) => {
    const f = flow.getBoundingClientRect();
    const b = el.getBoundingClientRect();
    return { l: b.left - f.left, r: b.right - f.left, t: b.top - f.top, b: b.bottom - f.top };
  };
  /** Down from (x, y) to (x2, y2), with one rounded bend to the side just above the end. */
  const down = (x, y, x2, y2) => {
    if (Math.abs(x - x2) < 2) return `V${y2}`;
    const r = Math.min(16, Math.abs(x2 - x) / 2);
    const s = Math.sign(x2 - x);
    const m = Math.max(y + r, y2 - 44);
    return `V${m - r}Q${x} ${m} ${x + s * r} ${m}H${x2 - s * r}Q${x2} ${m} ${x2} ${m + r}V${y2}`;
  };
  /** The length of the main wire at a height; the wire only ever goes down. */
  const lengthAt = (y) => {
    let a = 0;
    let b = total;
    for (let i = 0; i < 18; i++) {
      const m = (a + b) / 2;
      if (pend.getPointAtLength(m).y < y) a = m;
      else b = m;
    }
    return b;
  };

  function measure() {
    pin = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--pin'));
    const s = box(start);
    heroEnd = box(flow.querySelector('.hero')).b;
    let x = s.l + pin;
    let y = s.b - 8;
    let d = `M${x} ${y}`;
    const ends = [];
    for (const p of pills) {
      const b = box(p);
      d += down(x, y, b.l + pin, b.t + 8);
      x = b.l + pin;
      y = b.b - 8;
      ends.push({ p, y: b.t + 8 });
      if (p !== pills.at(-1)) d += `V${y}`;
    }
    pend.setAttribute('d', d);
    done.setAttribute('d', d);
    total = pend.getTotalLength();
    marks = ends.map(({ p, y: at }) => ({ p, at: lengthAt(at) }));
    top.setAttribute('d', `M${s.l + pin} ${s.b - 8}V${heroEnd}`);
    gateAt = gate ? (marks.find((m) => m.p === gate)?.at ?? 0) : Number.POSITIVE_INFINITY;

    if (failFrom && failTo && (!gate || decision === 'rejected')) {
      const a = box(failFrom);
      const b = box(failTo);
      const mid = (a.t + a.b) / 2;
      // From the port to the right and down; where the end is under the step, straight down.
      const fx = b.l + Math.min(90, (b.r - b.l) / 2);
      fail.setAttribute(
        'd',
        fx > a.r + 20
          ? `M${a.r} ${mid}H${fx - 16}Q${fx} ${mid} ${fx} ${mid + 16}V${b.t}`
          : `M${Math.min(fx, a.r - 30)} ${a.b - 4}V${b.t}`,
      );
      failLength = fail.getTotalLength();
      failAt = marks.find((m) => m.p === failFrom)?.at ?? 0;
    } else {
      fail.setAttribute('d', '');
      failLength = 0;
      failAt = Number.POSITIVE_INFINITY;
    }
    place();
  }

  /** Where the run is: what has run, and each host on its wire. */
  function place() {
    const doc = document.documentElement;
    const room = doc.scrollHeight - innerHeight;
    const near = room > 0 ? Math.min(1, scrollY / room) : 1;
    // The line the hosts follow: the middle of the window, and the very end at the page's end.
    const eye = scrollY + innerHeight * (0.45 + 0.5 * near ** 6) - flow.offsetTop;
    const open = decision === 'approved';
    let at = still.matches ? total : lengthAt(eye);
    if (!open) at = Math.min(at, gateAt);
    done.style.strokeDasharray = `${at} ${total + 10}`;
    for (const m of marks) m.p.classList.toggle('ran', at >= m.at - 1 && (open || m.p !== gate));
    const small = innerWidth <= 860;
    hosts.forEach(({ name, el }, i) => {
      const gap = (small ? 20 : 32) * i;
      const held = !open && at >= gateAt - 1;
      let p = pend.getPointAtLength(Math.max(0, at - gap - (held ? 26 : 0)));
      const leaves = name === failing || decision === 'rejected';
      const past = at - failAt;
      const turned = decision === 'rejected' && at >= gateAt - 1;
      const off = leaves && failLength > 0 && (past > 0 || turned);
      let fell = turned;
      if (off && !turned) {
        const run = Math.max(
          0,
          Math.min(failLength, past * 1.6) - gap * (name === failing ? 0 : 1),
        );
        p = fail.getPointAtLength(run);
        fell = run >= failLength;
      }
      // At the end of their way: in a row beside that step, so its words stay readable.
      const parked = !still.matches && (fell || (!off && open && at >= total - 2));
      if (parked) {
        const b = box(fell ? failTo : pills.at(-1));
        const row = fell && !turned ? 0 : names.filter((n) => n !== failing).indexOf(name);
        p = {
          x: b.r + (small ? 18 + row * 20 : 48 + row * (name.length * 6.5 + 26)),
          y: (b.t + b.b) / 2,
        };
      }
      el.classList.toggle('parked', parked);
      el.classList.toggle('failed', off);
      el.classList.toggle('waiting', held && decision === 'waiting');
      el.style.transform = `translate(${p.x}px, ${p.y}px) translate(-50%, -50%)`;
      // Before the run leaves the button there is nothing to see of it.
      el.style.opacity = still.matches || at - gap < 24 ? '0' : '1';
    });
    flow.dataset.run = at >= total - 2 ? 'ended' : 'going';
  }

  let asked = 0;
  const later = (fn) => () => {
    cancelAnimationFrame(asked);
    asked = requestAnimationFrame(fn);
  };
  addEventListener('scroll', later(place), { passive: true });
  addEventListener('resize', later(measure));
  still.addEventListener('change', measure);
  new ResizeObserver(later(measure)).observe(flow);
  document.fonts?.ready.then(measure);
  measure();

  // ---- the approval (server page) ----
  const card = flow.querySelector('.decide');
  if (card) {
    const said = card.querySelector('.said');
    const ends = flow.querySelectorAll('[data-result]');
    const show = (next) => {
      decision = next;
      for (const b of card.querySelectorAll('[data-decide]'))
        b.hidden = (b.dataset.decide === 'waiting') === (next === 'waiting');
      said.textContent = card.dataset[next];
      if (gate?.dataset[next]) gate.textContent = gate.dataset[next];
      for (const e of ends) e.hidden = e.dataset.result !== next;
      if (failTo) failTo.style.visibility = next === 'rejected' ? 'visible' : 'hidden';
      measure();
    };
    card.addEventListener('click', (e) => {
      const b = e.target.closest('[data-decide]');
      if (!b) return;
      show(b.dataset.decide);
      card.querySelector('[data-decide]:not([hidden])')?.focus({ preventScroll: true });
    });
    show('waiting');
  }

  // ---- copy the commands ----
  for (const b of document.querySelectorAll('[data-copy]')) {
    b.addEventListener('click', async () => {
      const text = b.parentElement.querySelector('pre').textContent;
      try {
        await navigator.clipboard.writeText(text);
        b.textContent = 'Copied';
      } catch {
        b.textContent = 'Select and copy';
      }
      setTimeout(() => {
        b.textContent = 'Copy';
      }, 2000);
    });
  }
})();
