// The tab "Sessions" of a bot's page (v0.8.5) in a real browser:
// every row opens beside and shows its messages, Back finds the same place in a long list,
// no row is wider than its pane, and 300 Workers are there at once.
// node harness/check-bot-sessions.mjs [url of a running harness server]
import { harnessAllow, harnessUrl, launchBrowser, offlinePage, startHarnessServer } from './acceptance/lib.mjs';
import { botPage } from './acceptance/steps.mjs';

const server = process.argv[2] ? null : await startHarnessServer();
const base = process.argv[2] ?? server.base, browser = await launchBrowser();
const SPEED = 200; // ms from the click on the tab to its rows, with 300 Workers
let faults = 0;
const say = (ok, what, more = '') => { if (!ok) faults += 1; console.log(`${ok ? 'ok   ' : 'FAULT'} ${what}${more ? `: ${more}` : ''}`); };

const pane = '[data-testid="bot-worker"]', tab = 'bot-side-tab-sessions';
const row = id => `[data-testid="bot-session-${id}"] > .ui-open`;
const wide = () => {
  const pane = document.querySelector('[data-testid="botpane"]').getBoundingClientRect();
  return [...document.querySelectorAll('[data-testid^="bot-session-"] > .ui-open, [data-testid^="bot-session-"] .ui-open-end > *')]
    .filter(node => { const box = node.getBoundingClientRect(); return box.right > pane.right + 1 || box.left < pane.left - 1 || box.width === 0; }).length;
};

async function run({ mode, width, many }) {
  const where = `${mode} ${width}${many ? `, ${many} Workers` : ''}`;
  const { page, context, pageErrors } = await offlinePage(browser, harnessAllow(new URL(base).origin), { colorScheme: mode, viewport: { width, height: 900 } });
  await page.goto(harnessUrl(base, { query: `&im=rich&draft=0&bots6=sessions${many ? `&workers=${many}` : ''}&mode=${mode}` }, mode));
  await page.waitForSelector('[data-testid="topbar"]');
  await page.waitForTimeout(500);
  await botPage(page);
  await page.waitForTimeout(400);
  const took = await page.evaluate(id => new Promise(done => {
    const from = performance.now();
    document.querySelector(`[data-testid="${id}"]`).click();
    const look = () => (document.querySelector('[data-testid="bot-sessions-workers"] .ui-open') ? requestAnimationFrame(() => done(performance.now() - from)) : requestAnimationFrame(look));
    look();
  }), tab);
  if (many) say(took < SPEED, `${where}: the rows are there`, `${Math.round(took)} ms`);
  say(await page.evaluate(wide) === 0, `${where}: every row fits its pane`);
  const texts = {};
  for (const id of many ? ['w-many-20'] : ['w-checkout', 'w-links', 'w-old-lint', 'h-search']) {
    await page.click(row(id));
    texts[id] = await page.waitForFunction(at => { const said = document.querySelector(`${at} .transcript`)?.innerText ?? ''; return said.includes('checkout test on Safari') && said; }, pane, { timeout: 4000 }).then(() => true, () => false);
    await page.locator(pane).getByRole('button', { name: 'Back to Sessions' }).click();
    await page.waitForSelector('[data-testid="bot-sessions-workers"]');
  }
  say(Object.values(texts).every(Boolean), `${where}: a click shows its messages beside`, Object.entries(texts).map(([id, ok]) => `${id} ${ok ? 'yes' : 'NO'}`).join(', '));
  if (many) {
    await page.click('[data-testid="bot-sessions-more"]');
    await page.locator(row('w-many-70')).scrollIntoViewIfNeeded();
    await page.click(row('w-many-70'));
    await page.locator(pane).getByRole('button', { name: 'Back to Sessions' }).click();
    await page.waitForTimeout(150);
    const there = await page.evaluate(at => { const box = document.querySelector(at)?.getBoundingClientRect(); return box ? box.top > 100 && box.bottom < innerHeight : false; }, row('w-many-70'));
    say(there, `${where}: Back shows the row it was opened from`);
  } else {
    await page.click(row('own'));
    await page.waitForTimeout(400);
    const at = await page.evaluate(() => ({ page: !!document.querySelector('[data-testid="bot-page"]'), list: !!document.querySelector('[data-testid="bot-sessions-workers"]') }));
    say(at.page && !at.list, `${where}: its own session leads to its messages`);
  }
  if (pageErrors.length) say(false, `${where}: no error`, pageErrors[0]);
  await context.close();
}

const jobs = [{ mode: 'light', width: 1440 }, { mode: 'dark', width: 1100 }, { mode: 'light', width: 900 }, { mode: 'dark', width: 1440, many: 300 }];
let next = 0;
await Promise.all(Array.from({ length: 4 }, async () => { while (next < jobs.length) { const job = jobs[next++]; await run(job).catch(error => say(false, JSON.stringify(job), String(error.message ?? error).split('\n')[0])); } }));
console.log(faults ? `${faults} faults` : 'a bot’s sessions are all there');
await Promise.race([browser.close(), new Promise(done => setTimeout(done, 2000))]);
server?.close?.();
process.exit(faults ? 1 : 0);
