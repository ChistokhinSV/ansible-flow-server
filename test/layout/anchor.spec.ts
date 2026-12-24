// AFS-460: a link to a run's output (#output) opens the page at the output, also when the run's
// hosts are drawn above it later and push it down. At desktop width the body keeps the window's
// height while the document grows, which an earlier fix missed: checked at both widths, as a
// report and in the workbench.
import { expect, test } from '@playwright/test';
import type { Stack } from './stack';

const stack = JSON.parse(process.env.AFS_LAYOUT_STACK ?? '{}') as Omit<Stack, 'stop'>;
const hosts = Array.from({ length: 40 }, (_, i) => ({
  name: `sw-edge-${String(i + 1).padStart(2, '0')}`,
  outcome: 'unchanged',
  ok: true,
}));
for (const [w, h] of [
  [1440, 900],
  [390, 844],
] as const)
  for (const view of ['report', 'workbench'])
    test(`#output at ${w}px, ${view}`, async ({ page }) => {
      await page.setViewportSize({ width: w, height: h });
      await page.addInitScript((v) => {
        try {
          window.localStorage.setItem('afs.run.view', v);
        } catch {}
      }, view);
      await page.route('**/api/v2/runs/*/hosts', async (route) => {
        await new Promise((r) => setTimeout(r, 1500));
        await route.fulfill({ json: { hosts, counts: [], total: hosts.length, page: 1 } });
      });
      await page.goto(`${stack.base}${stack.pages?.checkRun ?? '/runs'}#output`);
      await expect(page.locator('main h1').first()).toBeVisible({ timeout: 45_000 });
      await page.waitForTimeout(3500);
      const got = await page.evaluate(() => ({
        top: Math.round(document.getElementById('output')?.getBoundingClientRect().top ?? -1),
        focus: document.activeElement?.id || document.activeElement?.tagName,
        atEnd: window.scrollY >= document.documentElement.scrollHeight - window.innerHeight - 2,
      }));

      expect(got.focus, 'the output has the focus').toBe('output');
      // At the top of the window, or the page scrolled as far as it goes (a short output at its end).
      expect(Math.abs(got.top) < h / 2 || got.atEnd, `output at ${got.top}px`).toBe(true);
      expect(got.top).toBeLessThan(h);
    });
