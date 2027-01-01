/**
 * Dev-only probe: a long thread (40 replies) opened from a DM and from a
 * channel (wherever the app shows it), and the DM and channel themselves
 * with 40 posts, at a small and a large window. Prints, per case, whether
 * the list scrolls on its own and whether the composer is fully inside the
 * window (typeable), at the top of the list and at the bottom. A short
 * thread (the fixture's 2–3 replies): its composer sits right under the
 * last reply. Exit 1 when any case fails. Nothing leaves the browser.
 *
 *   node harness/probe-thread-scroll.mjs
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
  { name: 'short dm thread', open: '[data-testid="bot:inbox:open"]', link: 'thread-link-update', short: true },
  { name: 'short channel thread', open: '[data-testid="channel:build"]', link: 'thread-link-question', short: true },
  { name: 'dm thread', open: '[data-testid="bot:inbox:open"]', link: 'thread-link-update' },
  { name: 'channel thread', open: '[data-testid="channel:build"]', link: 'thread-link-question' },
  { name: 'dm', open: '[data-testid="bot:inbox:open"]' },
  { name: 'channel', open: '[data-testid="channel:build"]' },
];
const windows = [{ width: 1024, height: 640 }, { width: 1920, height: 1080 }];
let failed = false;
try {
  for (const viewport of windows) {
    for (const scene of cases) {
      const page = await browser.newPage({ viewport });
      await page.route(url => /^\/(api|ws)(\/|$)/.test(url.pathname), route => route.fulfill({ status: 404, contentType: 'application/json', body: '{}' }));
      await page.goto(`${base}/harness/app-conversations.html?host=channels${scene.short ? '' : '&longthread=40&longhistory=40'}`);
      await page.waitForSelector('[data-testid="host-conversations-sidebar"]', { timeout: 20000 });
      await page.click(scene.open);
      if (scene.link) {
        await page.click(`[data-testid="${scene.link}"]`);
        await page.waitForSelector('[data-testid="thread-pane"] [data-testid="thread-composer"]');
      } else {
        await page.waitForSelector('.cv-view [data-testid="main-composer"]');
      }
      await page.waitForTimeout(500);
      const sel = scene.link
        ? { pane: '[data-testid="thread-pane"]', body: '.cv-pane-body', composer: '[data-testid="thread-composer"]', rows: '[data-entry-id]' }
        : { pane: '.cv-view .cv-col', body: '.cv-scroll', composer: '[data-testid="main-composer"]', rows: '[data-entry-id]' };
      const measure = () => page.evaluate(sel => {
        const pane = document.querySelector(sel.pane);
        const body = pane.querySelector(sel.body);
        const composer = pane.querySelector(sel.composer);
        const box = composer.getBoundingClientRect();
        return {
          paneHeight: Math.round(pane.getBoundingClientRect().height),
          bodyScrolls: body.scrollHeight > body.clientHeight + 1,
          bodyClient: body.clientHeight, bodyScroll: body.scrollHeight, scrollTop: Math.round(body.scrollTop),
          composerInView: box.top >= 0 && box.bottom <= window.innerHeight + 0.5 && box.height > 20,
          composerTop: Math.round(box.top), composerBottom: Math.round(box.bottom), windowHeight: window.innerHeight,
          lastReplyVisible: (() => {
            const rows = [...body.querySelectorAll(sel.rows)];
            const last = rows.at(-1)?.getBoundingClientRect();
            const view = body.getBoundingClientRect();
            // Above the composer when it docks inside the list (a thread).
            const floor = body.contains(composer) ? box.top : view.bottom;
            return Boolean(last && last.bottom <= floor + 1 && last.top >= view.top - 1);
          })(),
          gapUnderLastReply: (() => {
            const last = [...body.querySelectorAll(sel.rows)].at(-1)?.getBoundingClientRect();
            return last ? Math.round(box.top - last.bottom) : null;
          })(),
        };
      }, sel);
      await page.evaluate(sel => { document.querySelector(sel.pane).querySelector(sel.body).scrollTop = 0; }, sel);
      const top = await measure();
      await page.evaluate(sel => { const body = document.querySelector(sel.pane).querySelector(sel.body); body.scrollTop = body.scrollHeight; }, sel);
      const bottom = await measure();
      const ok = scene.short
        // Short: nothing to scroll; the composer right under the last reply (not pinned to the bottom).
        ? !top.bodyScrolls && top.composerInView && top.gapUnderLastReply !== null && top.gapUnderLastReply >= 0 && top.gapUnderLastReply < 40
        : top.bodyScrolls && top.composerInView && bottom.composerInView && bottom.lastReplyVisible && bottom.scrollTop > 0;
      if (!ok) failed = true;
      console.log(JSON.stringify({ window: `${viewport.width}x${viewport.height}`, from: scene.name, ok, top, bottom }));
      await page.close();
    }
  }
} finally {
  await browser.close();
  await server.close();
}
process.exit(failed ? 1 : 0);
