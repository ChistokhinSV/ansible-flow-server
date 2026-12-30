// AFS-485: states the page-by-page check does not reach: a reason with a long path on a phone, the
// chosen tab with forced colours, and a trusted summary whose styles would lie over the page.
import { expect, test } from '@playwright/test';
import type { Stack } from './stack';

const stack = JSON.parse(process.env.AFS_LAYOUT_STACK ?? '{}') as Omit<Stack, 'stop'>;

test('why a host failed at 390 x 844: a long path wraps, the page does not scroll sideways', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(stack.base + stack.pages?.debugEnded);
  await page.getByRole('tab', { name: 'Console', exact: true }).click({ timeout: 45_000 });
  await page.getByRole('tab', { name: /^Problems/ }).click();
  const why = page.locator('.why').first();
  await expect(why).toContainText('Unable to find');
  const m = await why.evaluate((e) => ({
    page: document.documentElement.scrollWidth,
    cut: [e, ...e.querySelectorAll('*')].filter((x) => x.getBoundingClientRect().right > 390)
      .length,
    // The box it scrolls in, if any, does not scroll sideways either.
    box: (e.closest('[role="tabpanel"]') ?? e).scrollWidth,
    room: (e.closest('[role="tabpanel"]') ?? e).clientWidth,
  }));
  expect(m.page).toBeLessThanOrEqual(390);
  expect(m.cut, 'parts past the side of the window').toBe(0);
  expect(m.box, 'the panel scrolls sideways').toBeLessThanOrEqual(m.room + 1);
});

test('forced colours at 720 x 900: only the chosen tab is underlined', async ({ page }) => {
  await page.emulateMedia({ forcedColors: 'active' });
  await page.setViewportSize({ width: 720, height: 900 });
  await page.goto(stack.base + stack.pages?.debugEnded);
  const tabs = page.locator('.wb-tabs').first().getByRole('tab');
  await expect(tabs.first()).toBeVisible({ timeout: 45_000 });
  const lines = await tabs.evaluateAll((all) =>
    all.map((e) => ({
      chosen: e.getAttribute('aria-selected') === 'true',
      line: getComputedStyle(e).borderBottomColor,
    })),
  );
  const chosen = lines.filter((l) => l.chosen).map((l) => l.line);
  expect(chosen).toHaveLength(1);
  expect(lines.length).toBeGreaterThan(1);
  for (const l of lines.filter((x) => !x.chosen)) expect(l.line).not.toBe(chosen[0]);
});

test("a trusted summary's styles stay in its box", async ({ page }) => {
  // This server's summaries are safe: the page is given what a trusted one sends.
  await page.route('**/approvals', async (route) => {
    if (route.request().resourceType() !== 'document') return route.fallback();
    const response = await route.fetch();
    const headers = { ...response.headers() };
    delete headers['content-security-policy'];
    return route.fulfill({ response, headers });
  });
  await page.route('**/api/meta', async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: { ...(await response.json()), summaryHtml: 'trusted' },
    });
  });
  await page.route(/\/api\/v2\/approvals(\?.*)?$/, async (route) => {
    const response = await route.fetch();
    const said =
      '<div style="position:fixed;inset:0;z-index:99999;background:#123456" class="card">' +
      '<p style="color:rgb(1, 2, 3)">Sign in again</p>' +
      '<a class="button primary" href="https://example.com/login">Sign in</a></div>' +
      '<p style="margin-top:-900px;height:80px;background:#654321">Two hosts</p>';
    await route.fulfill({
      response,
      json: (await response.json()).map((a: { gate?: object }) => ({
        ...a,
        gate: { ...a.gate, summary: said },
      })),
    });
  });
  await page.goto(`${stack.base}/approvals`);
  const words = page.locator('.summary-text p').filter({ hasText: 'Sign in again' }).first();
  await expect(words).toHaveCSS('color', 'rgb(1, 2, 3)', { timeout: 45_000 });
  const found = await words.evaluate((p) => {
    const box = p.closest('.summary-text') as HTMLElement;
    const r = box.getBoundingClientRect();
    const out: string[] = [];
    // Every point of the window outside the box shows the page, not the summary.
    for (let x = 4; x < innerWidth; x += 40)
      for (let y = 4; y < innerHeight; y += 20) {
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) continue;
        const at = document.elementFromPoint(x, y);
        if (at?.closest('.summary-text') === box) out.push(`${x},${y}`);
      }
    return { out, classes: box.querySelectorAll('[class]').length };
  });
  expect(found).toEqual({ out: [], classes: 0 });
});

test('a double tap on Approve… or Reject… at 390 x 844 decides nothing (AFS-575)', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const sent: string[] = [];
  await page.route(/\/api\/v2\/runs\/[^/]+\/approvals\/[^/]+$/, (route) => {
    sent.push(route.request().postData() ?? '');
    return route.fulfill({ status: 409, json: { error: 'conflict', message: 'Not in this test' } });
  });
  await page.goto(`${stack.base}/approvals`);
  const card = page.locator('.decision').first();
  await card.getByLabel(/^Comment/).fill('No NOC slot', { timeout: 45_000 });
  for (const name of [/^Approve…/, /^Reject…/]) {
    await card.getByRole('button', { name }).dblclick();
    const dialog = page.getByRole('dialog');
    // The whole question is on the screen, with the run it is about, and still asks.
    await expect(dialog).toContainText(/ of .+ #\d+/);
    await expect(dialog).toBeInViewport({ ratio: 1 });
    await expect(dialog.getByRole('button', { name: 'Keep waiting' })).toBeFocused();
    expect(sent).toEqual([]);
    await dialog.getByRole('button', { name: 'Keep waiting' }).click();
    await expect(dialog).toBeHidden();
  }
  await card.getByRole('button', { name: /^Approve…/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Approve' }).click();
  await expect.poll(() => sent.length).toBe(1);
});
