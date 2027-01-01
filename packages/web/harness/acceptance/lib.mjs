// 0.8.2 acceptance harness (WS-0): shared plumbing for shoot.mjs and
// compare.mjs. The real App runs in harness/app-conversations.html against the
// fake local Host; mockups run from files. Every request that is not the local
// Vite server (or a mockup file) is aborted and recorded, and so is any request
// that reaches the Vite proxy to a Host (/api, /ws): the harness answers those
// in the page, so a network request there is a leak, never data.
import { createServer } from 'vite';
import { chromium } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startBrowser } from '../../../../scripts/start-browser.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const WEB_DIR = resolve(here, '../..');
export const REPO_ROOT = resolve(WEB_DIR, '../..');
export const VIEWPORT = { width: 1440, height: 900 };
export const THEMES = ['light', 'dark'];
/** Build theme parameter per sheet theme: the App's light theme is `warm`. */
export const BUILD_THEME = { light: 'warm', dark: 'dark' };
/** Fixed start time for Date in every page, so relative labels stay stable
 *  between runs. Timers keep running in real time from there. */
export const CLOCK = '2026-12-14T10:00:00.000Z';
export const READY = '[data-testid="topbar-scope-im"]';
/** The App error boundary copy (conversations/ErrorBoundary.tsx). */
const ERROR_BOUNDARY_TEXT = /could not be displayed/i;

/** Minimal `--name value` / `--flag` parser. */
export function parseArgs(argv, flags = []) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) { out._.push(arg); continue; }
    const [name, inline] = arg.slice(2).split('=', 2);
    if (inline !== undefined) out[name] = inline;
    else if (flags.includes(name)) out[name] = true;
    else { out[name] = argv[i + 1]; i += 1; }
  }
  return out;
}

export const git = (...args) => execFileSync('git', ['-C', REPO_ROOT, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
export const gitBytes = (...args) => execFileSync('git', ['-C', REPO_ROOT, ...args], { maxBuffer: 64 * 1024 * 1024 });

/** The output directory must be outside the repository: PNGs never go in the tree. */
export async function outputDir(requested, fallbackName) {
  const dir = resolve(requested ?? join(process.env.TMPDIR ?? '/tmp', fallbackName));
  const rel = relative(REPO_ROOT, dir);
  if (!rel.startsWith('..') && !isAbsolute(rel)) throw new Error(`Output directory ${dir} is inside the repository; pass --out with a path outside it.`);
  await mkdir(dir, { recursive: true });
  return dir;
}

export async function startHarnessServer() {
  // The config proxies /api and /ws to a Host on GIAN_HOST_PORT. Point it at
  // the discard port so nothing can reach a running Host even by mistake.
  process.env.GIAN_HOST_PORT = '9';
  const server = await createServer({
    root: WEB_DIR, configFile: join(WEB_DIR, 'vite.config.ts'), logLevel: 'error', clearScreen: false,
    server: { host: '127.0.0.1', port: 20000 + Math.floor(Math.random() * 20000), strictPort: false, hmr: false },
  });
  await server.listen();
  const base = server.resolvedUrls.local[0].replace(/\/$/, '');
  return { base, origin: new URL(base).origin, close: () => server.close() };
}

export async function launchBrowser() {
  const channel = process.env.ACCEPTANCE_BROWSER_CHANNEL ?? 'chrome';
  if (channel === 'chromium') return startBrowser(() => chromium.launch());
  return startBrowser(() => chromium.launch({ channel }).catch(() => chromium.launch()));
}

/** `&appicons=1`: the icon every app has then. Without it the Host has none. */
const APP_ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" rx="4" fill="#3b6fd4"/><path d="M4 11.5 8 4l4 7.5z" fill="#fff"/></svg>';

/**
 * A fresh context at 1440 x 900 (device scale 1) that aborts every request
 * `allow(url)` rejects. Returns the page plus the lists the run reports.
 */
export async function offlinePage(browser, allow, { colorScheme = 'light', clock = true, viewport = VIEWPORT, deviceScaleFactor = 1 } = {}) {
  const context = await browser.newContext({ viewport, deviceScaleFactor, colorScheme, locale: 'en-US', timezoneId: 'UTC', reducedMotion: 'reduce' });
  const blocked = [];
  await context.route('**/*', route => {
    const url = route.request().url();
    if (url.includes('/api/apps/icon?') && route.request().frame().url().includes('&appicons=1')) return route.fulfill({ contentType: 'image/svg+xml', body: APP_ICON });
    if (url.startsWith('data:') || url.startsWith('blob:') || allow(url)) return route.continue();
    blocked.push(url.slice(0, 200));
    return route.abort('blockedbyclient');
  });
  const page = await context.newPage();
  if (clock) await page.clock.install({ time: new Date(CLOCK) });
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', error => pageErrors.push(String(error?.message ?? error).split('\n')[0].slice(0, 300)));
  page.on('console', message => {
    // Blocked requests are already in `blocked`; keep the other console errors.
    if (message.type() === 'error' && !message.text().includes('ERR_BLOCKED_BY_CLIENT')) consoleErrors.push(message.text().split('\n')[0].slice(0, 300));
  });
  page.setDefaultTimeout(8000);
  return { context, page, blocked, pageErrors, consoleErrors };
}

/** Only the Vite origin, and never its Host proxy paths. */
export const harnessAllow = origin => url => {
  if (!url.startsWith(`${origin}/`)) return false;
  const path = new URL(url).pathname;
  return !(path === '/ws' || path.startsWith('/ws/') || path.startsWith('/api/'));
};

/** Only files under `dir`. */
export const fileAllow = dir => {
  const prefix = pathToFileURL(dir).href;
  return url => url.startsWith(prefix);
};

export function harnessUrl(base, scene, theme) {
  return `${base}/harness/${scene.page ?? 'app-conversations.html'}?host=${scene.host ?? 'channels'}&theme=${BUILD_THEME[theme]}${scene.query ?? ''}`;
}

/**
 * Shoots one registry scene in the harness. Returns the record the index
 * keeps; `ok` is false on a page error or a failed step. A scene may set its
 * own `viewport` and a `shot` selector (the element is shot with a
 * transparent background, e.g. the menubar panel at its real size).
 */
export async function shootBuildScene(browser, server, scene, theme, file, { clock = true, probe = false, page: pageOptions = {} } = {}) {
  const { context, page, blocked, pageErrors, consoleErrors } = await offlinePage(browser, pageOptions.allow ?? harnessAllow(server.origin), {
    clock, ...(scene.viewport ? { viewport: scene.viewport } : {}), ...(pageOptions.deviceScaleFactor ? { deviceScaleFactor: pageOptions.deviceScaleFactor } : {}),
  });
  if (pageOptions.route) await context.route(pageOptions.route.pattern, pageOptions.route.handler);
  let stepError = null;
  let testids = null;
  try {
    await page.goto(harnessUrl(server.base, scene, theme));
    const ready = scene.ready ?? READY;
    await page.waitForSelector(ready, { timeout: 30000 }).catch(async () => {
      await page.reload();
      await page.waitForSelector(ready, { timeout: 45000 });
    });
    await page.waitForTimeout(900);
    for (const step of scene.steps ?? []) await step(page);
  } catch (error) {
    stepError = String(error?.message ?? error).split('\n')[0].slice(0, 300);
  }
  if (!scene.keepMouse) await page.mouse.move(scene.viewport ? 0 : 720, scene.viewport ? 0 : 890);
  await page.waitForTimeout(scene.settle ?? 900);
  // A React error boundary swallows the error, so no pageerror fires. Checked
  // after the settle wait, because data that crashes a view often loads late.
  if (!stepError && await page.getByText(ERROR_BOUNDARY_TEXT).count()) {
    stepError = `error boundary shown: ${consoleErrors.find(text => /view failed/i.test(text)) ?? 'This view could not be displayed.'}`;
  }
  // WS-7: a missing i18n key renders as itself (t() falls back to the key),
  // so any visible text or label shaped like a key is reported.
  const rawKeys = await page.evaluate(() => {
    const shape = /^[a-z][A-Za-z0-9]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
    const notKey = /\.(md|ya?ml|json|tsx?|m?js|css|html|png|txt|log|sh|go|com|dev|io|org|app|local|lock|toml)$/i;
    const found = new Set();
    const check = value => { const text = (value ?? '').trim(); if (shape.test(text) && !notKey.test(text)) found.add(text); };
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) if (node.parentElement?.getClientRects().length) check(node.nodeValue);
    for (const el of document.querySelectorAll('[aria-label],[title],[placeholder]')) for (const name of ['aria-label', 'title', 'placeholder']) check(el.getAttribute(name));
    return [...found];
  }).catch(() => []);
  if (probe) testids = await page.evaluate(() => [...new Set([...document.querySelectorAll('[data-testid]')]
    .filter(el => el.getClientRects().length > 0).map(el => el.getAttribute('data-testid')))]);
  if (scene.shot) await page.locator(scene.shot).first().screenshot({ path: file, animations: 'disabled', omitBackground: true });
  else await page.screenshot({ path: file, animations: 'disabled' });
  await context.close();
  return { ok: !stepError && pageErrors.length === 0, stepError, pageErrors, consoleErrors, blocked, rawKeys, ...(testids ? { testids } : {}) };
}

export const writeJson = (file, value) => writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
export const shortSha = sha => sha.slice(0, 8);
