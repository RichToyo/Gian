// Bot channel fidelity shots (dev only). Serves harness/im-channel.html with
// Vite, shoots each fixture scene with Playwright (Chrome) and puts it side
// by side with the approved mockup shot (left: mockup, right: build).
//
//   node packages/web/harness/shoot-im-channel.mjs [--mockup <dir>] [--out /tmp/im-ui] [scene ...]
//
// <dir> is design/im-mockup of the design/im-mockup branch (shots/, img/,
// logos/). Logos and the sample image are served from there by request
// interception, so nothing of the fixtures ships in the app's build.
import { createServer } from 'vite';
import { chromium } from '@playwright/test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args.splice(i, 2)[1] : fallback; };
const mockup = flag('--mockup', join(process.env.HOME, 'Coding/Gian-Dev-worktrees/design-im-mockup/design/im-mockup'));
const out = flag('--out', '/tmp/im-ui');
const only = args;

// Panel 2 inside the mockup's 1600×980 window (CSS px): wide and narrow.
const PANEL = { wide: { x: 338, y: 78, width: 1206, height: 884 }, narrow: { x: 550, y: 78, width: 746, height: 884 } };

const SCENES = [
  { name: 'wide-light', q: 'scene=channel&theme=warm&scrollTo=morning', mock: 'wide-light' },
  { name: 'wide-dark', q: 'scene=channel&theme=dark&scrollTo=morning', mock: 'wide-dark' },
  { name: 'wide-default-light', q: 'scene=channel&theme=light&scrollTo=morning', mock: 'wide-light' },
  { name: 'thread-light', q: 'scene=thread&theme=warm&scrollTo=morning', mock: 'thread-light' },
  { name: 'thread-dark', q: 'scene=thread&theme=dark&scrollTo=morning', mock: 'thread-dark' },
  { name: 'thread-message', q: 'scene=msgthread&theme=warm&scrollTo=morning', mock: 'thread-message' },
  { name: 'thread-owner', q: 'scene=ownthread&theme=warm&scrollTo=morning', mock: 'thread-owner' },
  { name: 'needs-you', q: 'scene=needs&theme=warm', mock: 'needs-you' },
  { name: 'job-done', q: 'scene=done&theme=warm&bottom=1', mock: 'job-done' },
  { name: 'status-background', q: 'scene=background&theme=warm', mock: 'status-background' },
  { name: 'narrow-channel-dark', q: 'scene=channel&theme=dark&scrollTo=morning', mock: 'narrow-channel-dark', width: 'narrow', openStatus: true },
  { name: 'narrow-thread-overlay', q: 'scene=thread&theme=warm&scrollTo=morning', mock: 'narrow-thread-overlay', width: 'narrow' },
  { name: 'card-in-progress', q: 'scene=channel&theme=warm', mock: 'card-in-progress', card: 'checkout' },
  { name: 'card-done', q: 'scene=done&theme=warm', mock: 'card-done', card: 'checkout' },
  { name: 'hover-toolbar-reactions', q: 'scene=channel&theme=warm&scrollTo=request', mock: 'hover-toolbar-reactions', hover: 'request' },
];

const server = await createServer({ root: join(here, '..'), configFile: join(here, '..', 'vite.config.ts'), logLevel: 'error',
  server: { port: 0, strictPort: false, proxy: {} } });
await server.listen();
const base = server.resolvedUrls.local[0].replace(/\/$/, '');
const browser = await chromium.launch({ channel: 'chrome', headless: true });
await mkdir(out, { recursive: true });
const errors = [];

async function harnessPage(viewport) {
  const page = await browser.newPage({ viewport, deviceScaleFactor: 2, timezoneId: 'UTC', locale: 'en-US' });
  page.on('pageerror', error => errors.push(String(error)));
  await page.route('**/api/proxies/*/logo/*', async route => {
    const [, proxy, theme] = new URL(route.request().url()).pathname.match(/proxies\/([^/]+)\/logo\/([^/]+)/);
    try { await route.fulfill({ contentType: 'image/png', body: await readFile(join(mockup, 'logos', `${proxy}-${theme}.png`)) }); }
    catch { await route.fulfill({ status: 404, body: '' }); }
  });
  await page.route('**/harness/checkout-trace.png', async route =>
    route.fulfill({ contentType: 'image/png', body: await readFile(join(mockup, 'img', 'checkout-trace.png')) }));
  await page.route('**/api/**', route => route.request().url().includes('/logo/') ? route.fallback()
    : route.fulfill({ contentType: 'application/json', body: '{}' }));
  return page;
}

async function compare(scene, buildPng, buildSize) {
  const mockPath = join(mockup, 'shots', `${scene.mock}.png`);
  const mockData = (await readFile(mockPath)).toString('base64');
  const buildData = buildPng.toString('base64');
  const panel = PANEL[scene.width ?? 'wide'];
  const clip = scene.card || scene.hover ? null : panel;
  const html = `<!doctype html><body style="margin:0;background:#222;font:13px system-ui;color:#eee">
    <div style="display:flex;gap:16px;padding:12px;align-items:flex-start">
      <figure style="margin:0"><figcaption style="padding:0 0 6px">Mockup · ${scene.mock}.png</figcaption>
        ${clip ? `<div style="width:${clip.width}px;height:${clip.height}px;overflow:hidden;position:relative;background:#000">
          <img src="data:image/png;base64,${mockData}" style="position:absolute;left:${-clip.x}px;top:${-clip.y}px;width:1600px"></div>`
          : `<img src="data:image/png;base64,${mockData}" style="display:block" onload="this.style.width=(this.naturalWidth/2)+'px'">`}</figure>
      <figure style="margin:0"><figcaption style="padding:0 0 6px">Build · ${scene.name}</figcaption>
        <img src="data:image/png;base64,${buildData}" style="width:${buildSize.width}px;display:block"></figure>
    </div></body>`;
  const page = await browser.newPage({ viewport: { width: 2 * (clip ? clip.width : buildSize.width) + 40, height: 400 }, deviceScaleFactor: 1 });
  await page.setContent(html);
  await page.waitForTimeout(150);
  await page.screenshot({ path: join(out, `${scene.name}.compare.png`), fullPage: true });
  await page.close();
}

for (const scene of SCENES) {
  if (only.length && !only.includes(scene.name)) continue;
  const panel = PANEL[scene.width ?? 'wide'];
  const page = await harnessPage({ width: panel.width, height: panel.height });
  await page.goto(`${base}/harness/im-channel.html?${scene.q}`);
  await page.waitForSelector('[data-testid="bot-channel"]');
  await page.mouse.move(1, 1);
  if (scene.openStatus) await page.click('.chat-status-pill');
  await page.waitForTimeout(scene.name === 'needs-you' ? 900 : 400);
  let png;
  let size = { width: panel.width, height: panel.height };
  if (scene.card) {
    const card = page.locator(`[data-testid="job-card-${scene.card}"]`);
    await card.scrollIntoViewIfNeeded();
    const box = await card.boundingBox();
    const clip = { x: box.x - 14, y: box.y - 14, width: box.width + 28, height: box.height + 28 };
    png = await page.screenshot({ clip });
    size = { width: clip.width, height: clip.height };
  } else if (scene.hover) {
    const row = page.locator(`[data-testid="row-${scene.hover}"]`);
    // Leave room above the row for the reaction's tooltip.
    await page.evaluate(() => { document.querySelector('.main-scroll').scrollTop -= 140; });
    await row.hover();
    const chip = row.locator('.bc-rc.mine').first();
    if (await chip.count()) await chip.hover();
    const box = await row.boundingBox();
    const clip = { x: Math.max(0, box.x - 20), y: Math.max(0, box.y - 120), width: Math.min(panel.width - Math.max(0, box.x - 20), box.width + 40), height: box.height + 140 };
    png = await page.screenshot({ clip });
    size = { width: clip.width, height: clip.height };
  } else {
    png = await page.screenshot();
  }
  await writeFile(join(out, `${scene.name}.png`), png);
  await compare(scene, png, size);
  await page.close();
  console.log('shot', scene.name);
}

await browser.close();
await server.close();
if (errors.length) { console.error('page errors:\n' + errors.join('\n')); process.exitCode = 1; }
