// 0.7.4 conversation shots (dev only). Serves harness/im-conversations.html
// with Vite on a free port, shoots each fixture scene in light (warm) and
// dark with Playwright (Chrome), and writes a side-by-side compare page
// (left: the approved v3.1 mockup shot, right: build). No Host is started.
//
//   node packages/web/harness/shoot-im-conversations.mjs [--mockup <dir>] [--out /tmp/im-conv] [scene ...]
import { createServer } from 'vite';
import { chromium } from '@playwright/test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startBrowser } from '../../../scripts/start-browser.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args.splice(i, 2)[1] : fallback; };
const mockup = flag('--mockup', join(process.env.HOME, 'Coding/Gian-Dev-worktrees/design-im-mockup/design/im-mockup'));
const out = flag('--out', '/tmp/im-conv');
const only = args;

// The mockup's app window inside its 1600×980 page is about 1570×890 CSS px.
const SIZE = { wide: { width: 1570, height: 890 }, narrow: { width: 900, height: 890 } };

const BASE = [
  { name: 'channel-status', q: 'scene=channel', mock: 'sidebar-active-off' },
  { name: 'channel-thread', q: 'scene=thread', mock: 'wake-two-bots' },
  { name: 'dm', q: 'scene=dm', mock: 'dm-threads' },
  { name: 'dm-thread', q: 'scene=dmthread', mock: 'dm-thread-question' },
  { name: 'status-tasks', q: 'scene=tasks', mock: 'status-tasks' },
  { name: 'filter-active', q: 'scene=active', mock: 'sidebar-active-on' },
  { name: 'filter-unread', q: 'scene=unread', mock: 'sidebar-unread' },
  { name: 'filter-needs', q: 'scene=needs', mock: 'sidebar-needs-you' },
  { name: 'narrow-thread', q: 'scene=thread', mock: 'narrow-handoff', width: 'narrow' },
  { name: 'revoked', q: 'scene=revoked', mock: null },
  // Owner feedback 2026-12-08 (no mockup frame): Threads, folded sections, Later.
  { name: 'threads', q: 'scene=threads', mock: null },
  { name: 'collapsed', q: 'scene=collapsed', mock: 'sidebar-active-off' },
  { name: 'filter-later', q: 'scene=later', mock: null },
];
const SCENES = BASE.flatMap(scene => [
  { ...scene, name: `${scene.name}-light`, q: `${scene.q}&theme=warm`, mock: scene.mock && `${scene.mock}-light` },
  { ...scene, name: `${scene.name}-dark`, q: `${scene.q}&theme=dark`, mock: scene.mock && `${scene.mock}-dark` },
]);

const server = await createServer({ root: join(here, '..'), configFile: join(here, '..', 'vite.config.ts'), logLevel: 'error',
  server: { port: 0, strictPort: false, proxy: {} } });
await server.listen();
const base = server.resolvedUrls.local[0].replace(/\/$/, '');
const browser = await startBrowser(() => chromium.launch({ channel: 'chrome', headless: true }));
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
  await page.route('**/api/**', route => route.request().url().includes('/logo/') ? route.fallback()
    : route.fulfill({ contentType: 'application/json', body: '{}' }));
  return page;
}

async function compare(scene, buildPng, size) {
  const build = buildPng.toString('base64');
  const mock = scene.mock ? (await readFile(join(mockup, 'shots', `${scene.mock}.png`))).toString('base64') : null;
  const html = `<!doctype html><body style="margin:0;background:#222;font:13px system-ui;color:#eee">
    <div style="display:flex;gap:16px;padding:12px;align-items:flex-start">
      ${mock ? `<figure style="margin:0"><figcaption style="padding:0 0 6px">Mockup · ${scene.mock}.png</figcaption>
        <img src="data:image/png;base64,${mock}" style="width:1600px;display:block"></figure>` : ''}
      <figure style="margin:0"><figcaption style="padding:0 0 6px">Build · ${scene.name}</figcaption>
        <img src="data:image/png;base64,${build}" style="width:${size.width}px;display:block"></figure>
    </div></body>`;
  const page = await browser.newPage({ viewport: { width: (mock ? 1600 + 16 : 0) + size.width + 40, height: 400 }, deviceScaleFactor: 1 });
  await page.setContent(html);
  await page.waitForTimeout(150);
  await page.screenshot({ path: join(out, `${scene.name}.compare.png`), fullPage: true });
  await page.close();
}

for (const scene of SCENES) {
  if (only.length && !only.some(name => scene.name.startsWith(name))) continue;
  const size = SIZE[scene.width ?? 'wide'];
  const page = await harnessPage(size);
  await page.goto(`${base}/harness/im-conversations.html?${scene.q}&width=${scene.width ?? 'wide'}`);
  await page.waitForSelector('[data-testid="conversation-sidebar"]');
  await page.waitForTimeout(500);
  await page.mouse.move(1, 1);
  const png = await page.screenshot();
  await writeFile(join(out, `${scene.name}.png`), png);
  await compare(scene, png, size);
  await page.close();
  console.log('shot', scene.name);
}

await browser.close();
await server.close();
if (errors.length) { console.error('page errors:\n' + errors.join('\n')); process.exitCode = 1; }
