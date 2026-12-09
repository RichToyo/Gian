// 0.7.4 conversation layout check (dev only), the rendered counterpart of
// test/conversation-css.test.ts and of harness/check-message-layout.mjs on
// the 0.7.3 font/hover fix. Serves harness/im-conversations.html with Vite
// on a free port and, with Playwright (Chrome), checks the real components:
//
// 1. Font size: text in the channel/DM column, the thread pane, Status ›
//    Tasks and Threads scales with the chat font size setting
//    (--chat-zone-scale, as App.tsx sets it): 14px → 17.5px is ×1.25.
// 2. Hover: hovering a message, its thread line, a thread reply, a task or a
//    followed thread moves no row (0px bounding-box delta).
// 3. Sidebar filters: All / Unread / Later / Needs you / Active stay on one
//    row of whole chips in the 330px sidebar and fit it at the default chat
//    size (17.5px) and the largest (20px); at a 1.25 UI scale they still keep
//    one row and scroll sideways instead of wrapping.
//
//   node packages/web/harness/check-conversation-layout.mjs [out-dir]
import { createServer } from 'vite';
import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const out = process.argv[2] ? resolve(process.argv[2]) : null;

// Per scene: the text whose computed size must follow the setting, and the
// rows that must not move while one of them is hovered.
const SCENES = [
  { scene: 'thread', text: ['.cv-col .cv-bd', '.cv-col .cv-hd b', '.cv-col .cv-tag', '.cv-col .cv-day', '.cv-col .cv-tl', '.cv-pane .cv-bd', '.cv-pane .cv-also-tag'],
    hover: [{ rows: '.cv-col .cv-msg', target: '.cv-col .cv-tl' }, { rows: '.cv-col .cv-msg', target: '.cv-col .cv-msg' },
      { rows: '.cv-pane .cv-msg', target: '.cv-pane .cv-msg' }], hoverAt: ['wide'] },
  // The DM with no pane open, so the timeline is hoverable when narrow too.
  { scene: 'dm', text: ['.cv-col .cv-bd', '.cv-col .cv-tl'],
    hover: [{ rows: '.cv-col .cv-msg', target: '.cv-col .cv-tl' }, { rows: '.cv-col .cv-msg', target: '.cv-col .cv-threadlink' }] },
  { scene: 'tasks', text: ['.cv-pane-hd', '.cv-pane-body'], hover: [{ rows: '.cv-pane-body > *', target: '.cv-pane-body button' }] },
  { scene: 'threads', text: ['.cv-followed-text', '.cv-followed-meta', '.cv-followed-where'],
    hover: [{ rows: '.cv-followed', target: '.cv-followed' }] },
];

const server = await createServer({ root: join(here, '..'), configFile: join(here, '..', 'vite.config.ts'), logLevel: 'error',
  server: { port: 0, strictPort: false, proxy: {} } });
await server.listen();
const base = server.resolvedUrls.local[0].replace(/\/$/, '');
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const errors = [];
const report = {};
if (out) await mkdir(out, { recursive: true });

// Hover runs wide at the default size, then narrow with the largest chat
// font across a sweep of window widths: a hint that enters the row on hover
// moves rows exactly where it makes the row wrap, wherever that falls.
const SWEEP = Array.from({ length: 21 }, (_, i) => 600 + i * 20);
const HOVER_AT = [{ widths: [1570], chatPx: 17.5, layout: 'wide' }, { widths: SWEEP, chatPx: 20, layout: 'narrow' }];

async function open(scene, chatPx, width = 1570, layout = 'wide') {
  const page = await browser.newPage({ viewport: { width, height: 890 }, timezoneId: 'UTC', locale: 'en-US' });
  page.on('pageerror', error => errors.push(String(error)));
  await page.route('**/api/**', route => route.fulfill({ status: 404, body: '' }));
  await page.goto(`${base}/harness/im-conversations.html?scene=${scene}&theme=warm&width=${layout}&chatPx=${chatPx}`);
  await page.waitForSelector('[data-testid="conversation-sidebar"]');
  await page.waitForTimeout(400);
  return page;
}

try {
  for (const { scene, text, hover, hoverAt } of SCENES) {
    const sizes = {};
    for (const chatPx of [14, 17.5]) {
      const page = await open(scene, chatPx);
      for (const selector of text) {
        const found = await page.locator(selector).first().evaluate(node => parseFloat(getComputedStyle(node).fontSize)).catch(() => null);
        assert.ok(found !== null, `${scene}: ${selector} not rendered`);
        (sizes[selector] ??= {})[chatPx] = found;
      }
      if (out) await page.screenshot({ path: join(out, `font-${scene}-${chatPx}.png`) });
      await page.close();
    }
    const moved = {};
    for (const at of HOVER_AT.filter(item => !hoverAt || hoverAt.includes(item.layout))) {
    const page = await open(scene, at.chatPx, at.widths[0], at.layout);
    for (const width of at.widths) {
    await page.setViewportSize({ width, height: 890 });
    for (const { rows, target } of hover) {
      const all = page.locator(rows);
      const count = await all.count();
      assert.ok(count > 0, `${scene}: no ${rows}`);
      const boxes = () => all.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().toJSON()));
      const targets = await page.locator(target).count();
      assert.ok(targets > 0, `${scene}: nothing to hover at ${target}`);
      for (let i = 0; i < Math.min(targets, 4); i += 1) {
        await page.mouse.move(1, 1);
        const before = await boxes();
        await page.locator(target).nth(i).hover();
        await page.waitForTimeout(50);
        const during = await boxes();
        moved[`${at.layout} ${target} #${i}`] = { rows: count, widths: at.widths.length, maxDelta: 0 };
        assert.deepEqual(during, before, `${scene} (${at.layout}, ${width}px): hovering ${target} #${i} moved ${rows}`);
      }
    }
    }
    if (out) await page.screenshot({ path: join(out, `hover-${scene}-${at.layout}.png`) });
    await page.close();
    }
    for (const [selector, at] of Object.entries(sizes)) {
      assert.equal(at[17.5], at[14] * 1.25, `${scene}: ${selector} is ${at[14]}px → ${at[17.5]}px, not ×1.25`);
    }
    report[scene] = { sizes, hover: moved };
    console.log('ok', scene, JSON.stringify(sizes));
  }
  const filters = {};
  for (const at of [{ chatPx: 17.5, fit: true }, { chatPx: 20, fit: true }, { chatPx: 20, uiScale: 1.25, fit: false }]) {
    for (const scene of ['channel', 'threads']) {
      const page = await open(scene, at.chatPx);
      if (at.uiScale) await page.evaluate(scale => document.body.style.setProperty('--zone-scale', String(scale)), at.uiScale);
      const row = await page.locator('[data-testid="sidebar-filters"]').evaluate(node => {
        const chips = [...node.querySelectorAll('[role="tab"]')];
        return {
          sidebar: node.closest('.hx-side').getBoundingClientRect().width,
          labels: chips.map(chip => chip.textContent),
          tops: [...new Set(chips.map(chip => Math.round(chip.getBoundingClientRect().top)))].length,
          heights: chips.map(chip => chip.getBoundingClientRect().height),
          whole: chips.every(chip => chip.scrollWidth <= chip.clientWidth),
          content: Math.ceil(chips.at(-1).getBoundingClientRect().right - chips[0].getBoundingClientRect().left),
          width: node.clientWidth, scrolls: getComputedStyle(node).overflowX, font: getComputedStyle(chips[0]).fontSize,
        };
      });
      const key = `${scene} chat ${at.chatPx}px${at.uiScale ? ` ui ×${at.uiScale}` : ''}`;
      filters[key] = row;
      assert.equal(row.sidebar, 330, `${key}: sidebar is ${row.sidebar}px`);
      assert.deepEqual(row.labels.map(label => label.replace(/\d+$/, '')), ['All', 'Unread', 'Later', 'Needs you', 'Active'], key);
      assert.equal(row.tops, 1, `${key}: filters wrapped onto ${row.tops} rows`);
      assert.ok(row.whole, `${key}: a filter label is clipped`);
      assert.ok(row.heights.every(height => height >= 24), `${key}: a filter is under 24px tall`);
      assert.equal(row.scrolls, 'auto', `${key}: the row must scroll sideways when it cannot fit`);
      if (at.fit) assert.ok(row.content <= row.width, `${key}: filters need ${row.content}px of ${row.width}px`);
      if (out && scene === 'channel') await page.locator('.hx-side').screenshot({ path: join(out, `filters-${at.chatPx}${at.uiScale ? '-ui125' : ''}.png`) });
      await page.close();
      console.log('ok filters', key, `${row.content}/${row.width}px`, row.font);
    }
  }
  report.filters = filters;
  if (errors.length) throw new Error('page errors:\n' + errors.join('\n'));
  if (out) await writeFile(join(out, 'measurements.json'), JSON.stringify(report, null, 2));
  console.log('conversation layout: font sizes follow the chat setting; hover moved nothing');
} finally {
  await browser.close();
  await server.close();
}
