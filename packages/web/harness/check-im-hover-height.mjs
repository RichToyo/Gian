/**
 * Dev-only probe (v0.8.2 WS-5b, im.md §6–§7): hovering any message in the
 * grouped #Build timeline and in its thread pane, focusing its hover bar and
 * opening its More menu never changes a row's height or position. The hover
 * bar and the menu sit over the rows; a continuation row's gutter time keeps
 * its space at rest. Measures every `.cv-msg` (in the scrolled content's
 * coordinates) in light and dark, prints the largest change per case, and
 * exits 1 when any is over 0.5px. Nothing leaves the browser.
 *
 *   node harness/check-im-hover-height.mjs
 */
import { harnessAllow, harnessUrl, launchBrowser, offlinePage, READY, startHarnessServer } from './acceptance/lib.mjs';
import { channel, click, waitFor } from './acceptance/steps.mjs';

const QUERY = '&im=rich&reactions=1&receipts=full&grouped=1';
const CASES = [
  { name: 'timeline', scope: '[data-testid="conversation-build"] .cv-scroll', steps: [channel('build')] },
  { name: 'thread pane', scope: '[data-testid="thread-pane"]', steps: [channel('build'), click('thread-link-question'), waitFor('thread-pane')] },
];

const server = await startHarnessServer();
const browser = await launchBrowser();
let failed = false;
try {
  for (const theme of ['light', 'dark']) {
    for (const scene of CASES) {
      const { context, page, pageErrors } = await offlinePage(browser, harnessAllow(server.origin), { colorScheme: theme });
      await page.goto(harnessUrl(server.base, { query: QUERY }, theme));
      await page.waitForSelector(READY, { timeout: 30000 });
      for (const step of scene.steps) await step(page);
      await page.waitForTimeout(400);
      const boxes = () => page.evaluate(scope => [...document.querySelectorAll(`${scope} .cv-msg`)].map(node => {
        const scroller = node.closest('.cv-scroll, .cv-pane-body');
        const origin = scroller.getBoundingClientRect();
        const r = node.getBoundingClientRect();
        return [r.y - origin.y + scroller.scrollTop, r.height];
      }), scene.scope);
      const before = await boxes();
      let worst = 0;
      const check = async () => {
        const now = await boxes();
        if (now.length !== before.length) worst = Infinity;
        now.forEach((box, i) => box.forEach((value, j) => { worst = Math.max(worst, Math.abs(value - (before[i]?.[j] ?? Infinity))); }));
      };
      const rows = page.locator(`${scene.scope} .cv-msg`);
      const count = await rows.count();
      let menus = 0;
      for (let i = 0; i < count; i += 1) {
        const row = rows.nth(i);
        await row.hover();
        await check();
        const more = row.locator(':scope > .cv-acts [data-testid^="act-more-"]');
        if (await more.count() === 0) continue;
        await more.click();
        await page.locator('[role="menu"]').waitFor();
        menus += 1;
        await check();
        await page.keyboard.press('Escape');
        await check();
      }
      const ok = worst <= 0.5 && count > 0 && menus > 0 && pageErrors.length === 0;
      if (!ok) failed = true;
      console.log(JSON.stringify({ theme, case: scene.name, ok, rows: count, menusOpened: menus, maxChangePx: worst, pageErrors }));
      await context.close();
    }
  }
} finally {
  await browser.close();
  await server.close();
}
process.exit(failed ? 1 : 0);
