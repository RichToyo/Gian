// Bars that stand in one list can be compared (v0.8.5): every track starts and
// ends at the same x, whatever stands beside it and also when nothing does, and
// a larger share has the longer bar. The menu bar panel's quota list and its
// token details, light and dark, with a clock of 24 and of 12 hours, and the
// Usage tab of an Agent at several widths, on made-up data in a headless browser. No text beside a bar is cut,
// also not the longest a date gives, and the panel's rows are 28 or 52 high.
// Usage: node harness/check-meters.mjs [url of a running harness server] [only lists with these words]
import assert from 'node:assert/strict';
import { harnessAllow, harnessUrl, launchBrowser, offlinePage, startHarnessServer } from './acceptance/lib.mjs';
import { click, settings, waitFor } from './acceptance/steps.mjs';

const [given, only = ''] = process.argv.slice(2);
const server = given ? null : await startHarnessServer();
const base = given ?? server.base;
const browser = await launchBrowser();

const panel = (seed, ...steps) => ({ page: 'menubar.html', query: `&menubar=${seed}`, ready: '.mb-panel', viewport: { width: 392, height: 640 }, list: '.mb-sheet', rows: true, steps });
const DETAILS = click('[data-testid="mb-range-total"]');
const usage = (width, height = 800) => ({ query: '&agents=seed&quota=1', ready: '[data-testid="topbar"], [data-testid="mobile-shell"]', viewport: { width, height }, list: '[data-testid="agent-quota-ag-claude"]',
  steps: [settings('agents'), click('agent-row-ag-claude'), click('agent-tab-usage'), waitFor('agent-quota-ag-claude')] });
const LISTS = {
  'quota, all kinds': { ...panel('resets'), dates: true, least: 12 },
  'quota, near a limit': { ...panel('near-limit'), least: 10 },
  'quota, four long names': { ...panel('live'), least: 9 },
  'quota, old numbers': { ...panel('quota-states'), least: 6 },
  'quota, an older app': { ...panel('v1'), least: 2 },
  'token details, all kinds': { ...panel('resets', DETAILS), least: 4 },
  'token details, seven agents': { ...panel('mixed', DETAILS), least: 7 },
  'token details, models': { ...panel('normal&state=models', DETAILS), least: 4 },
  // Under 405 the Usage tab hides its bars.
  ...Object.fromEntries([1440, 760, 405].map(width => [`usage of an agent, ${width} wide`, { ...usage(width), least: 7 }])),
};

/** Every bar of the list: where its track is, how long it is, and what stands beside it. */
const read = (page, list, rows) => page.evaluate(([selector, sheet]) => {
  const root = document.querySelector(selector);
  const shown = element => element.getClientRects().length > 0;
  const bars = [...root.querySelectorAll('.ui-meter')].filter(shown).map(track => {
    const { left, right } = track.getBoundingClientRect();
    const fill = track.firstElementChild;
    const row = track.closest('.ui-row');
    return { left, right, long: fill.getBoundingClientRect().width, share: parseFloat(fill.style.width), says: row.innerText.replace(/\s+/g, ' ').trim(), high: row.getBoundingClientRect().height };
  });
  const cut = [...root.querySelectorAll('.ui-row, .ui-row *')].filter(element => shown(element) && element.scrollWidth > element.clientWidth + 1 && getComputedStyle(element).overflowX !== 'visible').map(element => element.textContent.trim());
  const high = sheet ? [...root.querySelectorAll('.ui-row')].map(row => row.getBoundingClientRect().height) : [];
  return { bars, cut: [...new Set(cut)], high: [...new Set(high)], wide: root.scrollWidth - root.clientWidth };
}, [list, rows]);

const failures = [];
const near = (a, b) => Math.abs(a - b) < 0.51;
function judge(name, { bars, cut, high, wide }, least) {
  const say = words => failures.push(`${name}: ${words}`);
  if (bars.length < least) say(`only ${bars.length} bars, not ${least}`);
  const [first] = bars;
  for (const bar of bars) if (!near(bar.left, first.left) || !near(bar.right, first.right)) say(`the track of "${bar.says}" is at ${bar.left.toFixed(1)} to ${bar.right.toFixed(1)}, of "${first.says}" at ${first.left.toFixed(1)} to ${first.right.toFixed(1)}`);
  const byShare = [...bars].sort((a, b) => a.share - b.share);
  byShare.forEach((bar, i) => { const less = byShare[i - 1]; if (less && bar.share > less.share && bar.long <= less.long) say(`"${bar.says}" (${bar.share}%) has a bar of ${bar.long.toFixed(1)}, "${less.says}" (${less.share}%) of ${less.long.toFixed(1)}`); });
  for (const text of cut) say(`"${text}" is cut`);
  for (const height of high) if (height !== 28 && height !== 52) say(`a row is ${height} high`);
  if (wide > 0) say(`the list is ${wide} wider than its box`);
}

const jobs = Object.entries(LISTS).filter(([name]) => name.includes(only)).flatMap(([name, list]) => ['light', 'dark'].flatMap(mode => (name.startsWith('quota') ? [24, 12] : [24])
  .map(clock => ({ name: `${name}, ${mode}, ${clock} hours`, mode, clock, ...list, query: `${list.query}&clock=${clock}` }))));
let next = 0;
try {
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < jobs.length) {
      const job = jobs[next++];
      const { page, context } = await offlinePage(browser, harnessAllow(new URL(base).origin), { colorScheme: job.mode, viewport: job.viewport });
      try {
        await page.goto(harnessUrl(base, job, job.mode));
        await page.waitForSelector(job.ready);
        for (const step of job.steps) await step(page);
        await page.evaluate(() => document.fonts.ready);
        await page.waitForTimeout(300);
        const now = await read(page, job.list, job.rows);
        judge(job.name, now, job.least);
        // The longest text a date gives: every month, a day and a time of the widest digits.
        for (const month of job.dates ? ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] : []) {
          await page.evaluate(text => { document.querySelector('[data-quota-window="monthly"] [data-win-part="reset"]').textContent = text; }, `Resets ${month} 28, ${job.clock === 12 ? '10:00\u00a0PM' : '22:00'}`);
          judge(`${job.name}, ${month}`, await read(page, job.list, job.rows), job.least);
        }
        const [bar] = now.bars;
        console.log(`${job.name}: ${now.bars.length} bars${bar ? `, ${bar.left.toFixed(1)} to ${bar.right.toFixed(1)}` : ''}`);
      } catch (error) { failures.push(`${job.name}: ${String(error?.message ?? error).split('\n')[0]}`); }
      await context.close();
    }
  }));
} finally {
  await browser.close();
  await server?.close();
}
for (const failure of failures) console.error(failure);
assert.equal(failures.length, 0, 'the bars of one list can be compared');
console.log('the bars of one list can be compared');
