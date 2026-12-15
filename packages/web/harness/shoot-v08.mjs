// 0.8 UI lane 2 screenshots (dev only): the real App in
// harness/app-conversations.html (fake local Host, nothing leaves the
// browser), in warm (light) and dark. Each scene names the design-v1 shot
// it matches.
// Usage: node harness/shoot-v08.mjs --out <dir> --step <settings|bots|automations-connectors|panels> [scene...]
import { createServer } from 'vite';
import { chromium } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const webDir = join(here, '..');
const args = process.argv.slice(2);
const opt = name => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : null; };
const out = opt('out') ?? join(here, 'shots-v08');
const step = opt('step') ?? 'settings';
const only = args.filter((arg, index) => !arg.startsWith('--') && !args[index - 1]?.startsWith('--'));

const openSettings = async page => {
  await page.click('[data-testid="topbar-avatar"]');
  await page.click('[data-testid="avatar-settings"]');
  await page.waitForSelector('[data-testid="settings8-nav"]');
};
const nav = (key) => async page => {
  await openSettings(page);
  await page.click(`[data-testid="settings8-nav-${key}"]`);
};

const bots = async page => {
  await page.click('[data-testid="topbar-scope-bots"]');
  await page.waitForSelector('[data-testid="bots8-sidebar"]');
};
const botPage = async page => {
  await bots(page);
  await page.locator('[data-testid^="bots8-bot:"][data-testid$=":open"]').first().click();
  await page.waitForSelector('[data-testid="bot-page"]');
};
const cartSession = async page => {
  const row = page.locator('[data-testid="bots8-session:cart"]');
  if (!(await row.isVisible())) await page.click('[data-testid="topbar-scope-bots"]');
  const repo = page.locator('[data-testid="bots8-repo:acme"] > button.b8-repo-row');
  if (await repo.getAttribute('aria-expanded') !== 'true') await repo.click();
  await row.click();
  await page.waitForSelector('[data-testid="session-side-toggles"]', { timeout: 15000 });
};
const preview = async page => {
  if (await page.locator('[data-testid="topbar-mode-preview"][aria-pressed="true"]').count() === 0) await page.click('[data-testid="topbar-mode-preview"]');
};
const sessionWith = (side, { openPreview = true } = {}) => async page => {
  await cartSession(page);
  if (side) await page.click(`[data-testid="session-side-${side}"]`);
  if (openPreview) await preview(page);
};
const STEPS = {
  panels: [
    { name: 'panels', settle: 3000, mock: '8-panels', query: '&panels=1&preview=file', run: sessionWith('file') },
    { name: 'panels-empty', mock: '8-panels--empty', query: '&panels=1', run: sessionWith(null) },
    { name: 'panels-path', settle: 3000, mock: '8-panels--path (a File-tree click opens an ephemeral Preview tab)', query: '&panels=1', run: async page => {
      await sessionWith('file')(page);
      await page.getByText('src', { exact: true }).first().click();
      await page.getByText('cart', { exact: true }).first().click();
      await page.getByText('selectors.ts', { exact: true }).first().click();
    } },
    { name: 'panels-git', settle: 3000, mock: '8-panels--git', query: '&panels=1&preview=file', run: sessionWith('git') },
    { name: 'panels-nongit', mock: '8-panels--nongit', query: '&panels=1&nongit=1', run: async page => { await sessionWith('file')(page); await page.hover('[data-testid="session-side-git"]'); } },
    { name: 'panels-sidechat', mock: '8-panels--sidechat', query: '&panels=1&preview=sidechat', run: sessionWith(null) },
    { name: 'panels-sidechat-close', mock: '8-panels--sidechat-close', query: '&panels=1&preview=sidechat', run: async page => {
      await sessionWith(null)(page);
      await page.click('[data-testid="preview-close-sidechat:sc-panels"]');
    } },
    { name: 'panels-fullscreen', settle: 3000, mock: '8-panels--fullscreen', query: '&panels=1&preview=file', run: async page => { await sessionWith(null)(page); await page.click('[data-testid="panel2-fullscreen"]'); } },
    { name: 'panels-overlay', settle: 3000, mock: '8-panels--overlay (1080 px window)', query: '&panels=1&preview=file', viewport: { width: 1080, height: 800 }, run: sessionWith('file') },
  ],
  bots: [
    { name: 'bots-sidebar', mock: '4-bots-sessions-workbench (sidebar)', run: bots },
    { name: 'bot-page', mock: '4-bots-sessions-workbench', run: botPage },
    { name: 'bot-page-menu', mock: '4-bots-sessions-workbench--menu', run: async page => { await botPage(page); await page.click('[data-testid="bot-title-menu"]'); } },
    { name: 'bot-pane-upcoming', mock: '4-bots-sessions-workbench--upcoming', run: async page => { await botPage(page); await page.click('[data-testid="botpane-tab-upcoming"]'); } },
    { name: 'bot-pane-memory', mock: '4-bots-sessions-workbench--memory (Memory tab)', run: async page => { await botPage(page); await page.click('[data-testid="botpane-tab-memory"]'); } },
    { name: 'bot-gear', mock: '4-bots-sessions-workbench--gear', run: async page => { await botPage(page); await page.click('[data-testid="botpane-gear"]'); } },
    { name: 'bot-tab-automations', mock: '4-bots-sessions-workbench--automations (slot until step 3)', run: async page => { await botPage(page); await page.click('[data-testid="bot-tab-automations-button"]'); } },
    { name: 'bot-tab-connectors', mock: '4-bots-sessions-workbench--connectors (slot until step 3)', run: async page => { await botPage(page); await page.click('[data-testid="bot-tab-connectors-button"]'); } },
  ],
  'automations-connectors': [
    { name: 'settings-automations', mock: '5-automations', query: '&automations=1', run: nav('automations') },
    { name: 'settings-automations-menu', mock: '5-automations--menu', query: '&automations=1&caps=mock', run: async page => { await nav('automations')(page); await page.waitForSelector('[data-testid="auto8-when"]'); await page.click('[data-testid="auto8-title-menu"]'); } },
    { name: 'settings-automations-new', mock: '5-automations--new', query: '&automations=1&caps=mock', run: async page => { await nav('automations')(page); await page.click('[data-testid="auto8-new-button"]'); await page.click('[data-testid="auto8-new-target-session"]'); } },
    { name: 'settings-automations-edit', mock: '5-automations--edit', query: '&automations=1', run: async page => { await nav('automations')(page); await page.waitForSelector('[data-testid="auto8-when"]'); await page.click('[data-testid="auto8-title-menu"]'); await page.getByRole('menuitem', { name: 'Edit…' }).click(); } },
    { name: 'settings-connectors', mock: '6-connectors', query: '&automations=1', run: nav('connectors') },
    { name: 'settings-connectors-unreachable', mock: '6-connectors--unreachable', query: '&automations=1&caps=mock', run: async page => { await nav('connectors')(page); await page.click('[data-testid="conn8-row-linear"]'); } },
    { name: 'settings-connectors-builtin', mock: '6-connectors--builtin', query: '&automations=1&caps=mock', run: async page => { await nav('connectors')(page); await page.click('[data-testid="conn8-row-gian-builtin"]'); } },
    { name: 'settings-connectors-menu', mock: '6-connectors--menu', query: '&automations=1&caps=mock', run: async page => { await nav('connectors')(page); await page.click('[data-testid="conn8-title-menu"]'); } },
    { name: 'settings-connectors-add', mock: '6-connectors--add', query: '&automations=1&caps=mock', run: async page => { await nav('connectors')(page); await page.click('[data-testid="conn8-add-button"]'); await page.click('[data-testid="conn8-add-kind-both"]'); } },
    { name: 'bot-tab-automations', mock: '4-bots-sessions-workbench--automations', query: '&automations=1', run: async page => { await botPage(page); await page.click('[data-testid="bot-tab-automations-button"]'); } },
    { name: 'bot-tab-connectors', mock: '4-bots-sessions-workbench--connectors', query: '&automations=1', run: async page => { await botPage(page); await page.click('[data-testid="bot-tab-connectors-button"]'); } },
    { name: 'bot-gear-mcp', mock: '4-bots-sessions-workbench--gear (Connectors & MCP summary)', query: '&automations=1', run: async page => { await botPage(page); await page.click('[data-testid="botpane-gear"]'); await page.locator('[data-testid="gear-connectors"]').scrollIntoViewIfNeeded(); } },
  ],
  settings: [
    { name: 'settings-general', mock: '7-settings', run: nav('general') },
    { name: 'settings-general-more-shortcuts', mock: '7-settings (0.7.7 page under General › More; not drawn)', run: async page => { await nav('general')(page); await page.click('[data-testid="settings8-more-keymap"]'); } },
    { name: 'settings-appearance', mock: '7-settings (Appearance page not drawn; 0.7.7 page carried over)', run: nav('appearance') },
    { name: 'settings-chat', mock: '7-settings--chat', run: nav('chat') },
    { name: 'settings-agents', mock: '7-settings--agents', run: nav('agents') },
    { name: 'settings-automations-slot', mock: '5-automations (slot until step 3)', run: nav('automations') },
    { name: 'settings-connectors', mock: '6-connectors (0.7.7 MCP page until step 3)', run: nav('connectors') },
    { name: 'settings-remote', mock: '7-settings (Remote & Devices: 0.7.7 page)', run: nav('remote') },
    { name: 'settings-company-im-slot', mock: '7-settings--im (slot; lane 1 fills it)', run: nav('company-im') },
    { name: 'settings-profile', mock: '7-settings--profile', run: nav('profile') },
    { name: 'avatar-popover', mock: '1-im-local-bot-dm--avatar', run: async page => { await page.click('[data-testid="topbar-avatar"]'); } },
    { name: 'avatar-popover-edit', mock: '4b-avatar-flows--owner', run: async page => { await page.click('[data-testid="topbar-avatar"]'); await page.click('[data-testid="avatar-edit"]'); } },
  ],
};

const scenes = (STEPS[step] ?? []).filter(scene => only.length === 0 || only.includes(scene.name));
await mkdir(out, { recursive: true });
const server = await createServer({ root: webDir, configFile: join(webDir, 'vite.config.ts'), server: { port: Number(process.env.SHOOT_V08_PORT ?? 5292), strictPort: false, proxy: {} }, logLevel: 'error' });
await server.listen();
const base = server.resolvedUrls.local[0].replace(/\/$/, '');
const browser = await chromium.launch({ channel: 'chrome' }).catch(() => chromium.launch());
const index = [];
try {
  for (const theme of ['warm', 'dark']) {
    const label = theme === 'warm' ? 'light' : 'dark';
    for (const scene of scenes) {
      const context = await browser.newContext({ viewport: scene.viewport ?? { width: 1440, height: 900 }, deviceScaleFactor: 2 });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(`${base}/harness/app-conversations.html?host=channels&theme=${theme}${scene.query ?? ''}`);
      await page.waitForSelector('[data-testid="topbar-scope-im"]', { timeout: 30000 });
      await page.waitForTimeout(1200);
      await page.locator('[data-testid="section-channels"] button.cv-row').first().click().catch(() => {});
      await page.waitForTimeout(300);
      await scene.run(page);
      await page.mouse.move(720, 890);
      await page.waitForTimeout(scene.settle ?? 600);
      const file = join(out, `${scene.name}-${label}.png`);
      await page.screenshot({ path: file });
      index.push({ file: `${scene.name}-${label}.png`, matches: scene.mock, pageErrors: errors });
      console.log(label, scene.name, errors.length ? `pageerrors: ${JSON.stringify(errors)}` : 'ok');
      await context.close();
    }
  }
} finally {
  await browser.close();
  await server.close();
}
await writeFile(join(out, 'INDEX.json'), `${JSON.stringify(index, null, 2)}\n`);
