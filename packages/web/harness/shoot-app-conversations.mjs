// 0.7.4 conversations mounted in the real App (dev only). Serves
// harness/app-conversations.html with Vite on a free port and no /api proxy
// (the page fakes the Host itself), and shoots light (warm) and dark:
//   today       a Host without the channel routes: today's Messages
//   channels    the channel sidebar with Build open
//   threads     the Threads tab
//   thread      a followed thread opened in its conversation
//   earlier     Build with an older page: "Show earlier messages"
//   retry       a send the Host refused: "Not delivered. Retry"
//   focus       a thread opened from an also-sent reply, at that reply
//   narrow      a narrow window: the thread pane floats over the chat
//   decision    a Worker's approval in its thread, answered (chips disabled)
//   needs       Needs you: Build opens at its waiting decision's thread
//   botmenu     a bot's menu in the mounted sidebar (DM, settings, remove)
//   files       a message's attachment names
// Usage: node harness/shoot-app-conversations.mjs --out <dir> [scene...]
import { createServer } from 'vite';
import { chromium } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startBrowser } from '../../../scripts/start-browser.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const outIndex = args.indexOf('--out');
const out = outIndex >= 0 ? args[outIndex + 1] : join(here, 'shots-app');
const only = args.filter((arg, index) => !arg.startsWith('--') && index !== outIndex + 1);


// The IM composer, filled in the page (with `&desktop=1`): a picture from
// the image button (by path), a clipboard screenshot (uploaded where the
// conversation can take one), a long paste, and "+" (two files and a folder,
// by path), then words.
const fillComposer = async (page, testId, { screenshot = true } = {}) => {
  const form = page.locator(`[data-testid="${testId}"]`);
  await form.locator('textarea').fill('Here is the failing build — logs, a screenshot and the config. **Can you check the signing step?**');
  await page.evaluate(async ({ testId, screenshot }) => {
    const form = document.querySelector(`[data-testid="${testId}"]`);
    const box = form.querySelector('textarea');
    const png = (w, h, draw) => new Promise(done => {
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      draw(canvas.getContext('2d'), w, h);
      canvas.toBlob(done, 'image/png');
    });
    const paste = data => box.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    const chart = await png(320, 240, (g, w, h) => {
      g.fillStyle = '#f4efe6'; g.fillRect(0, 0, w, h);
      ['#c96442', '#d9925f', '#7a9e7e', '#5b7fa6', '#b07aa1'].forEach((color, i) => { g.fillStyle = color; const bar = 40 + i * 30; g.fillRect(30 + i * 56, h - 20 - bar, 40, bar); });
    });
    const input = form.querySelector('input[type=file][accept="image/*"]');
    const picked = new DataTransfer();
    picked.items.add(new File([chart], 'build-times.png', { type: 'image/png' }));
    input.files = picked.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    if (screenshot) {
      const shot = await png(480, 300, (g, w, h) => {
        g.fillStyle = '#1e1e1e'; g.fillRect(0, 0, w, h);
        g.fillStyle = '#2d2d2d'; g.fillRect(0, 0, w, 28);
        ['#ff5f57', '#febc2e', '#28c840'].forEach((color, i) => { g.fillStyle = color; g.beginPath(); g.arc(16 + i * 18, 14, 6, 0, 7); g.fill(); });
        g.fillStyle = '#e06c75'; g.font = '14px monospace'; g.fillText('error: signing step failed (exit 65)', 16, 70);
        g.fillStyle = '#abb2bf'; for (let i = 0; i < 8; i += 1) g.fillRect(16, 96 + i * 22, 120 + ((i * 53) % 260), 8);
      });
      const clip = new DataTransfer();
      clip.items.add(new File([shot], 'image.png', { type: 'image/png' }));
      paste(clip);
    }
    const long = new DataTransfer();
    long.setData('text/plain', Array.from({ length: 42 }, (_, i) => (i === 0 ? '$ pnpm --filter @gian/desktop run sign' : `  [sign] step ${i}: codesign --verify --deep build/mac/Gian.app (${i * 13} ms)`)).join('\n'));
    paste(long);
  }, { testId, screenshot });
  await form.locator(`[data-testid="${testId}-attach"]`).click();
  await page.waitForSelector(`[data-testid="${testId}"] .imc-card[title$="release-notes.md"]`);
  await page.waitForFunction(id => !document.querySelector(`[data-testid="${id}"] [data-state="uploading"]`), testId);
};

// A thread opens in its conversation's right sidebar (R-UI1, 0.7.6): the
// conversation stays in the main area. The list of threads shares the same
// pane (v0.8.5); widths recorded.
const paneBox = page => page.evaluate(() => {
  const pane = document.querySelector('.cv-view [data-testid="thread-pane"], .cv-view [data-testid="threads-pane"]');
  const col = document.querySelector('.cv-view .cv-col');
  return {
    pane: pane ? { id: pane.dataset.testid, width: Math.round(pane.getBoundingClientRect().width), form: pane.dataset.form } : null,
    column: col ? Math.round(col.getBoundingClientRect().width) : null,
    parent: document.querySelector('[data-testid="thread-parent"]')?.textContent ?? null,
  };
});
const threadSidebarScene = (name, open, link) => ({ name, host: 'channels', viewport: { width: 1600, height: 1000 }, noFinalShot: true, steps: async (page, snap, record) => {
  await open(page);
  await page.click('[data-testid="head-threads"]');
  await page.waitForSelector('[data-testid="threads-pane"]');
  const threads = await paneBox(page);
  await snap(`${name}-1-threads`);
  await page.click(`[data-testid="${link}"]`);
  await page.waitForSelector('.cv-view [data-testid="thread-pane"] [data-testid="thread-composer"]');
  const thread = await paneBox(page);
  await snap(`${name}-2-thread-sidebar`);
  record({ scene: name, threads, thread, tabs: await page.evaluate(() => [...document.querySelectorAll('[role="tab"][data-tab-id]')].map(tab => tab.dataset.tabId)) });
} });
// A thread with 40 replies (or the fixture's 2–3), scrolled to the top and
// to the bottom, its composer always in view.
const threadScrollScene = (name, viewport, query) => ({ name, host: 'channels', query, viewport, noFinalShot: true, steps: async (page, snap) => {
  await page.click('[data-testid="bot:inbox:open"]');
  await page.click('[data-testid="thread-link-update"]');
  await page.waitForSelector('.cv-view [data-testid="thread-pane"] [data-testid="thread-composer"]');
  await page.evaluate(() => { document.querySelector('[data-testid="thread-scroll"]').scrollTop = 0; });
  await snap(`${name}-top`);
  await page.evaluate(() => { const body = document.querySelector('[data-testid="thread-scroll"]'); body.scrollTop = body.scrollHeight; });
  await snap(`${name}-bottom`);
} });

const SCENES = [
  { name: 'today', host: 'today', steps: async page => { await page.waitForSelector('[data-testid="messages-filters"]'); } },
  { name: 'channels', host: 'channels', steps: async page => {
    await page.click('[data-testid="channel:build"]');
    await page.waitForSelector('[data-testid="conversation-build"] .cv-msg, [data-testid="conversation-build"] article');
  } },
  { name: 'threads', host: 'channels', steps: async page => {
    await page.click('[data-testid="threads-entry"]');
    await page.waitForSelector('[data-testid="followed-build-question"]');
  } },
  { name: 'thread', host: 'channels', steps: async page => {
    await page.click('[data-testid="threads-entry"]');
    await page.click('[data-testid="followed-build-question"] .cv-followed-open');
    await page.waitForSelector('[data-testid="thread-pane"]');
  } },
  { name: 'earlier', host: 'channels', query: '&paged=1', steps: async page => {
    await page.click('[data-testid="channel:build"]');
    await page.waitForSelector('[data-testid="history-earlier"]');
  } },
  { name: 'retry', host: 'channels', query: '&fail=1', steps: async page => {
    await page.click('[data-testid="channel:build"]');
    await page.waitForSelector('[data-testid="conversation-build"] .cv-msg');
    await page.fill('[data-testid="main-composer"] textarea', 'Ship the release notes');
    await page.press('[data-testid="main-composer"] textarea', 'Enter');
    await page.waitForSelector('[data-testid="main-retry"]');
  } },
  { name: 'focus', host: 'channels', steps: async page => {
    await page.click('[data-testid="channel:build"]');
    await page.click('[data-testid="also-sent-public"] .cv-via');
    await page.waitForSelector('[data-testid="thread-pane"] [data-focused="true"]');
  } },
  { name: 'narrow', host: 'channels', viewport: { width: 1024, height: 760 }, steps: async page => {
    await page.click('[data-testid="channel:build"]');
    await page.click('[data-testid="thread-link-question"]');
    // A narrow window: the sidebar thread floats over the conversation.
    await page.waitForSelector('.cv-view [data-testid="thread-pane"]');
  } },
  { name: 'decision', host: 'channels', query: '&decision=1', steps: async page => {
    await page.click('[data-testid="channel:build"]');
    await page.click('[data-testid="thread-link-question"]');
    await page.click('[data-testid="decision-occurrence"] button:has-text("Allow once")');
    await page.waitForSelector('[data-testid="decision-answered-occurrence"]');
    await page.waitForSelector('[data-testid="thread-pane"] [data-entry-id="private-thread"][data-focused="true"]');
  } },
  { name: 'inputs', host: 'channels', query: '&decision=inputs', steps: async page => {
    await page.click('[data-testid="channel:build"]');
    await page.click('[data-testid="thread-link-question"]');
    const card = page.locator('[data-testid="decision-occurrence"]');
    await card.getByLabel('Why is it safe to run?').fill('Read-only checks against the staging build.');
    await card.getByLabel('Scope').selectOption('web');
    await card.getByLabel('Types').check();
    await card.getByLabel('Tell me when it finishes').check();
    await card.getByLabel('Deploy token').fill('not-a-real-token');
  } },
  { name: 'answerfail', host: 'channels', query: '&decision=1&answerfail=1', steps: async page => {
    await page.click('[data-testid="channel:build"]');
    await page.click('[data-testid="thread-link-question"]');
    await page.click('[data-testid="decision-occurrence"] button:has-text("Allow once")');
    await page.waitForSelector('[data-testid="decision-retry-occurrence"]');
  } },
  { name: 'needs', host: 'channels', query: '&decision=1&filter=needs', steps: async page => {
    await page.click('[data-testid="channel:build"]');
    await page.waitForSelector('[data-testid="thread-pane"] [data-testid="decision-occurrence"]');
  } },
  { name: 'activity', host: 'channels', query: '&activity=paged', steps: async page => {
    await page.click('[data-testid="channel:build"]');
    await page.click('[data-testid="head-workers"]');
    await page.waitForSelector('[data-testid="task-activity-more-task"]');
  } },
  { name: 'activitymore', host: 'channels', query: '&activity=paged', steps: async page => {
    await page.click('[data-testid="channel:build"]');
    await page.click('[data-testid="head-workers"]');
    await page.click('[data-testid="task-activity-more-task"]');
    await page.waitForSelector('[data-testid="task-activity-task"] li:nth-child(3)');
  } },
  { name: 'activityfail', host: 'channels', query: '&activity=fail', steps: async page => {
    await page.click('[data-testid="channel:build"]');
    await page.click('[data-testid="head-workers"]');
    await page.click('[data-testid="task-activity-more-task"]');
    await page.waitForSelector('[data-testid="status-tasks"] [role="alert"]');
  } },
  { name: 'files', host: 'channels', query: '&files=1', steps: async page => {
    await page.click('[data-testid="channel:build"]');
    await page.waitForSelector('[data-testid="attachments-question"]');
  } },
  threadSidebarScene('thread-sidebar-dm', page => page.click('[data-testid="bot:inbox:open"]'), 'thread-link-update'),
  threadSidebarScene('thread-sidebar-channel', page => page.click('[data-testid="channel:build"]'), 'thread-link-question'),
  threadScrollScene('thread-long-small', { width: 1024, height: 640 }, '&longthread=40'),
  threadScrollScene('thread-long-large', { width: 1920, height: 1080 }, '&longthread=40'),
  threadScrollScene('thread-short-small', { width: 1024, height: 640 }, ''),
  threadScrollScene('thread-short-large', { width: 1920, height: 1080 }, ''),
  { name: 'im-dm-empty', host: 'channels', query: '&botsession=1&desktop=1', steps: async page => {
    await page.click('[data-testid="bot:inbox:open"]');
    await page.waitForSelector('[data-testid="conversation-inbox-dm"] [data-testid="main-composer"]');
  } },
  { name: 'im-dm-filled', host: 'channels', query: '&botsession=1&desktop=1', steps: async page => {
    await page.click('[data-testid="bot:inbox:open"]');
    await page.waitForSelector('[data-testid="conversation-inbox-dm"] [data-testid="main-composer"]');
    await fillComposer(page, 'main-composer');
  } },
  { name: 'im-channel-empty', host: 'channels', query: '&desktop=1', steps: async page => {
    await page.click('[data-testid="channel:build"]');
    await page.waitForSelector('[data-testid="conversation-build"] [data-testid="main-composer"]');
  } },
  { name: 'im-channel-filled', host: 'channels', query: '&desktop=1', steps: async page => {
    await page.click('[data-testid="channel:build"]');
    await page.waitForSelector('[data-testid="conversation-build"] [data-testid="main-composer"]');
    // Pictures, files and folders go by path; a group channel has nowhere to
    // upload a clipboard screenshot yet, so none is pasted here.
    await fillComposer(page, 'main-composer', { screenshot: false });
  } },
  { name: 'im-thread-empty', host: 'channels', query: '&botsession=1&desktop=1', steps: async page => {
    await page.click('[data-testid="bot:inbox:open"]');
    await page.click('[data-testid="thread-link-update"]');
    await page.waitForSelector('[data-testid="thread-composer"]');
  } },
  { name: 'im-thread-filled', host: 'channels', query: '&botsession=1&desktop=1', steps: async page => {
    await page.click('[data-testid="bot:inbox:open"]');
    await page.click('[data-testid="thread-link-update"]');
    await page.waitForSelector('[data-testid="thread-composer"]');
    await fillComposer(page, 'thread-composer');
  } },
  { name: 'im-sent', host: 'channels', query: '&botsession=1&desktop=1', steps: async page => {
    await page.click('[data-testid="bot:inbox:open"]');
    await page.waitForSelector('[data-testid="conversation-inbox-dm"] [data-testid="main-composer"]');
    await fillComposer(page, 'main-composer');
    await page.click('[data-testid="main-composer"] button[type="submit"]');
    await page.waitForSelector('[data-testid^="attachments-sent-"]');
    await page.click('[data-testid^="attachments-sent-"] .imc-paste button');
    await page.evaluate(() => { const scroll = document.querySelector('[data-testid="conversation-inbox-dm"] .cv-scroll'); scroll.scrollTop = scroll.scrollHeight; });
  } },
  { name: 'im-bigpaste', host: 'channels', query: '&botsession=1&desktop=1', noFinalShot: true, steps: async (page, snap) => {
    await page.click('[data-testid="bot:inbox:open"]');
    await page.waitForSelector('[data-testid="conversation-inbox-dm"] [data-testid="main-composer"]');
    await page.fill('[data-testid="main-composer"] textarea', 'The full signing log from last night');
    // A 200 KB paste: over the 64 KB per-item cap, stored as a text attachment.
    await page.evaluate(() => {
      const box = document.querySelector('[data-testid="main-composer"] textarea');
      const data = new DataTransfer();
      data.setData('text/plain', Array.from({ length: 4600 }, (_, i) => `2026-12-09 02:${String(i % 60).padStart(2, '0')} [sign] step ${i}: codesign --verify --deep build/mac/Gian.app`).join('\n'));
      box.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await page.waitForSelector('[data-testid="main-composer"] .imc-paste .imc-card[data-state="ready"]');
    await snap('im-bigpaste-composer');
    await page.click('[data-testid="main-composer"] button[type="submit"]');
    await page.waitForSelector('[data-testid^="attachments-sent-"] .imc-paste');
    await page.evaluate(() => { const scroll = document.querySelector('[data-testid="conversation-inbox-dm"] .cv-scroll'); scroll.scrollTop = scroll.scrollHeight; });
    await snap('im-bigpaste-sent');
  } },
  { name: 'botsettings', host: 'channels', query: '&botsession=1', steps: async page => {
    await page.click('[data-testid="bot:inbox:menu"]');
    await page.click('.cv-menu[role="menu"] button:has-text("Settings")');
    await page.waitForSelector('[data-testid="bot-settings-model"]');
    await page.waitForFunction(() => document.querySelector('[data-testid="bot-settings-model"]')?.querySelectorAll('option').length > 1);
  } },
  { name: 'pane', host: 'channels', noFinalShot: true, steps: async (page, snap) => {
    const openTasks = async () => {
      await page.click('[data-testid="channel:build"]');
      await page.click('[data-testid="head-workers"]');
      await page.waitForSelector('[data-testid="pane-resize-conversation-thread"]');
    };
    await openTasks();
    await snap('pane-min');
    const handle = await page.locator('[data-testid="pane-resize-conversation-thread"]').boundingBox();
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
    await page.mouse.down();
    await page.mouse.move(handle.x - 220, handle.y + handle.height / 2, { steps: 8 });
    await page.mouse.up();
    await snap('pane-wide');
    await page.reload();
    await page.waitForSelector('[data-testid="host-conversations-sidebar"]', { timeout: 20000 });
    await openTasks();
    await snap('pane-reload');
  } },
  { name: 'botmenu', host: 'channels', steps: async page => {
    await page.click('[data-testid="bot:inbox:menu"]');
    await page.waitForSelector('.cv-menu[role="menu"]');
  } },
].filter(scene => only.length === 0 || only.includes(scene.name));

// vite.config.ts proxies /api and /ws to a local Host; point it at a closed
// port (discard) so nothing can reach a running Gian even if a request slips.
process.env.GIAN_HOST_PORT = '9';
delete process.env.GIAN_PORT;
const server = await createServer({ root: join(here, '..'), configFile: join(here, '..', 'vite.config.ts'), logLevel: 'error',
  server: { port: 0, strictPort: false, proxy: {} } });
await server.listen();
const base = server.resolvedUrls.local[0].replace(/\/$/, '');
const browser = await startBrowser(() => chromium.launch({ channel: 'chrome', headless: true }));
await mkdir(out, { recursive: true });
const errors = [];
const records = [];
try {
  for (const scene of SCENES) {
    for (const [suffix, theme] of [['light', 'warm'], ['dark', 'dark']]) {
      const page = await browser.newPage({ viewport: scene.viewport ?? { width: 1440, height: 900 }, deviceScaleFactor: 2, timezoneId: 'UTC', locale: 'en-US' });
      page.on('pageerror', error => errors.push(`${scene.name}: ${error}`));
      // The page fakes the Host for fetch; anything else under /api or /ws
      // (image URLs) is answered here, so no request reaches a proxy target.
      await page.route(url => /^\/(api|ws)(\/|$)/.test(url.pathname), route => route.fulfill({ status: 404, contentType: 'application/json', body: '{}' }));
      await page.goto(`${base}/harness/app-conversations.html?host=${scene.host}&theme=${theme}${scene.query ?? ''}`);
      await page.waitForSelector('[data-testid="app-shell"]', { timeout: 20000 });
      if (scene.host === 'channels') await page.waitForSelector('[data-testid="host-conversations-sidebar"]', { timeout: 20000 });
      // A scene may take shots along the way (`snap('name')`), e.g. before
      // and after a reload in the same page.
      const snap = async name => {
        await page.waitForTimeout(400);
        const at = join(out, `app-${name}-${suffix}.png`);
        await page.screenshot({ path: at });
        console.log(at);
      };
      await scene.steps(page, snap, entry => records.push({ ...entry, theme: suffix }));
      if (scene.noFinalShot) { await page.close(); continue; }
      await page.waitForTimeout(400);
      const path = join(out, `app-${scene.name}-${suffix}.png`);
      await page.screenshot({ path });
      console.log(path);
      await page.close();
    }
  }
} finally {
  await browser.close();
  await server.close();
}
if (records.length) {
  const at = join(out, 'thread-sidebar-widths.json');
  await writeFile(at, `${JSON.stringify(records, null, 2)}\n`);
  console.log(at);
}
if (errors.length) { console.error(errors.join('\n')); process.exit(1); }
