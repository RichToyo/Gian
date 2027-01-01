/**
 * Dev-only probe (0.7.6 reactions): hovering a message, its chips and its
 * "Add reaction" action, and opening the picker, moves nothing — every row's
 * box stays put (the 0.7.3 hover fix), in a DM and in its thread in the
 * right sidebar, at a small and a large window (in the scrolled content's
 * coordinates). Prints the largest shift per
 * case; exit 1 when any is over 0.5px. Nothing leaves the browser.
 *
 *   node harness/check-reaction-hover.mjs
 */
import { createServer } from 'vite';
import { chromium } from '@playwright/test';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startBrowser } from '../../../scripts/start-browser.mjs';

const here = dirname(fileURLToPath(import.meta.url));
process.env.GIAN_HOST_PORT = '9';
delete process.env.GIAN_PORT;
const server = await createServer({ root: join(here, '..'), configFile: join(here, '..', 'vite.config.ts'), logLevel: 'error',
  server: { port: 0, strictPort: false, proxy: {} } });
await server.listen();
const base = server.resolvedUrls.local[0].replace(/\/$/, '');
const browser = await startBrowser(() => chromium.launch({ channel: 'chrome', headless: true }));
const cases = [
  { name: 'dm', scope: '.cv-col', thread: false },
  { name: 'dm thread (sidebar)', scope: '[data-testid="thread-pane"]', thread: true },
];
const windows = [{ width: 1024, height: 640 }, { width: 1920, height: 1080 }];
let failed = false;
try {
  for (const viewport of windows) {
    for (const scene of cases) {
      const page = await browser.newPage({ viewport });
      await page.route(url => /^\/(api|ws)(\/|$)/.test(url.pathname), route => route.fulfill({ status: 404, contentType: 'application/json', body: '{}' }));
      await page.goto(`${base}/harness/app-conversations.html?host=channels&reactions=1`);
      await page.waitForSelector('[data-testid="host-conversations-sidebar"]', { timeout: 20000 });
      await page.click('[data-testid="bot:inbox:open"]');
      if (scene.thread) await page.click('[data-testid="thread-link-update"]');
      await page.waitForSelector(`${scene.scope} .cv-rx`);
      await page.waitForTimeout(300);
      // In the scrolled content's coordinates: scrolling a row into view to
      // hover it is not a shift; anything that moves a row inside it is.
      const boxes = () => page.evaluate(scope => [...document.querySelector(scope).querySelectorAll('[data-entry-id], .cv-rx, .cv-bd')]
        .map(node => {
          const scroller = node.closest('.cv-scroll, .cv-pane-body');
          const origin = scroller.getBoundingClientRect();
          const r = node.getBoundingClientRect();
          return [r.x - origin.x, r.y - origin.y + scroller.scrollTop, r.width, r.height];
        }), scene.scope);
      const before = await boxes();
      let worst = 0;
      const check = async () => {
        const now = await boxes();
        now.forEach((box, i) => box.forEach((value, j) => { worst = Math.max(worst, Math.abs(value - (before[i]?.[j] ?? Infinity))); }));
      };
      const rows = page.locator(`${scene.scope} [data-entry-id]`);
      for (let i = 0; i < await rows.count(); i += 1) { await rows.nth(i).hover(); await check(); }
      const chips = page.locator(`${scene.scope} .cv-rc`);
      for (let i = 0; i < await chips.count(); i += 1) { await chips.nth(i).hover(); await check(); }
      const action = page.locator(`${scene.scope} .cv-acts > button`).first();
      await action.hover({ force: true });
      await check();
      await action.click({ force: true });
      await page.waitForSelector(`${scene.scope} .cv-picker`);
      await check();
      await page.keyboard.press('Escape');
      const ok = worst <= 0.5 && before.length > 0;
      if (!ok) failed = true;
      console.log(JSON.stringify({ window: `${viewport.width}x${viewport.height}`, case: scene.name, ok, boxes: before.length, maxShiftPx: worst }));
      await page.close();
    }
  }
} finally {
  await browser.close();
  await server.close();
}
process.exit(failed ? 1 : 0);
