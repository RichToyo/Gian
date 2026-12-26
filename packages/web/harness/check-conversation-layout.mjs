// 0.7.4 conversation layout check (dev only), the rendered counterpart of
// test/conversation-css.test.ts and of harness/check-message-layout.mjs on
// the 0.7.3 font/hover fix. Serves harness/im-conversations.html with Vite
// on a free port and, with Playwright (Chrome), checks the real components:
//
// 1. Font size: text in the channel/DM column, the thread drawer, Status ›
//    Tasks and Threads scales with the chat font size setting
//    (--chat-zone-scale, as App.tsx sets it): 14px → 17.5px is ×1.25.
// 2. Hover: hovering a message, its thread line, a thread reply, a task or a
//    followed thread moves no row (0px bounding-box delta).
// 3. One type everywhere (v0.8.4): at the smallest, default and largest chat
//    size and in several font families, message text and the composer in the
//    thread drawer compute to the size and family of the main column's. In the
//    real App (harness/app-conversations.html) the same holds for the rich
//    composers, Later, Drafts, Threads, the edit box, the outbox and the
//    Forward note; and at its minimum width the drawer still fits its parts.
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
  { scene: 'thread', text: ['.cv-col .cv-bd', '.cv-col .cv-hd b', '.cv-col .cv-tag', '.cv-col .cv-day', '.cv-col .cv-tl', '.cv-thread-drawer .cv-bd', '.cv-thread-drawer .cv-also-tag'],
    hover: [{ rows: '.cv-col .cv-msg', target: '.cv-col .cv-tl' }, { rows: '.cv-col .cv-msg', target: '.cv-col .cv-msg' },
      { rows: '.cv-thread-drawer .cv-msg', target: '.cv-thread-drawer .cv-msg' }], hoverAt: ['wide'] },
  // The DM with no pane open, so the timeline is hoverable when narrow too.
  { scene: 'dm', text: ['.cv-col .cv-bd', '.cv-col .cv-tl'],
    hover: [{ rows: '.cv-col .cv-msg', target: '.cv-col .cv-tl' }, { rows: '.cv-col .cv-msg', target: '.cv-col .cv-threadlink' }] },
  { scene: 'tasks', text: ['.cv-pane-hd', '.cv-pane-body'], hover: [{ rows: '.cv-pane-body > *', target: '.cv-pane-body button' }] },
  { scene: 'threads', text: ['.cv-followed .cv-bd', '.cv-followed-ctx', '.cv-followed-where'],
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

async function open(scene, chatPx, width = 1570, layout = 'wide', chatFont = '') {
  const page = await browser.newPage({ viewport: { width, height: 890 }, timezoneId: 'UTC', locale: 'en-US' });
  page.on('pageerror', error => errors.push(String(error)));
  await page.route('**/api/**', route => route.fulfill({ status: 404, body: '' }));
  await page.goto(`${base}/harness/im-conversations.html?scene=${scene}&theme=warm&width=${layout}&chatPx=${chatPx}${chatFont ? `&chatFont=${encodeURIComponent(chatFont)}` : ''}`);
  await page.waitForSelector('[data-testid="conversation-sidebar"]');
  await page.waitForTimeout(400);
  return page;
}

// Size and family of the first visible match, as the browser computed them.
const typeOf = (page, selector) => page.evaluate(at => {
  const node = [...document.querySelectorAll(at)].find(element => element.getClientRects().length > 0);
  if (!node) return null;
  const { fontSize, fontFamily } = getComputedStyle(node);
  return { size: fontSize, family: fontFamily };
}, selector);
const CHAT_SIZES = [12, 17.5, 20];
const FAMILIES = ['Georgia, serif', 'Menlo, monospace'];

/** Main column and thread drawer side by side: body text and composers. */
async function checkType() {
  const seen = {};
  await Promise.all(CHAT_SIZES.flatMap(px => FAMILIES.map(async family => {
    const page = await open('thread', px, 1570, 'wide', family);
    const main = await typeOf(page, '.cv-col .cv-bd.msg-text');
    const input = await typeOf(page, '.cv-col .cv-composer textarea');
    const at = `${px}px ${family}`;
    assert.deepEqual(main, { size: `${px}px`, family }, `${at}: main column text`);
    assert.equal(input?.family, family, `${at}: main composer family`);
    assert.equal(await page.locator('.cv-thread-drawer').count(), 1, `${at}: no thread drawer`);
    assert.deepEqual(await typeOf(page, '.cv-thread-drawer .cv-bd.msg-text'), main, `${at}: thread drawer text`);
    assert.deepEqual(await typeOf(page, '.cv-thread-drawer .cv-composer textarea'), input, `${at}: thread drawer composer`);
    seen[at] = { text: main, composer: input };
    await page.close();
  })));
  console.log('ok type', Object.keys(seen).length, 'size and family pairs');
  return seen;
}

/** The real App: every other place where people read or write message text. */
async function checkApp() {
  const id = name => `[data-testid="${name}"]`;
  const thread = async page => { await page.click(id('thread-link-question')); await page.waitForSelector('.cv-thread-drawer .cv-bd.msg-text'); };
  const more = async page => { await page.hover(id('post-question')); await page.click(id('act-more-question')); };
  // Each place: how to get there, its message text, its composer.
  const places = [
    { name: 'thread', channel: true, query: '&richthread=1', go: thread, text: ['.cv-thread-drawer .cv-bd.msg-text'], input: ['.cv-thread-drawer .imc-input'] },
    { name: 'edit box', channel: true, go: async page => { await more(page); await page.click(id('act-edit-question')); }, input: ['.imc-edit-box .imc-input'] },
    { name: 'outbox', channel: true, query: '&fail=1', go: async page => { await page.click('.cv-col .imc-input'); await page.keyboard.type('Ship it'); await page.keyboard.press('Enter'); }, text: ['.imc-out-body'] },
    { name: 'forward note', channel: true, go: async page => { await more(page); await page.click(id('act-forward-question')); }, text: [id('forward-note')] },
    { name: 'Later', go: page => page.click(id('im-later-entry')), text: ['.cv-later-body'] },
    { name: 'Drafts', draft: true, go: page => page.click(id('im-drafts-entry')), text: ['.cv-li-txt'] },
    { name: 'Threads', go: page => page.click(id('threads-entry')), text: ['.cv-followed-root .cv-bd', '.cv-followed-replies .cv-bd.msg-text'], input: ['.cv-followed-reply-stub'] },
  ];
  const jobs = places.flatMap(place => CHAT_SIZES.map((px, i) => ({ place, px, family: FAMILIES[i % FAMILIES.length] })));
  const seen = {};
  const work = async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) {
      const { place, px, family } = job;
      const at = `${place.name} at ${px}px ${family}`;
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, timezoneId: 'UTC', locale: 'en-US' });
      page.on('pageerror', error => errors.push(`${at}: ${error}`));
      // The drawer opens at its minimum width.
      await page.addInitScript(() => localStorage.setItem('gian.pane.width.conversation-thread', '320'));
      await page.goto(`${base}/harness/app-conversations.html?host=channels&theme=warm&im=rich&reactions=1&receipts=full&grouped=1&mentions=1&groups=1${place.draft ? '' : '&draft=0'}${place.query ?? ''}`);
      await page.waitForSelector(id('threads-entry'));
      if (place.channel) { await page.click(id('channel:build')); await page.waitForSelector('.cv-col .cv-bd.msg-text'); }
      await page.evaluate(([scale, stack]) => {
        document.body.style.setProperty('--chat-zone-scale', String(scale));
        document.body.style.setProperty('--chat-font-family', stack);
      }, [px / 14, family]);
      await place.go(page);
      for (const [kind, list, size] of [['text', place.text ?? [], px], ['composer', place.input ?? [], px / 14 * 15]]) {
        for (const selector of list) {
          await page.waitForSelector(selector);
          const found = await typeOf(page, selector);
          assert.ok(found, `${at}: ${selector} not rendered`);
          assert.ok(Math.abs(parseFloat(found.size) - size) < 0.02, `${at}: ${kind} ${selector} is ${found.size}, not ${size}px`);
          assert.equal(found.family, family, `${at}: ${kind} ${selector} family`);
          seen[`${at}: ${selector}`] = found;
        }
      }
      if (place.name === 'thread') {
        const fit = await page.locator('.cv-thread-drawer').evaluate(drawer => {
          const box = node => node.getBoundingClientRect();
          const head = [...drawer.querySelector('.psd-head').children].map(box);
          const inside = [...drawer.querySelectorAll('.cv-composer, .cv-composer button, .cv-msg, .cv-rc, .psd-head > *, .cv-bd > *')].map(box);
          const title = node => { const { fontSize, fontWeight } = getComputedStyle(node); return `${fontSize} ${fontWeight}`; };
          const d = box(drawer);
          return { width: d.width, wide: drawer.scrollWidth - drawer.clientWidth,
            apart: head.every((b, i) => i === 0 || b.left >= head[i - 1].right - 0.5), whole: inside.every(b => b.left >= d.left - 0.5 && b.right <= d.right + 0.5),
            title: title(drawer.querySelector('.psd-title')), mainTitle: title(document.querySelector('.cv-col .cv-head h2')) };
        });
        assert.equal(fit.width, 312, `${at}: the drawer is ${fit.width}px, not its 320px minimum less the 8px inset`);
        assert.ok(fit.wide <= 0 && fit.apart && fit.whole, `${at}: the drawer's parts do not fit: ${JSON.stringify(fit)}`);
        assert.equal(fit.title, fit.mainTitle, `${at}: the drawer's title does not match the main title`);
      }
      if (out) await page.screenshot({ path: join(out, `app-${place.name.replace(/ /g, '-')}-${px}.png`) });
      await page.close();
    }
  };
  await Promise.all(Array.from({ length: 4 }, work));
  console.log('ok app', Object.keys(seen).length, 'measurements in', places.length, 'places');
  return seen;
}

try {
  await Promise.all([...SCENES.map(async ({ scene, text, hover, hoverAt }) => {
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
  }), checkType().then(seen => { report.type = seen; }), checkApp().then(seen => { report.app = seen; })]);
  if (errors.length) throw new Error('page errors:\n' + errors.join('\n'));
  if (out) await writeFile(join(out, 'measurements.json'), JSON.stringify(report, null, 2));
  console.log('conversation layout: message text and composers follow the chat font everywhere; hover moved nothing');
} finally {
  await browser.close();
  await server.close();
}
