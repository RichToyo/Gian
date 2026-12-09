// Run from the repository root. Pass an output directory to save measurements and screenshots.
import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';

async function stylesheet(file) {
  const source = await readFile(file, 'utf8');
  const imports = [...source.matchAll(/@import url\('([^']+)'\);/g)];
  const chunks = await Promise.all(imports.map(([, path]) => stylesheet(path === '@gian/chat-ui/styles.css'
    ? 'packages/chat-ui/styles/chat-ui.css' : resolve(dirname(file), path))));
  return source.replace(/@import url\('([^']+)'\);/g, () => chunks.shift());
}

const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage({ viewport: { width: 348, height: 720 } });
  const chips = ['👍', '❤️', '🎉', '👀', '✅', '🚀'].map(emoji =>
    `<button class="bc-rc"><span class="e">${emoji}</span>1</button>`
  ).join('');
  const row = `<div class="bc-msg">
    <div class="bc-gut"></div><div class="bc-main">
      <div class="bc-bd">Channel message</div>
      <div class="bc-rx">${chips}<span class="bc-rx-add-wrap">
        <button class="bc-rx-add"><svg aria-hidden="true"></svg></button>
      </span></div>
    </div></div>`;
  const session = '<div class="msg"><div class="msg-body"><div class="msg-text md">Session <code>message</code></div><div class="msg-foot">Copy</div></div></div>';
  await page.setContent(`
    <div class="transcript">${session.repeat(3)}</div>
    <div class="composer"><div class="composer-md-h1">Draft heading</div></div>
    <div class="bc-col">${row.repeat(3)}</div>
    <aside class="status-panel bc-thread"><div class="bc-th-list">${row.repeat(3)}</div></aside>
    <aside class="status-panel"><dl class="sp-facts"><dt>Status</dt><dd>Ready</dd></dl></aside>`);
  for (const name of ['index', 'status-panel', 'bot-channel']) {
    await page.addStyleTag({ content: await stylesheet('packages/web/src/styles/' + name + '.css') });
  }
  const sizes = [];
  const out = process.argv[2];
  for (const px of [14, 17.5]) {
    await page.evaluate(px => document.body.style.setProperty('--chat-zone-scale', String(px / 14)), px);
    sizes.push(await page.locator('.msg-text,.msg-text code,.composer-md-h1,.bc-col .bc-bd,.bc-th-list .bc-bd,.sp-facts dd').evaluateAll(nodes => nodes.map(n => getComputedStyle(n).fontSize)));
    if (out) await page.screenshot({ path: resolve(out, 'font-' + px + '.png') });
  }
  const measurements = {};
  for (const selector of ['.bc-col .bc-msg', '.bc-thread .bc-msg', '.transcript .msg']) {
    const rows = page.locator(selector);
    const target = rows.nth(1);
    await target.scrollIntoViewIfNeeded();
    await page.mouse.move(0, 0);
    const boxes = () => rows.evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect().toJSON()));
    const before = await boxes();
    await target.hover();
    measurements[selector] = { before, during: await boxes() };
    if (out && selector.startsWith('.bc-col')) await page.screenshot({ path: resolve(out, 'hover.png') });
  }
  if (out) await writeFile(resolve(out, 'measurements.json'), JSON.stringify({ sizes, measurements }, null, 2));
  for (const { before, during } of Object.values(measurements)) assert.deepEqual(during, before);
  sizes[0].forEach((size, i) => assert.equal(parseFloat(sizes[1][i]), parseFloat(size) * 1.25));
} finally {
  await browser.close();
}
