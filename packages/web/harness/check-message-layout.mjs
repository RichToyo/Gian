// Messages on a bot's page, in a Worker's session and in an IM channel in the
// real App (harness/app-conversations.html, dev only).
//
// 1. Words, times and the composer (and the names of a channel) follow the chat
//    text size (14px → 17.5px is ×1.25) and have the same size on every page.
// 2. Hovering a row moves no row.
// 3. An answer starts where the box does, in a channel after the face.
//
//   node packages/web/harness/check-message-layout.mjs [out-dir]
import { createServer } from 'vite';
import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startBrowser } from '../../../scripts/start-browser.mjs';
import { botPage, click } from './acceptance/steps.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const out = process.argv[2] ? resolve(process.argv[2]) : null;
const PAGES = {
  bot: { query: '&turns=1', go: botPage },
  worker: { query: '&bots6=work&turns=1', go: async page => {
    await botPage(page);
    await click('[data-testid="botpane-worker-w-checkout"] > .ui-open')(page);
  }, root: '[data-testid="session-frame"] ' },
  channel: { query: '', go: click('channel:build') },
};
const ALL = { text: '.cv-col .msg-text', time: '.cv-col .cv-when time', composer: '.composer-rich-editor' };
const PARTS = { bot: ALL, worker: ALL, channel: { ...ALL, name: '.cv-col .cv-hd b', time: '.cv-col .cv-hd time' } };

const server = await createServer({ root: join(here, '..'), configFile: join(here, '..', 'vite.config.ts'), logLevel: 'error',
  server: { port: 0, strictPort: false, proxy: {} } });
await server.listen();
const base = server.resolvedUrls.local[0].replace(/\/$/, '');
const browser = await startBrowser(() => chromium.launch({ channel: 'chrome' }));
const report = {};
if (out) await mkdir(out, { recursive: true });
try {
  await Promise.all(Object.entries(PAGES).flatMap(([name, { query, go, root = '' }]) => [14, 17.5].map(async px => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, timezoneId: 'UTC', locale: 'en-US' });
    page.setDefaultTimeout(60000);
    await page.goto(`${base}/harness/app-conversations.html?host=channels&theme=warm&im=rich&chatPx=${px}${query}`);
    await go(page);
    await page.waitForSelector(root + ALL.text);
    await page.waitForSelector(root + ALL.composer);
    await page.waitForTimeout(400);
    const at = `${name} at ${px}px`;
    const sizes = await page.evaluate(([parts, root]) => Object.fromEntries(Object.entries(parts).map(([part, selector]) => {
      const node = document.querySelector(root + selector);
      return [part, node ? parseFloat(getComputedStyle(node).fontSize) : null];
    })), [PARTS[name], root]);
    const starts = await page.evaluate(root => {
      const answer = [...document.querySelectorAll(`${root}.cv-col .cv-msg:not([data-author="user"], [data-continued])`)].find(node => node.querySelector('.msg-text'));
      const left = node => node.getBoundingClientRect().left;
      return Math.round(left(answer.querySelector('.msg-text')) - left(document.querySelector(`${root}.composer`)));
    }, root);
    const rows = page.locator(`${root}.cv-col .cv-msg`);
    const boxes = () => rows.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().toJSON()));
    const count = Math.min(await rows.count(), 6);
    assert.ok(count > 1, `${at}: only ${count} rows`);
    for (let i = 0; i < count; i += 1) {
      const row = rows.nth(i);
      await row.scrollIntoViewIfNeeded();
      await page.mouse.move(1, 1);
      const before = await boxes();
      await row.hover({ position: { x: 100, y: 6 } });
      await page.waitForTimeout(50);
      assert.deepEqual(await boxes(), before, `${at}: hovering row ${i} moved a row`);
    }
    if (out) await page.screenshot({ path: join(out, `${name}-${px}.png`) });
    (report[name] ??= {})[px] = { sizes, starts, rows: count };
    await page.close();
  })));
  for (const [name, { 14: usual, 17.5: large }] of Object.entries(report)) {
    for (const part of Object.keys(PARTS[name])) {
      assert.ok(usual.sizes[part], `${name}: no ${part}`);
      assert.ok(Math.abs(large.sizes[part] - usual.sizes[part] * 1.25) < 0.05, `${name}: ${part} goes from ${usual.sizes[part]}px to ${large.sizes[part]}px`);
    }
    for (const part of Object.keys(ALL)) assert.equal(usual.sizes[part], report.channel[14].sizes[part], `${name}: ${part} differs from a channel`);
    assert.equal(usual.starts, name === 'channel' ? 40 : 0, `${name}: where the words start`); // the face at 16, the words at 60, the box at 20
  }
  if (out) await writeFile(join(out, 'measurements.json'), JSON.stringify(report, null, 2));
  console.log('ok', JSON.stringify(report));
} finally {
  await browser.close();
  await server.close();
}
