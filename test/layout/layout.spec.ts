// AFS-138: the pages at phone, tablet and desktop widths, in the dark and the light theme (the
// two Playwright projects). On each page: nothing scrolls the page sideways, the breadcrumb stays
// on a line or two, no control is off the side of the window, nothing spills out of the page's
// column, and the flow's canvas has room. The checks come from the exploration rig's layout look
// (AFS-127, test/explore/hub.mjs). AFS-154: every page ends at one right edge, and no table cell is
// covered (by a button column that stays in place).
// No control is closer than 4 px to another control, a text or a box it is not part of; what
// touches on purpose is listed, with the reason, in gaps.ts.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Locator, type Page, test } from '@playwright/test';
import { gaps, LEAST, ON_PURPOSE } from './gaps';
import type { Stack } from './stack';

const stack = JSON.parse(process.env.AFS_LAYOUT_STACK ?? '{}') as Omit<Stack, 'stop'>;
const WIDTHS = [390, 768, 1024, 1440] as const;
/** AFS-148: a laptop's short window too, where the canvas lost its height. */
const SIZES = [...WIDTHS.map((w) => [w, w < 768 ? 844 : 900] as const), [1280, 720] as const];
/** AFS_LAYOUT_SHOTS=<folder> keeps a screenshot of every page looked at. */
const shots = process.env.AFS_LAYOUT_SHOTS;

/** What is wrong on the page: what `look` finds, and controls too near to what is around them. */
async function looked(page: Page) {
  const near = await page.evaluate(gaps, [LEAST, ON_PURPOSE.map((p) => p.what)] as [
    number,
    string[],
  ]);
  return [
    ...(await page.evaluate(look)),
    ...near.map((g) => `${g.gap}px ${g.side}: ${g.a} and ${g.b}`),
  ];
}

/** What a person would notice on the page; runs in the page. */
function look() {
  const out: string[] = [];
  const W = window.innerWidth;
  const vis = (e: Element) => {
    const r = e.getBoundingClientRect();
    const s = getComputedStyle(e);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const name = (e: Element) =>
    `${e.tagName.toLowerCase()}${e.classList.length ? `.${[...e.classList].slice(0, 2).join('.')}` : ''} "${(e.textContent || e.getAttribute('aria-label') || e.getAttribute('placeholder') || '').trim().replace(/\s+/g, ' ').slice(0, 40)}"`;
  /** Inside something that scrolls or cuts sideways on purpose (and says so). */
  const contained = (e: Element, upTo: Element | null) => {
    for (let p = e.parentElement; p && p !== upTo; p = p.parentElement) {
      const x = getComputedStyle(p).overflowX;
      if (x === 'auto' || x === 'scroll' || x === 'hidden' || x === 'clip') return p;
    }
    return undefined;
  };

  const sw = document.documentElement.scrollWidth;
  if (sw > W + 1) out.push(`the page scrolls sideways: ${sw}px wide in a ${W}px window`);

  const crumbs = document.querySelector('.bar-crumbs .crumbs');
  // Not `vis`: squeezed to no width is what this looks for.
  if (crumbs && getComputedStyle(crumbs).display !== 'none') {
    const r = crumbs.getBoundingClientRect();
    const line = Number.parseFloat(getComputedStyle(crumbs).lineHeight) || 21;
    if (r.height > line * 2.6 || r.width < 120)
      out.push(`the breadcrumb takes ${Math.round(r.height)}px (${Math.round(r.width)}px wide)`);
  }

  for (const e of document.querySelectorAll(
    'a,button,input,select,textarea,[role=button],[role=tab],summary',
  )) {
    if (!vis(e) || e.classList.contains('skip')) continue;
    const r = e.getBoundingClientRect();
    if (r.right <= W + 1 && r.left >= -1) continue;
    // A box that scrolls sideways (a wide table, with its shade) may hold more than it shows,
    // but a table row's buttons (Launch, Change, Delete, Revoke) must stay in reach.
    const box = contained(e, document.body);
    const action = e.tagName === 'BUTTON' || e.classList.contains('button');
    if (box && !(action && e.closest('table'))) continue;
    out.push(`off the side: ${name(e)} at x=${Math.round(r.left)}..${Math.round(r.right)}`);
  }

  const main = document.querySelector('main');
  if (main) {
    const edge = main.getBoundingClientRect().right;
    const spills = new Set<string>();
    for (const e of main.querySelectorAll('*')) {
      if (spills.size > 5) break;
      if (e.closest('svg') || !vis(e)) continue;
      const r = e.getBoundingClientRect();
      if (r.right > edge + 1 && !contained(e, main)) spills.add(name(e));
    }
    for (const s of spills) out.push(`spills out of the page: ${s}`);
  }

  // AFS-154: one frame. Every page ends where the top bar (its search box) ends, and nothing on it
  // reaches past that edge: a flow, a run's side panel, the files, a box that says not found.
  const bar = document.querySelector('.bar');
  if (main && bar) {
    const inner = (e: Element) =>
      e.getBoundingClientRect().right - (Number.parseFloat(getComputedStyle(e).paddingRight) || 0);
    const frame = inner(bar);
    const page = inner(main);
    if (Math.abs(frame - page) > 1)
      out.push(`the page ends at x=${Math.round(page)}, the top bar at x=${Math.round(frame)}`);
    const past = new Set<string>();
    for (const e of main.querySelectorAll('*')) {
      if (past.size > 5) break;
      if (e.closest('svg') || !vis(e)) continue;
      const r = e.getBoundingClientRect();
      if (r.right > frame + 1 && !contained(e, main))
        past.add(`${name(e)} at x=${Math.round(r.right)}`);
    }
    for (const s of past) out.push(`past the frame's right edge (x=${Math.round(frame)}): ${s}`);
  }

  // AFS-154: no table cell lies under another: a button column that stays in place (sticky)
  // covered the values beside it on a phone.
  const covered = new Set<string>();
  for (const row of document.querySelectorAll('main tr')) {
    const cells = [...row.children].filter(vis);
    for (const held of cells.filter((c) => getComputedStyle(c).position === 'sticky')) {
      const a = held.getBoundingClientRect();
      for (const c of cells) {
        if (c === held) continue;
        const b = c.getBoundingClientRect();
        const wide = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const tall = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (wide > 2 && tall > 2) covered.add(`${name(c)} lies under ${name(held)}`);
      }
    }
  }
  // And what is in sight: a point inside each cell shows that cell, not something over it.
  for (const c of document.querySelectorAll('main td')) {
    if (covered.size > 5 || !vis(c)) continue;
    // A cell inside a closed fold (a details not opened) is laid out but not shown: what is
    // drawn where it would be is not over it. Seen once a page opened scrolled to a section
    // (AFS-401), which brings such a fold into the window.
    if (c.checkVisibility?.() === false) continue;
    const r = c.getBoundingClientRect();
    const x = r.left + Math.min(r.width / 2, 12);
    const y = r.top + r.height / 2;
    if (x < 0 || x > W || y < 0 || y > window.innerHeight) continue;
    const box = contained(c, document.body)?.getBoundingClientRect();
    if (box && (x < box.left || x > box.right)) continue;
    const hit = document.elementFromPoint(x, y);
    if (hit && !c.contains(hit) && !hit.contains(c))
      covered.add(`${name(c)} lies under ${name(hit)}`);
  }
  for (const s of covered) out.push(`a table cell is covered: ${s}`);

  // AFS-162: what cannot be undone sits in a box with a border all round, in the theme's red.
  for (const z of document.querySelectorAll('main .danger-zone')) {
    const s = getComputedStyle(z);
    const sides = [s.borderTopWidth, s.borderRightWidth, s.borderBottomWidth, s.borderLeftWidth];
    if (sides.some((w) => Number.parseFloat(w) < 1))
      out.push(`a danger zone without its border: ${name(z)}`);
    const h = z.querySelector('h2');
    if (h && getComputedStyle(h).color !== s.borderTopColor)
      out.push(`a danger zone's title is not in its border's red: ${name(z)}`);
  }

  // AFS-289: what is cut where it should show whole: a badge in a table cell ("refused 401" in the
  // audit log's Result), the name at the foot of the menu.
  for (const b of document.querySelectorAll('main td .badge')) {
    if (!vis(b)) continue;
    const cell = b.closest('td') as Element;
    const edge =
      cell.getBoundingClientRect().right -
      (Number.parseFloat(getComputedStyle(cell).paddingRight) || 0);
    if (b.getBoundingClientRect().right > edge + 1 || b.scrollWidth > b.clientWidth + 1)
      out.push(`a badge is cut: ${name(b)}`);
  }
  // AFS-305: a column of a table that keeps its columns' widths (table-layout: fixed) is not
  // squeezed to a few letters by the others (the audit log's What read "s…" at 768 and 1024).
  for (const th of document.querySelectorAll('main table thead th')) {
    if (!vis(th)) continue;
    const table = th.closest('table') as Element;
    // On a phone the rows stack and the headings are for screen readers only.
    const t = getComputedStyle(table);
    if (t.tableLayout !== 'fixed' || t.display !== 'table') continue;
    const w = th.getBoundingClientRect().width;
    if (w < 80) out.push(`a column is squeezed to ${Math.round(w)}px: ${name(th)}`);
  }
  // AFS-307: an audit entry's detail keeps room for its words beside All of it (it read "la…").
  for (const f of document.querySelectorAll('main .audit-table .audit-facts')) {
    if (!vis(f) || !(f.textContent ?? '').trim()) continue;
    const w = f.getBoundingClientRect().width;
    if (w < 60) out.push(`an audit detail is squeezed to ${Math.round(w)}px: ${name(f)}`);
  }
  // AFS-305: a short label beside its control stays on one line (the certificate's "Or a file:"
  // broke letter by letter at 390).
  for (const l of document.querySelectorAll('main label.inline')) {
    if (!vis(l)) continue;
    const words = [l, ...l.children].flatMap((e) =>
      [...e.childNodes].filter((n) => n.nodeType === 3 && (n.textContent ?? '').trim()),
    );
    for (const t of words) {
      const text = (t.textContent ?? '').trim();
      if (text.length > 24 || text.includes(' ') === false) continue;
      const range = document.createRange();
      range.selectNodeContents(t);
      const line = Number.parseFloat(getComputedStyle(t.parentElement as Element).lineHeight) || 20;
      if (range.getBoundingClientRect().height > line * 1.6) out.push(`a label breaks: ${name(l)}`);
    }
  }
  // AFS-359 R1E4-2: a scenario's row keeps room for what its hosts did (it read "2 of 2 at done"
  // a letter a line beside the menu at 1024 to 1180).
  for (const c of document.querySelectorAll('main .scenario-row > *')) {
    if (!vis(c) || !(c.textContent ?? '').trim()) continue;
    const w = c.getBoundingClientRect().width;
    if (w < 80) out.push(`a scenario's column is squeezed to ${Math.round(w)}px: ${name(c)}`);
  }
  for (const n of document.querySelectorAll('.side-end .menu-name')) {
    if (vis(n) && n.scrollWidth > n.clientWidth + 1)
      out.push(`the name at the foot of the menu is cut: ${name(n)}`);
  }
  // AFS-289: a setting's name in the guide stays on one line (it broke as AFS_EE_IMA / GE).
  for (const c of document.querySelectorAll('main .guide td:first-child code')) {
    if (!vis(c) || !/^AFS_\w+$/.test(c.textContent ?? '')) continue;
    const line = Number.parseFloat(getComputedStyle(c).lineHeight) || 20;
    if (c.getBoundingClientRect().height > line * 1.5)
      out.push(`a setting's name breaks: ${name(c)}`);
  }
  return [...new Set(out)];
}

for (const [width, height] of SIZES)
  for (const [name, path] of Object.entries(stack.pages ?? {}))
    test(`${name} at ${width}px${height === 720 ? ` x ${height}` : ''}`, async ({ page }, info) => {
      await page.setViewportSize({ width, height });
      await page.goto(stack.base + path);
      await expect(page.locator('main h1').first()).toBeVisible({ timeout: 45_000 });
      // AFS-165: the draft open (the frame is the draft's from then on).
      if (name === 'flowEdit')
        await expect(page.getByRole('button', { name: 'Stop editing' })).toBeVisible({
          timeout: 45_000,
        });
      // The flow's canvas in the designer's frame: the room its panels leave it.
      const canvas = page.frameLocator('iframe.flow-frame').locator('.afd-center');
      // Attached, not visible: squeezed to no width is what is looked for.
      if (name.startsWith('flow')) await expect(canvas).toBeAttached({ timeout: 45_000 });
      // AFS-201: the action's Values come after its configuration and the access are read: the
      // fields that change them are looked at too.
      if (name === 'actionEdit')
        await expect(page.locator('.action-values .actions')).toBeVisible({ timeout: 45_000 });
      // AFS-215: the action's form picks its hosts from a list: looked at once it is read.
      if (name === 'action' || name === 'actionLink')
        await expect(page.locator('.host-picker .picker-list button').first()).toBeVisible({
          timeout: 45_000,
        });
      // AFS-337: the targets editor with its workers listed open, the queue's rows, and the
      // targets of a queued run: each looked at once read.
      if (name === 'launchSettings') {
        await expect(page.locator('.tg-row').first()).toBeVisible({ timeout: 45_000 });
        await page.locator('.tg-workers summary').click();
        await expect(page.locator('.tg-workers table')).toBeVisible({ timeout: 45_000 });
      }
      if (name === 'queue')
        await expect(page.locator('[data-queued]').first()).toBeVisible({ timeout: 45_000 });
      if (name === 'targetsRun')
        await expect(page.locator('[data-run-targets]').first()).toBeAttached({ timeout: 45_000 });
      // Lists and chips that come after the first answer.
      await page.waitForTimeout(600);
      if (shots) {
        mkdirSync(shots, { recursive: true });
        await page.screenshot({
          path: join(shots, `${info.project.name}-${width}x${height}-${name}.png`),
          fullPage: true,
        });
      }
      const found = await looked(page);
      if (name.startsWith('flow')) {
        const frame = await page.locator('iframe.flow-frame').boundingBox();
        const box = await canvas.boundingBox();
        const room = box?.width ?? 0;
        if (frame && room < Math.min(frame.width * 0.6, 600))
          found.push(
            `the canvas is ${Math.round(room)}px wide in a ${Math.round(frame.width)}px frame`,
          );
        // AFS-148: the side panel beside the canvas or folded, not under it (170 to 300px left).
        const tall = box?.height ?? 0;
        if (frame && tall < frame.height * 0.7)
          found.push(
            `the canvas is ${Math.round(tall)}px tall in a ${Math.round(frame.height)}px frame`,
          );
      }
      // AFS-195: a flow's page fits the window from tablet width up: it does not scroll a few
      // pixels because the breadcrumb took a third line.
      if ((name === 'flow' || name === 'flowDeep') && width >= 768) {
        const over = await page.evaluate(
          () => document.documentElement.scrollHeight - window.innerHeight,
        );
        if (over > 1) found.push(`the flow's page scrolls ${over}px down`);
      }
      // AFS-305: Home in one column puts Running now above Latest runs, not under it.
      if (name === 'home') {
        const running = await page.locator('#running').boundingBox();
        const recent = await page.locator('#recent').boundingBox();
        if (running && recent && running.x < recent.x + 1 && running.y > recent.y)
          found.push('Running now is under Latest runs');
      }
      // AFS-165: editing, the canvas is right under the head: no lines of text between. AFS-186:
      // who is here is a line in the head, so someone coming or going never moves the canvas.
      if (name === 'flowEdit') {
        const head = await page.locator('main .page-head').first().boundingBox();
        const together = await page.getByRole('region', { name: 'Editing together' }).boundingBox();
        const frame = await page.locator('iframe.flow-frame').boundingBox();
        const gap = head && frame ? frame.y - (head.y + head.height) : 0;
        if (gap > 32)
          found.push(`editing, the canvas starts ${Math.round(gap)}px under what is over it`);
        if (
          !together ||
          !head ||
          together.y < head.y - 1 ||
          together.y + together.height > head.y + head.height + 1
        )
          found.push('editing, the line of who is here is not in the head');
      }
      // AFS-199: the API reference fills its frame, and nothing in the frame scrolls sideways.
      if (name === 'apiDocs') {
        const frame = page.frameLocator('iframe.api-frame');
        await expect(frame.getByRole('heading', { name: 'Ansible Flow Server API' })).toBeVisible({
          timeout: 45_000,
        });
        const box = await page.locator('iframe.api-frame').boundingBox();
        if (!box || box.height < 300)
          found.push(`the API reference's frame is ${Math.round(box?.height ?? 0)}px tall`);
        const inside = await frame
          .locator('html')
          .evaluate((e) => [e.scrollWidth, e.clientWidth] as const);
        if (inside[0] > inside[1] + 1)
          found.push(`the API reference scrolls sideways: ${inside[0]}px in ${inside[1]}px`);
      }
      // AFS-169 (AFS-161): an environment's Save and Build stay in sight while its spec is on the
      // screen, however long the spec.
      if (name === 'environment') {
        const bar = await page.evaluate(() => {
          const actions = document.querySelector('.env-spec .form > .actions');
          const form = actions?.parentElement;
          if (!actions || !form) return 'no Save and Build bar';
          const a = actions.getBoundingClientRect();
          if (
            form.getBoundingClientRect().top < window.innerHeight &&
            a.bottom > window.innerHeight + 1
          )
            return `Save and Build are below the window (bottom at ${Math.round(a.bottom)}px in ${window.innerHeight}px)`;
          return getComputedStyle(actions).position === 'sticky'
            ? ''
            : 'Save and Build do not stay';
        });
        if (bar) found.push(bar);
        // AFS-307: a field reached by Tab is scrolled clear of that bar, not left under it.
        const fields = page.locator('.env-spec .form textarea');
        for (let i = 0; i < (await fields.count()); i++) {
          await fields.nth(i).focus();
          const under = await page.evaluate(() => {
            const at = document.activeElement as HTMLElement;
            const bar = document.querySelector('.env-spec .form > .actions') as HTMLElement;
            const a = at.getBoundingClientRect();
            const b = bar.getBoundingClientRect();
            return a.bottom > b.top + 1 && a.top < b.bottom - 1
              ? `a focused field is under Save and Build: ${at.getAttribute('aria-label') ?? at.id}`
              : '';
          });
          if (under) found.push(under);
        }
        await page.evaluate(() => window.scrollTo(0, 0));
      }
      // AFS-250, AFS-265: a debug run's reason (the status line) and toolbar are in sight without
      // scrolling. On a phone the workbench is tabs (Flow · Debug · Console); from tablet width up
      // the side bar is left of the canvas and the only tabs are the bottom panel's.
      if (name === 'debugRun') {
        const reason = await page.locator('[data-debug-reason]').boundingBox();
        const stop = await page.locator('[data-debugger] [data-step-command="stop"]').boundingBox();
        if (!reason || !stop || stop.y + stop.height > height)
          found.push(
            `the debug toolbar or status line is not in the window: ${JSON.stringify(stop)}`,
          );
        const stopLook = await stopFill(page.locator('[data-debugger] [data-step-command="stop"]'));
        if (stopLook) found.push(`the debug toolbar's Stop ${stopLook}`);
        const tabs = await page.getByRole('tablist').count();
        const panelTabs = await page.locator('.wb-panel [role="tablist"]').count();
        if (width <= 860 && tabs < 1) found.push('no Flow · Debug · Console tabs');
        if (width > 860 && tabs !== panelTabs)
          found.push(`tabs other than the panel's at ${width}px`);
        if (width > 860) {
          const frame = await page.locator('iframe.flow-frame').boundingBox();
          const side = await page.locator('.wb-side').boundingBox();
          if (!frame || (side && side.x > frame.x))
            found.push('the side bar is not left of the canvas');
        }
      }
      if (name === 'debugRun' || name === 'pausedRun') {
        // AFS-619: a step-by-step run has the same toolbar: Continue is its filled button.
        const go = page.locator('[data-debugger] [data-step-command="continue"]');
        await expect(go).toBeVisible({ timeout: 45_000 });
        const fills = await page
          .locator('[data-debugger] button')
          .evaluateAll((all) => all.map((b) => getComputedStyle(b).backgroundColor));
        const clear = 'rgba(0, 0, 0, 0)';
        if (fills[0] === clear || fills.slice(1, -1).some((fill) => fill !== clear))
          found.push(`Continue and Stop are not the only filled buttons: ${fills.join(' · ')}`);
        if (width > 860) {
          // AFS-286: the floating debug toolbar covers no step, and none of the canvas's top bar
          // controls (it sits in that bar's row, between its flow chip and its menu).
          const bar = await page.locator('[data-debug-float]').boundingBox();
          const canvas = page.frameLocator('iframe.flow-frame');
          await expect(canvas.locator('.react-flow__node').first()).toBeVisible({
            timeout: 45_000,
          });
          const under = [
            ...(await canvas.locator('.react-flow__node').all()),
            ...(await canvas.locator('.afd-topbar :is(button, a, .afd-chip)').all()),
          ];
          for (const item of under) {
            const box = await item.boundingBox();
            if (
              bar &&
              box &&
              box.width > 0 &&
              bar.x < box.x + box.width &&
              box.x < bar.x + bar.width &&
              bar.y < box.y + box.height &&
              box.y < bar.y + bar.height
            )
              found.push(
                `the debug toolbar lies over ${(await item.textContent())?.trim().slice(0, 30) || 'a control'} on the canvas`,
              );
          }
          if (!bar) found.push('no floating debug toolbar');
        }
      }
      expect(found, `${path} at ${width}px`).toEqual([]);
    });

// AFS-292: a run's workbench fills the window under the page's header, no more: the page does not
// scroll down, and the status line (the only place a pause reason is said) is whole in the window,
// a laptop's 1024 x 768 too. A debug run paused at a failure, one that ended, and the paused one
// in place on the flow's page.
const RUN_SIZES = [
  [1440, 900],
  [1280, 720],
  [1024, 768],
  [1024, 900],
] as const;
for (const [width, height] of RUN_SIZES)
  for (const name of ['debugRun', 'debugEnded', 'flowDebug', 'pausedRun', 'flowSteps'] as const)
    test(`${name}: the workbench fits the window at ${width} x ${height}`, async ({ page }) => {
      const inPlace = name === 'flowDebug' || name === 'flowSteps';
      const path = stack.pages?.[inPlace ? 'flow' : name];
      expect(path, `the stack has a ${name} page`).toBeTruthy();
      await page.setViewportSize({ width, height });
      await page.goto(stack.base + path);
      await expect(page.locator('main h1').first()).toBeVisible({ timeout: 45_000 });
      if (inPlace) {
        // The flow's page shows its newest run; the canvas is asked for the paused run, as its run
        // list does, and the page opens its workbench in place.
        await expect(page.frameLocator('iframe.flow-frame').locator('.afd-center')).toBeAttached({
          timeout: 45_000,
        });
        const paused = name === 'flowSteps' ? stack.pages?.pausedRun : stack.pages?.debugRun;
        const id = paused?.split('/').at(-1);
        await page.waitForTimeout(1500);
        await page.evaluate((run) => {
          const frame = document.querySelector<HTMLIFrameElement>('iframe.flow-frame');
          frame?.contentWindow?.postMessage({ type: 'afs-show-run', id: run }, location.origin);
        }, id);
      }
      const status = page.locator('[data-debug-status]');
      await expect(status).toBeVisible({ timeout: 45_000 });
      // Lines that come after the first answer (how the hosts went).
      await page.waitForTimeout(600);
      const found: string[] = [];
      const over = await page.evaluate(
        () => document.documentElement.scrollHeight - window.innerHeight,
      );
      if (over > 1) found.push(`the page scrolls ${over}px down`);
      const box = await status.boundingBox();
      if (!box || box.y < 0 || box.y + box.height > height + 0.5)
        found.push(
          `the status line is not whole in the window: ${JSON.stringify(box)} in ${height}px`,
        );
      // Exactly: no empty band under the status line either.
      else if (box.y + box.height < height - 2)
        found.push(
          `the status line ends ${Math.round(height - box.y - box.height)}px above the window's bottom`,
        );
      // AFS-304: the side bar (open at the pause) is beside the canvas and the panel, never over
      // them (at 1024 x 768 it hid the paused step and the panel's tabs), and the canvas keeps
      // most of the room.
      const side = await page.locator('.wb-side').boundingBox();
      const canvasBox = await page.locator('.wb-canvas').boundingBox();
      const tabs = await page.locator('.wb-panel [role="tablist"]').boundingBox();
      const overlaps = (a: typeof side, b: typeof side) =>
        !!a &&
        !!b &&
        a.x + a.width > b.x + 1 &&
        b.x + b.width > a.x + 1 &&
        a.y + a.height > b.y + 1 &&
        b.y + b.height > a.y + 1;
      if (overlaps(side, canvasBox)) found.push('the side bar lies over the canvas');
      if (overlaps(side, tabs)) found.push("the side bar lies over the panel's tabs");
      const bench = await page.locator('[data-workbench]').boundingBox();
      if (canvasBox && bench && canvasBox.width < bench.width * 0.55)
        found.push(
          `the canvas is ${Math.round(canvasBox.width)}px wide in a ${Math.round(bench.width)}px workbench`,
        );
      // AFS-369: a step's run line ("3 hosts · 1 failed · ran <1 s, waited 5 s") wraps in the
      // step; it was cut to "waited 5…" at 1440.
      const canvas = page.frameLocator('iframe.flow-frame');
      await expect(canvas.locator('.react-flow__node').first()).toBeVisible({ timeout: 45_000 });
      for (const line of await canvas.locator('.afd-node-run').all()) {
        const cut = await line.evaluate((e) => e.scrollWidth > e.clientWidth + 1);
        if (cut) found.push(`a step's run line is cut: ${(await line.textContent())?.trim()}`);
      }
      expect(found, `${name} at ${width} x ${height}`).toEqual([]);
    });

// AFS-618: a run that has said nothing yet, and a flow, leave their room to the canvas: the menu is
// the icon rail and the panel its tab row, until the person opens them; what they chose holds.
for (const [width, height] of [
  [1440, 900],
  [1280, 720],
] as const)
  test(`the canvas has the room of a fresh run and of a flow at ${width} x ${height}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    const share = async () => {
      const box = await page.locator('#wb-canvas').boundingBox();
      return box ? (box.width * box.height) / (width * height) : 0;
    };
    const found: string[] = [];
    for (const [name, least] of [
      ['run', 0.4],
      ['approvalRun', 0.4],
      ['flow', 0.7],
    ] as const) {
      await page.goto(stack.base + stack.pages?.[name]);
      await expect(page.locator('#wb-canvas')).toBeVisible({ timeout: 45_000 });
      await expect(page.locator('.side.rail')).toBeVisible();
      await expect(page.getByRole('button', { name: 'Unfold the menu' })).toBeInViewport({
        ratio: 1,
      });
      await page.waitForTimeout(600);
      const has = await share();
      if (has < least)
        found.push(`${name}: the canvas has ${Math.round(has * 100)}% of the window`);
      const panel = page.locator('#wb-panel');
      const tall = (await panel.count()) ? ((await panel.boundingBox())?.height ?? 0) : 0;
      if (tall > 40) found.push(`${name}: a panel with nothing in it is ${tall}px tall`);
    }
    expect(found).toEqual([]);
    await page.evaluate(() => {
      localStorage.setItem('afs.workbench.panelFolded', '0');
      localStorage.setItem('afs.menu.folded', '0');
    });
    await page.goto(stack.base + stack.pages?.run);
    await expect(page.locator('#wb-panel-terminal')).toBeVisible({ timeout: 45_000 });
    await expect(page.getByRole('button', { name: 'Fold the menu' })).toBeVisible();
  });

// AFS-619: the same key does the same on the page and inside the canvas's frame, once: F8 Continue,
// F10 Step, Shift+F5 Stop, and F5 Continue in a debug run only. The frame keeps some of them to
// itself and hands others over: a key handled by both would step a run twice.
for (const name of ['pausedRun', 'debugRun'] as const)
  test(`${name}: each key sends one command, on the page and in the canvas`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    const sent: string[] = [];
    // Refused: the run stays paused, for the next key and for the other tests.
    await page.route('**/step', async (route) => {
      sent.push(JSON.parse(route.request().postData() ?? '{}').command);
      await route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'conflict', message: 'Not now' }),
      });
    });
    await page.goto(stack.base + stack.pages?.[name]);
    await expect(page.locator('[data-debug-float]')).toBeVisible({ timeout: 45_000 });
    const canvas = page.frameLocator('iframe.flow-frame');
    await expect(canvas.locator('.react-flow__node').first()).toBeVisible({ timeout: 45_000 });
    await page.waitForTimeout(600);
    const said: Record<string, string[]> = {};
    for (const where of ['page', 'canvas'] as const)
      for (const key of ['F8', 'F10', 'Shift+F5', ...(name === 'debugRun' ? ['F5'] : [])]) {
        sent.length = 0;
        if (where === 'canvas')
          await canvas.locator('.react-flow__pane').click({ position: { x: 5, y: 80 } });
        else await page.locator('main h1').first().click();
        await page.keyboard.press(key);
        await page.waitForTimeout(700);
        said[`${where} ${key}`] = [...sent];
      }
    const each = { F8: ['continue'], F10: ['step'], 'Shift+F5': ['stop'], F5: ['continue'] };
    for (const [pressed, commands] of Object.entries(said))
      expect(commands, pressed).toEqual(each[pressed.split(' ')[1] as keyof typeof each]);
  });

// AFS-304: on a phone the flow's page scrolls (its head is tall), but a debug run's status line in
// place there is in the window as the page opens, not below the fold.
test('flowDebug at 390 x 844: the status line is in the window', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(stack.base + stack.pages?.flow);
  await expect(page.locator('main h1').first()).toBeVisible({ timeout: 45_000 });
  await expect(page.frameLocator('iframe.flow-frame').locator('.afd-center')).toBeAttached({
    timeout: 45_000,
  });
  const id = stack.pages?.debugRun?.split('/').at(-1);
  await page.waitForTimeout(1500);
  await page.evaluate((run) => {
    const frame = document.querySelector<HTMLIFrameElement>('iframe.flow-frame');
    frame?.contentWindow?.postMessage({ type: 'afs-show-run', id: run }, location.origin);
  }, id);
  const status = page.locator('[data-debug-status]');
  await expect(status).toBeVisible({ timeout: 45_000 });
  await page.waitForTimeout(600);
  const box = await status.boundingBox();
  expect(
    !!box && box.y >= 0 && box.y + box.height <= 844 + 0.5,
    `the status line at ${JSON.stringify(box)} in an 844px window`,
  ).toBe(true);
});

// AFS-365 R2E4-1: a paused debug run's page on a phone: the status line (the only place the pause
// reason is said) is whole in the window as the page opens, and the Debug side bar is not a box
// that scrolls inside the scrolling page (it half hid the last pause point).
test('debugRun at 390 x 844: the status line is in the window, the side bar not a scroll box', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(stack.base + stack.pages?.debugRun);
  await expect(page.locator('main h1').first()).toBeVisible({ timeout: 45_000 });
  await page.getByRole('tab', { name: 'Debug' }).click();
  const status = page.locator('[data-debug-status]');
  await expect(status).toBeVisible({ timeout: 45_000 });
  await expect(page.locator('[data-debug-hosts]')).toBeVisible({ timeout: 45_000 });
  await page.waitForTimeout(600);
  const found: string[] = [];
  const box = await status.boundingBox();
  if (!box || box.y < 0 || box.y + box.height > 844 + 0.5)
    found.push(`the status line at ${JSON.stringify(box)} in an 844px window`);
  const inner = await page
    .locator('.wb-side')
    .evaluate((side) => side.scrollHeight - side.clientHeight);
  if (inner > 1) found.push(`the side bar scrolls ${inner}px inside the page`);
  // At the page's end, the last thing in the side bar is above the status line.
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.waitForTimeout(300);
  const last = await page.locator('.wb-side-body:not([hidden]) > :last-child').boundingBox();
  const after = await status.boundingBox();
  if (!last || !after || last.y + last.height > after.y + 1)
    found.push(`the side bar ends under the status line: ${JSON.stringify([last, after])}`);
  // AFS-369: and the status line ends at the window's bottom, with no empty band under it.
  if (after && after.y + after.height < 844 - 2)
    found.push(
      `scrolled to the end, the status line ends ${Math.round(844 - after.y - after.height)}px above the window's bottom`,
    );
  // AFS-369: the canvas's scenario chip has the bar's width on a phone (the page's toolbar does
  // not float over the canvas there): it was cut to "Scenari…" with room left.
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.getByRole('tab', { name: 'Flow' }).click();
  const chip = page.frameLocator('iframe.flow-frame').locator('.afd-scenario-chip');
  await expect(chip).toBeVisible({ timeout: 45_000 });
  const chipCut = await chip.evaluate((e) =>
    [e, ...e.querySelectorAll('*')].some((x) => x.scrollWidth > x.clientWidth + 1),
  );
  if (chipCut) found.push(`the scenario chip is cut: ${(await chip.textContent())?.trim()}`);
  expect(found).toEqual([]);
});

// AFS-312: a run that goes (here a real run waiting at an approval) can be stopped on a phone: its
// AFS-395: a summary is the flow's own Markdown or HTML: a table wider than a phone scrolls
// inside the summary's box, on the Approvals page and on the run's page, and the page does not.
for (const where of ['approvals', 'run'] as const) {
  test(`an approval's summary at 390 x 844 (${where}): a wide table scrolls in its box`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(stack.base + (where === 'run' ? stack.pages?.approvalRun : '/approvals'));
    // A phone's run page keeps the approvals under Details.
    if (where === 'run')
      await page.getByRole('tab', { name: 'Details' }).click({ timeout: 45_000 });
    // AFS-421: the message is rendered the same way, above it: the summary is the box with the table.
    const box = page
      .locator('.summary-text')
      .filter({ has: page.locator('table') })
      .first();
    await expect(box.locator('table')).toBeVisible({ timeout: 45_000 });
    await expect(box.locator('strong').first()).toHaveText('2 hosts');
    const m = await box.evaluate((e) => ({
      inner: e.scrollWidth,
      own: e.clientWidth,
      right: e.getBoundingClientRect().right,
      page: document.documentElement.scrollWidth,
    }));
    expect(m.inner, 'the table is wider than the box').toBeGreaterThan(m.own);
    expect(m.right, 'the box ends inside the window').toBeLessThanOrEqual(390.5);
    expect(m.page, 'the page does not scroll sideways').toBeLessThanOrEqual(390);
  });
}

// AFS-617: the answer to an approval is in the window while its evidence (a long host table, long
// names) is read: at the bottom edge of the page's scroll or of the run page's side bar. What is
// reached by Tab on the way down is not under it.
for (const [width, height] of [
  [1024, 768],
  [1280, 720],
  [1440, 900],
] as const)
  for (const where of ['approvals', 'run'] as const)
    test(`Approve and Reject are in sight at ${width} x ${height} (${where})`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      if (where === 'approvals')
        // Two of them: the second card's answer comes with the second card.
        await page.route('**/api/v2/approvals*', async (route) => {
          const answer = await route.fetch();
          const list = (await answer.json()) as { gate: { id: string } }[];
          const again = list.map((a) => ({ ...a, gate: { ...a.gate, id: `${a.gate.id}-2` } }));
          await route.fulfill({ response: answer, json: [...list, ...again] });
        });
      await page.goto(stack.base + (where === 'run' ? stack.pages?.approvalRun : '/approvals'));
      const card = page.locator('.decision').first();
      const answers = card.locator('.decide .actions button');
      await expect(answers).toHaveCount(2, { timeout: 45_000 });
      await expect(card.locator('table').first()).toBeVisible();
      for (const button of await answers.all()) await expect(button).toBeInViewport({ ratio: 1 });
      if (where === 'approvals')
        await expect(
          page
            .locator('.decision')
            .nth(1)
            .getByRole('button', { name: /^Approve/ }),
        ).not.toBeInViewport();
      // By Tab through the card: the evidence, the comment, then the decision, each in sight.
      const order: string[] = [];
      await card.locator('a, button, textarea').first().focus();
      for (let i = 0; i < 40; i++) {
        const at = await card.evaluate((box) => {
          const e = document.activeElement;
          const bar = box.querySelector('.decide .actions');
          if (!e || !bar || !box.contains(e)) return undefined;
          const a = e.getBoundingClientRect();
          const b = bar.getBoundingClientRect();
          return {
            what: bar.contains(e) ? 'decision' : e.tagName === 'TEXTAREA' ? 'comment' : 'evidence',
            under: !bar.contains(e) && a.bottom > b.top + 1 && a.top < b.bottom - 1,
            name: e.textContent?.trim() || e.tagName,
          };
        });
        if (!at) break;
        expect(at.under, `${at.name} is under the answer`).toBe(false);
        if (order.at(-1) !== at.what) order.push(at.what);
        await page.keyboard.press('Tab');
      }
      expect(order.slice(-2)).toEqual(['comment', 'decision']);
      expect(order.filter((o) => o === 'decision')).toHaveLength(1);
    });

/**
 * AFS-418: Stop ends the run, so it is filled red and its label or icon is readable on it (4.5:1).
 * Says what is wrong, or ''.
 */
async function stopFill(stop: Locator): Promise<string> {
  return stop.evaluate((e) => {
    const rgb = (c: string) => (c.match(/[\d.]+/g) ?? []).map(Number);
    const lum = ([r = 0, g = 0, b = 0]: number[]) =>
      [r, g, b]
        .map((v) => v / 255)
        .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
        .reduce((sum, v, i) => sum + v * ([0.2126, 0.7152, 0.0722][i] ?? 0), 0);
    const style = getComputedStyle(e);
    const fill = rgb(style.backgroundColor);
    const [r = 0, g = 0, b = 0, a = 1] = fill;
    if (a < 1 || r < 150 || g > 90 || b > 90) return `is not filled red: ${style.backgroundColor}`;
    const [hi, lo] = [lum(fill), lum(rgb(style.color))].sort((x, y) => y - x) as [number, number];
    const ratio = (hi + 0.05) / (lo + 0.05);
    return ratio < 4.5 ? `is hard to read: ${ratio.toFixed(1)}:1` : '';
  });
}

// Stop is shown, named, and in the window, not only in the wider layouts' toolbar.
test('a going run at 390 x 844: Stop is on screen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(stack.base + stack.pages?.approvalRun);
  await expect(page.locator('main h1').first()).toBeVisible({ timeout: 45_000 });
  const stop = page.locator('[data-run-stop]');
  await expect(stop).toBeVisible({ timeout: 45_000 });
  await expect(stop).toHaveAccessibleName('Stop');
  await expect(stop).toHaveAttribute('title', /Stop/);
  expect(await stopFill(stop), 'Stop is filled red, its label readable').toBe('');
  await stop.scrollIntoViewIfNeeded();
  await expect(stop).toBeInViewport({ ratio: 1 });
  const box = await stop.boundingBox();
  expect(
    !!box && box.x >= 0 && box.x + box.width <= 390 + 0.5,
    `Stop at ${JSON.stringify(box)} in a 390px window`,
  ).toBe(true);
});

// AFS-169: the first change to a file brings Changes not saved without moving the editor.
test('files: a change does not move the editor', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${stack.base}${stack.pages?.files}`);
  const editor = page.locator('section.code-editor');
  await expect(editor).toBeVisible({ timeout: 45_000 });
  const before = await editor.boundingBox();
  await page.locator('section.code-editor .cm-content').click();
  await page.keyboard.type('x');
  await expect(page.getByRole('heading', { name: /Changes not saved/ })).toBeVisible();
  const after = await editor.boundingBox();
  expect(Math.round(after?.y ?? 0)).toBe(Math.round(before?.y ?? -1));
});
// AFS-171: a question asked on the page (here: leaving a form with typing in it) fits the window,
// in both themes, and Escape says no.
for (const [width, height] of SIZES)
  test(`a question asked on the page at ${width}px${height === 720 ? ` x ${height}` : ''}`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height });
    await page.goto(`${stack.base}/workspaces`);
    await page.locator('main a[href="/w/network"]').first().click({ timeout: 45_000 });
    await page.getByRole('button', { name: 'Add project' }).click();
    await page.getByLabel('Name').fill('Edge switches');
    await page.goBack();
    const dialog = page.getByRole('dialog', {
      name: 'Leave this page? What you typed is not saved.',
    });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Stay' })).toBeFocused();
    if (shots) {
      mkdirSync(shots, { recursive: true });
      await page.screenshot({
        path: join(shots, `${info.project.name}-${width}x${height}-question.png`),
      });
    }
    const found = await looked(page);
    const box = await dialog.boundingBox();
    if (!box || box.x < 0 || box.y < 0 || box.x + box.width > width || box.y + box.height > height)
      found.push(`the question is not all in the window: ${JSON.stringify(box)}`);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    expect(page.url()).toBe(`${stack.base}/w/network`);
    expect(found, `the question at ${width}px`).toEqual([]);
  });

// AFS-274: the menu folded to its icon rail (its three groups and the account), and the menus its
// buttons open (the workspace switcher, the account): nothing off the window or past the frame,
// and the open menu inside the window.
for (const width of [1024, 1440] as const)
  test(`the menu folded at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(() => {
      try {
        window.localStorage.setItem('afs.menu.folded', '1');
      } catch {
        // A window without storage shows the menu unfolded: then this checks that.
      }
    });
    await page.goto(stack.base + (stack.pages?.runs ?? '/runs'));
    await expect(page.locator('main h1').first()).toBeVisible({ timeout: 45_000 });
    await expect(page.locator('.side.rail')).toBeVisible();
    await page.waitForTimeout(600);
    expect(await looked(page), `folded at ${width}px`).toEqual([]);
  });

for (const [width, height] of [
  [390, 844],
  [1280, 720],
] as const)
  for (const menu of ['Workspace', 'Account'])
    test(`the ${menu.toLowerCase()} menu open at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await page.goto(stack.base + (stack.pages?.home ?? '/'));
      await expect(page.locator('main h1').first()).toBeVisible({ timeout: 45_000 });
      if (width <= 860) await page.getByRole('button', { name: 'Menu' }).click();
      await page.getByRole('button', { name: new RegExp(`^${menu}: `) }).click();
      const list = page.getByRole('menu');
      await expect(list).toBeVisible();
      const box = await list.boundingBox();
      const found = await looked(page);
      if (
        !box ||
        box.x < 0 ||
        box.y < 0 ||
        box.x + box.width > width + 1 ||
        box.y + box.height > height + 1
      )
        found.push(`the ${menu} menu is not inside the window: ${JSON.stringify(box)}`);
      expect(found, `${menu} menu at ${width}px`).toEqual([]);
    });

/**
 * AFS-299, AFS-226: the inbox as the server would answer it, with items that may be marked read
 * (long names), and an approval for you that came after `seen`. Real pages, but what is in the
 * inbox does not depend on which run pages the other tests opened (opening a failed run reads it).
 */
async function seededInbox(page: Page, fresh = false) {
  // Answered here, not fetched and changed: two browsers fetching through their routes at once
  // stalled for a minute on this machine.
  await page.route('**/api/v2/inbox?*', async (route) => {
    const at = new Date(Date.now() - 3_600_000).toISOString();
    const place = {
      workspace: { id: 'w', key: 'network', name: 'Network' },
      project: { id: 'p', key: 'hello', name: 'Hello' },
    };
    const flow = { file: 'flows/hello.flow.yaml', name: `${LONG_NAME} change` };
    const run = (id: string, number: number) => ({ id, number, flow, mode: 'real' });
    const zero = (keys: string[]) => Object.fromEntries(keys.map((k) => [k, 0]));
    await route.fulfill({
      json: {
        count: 4,
        counts: { approval: 1, paused: 1, failed: 1, draft: 1 },
        newest: { approval: fresh ? new Date().toISOString() : at, paused: at },
        unlisted: { approval: 5, 'not-launched': 12, failed: 45, draft: 3 },
        items: [
          {
            kind: 'approval',
            id: 'layout-gate',
            ...place,
            title: `Change approval: ${flow.name} #40 waits for your decision`,
            since: at,
            verbs: ['review'],
            run: run('layout-approval', 40),
            approval: { gate: 'layout-gate', step: 'Change approval', requestedBy: 'omar' },
          },
          {
            kind: 'paused',
            id: 'layout-paused',
            ...place,
            title: `Your run ${flow.name} #42 is paused before Apply config`,
            since: at,
            verbs: ['open', 'step', 'continue'],
            run: run('layout-paused', 42),
            pause: { before: 'Apply config' },
          },
          {
            kind: 'failed',
            id: 'layout-failed',
            ...place,
            title: `Your run ${flow.name} #41 failed`,
            since: at,
            verbs: ['open', 'runAgain'],
            run: run('layout-failed', 41),
            failure: {
              error: `${LONG_NAME}: connection timed out`,
              hosts: { total: 4, failed: 1 },
            },
          },
          {
            kind: 'draft',
            id: 'layout-draft',
            ...place,
            title: `Your draft of ${flow.name} is not saved`,
            since: at,
            verbs: ['openDraft'],
            draft: {
              id: 'layout-draft',
              file: flow.file,
              flow: flow.name,
              others: [],
              behind: true,
            },
          },
        ],
        today: {
          ...zero(['real', 'check', 'succeeded', 'failed', 'rejected', 'cancelled', 'going']),
          ...zero(['waiting', 'paused', 'pausedDebug']),
          runs: 0,
        },
        week: { ended: 0, succeeded: 0 },
        runners: { busy: 0, slots: 4, queued: 0 },
      },
    });
  });
}
const LONG_NAME = 'edge-switch-firmware-baseline-for-the-berlin-and-hamburg-sites';

// AFS-299 (ADR-0040 §8): the inbox with a checkbox on each item that may be marked read, and one
// Mark read with Select all above the list, at its top on a phone too.
for (const [width, height] of SIZES)
  test(`the inbox with checkboxes at ${width}px${height === 720 ? ` x ${height}` : ''}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await seededInbox(page);
    await page.goto(`${stack.base}/`);
    const bar = page.locator('.inbox-bar');
    await expect(bar).toBeVisible({ timeout: 45_000 });
    await page.waitForTimeout(600);
    const found = await looked(page);
    const mark = page.getByRole('button', { name: /^Mark/ });
    const first = page.locator('.inbox-items.picks > li').first();
    const [b, m, f] = [
      await bar.boundingBox(),
      await mark.boundingBox(),
      await first.boundingBox(),
    ];
    if (!b || !m || !f || b.y + b.height > f.y + 1) found.push('Mark read is not above the list');
    if (m && (m.x < 0 || m.x + m.width > width)) found.push('Mark read is off the window');
    const boxes = page.locator('.inbox-items.picks .inbox-pick input');
    if ((await boxes.count()) < 2) found.push('no checkboxes on the items that may be read');
    for (const box of await boxes.all()) {
      const r = await box.boundingBox();
      if (!r || r.width < 10 || r.x < 0 || r.x + r.width > width)
        found.push(`a checkbox is squeezed or off the window: ${JSON.stringify(r)}`);
    }
    await expect(page.getByText('Not listed here:')).toBeVisible();
    await page.getByRole('checkbox', { name: 'Select all' }).check();
    await expect(mark).toHaveText(/^Mark \d+ read$/);
    expect(found, `the inbox at ${width}px`).toEqual([]);
  });

// AFS-568: commits gone from the source, on the project's page: long subjects, and its two buttons.
for (const [width, height] of SIZES)
  test(`commits gone from the source at ${width}px${height === 720 ? ` x ${height}` : ''}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    const at = new Date(Date.now() - 3_600_000).toISOString();
    const commit = { commit: 'c'.repeat(40), author: 'Dana Whitfield', at, savedBy: 'dana' };
    await page.route('**/api/v2/projects/*/lost-commits', (route) =>
      route.fulfill({
        json: [
          {
            id: 'layout-lost',
            branch: `change/${LONG_NAME}`,
            at,
            from: 'c'.repeat(40),
            to: 'a'.repeat(40),
            count: 12,
            commits: [
              { ...commit, subject: `Night fix of ${LONG_NAME}` },
              { ...commit, commit: 'd'.repeat(40), subject: 'Time servers' },
            ],
            runs: { project: true },
            waits: {
              runs: [{ id: 'layout-run', number: 40, flow: LONG_NAME, waiting: true }],
              drafts: [`flows/${LONG_NAME}.flow.yaml`],
            },
          },
        ],
      }),
    );
    await page.goto(stack.base + (stack.pages?.project ?? '/'));
    const notice = page.getByRole('region', { name: 'Commits gone from the source' });
    await expect(notice).toBeVisible({ timeout: 45_000 });
    expect(await looked(page), `the notice at ${width}px`).toEqual([]);
    await notice.getByRole('button', { name: 'Make a branch from them' }).click();
    await expect(notice.getByLabel('Name of the branch')).toBeVisible();
    expect(await looked(page), `its form at ${width}px`).toEqual([]);
  });

// AFS-226 (ADR-0040 §4): the dot on the menu: on the icon's corner in the open menu and in the
// folded rail, and on the menu button of a phone. Inside its item, inside the window.
for (const [width, how] of [
  [1440, 'open'],
  [1024, 'folded'],
  [1440, 'folded'],
  [390, 'phone'],
] as const)
  test(`the menu's dot ${how} at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width < 768 ? 844 : 900 });
    await page.addInitScript(
      ([folded]) => {
        try {
          window.localStorage.setItem('afs.menu.folded', folded ? '1' : '0');
          // Seen an hour ago: what came since ripples.
          window.localStorage.setItem(
            'afs.menu.seen.dana',
            new Date(Date.now() - 3_600_000).toISOString(),
          );
        } catch {
          // Without storage the dot is still: still there.
        }
      },
      [how === 'folded'],
    );
    await seededInbox(page, true);
    await page.goto(stack.base + (stack.pages?.runs ?? '/runs'));
    await expect(page.locator('main h1').first()).toBeVisible({ timeout: 45_000 });
    const holder =
      how === 'phone'
        ? page.locator('.menu-toggle')
        : page.locator(how === 'folded' ? '.rail-item' : '.side-body a').filter({
            has: page.locator('.menu-dot'),
          });
    const dot = holder.locator('.menu-dot').first();
    await expect(dot).toBeVisible({ timeout: 45_000 });
    await expect(dot).toHaveAttribute('data-dot', 'new');
    await page.waitForTimeout(600);
    const found = await looked(page);
    const d = await dot.boundingBox();
    const h = await holder.first().boundingBox();
    if (!d || d.x < 0 || d.y < 0 || d.x + d.width > width) found.push('the dot is off the window');
    // On the item's corner: within a few pixels of its box.
    if (d && h && (d.x < h.x - 4 || d.y < h.y - 4 || d.x > h.x + h.width || d.y > h.y + h.height))
      found.push(`the dot is not on its item: ${JSON.stringify(d)} by ${JSON.stringify(h)}`);
    // Not over the count, in the rail.
    if (how === 'folded') {
      const count = await holder.first().locator('.rail-count').boundingBox();
      if (
        d &&
        count &&
        d.x < count.x + count.width &&
        count.x < d.x + d.width &&
        d.y < count.y + count.height &&
        count.y < d.y + d.height
      )
        found.push('the dot lies over the count');
    }
    expect(found, `the dot ${how} at ${width}px`).toEqual([]);
  });

// AFS-277: a flow's page names the flow once: its title. Not again as the breadcrumb's last part,
// nor on the canvas's own top bar in the frame, which keeps the flow's key and version. A canvas
// opened on a page of its own has nothing else naming the flow, and keeps the name.
test('a flow is named once on its page, and on a page of its own by the canvas', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto(stack.base + (stack.pages?.flow ?? '/'));
  const title = page.locator('main h1');
  const canvas = page.frameLocator('iframe.flow-frame');
  await expect(canvas.locator('.afd-topbar')).toBeVisible({ timeout: 45_000 });
  // The title is the file's name until the flow is read.
  await expect(title).not.toHaveText(/\.ya?ml$/);
  const name = (await title.textContent()) ?? '';
  expect(name).not.toBe('');
  await expect(page.locator('.bar .crumbs')).not.toContainText(name);
  await expect(canvas.locator('.afd-topbar .afd-chip.mono')).toBeVisible();
  await expect(canvas.locator('.afd-topbar .afd-flow-name')).toBeHidden();
  const own = await page.getByRole('link', { name: 'Open on its own page' }).getAttribute('href');
  await page.goto(stack.base + own);
  await expect(page.locator('.afd-topbar .afd-flow-name')).toHaveText(name, { timeout: 45_000 });
});

// AFS-225: the Inventory tab with a host picked (its variables, a masked one), then a change set:
// the bar at the window's foot and Review's diff, at phone, laptop and desktop widths.
for (const width of [390, 1024, 1440] as const)
  test(`inventory: a host and a change set at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: width < 768 ? 844 : 900 });
    await page.goto(stack.base + (stack.pages?.inventory ?? '/'));
    await page.getByRole('button', { name: 'sw-edge-01' }).first().click({ timeout: 45_000 });
    await expect(page.getByText('hidden: the name looks like a secret')).toBeVisible({
      timeout: 45_000,
    });
    await expect(page.getByLabel('Value of vlan_id')).toBeVisible();
    const found = await looked(page);
    await page.getByRole('button', { name: 'Add host' }).click();
    await page.getByRole('form', { name: 'Add host' }).getByLabel('Host').fill('sw-edge-03');
    await page.getByRole('form', { name: 'Add host' }).getByRole('button', { name: 'Add' }).click();
    await expect(page.getByText('1 change', { exact: true })).toBeVisible({ timeout: 45_000 });
    await page.getByRole('button', { name: 'Review' }).click();
    await expect(page.getByRole('heading', { name: 'What Save writes' })).toBeVisible();
    await page.waitForTimeout(300);
    if (shots) {
      mkdirSync(shots, { recursive: true });
      await page.screenshot({
        path: join(shots, `${info.project.name}-${width}-inventory-changes.png`),
        fullPage: true,
      });
    }
    found.push(...(await looked(page)));
    const bar = await page.locator('.inv-bar').boundingBox();
    const h = width < 768 ? 844 : 900;
    if (!bar || bar.y + bar.height > h + 1)
      found.push(`the change bar is not in the window: ${JSON.stringify(bar)}`);
    // The change set stays in this browser: leave it empty for the other pages' looks.
    await page.evaluate(() => {
      try {
        window.localStorage.clear();
      } catch {}
    });
    expect([...new Set(found)], `the inventory at ${width}px`).toEqual([]);
  });

// AFS-520: Replace and Add variable with a vault password to encrypt with: the most fields the
// inventory's forms have.
for (const width of [390, 1024, 1440] as const)
  test(`inventory: the forms that encrypt at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: width < 768 ? 844 : 900 });
    await page.route('**/api/v2/workspaces/*/credentials', (route) =>
      route.fulfill({ json: [{ id: 'k1', name: 'Network devices vault', kind: 'vault' }] }),
    );
    await page.goto(stack.base + (stack.pages?.inventory ?? '/'));
    await page.getByRole('button', { name: 'sw-edge-01' }).first().click({ timeout: 45_000 });
    const found: string[] = [];
    for (const [open, form] of [
      ['Replace', /^Replace /],
      ['Add variable', 'Add variable'],
    ] as const) {
      await page.getByRole('button', { name: open, exact: true }).first().click();
      const fields = page.getByRole('form', { name: form });
      if (open === 'Add variable') await fields.getByLabel('Name').fill('api_token');
      await expect(fields.getByLabel('Encrypt with')).toHaveValue('k1');
      await expect(fields.getByLabel('Again')).toBeVisible();
      if (shots) {
        mkdirSync(shots, { recursive: true });
        await fields.scrollIntoViewIfNeeded();
        await page.screenshot({
          path: join(shots, `${info.project.name}-${width}-encrypt-${open.split(' ')[0]}.png`),
        });
      }
      found.push(...(await looked(page)));
      await fields.getByRole('button', { name: 'Cancel' }).click();
    }
    expect([...new Set(found)], `the forms that encrypt at ${width}px`).toEqual([]);
  });

// AFS-305: the certificate's install form, whose "Or a file:" broke letter by letter on a phone.
for (const width of [390, 1024] as const)
  test(`certificate: the install form at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width < 768 ? 844 : 900 });
    await page.goto(`${stack.base}/admin/certificate`);
    await page
      .getByRole('radio', { name: 'Install a certificate (PEM)' })
      .click({ timeout: 45_000 });
    await expect(page.getByText('Or a file:').first()).toBeVisible({ timeout: 45_000 });
    expect(await looked(page), `the install form at ${width}px`).toEqual([]);
  });

// AFS-329: Register a worker, its form and then its one-time token in the command, over the
// Workers page: all of it in the window, nothing off its side, at every size in both themes. The
// registration is answered here, so the suite registers no worker per size.
for (const [width, height] of SIZES)
  test(`workers: the Register dialog at ${width} x ${height}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height });
    await page.route('**/api/v2/admin/workers', (route) =>
      route.request().method() === 'POST'
        ? route.fulfill({
            status: 201,
            json: {
              worker: {
                id: 'w-new',
                name: 'sw-edge-02',
                builtIn: false,
                state: 'waiting',
                draining: false,
                tags: ['site-c', 'zone-edge-east'],
                allWorkspaces: true,
                workspaces: [],
                slots: 2,
                used: 0,
                createdAt: new Date().toISOString(),
              },
              registration: {
                token: `afsr_${'x'.repeat(43)}`,
                expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
              },
            },
          })
        : route.fallback(),
    );
    await page.goto(`${stack.base}${stack.pages.workers}`);
    await page.getByRole('button', { name: 'Register a worker…' }).click({ timeout: 45_000 });
    const form = page.getByRole('dialog', { name: 'Register a worker' });
    await expect(form.getByRole('textbox', { name: 'Name' })).toBeFocused();
    const fits = async (what: string, dialog: typeof form) => {
      await page.waitForTimeout(300);
      if (shots) {
        mkdirSync(shots, { recursive: true });
        await page.screenshot({
          path: join(shots, `${info.project.name}-${width}x${height}-worker-${what}.png`),
        });
      }
      // The page's own look is for the page: under a modal, its table cells are covered on
      // purpose. Here: every control of the dialog is whole in the window, none past its side.
      const found = await dialog.evaluate((d) => {
        const out: string[] = [];
        const W = window.innerWidth;
        for (const e of d.querySelectorAll('a,button,input,select,textarea,pre,label')) {
          const r = e.getBoundingClientRect();
          if (r.width === 0) continue;
          if (r.left < -1 || r.right > W + 1 || r.right > d.getBoundingClientRect().right + 1)
            out.push(
              `off the side: ${e.tagName.toLowerCase()} "${(e.textContent ?? '').trim().slice(0, 30)}" at x=${Math.round(r.left)}..${Math.round(r.right)}`,
            );
        }
        return out;
      });
      const box = await dialog.boundingBox();
      if (
        !box ||
        box.x < 0 ||
        box.y < 0 ||
        box.x + box.width > width + 0.5 ||
        box.y + box.height > height + 0.5
      )
        found.push(`the ${what} dialog is not all in the window: ${JSON.stringify(box)}`);
      // Its insides fit its width: nothing scrolls it sideways.
      const over = await dialog.evaluate((d) => d.scrollWidth - d.clientWidth);
      if (over > 1) found.push(`the ${what} dialog scrolls ${over}px sideways`);
      return found;
    };
    const found = await fits('register', form);
    await form.getByRole('textbox', { name: 'Name' }).fill('sw-edge-02');
    await form.getByRole('textbox', { name: 'Tags' }).fill('site-c');
    await page.keyboard.press('Enter');
    await form.getByRole('button', { name: 'Register' }).click();
    const token = page.getByRole('dialog', { name: 'sw-edge-02 is registered' });
    await expect(token.getByRole('button', { name: 'Copy command' })).toBeFocused();
    found.push(...(await fits('token', token)));
    await page.keyboard.press('Escape');
    await expect(token).toBeHidden();
    await expect(page.getByRole('button', { name: 'Register a worker…' })).toBeFocused();
    expect(found, `the Register dialog at ${width} x ${height}`).toEqual([]);
  });

// AFS-315: the credentials table at laptop and desktop widths fits its box: a key in use by three
// configurations (Delete off, the widest buttons) and one read from a secret provider were 8px too
// wide at 1024 and scrolled sideways inside it.
const NOW = '2026-11-20T10:00:00.000Z';
const CREDENTIALS = [
  {
    id: 'k1',
    workspace: 'w1',
    name: 'sw-edge-01 lab root',
    kind: 'ssh_key',
    description: 'Root on the sw-edge-01 lab hosts (test key)',
    fields: { username: 'root' },
    has: ['private_key'],
    usedBy: 3,
    uses: [
      { kind: 'launch', id: 'c1', name: 'Edge lab hosts', project: 'edge-hello' },
      { kind: 'launch', id: 'c2', name: 'Rollback (check)', project: 'edge-rollback' },
      { kind: 'launch', id: 'c3', name: 'Rollback (check 2)', project: 'edge-rollback' },
    ],
    createdAt: NOW,
    updatedAt: NOW,
  },
  {
    id: 'k2',
    workspace: 'w1',
    name: 'Lab switch from Vault',
    kind: 'login',
    fields: { username: 'netops' },
    has: ['password'],
    refs: {
      password: {
        provider: 'p1',
        providerName: 'Lab Vault',
        kind: 'vault',
        path: { path: 'lab/switch', field: 'password' },
      },
    },
    usedBy: 0,
    uses: [],
    createdAt: NOW,
    updatedAt: NOW,
  },
];
for (const width of [1024, 1280, 1440] as const)
  test(`credentials: the table fits its box at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.route('**/api/v2/workspaces/*/credentials', (route) =>
      route.fulfill({ json: CREDENTIALS }),
    );
    await page.goto(`${stack.base}${stack.pages.credentials}`);
    const table = page.locator('table.credential-list');
    await expect(table).toBeVisible({ timeout: 45_000 });
    const [inside, box] = await table.evaluate((t) => [
      Math.round(t.getBoundingClientRect().width),
      (t.parentElement as HTMLElement).clientWidth,
    ]);
    expect(
      inside,
      `the credentials table at ${width}px: ${inside}px in ${box}px`,
    ).toBeLessThanOrEqual(box);
    expect(await looked(page), `the credentials at ${width}px`).toEqual([]);
  });

// AFS-202: the Save to Library dialog over the flow being edited, at phone, laptop and desktop
// widths: all of it in the window, nothing off its side. The canvas's Save to Library… is played
// by its message to the page, for the subflow the library offers (the same node in this flow).
for (const width of [390, 1024, 1440] as const)
  test(`library: the Save to Library dialog at ${width}px`, async ({ page }, info) => {
    const height = width < 768 ? 844 : 900;
    await page.setViewportSize({ width, height });
    await page.goto(stack.base + (stack.pages?.libraryEdit ?? '/'));
    await expect(page.getByRole('button', { name: 'Stop editing' })).toBeVisible({
      timeout: 45_000,
    });
    await page.evaluate(async () => {
      const listed = await (await fetch('/api/v2/library/subflows')).json();
      const from = listed.subflows.find((s: { path: string }) => s.path === 'precheck').from;
      const one = await (
        await fetch(`/api/v2/library/subflow?from=${encodeURIComponent(from)}`)
      ).json();
      window.postMessage({ type: 'afs-draft-save-to-library', node: one.node.id }, location.origin);
    });
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText(/^File: /)).toBeVisible({ timeout: 45_000 });
    await page.waitForTimeout(300);
    if (shots) {
      mkdirSync(shots, { recursive: true });
      await page.screenshot({
        path: join(shots, `${info.project.name}-${width}-library-save.png`),
      });
    }
    const found = await looked(page);
    const box = await dialog.boundingBox();
    if (!box || box.x < 0 || box.y < 0 || box.x + box.width > width || box.y + box.height > height)
      found.push(`the dialog is not all in the window: ${JSON.stringify(box)}`);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    expect(found, `the Save to Library dialog at ${width}px`).toEqual([]);
  });

// AFS-213 (ADR-0040 §5): one plain line per host in the run's Details, a rolled-back host with a
// long error among them (AFS-407: its recovery said beside it, the hosts counted over the lines),
// and what comes after a check run that went well. The lines are answered here, so the page does
// not depend on a real engine's run.
const DONE_END = {
  key: 'done',
  title: 'Done',
  label: 'configuration pushed and verified',
  failed: false,
};
const FAILED_END = { key: 'failed', title: 'Failed', label: 'Failed', failed: true };
const OUTCOMES = [
  { name: 'sw-edge-01', outcome: 'changed', ok: true, end: DONE_END },
  { name: 'sw-edge-02', outcome: 'not changed', ok: true, end: DONE_END },
  {
    name: `${LONG_NAME}-04`,
    outcome: 'failed',
    ok: false,
    rolledBack: true,
    recovery: 'not verified',
    end: FAILED_END,
    step: { key: 'apply', title: 'Apply config' },
    error: `VLAN 120 is used by port-channel 4 on ${LONG_NAME}: remove it there first`,
  },
  {
    name: 'sw-edge-05',
    outcome: 'failed',
    ok: false,
    end: FAILED_END,
    step: { key: 'apply', title: 'Apply config' },
    error: 'Timeout waiting for the prompt',
  },
  {
    name: 'fw-01',
    outcome: 'unreachable',
    ok: false,
    error: 'Connection refused on 192.0.2.30:22',
  },
  { name: 'fw-02', outcome: 'not reached', ok: false },
];
const COUNTS = [
  { key: 'end:done', label: 'configuration pushed and verified', count: 2 },
  { key: 'end:failed', label: 'Failed', count: 1, failed: true },
  { key: 'rolled back', label: 'rolled back', count: 1 },
  { key: 'unreachable', label: 'unreachable', count: 1 },
  { key: 'not reached', label: 'not reached', count: 1 },
];
for (const [width, height] of SIZES)
  test(`a run's host lines at ${width}px${height === 720 ? ` x ${height}` : ''}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await page.route('**/api/v2/runs/*/hosts', (route) =>
      route.fulfill({ json: { hosts: OUTCOMES, counts: COUNTS, total: OUTCOMES.length, page: 1 } }),
    );
    await page.goto(stack.base + (stack.pages?.checkRun ?? '/runs'));
    await expect(page.locator('main h1').first()).toBeVisible({ timeout: 45_000 });
    const lines = page.locator('[data-host-outcomes]');
    await expect(lines).toBeAttached({ timeout: 45_000 });
    await expect(page.locator('[data-after-check]')).toBeAttached();
    await expect(lines.locator('[data-recovery]')).toHaveCount(1);
    await expect(lines.locator('[data-run-counts]')).toHaveCount(1);
    await page.waitForTimeout(600);
    if (shots) {
      mkdirSync(shots, { recursive: true });
      await page.screenshot({ path: join(shots, `host-lines-${width}x${height}.png`) });
    }
    const found = await looked(page);
    expect(found, `the host lines at ${width}px`).toEqual([]);
  });

// AFS-398: a run as a report (what people who may not edit the flow get, and anyone who picks
// Report): one column, with the output in a box of its own that scrolls sideways.
for (const [width, height] of SIZES)
  test(`a run's report at ${width}px${height === 720 ? ` x ${height}` : ''}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.addInitScript(() => {
      try {
        window.localStorage.setItem('afs.run.view', 'report');
      } catch {}
    });
    await page.route('**/api/v2/runs/*/hosts', (route) =>
      route.fulfill({ json: { hosts: OUTCOMES, counts: COUNTS, total: OUTCOMES.length, page: 1 } }),
    );
    await page.goto(stack.base + (stack.pages?.checkRun ?? '/runs'));
    await expect(page.locator('main h1').first()).toBeVisible({ timeout: 45_000 });
    await expect(page.locator('[data-run-report]')).toBeVisible({ timeout: 45_000 });
    // AFS-411: the Report lists the devices as a table, its columns scrolling inside it.
    await expect(page.locator('[data-run-report] [data-device-table]')).toBeAttached({
      timeout: 45_000,
    });
    await expect(page.locator('.flow-frame')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Diagram' })).toBeVisible();
    await page.waitForTimeout(600);
    if (shots) {
      mkdirSync(shots, { recursive: true });
      await page.screenshot({
        path: join(shots, `run-report-${width}x${height}.png`),
        fullPage: true,
      });
    }
    const found = await looked(page);
    expect(found, `the run's report at ${width}px`).toEqual([]);
  });

// AFS-359 R1E4-2, R1E4-9: the flow's Scenarios panel between the widths the page's own sizes
// skip (beside the menu at 1100 and 1180 the scenario's column was squeezed), and on a phone (no
// box scrolling inside the page that cuts the scenarios off).
for (const [width, height] of [
  [390, 844],
  [1100, 800],
  [1180, 800],
] as const)
  test(`the flow's Scenarios panel at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height });
    await page.goto(stack.base + (stack.pages?.flowScenarios ?? '/'));
    const rows = page.locator('[data-flow-scenarios] .scenario-row');
    await expect(rows.first()).toBeVisible({ timeout: 45_000 });
    await page.waitForTimeout(600);
    if (shots) {
      mkdirSync(shots, { recursive: true });
      await page.screenshot({
        path: join(shots, `${info.project.name}-${width}x${height}-scenarios-panel.png`),
        fullPage: true,
      });
    }
    const found = await looked(page);
    const cut = await page.evaluate(() => {
      const panel = document.querySelector('[data-flow-scenarios]') as HTMLElement;
      const s = getComputedStyle(panel);
      return window.innerWidth < 768 && panel.scrollHeight > panel.clientHeight + 1
        ? `the panel scrolls inside the page (${s.maxHeight})`
        : '';
    });
    if (cut) found.push(cut);
    expect(found, `the Scenarios panel at ${width}px`).toEqual([]);
  });

// AFS-217 (ADR-0040 §7): a playbook's view offers Make a flow and check it; its sheet at the
// window's side (the whole width on a phone) asks the name, the inventory, credentials and image.
for (const [width, height] of SIZES)
  test(`the first-check sheet at ${width}px${height === 720 ? ` x ${height}` : ''}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await page.goto(`${stack.base}/w/network/edge/files?path=site.yml`);
    const offer = page.locator('[data-first-check]');
    await expect(offer).toBeVisible({ timeout: 45_000 });
    await offer.click();
    const sheet = page.locator('dialog.fc-sheet');
    await expect(sheet).toBeVisible();
    await expect(sheet.locator('[data-first-check-go]')).toBeVisible();
    await page.waitForTimeout(300);
    if (shots) {
      mkdirSync(shots, { recursive: true });
      await page.screenshot({ path: join(shots, `first-check-${width}x${height}.png`) });
    }
    const found = await looked(page);
    const box = await sheet.boundingBox();
    if (!box || box.x < -1 || box.x + box.width > width + 1)
      found.push(`the sheet is off the window: ${JSON.stringify(box)}`);
    expect(found, `the first-check sheet at ${width}px`).toEqual([]);
  });

// AFS-46 (ADR-0040 §3): Import from AWX, every step (Connect, Templates, Preview, Result) with
// long names, a mapped and an unmapped credential, a schedule made off and one not imported. AWX
// is answered here (the routes' own tests read recorded AWX answers).
const AWX_LONG = `${LONG_NAME} change window`;
const AWX_TEMPLATES = {
  awx: { host: 'awx.example.com', version: '24.6.1', base: '/api/v2/' },
  count: 41,
  page: 1,
  next: 2,
  templates: [
    { kind: 'workflow', id: 31, name: AWX_LONG, steps: 5, survey: true, schedules: 1 },
    {
      kind: 'job',
      id: 7,
      name: 'Edge baseline',
      playbook: 'baseline.yml',
      survey: false,
      schedules: 2,
    },
    {
      kind: 'job',
      id: 9,
      name: 'Edge backup',
      playbook: 'backup.yml',
      survey: false,
      schedules: 1,
      before: 'edge-backup',
    },
  ],
};
const AWX_ITEM = (name: string, key: string) => ({
  kind: 'workflow',
  id: 31,
  name,
  flow: {
    file: `flows/${key}/${key}.flow.yaml`,
    key,
    steps: 5,
    implemented: 4,
    drafts: 1,
    missing: ['playbooks/notify.yml'],
    approvals: 1,
  },
  notes: [
    'Not one to one: the workflow\u2019s "always" edge after Apply becomes the failed_hosts and ok_hosts ports of Verify.',
  ],
  operation: { name, mode: 'check' },
  inventory: { awx: 'Edge switches', suggested: 'inventory.ini', why: 'the only inventory' },
  credentials: [
    { name: 'Edge SSH', type: 'ssh', suggested: 'k1', choices: ['k1'] },
    { name: 'Vault edge', type: 'vault', choices: [] },
  ],
  startValues: ['change_ticket', 'vlan_id'],
  secretVars: ['api_token'],
  image: { awx: 'quay.io/ansible/awx-ee:24.6.1' },
  schedules: [
    { name: 'Saturday window', enabledInAwx: true, cron: '0 2 * * 6', timezone: 'Europe/Berlin' },
    { name: 'Every second Tuesday', enabledInAwx: true, unsupported: 'cron cannot say BYSETPOS' },
  ],
});
for (const [width, height] of SIZES)
  test(`the AWX import steps at ${width}px${height === 720 ? ` x ${height}` : ''}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await page.route('**/api/v2/workspaces/*/credentials', (route) =>
      route.fulfill({
        json: [
          { id: 'awx1', name: 'Lab AWX', kind: 'awx', fields: { url: 'https://awx.example.com' } },
        ],
      }),
    );
    await page.route('**/api/v2/projects/*/awx/templates*', (route) =>
      route.fulfill({ json: AWX_TEMPLATES }),
    );
    await page.route('**/api/v2/projects/*/awx/previews', (route) =>
      route.fulfill({
        status: 201,
        json: {
          id: 'pv1',
          branch: 'awx-import-2026-11-29',
          host: 'awx.example.com',
          source: { kind: 'credential', label: 'Lab AWX' },
          base: { branch: 'main', commit: 'a'.repeat(40) },
          credentialsOfWorkspace: [{ id: 'k1', name: `${LONG_NAME}-ssh`, kind: 'ssh_key' }],
          items: [
            AWX_ITEM(AWX_LONG, 'edge-change-window'),
            { ...AWX_ITEM('Edge baseline', 'edge-baseline-2'), id: 7 },
          ],
        },
      }),
    );
    await page.route('**/api/v2/awx-imports/*/import', (route) =>
      route.fulfill({
        status: 201,
        json: {
          id: 'pv1',
          branch: 'awx-import-2026-11-29',
          commit: 'b'.repeat(40),
          flows: [
            {
              name: AWX_LONG,
              file: 'flows/edge-change-window/edge-change-window.flow.yaml',
              key: 'edge-change-window',
            },
          ],
          operations: [
            {
              id: 'c1',
              name: AWX_LONG,
              flow: 'flows/edge-change-window/edge-change-window.flow.yaml',
            },
          ],
          schedules: [{ id: 's1', name: 'Saturday window', operation: 'c1' }],
          left: [
            `${AWX_LONG}: 1 step is a draft (playbooks/notify.yml not in the repository)`,
            'Schedules are off. Turn them on after awx-import-2026-11-29 is merged and their operations point at main.',
          ],
        },
      }),
    );
    await page.goto(`${stack.base}/w/network/edge/awx-import`);
    await expect(page.locator('main h1').first()).toBeVisible({ timeout: 45_000 });
    const found: string[] = [];
    const lookAt = async (step: string) => {
      await page.waitForTimeout(300);
      if (shots) {
        mkdirSync(shots, { recursive: true });
        await page.screenshot({
          path: join(shots, `awx-${step}-${width}x${height}.png`),
          fullPage: true,
        });
      }
      for (const f of await looked(page)) found.push(`${step}: ${f}`);
    };
    await expect(page.getByRole('button', { name: 'Next: templates' })).toBeEnabled({
      timeout: 45_000,
    });
    await lookAt('connect');
    await page.getByRole('button', { name: 'Next: templates' }).click();
    await expect(page.locator('[data-awx-picked]')).toBeVisible();
    await page.getByRole('checkbox', { name: `Pick ${AWX_LONG}` }).check();
    await page.getByRole('checkbox', { name: 'Pick Edge baseline' }).check();
    await lookAt('pick');
    // AFS-303: on a phone (the tables stack at 640px) each template is a block: its last column
    // is in the window, not in a box that scrolls sideways.
    const last = await page
      .locator('table.awx-templates tbody tr td:last-child')
      .first()
      .boundingBox();
    if (width <= 640 && (!last || last.x < -1 || last.x + last.width > width + 1))
      found.push(`pick: a template's last column is off the window: ${JSON.stringify(last)}`);
    await page.getByRole('button', { name: 'Next: preview 2' }).click();
    await expect(page.locator('[data-awx-item="1"]')).toBeVisible();
    await lookAt('preview');
    await page.locator('[data-awx-import]').click();
    await expect(page.locator('[data-awx-left]')).toBeVisible();
    await lookAt('result');
    expect(found, `the AWX import steps at ${width}px`).toEqual([]);
  });
