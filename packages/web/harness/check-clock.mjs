// Every time the app shows, with a clock of 12 and of 24 hours (v0.8.5): the
// scenes of the acceptance run on made-up data in a headless browser, each
// drawn with one clock, then switched to the other while it is open. A time in
// the wrong clock is a fault, and so is a text that a longer time cuts off or
// pushes into a second line, and a box that grows wider than its place.
// Usage: node harness/check-clock.mjs [url of a running harness server] [only scenes with these words] [dir for a list of what was read]
import { mkdirSync, writeFileSync } from 'node:fs';
import { harnessAllow, harnessUrl, launchBrowser, offlinePage, startHarnessServer } from './acceptance/lib.mjs';
import { SCENES } from './acceptance/scenes.mjs';

const [given, only = '', dir] = process.argv.slice(2);
const server = given ? null : await startHarnessServer();
const base = given ?? server.base;
const browser = await launchBrowser();
const width = Number(process.env.WIDTH ?? 1440), theme = process.env.THEME ?? 'light';

/** Every time on the page, with what holds it. */
const read = page => page.evaluate(() => {
  const TIME = /(?<![\d:.])\d{1,2}:\d\d(?::\d\d)?(?:[\s\u00a0][AP]M)?(?![\d:])/g;
  const found = [];
  const say = (text, element, where) => { for (const [time] of text.matchAll(TIME)) found.push({ time: time.replace('\u00a0', ' '), text: text.replace(/\s+/g, ' ').trim().slice(0, 90), where, element }); };
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const own = element => element.closest('[contenteditable="true"], pre, code, .msg-text, .xterm');
  for (let node = walk.nextNode(); node; node = walk.nextNode()) {
    const element = node.parentElement;
    if (!element || element.closest('script, style') || element.getClientRects().length === 0 || own(element)) continue;
    say(node.data, element, 'text');
  }
  for (const element of document.querySelectorAll('[data-tip], [aria-label], input')) {
    if (element.getClientRects().length === 0 || own(element)) continue;
    for (const name of ['data-tip', 'aria-label']) if (element.getAttribute(name)) say(element.getAttribute(name), element, name);
    if (element.localName === 'input') say(element.value, element, 'value');
  }
  return found.map(({ element, ...rest }) => {
    const box = element.getBoundingClientRect(), look = getComputedStyle(element);
    const lines = rest.where === 'text' ? new Set([...(() => { const range = document.createRange(); range.selectNodeContents(element); return range.getClientRects(); })()].map(rect => Math.round(rect.top / 6))).size : 1;
    return { ...rest, tag: `${element.localName}.${String(element.className).split(' ')[0]}`, margin: Boolean(element.closest('.cv-gut-time')),
      cut: rest.where !== 'data-tip' && rest.where !== 'aria-label' && element.scrollWidth > element.clientWidth + 1 && look.overflowX !== 'visible' && look.display !== 'inline', lines, wide: Math.round(box.width), high: Math.round(box.height) };
  });
});
const isTwelve = item => (item.margin ? !/^(?:0\d|1[3-9]|2\d):/.test(item.time) : / [AP]M$/.test(item.time));
const isTwentyFour = item => /^\d\d:/.test(item.time) && !/ [AP]M$/.test(item.time);

const faults = [], all = [];
const jobs = SCENES.filter(scene => scene.id.includes(only) && !scene.mockupOnly);
let next = 0;
async function work() {
  while (next < jobs.length) {
    const scene = jobs[next++];
    const { context, page } = await offlinePage(browser, harnessAllow(new URL(base).origin), { colorScheme: theme, viewport: scene.viewport ?? { width, height: 900 } });
    try {
      await page.goto(harnessUrl(base, scene, theme));
      await page.waitForSelector(scene.ready ?? '[data-testid="topbar"], [data-testid="mobile-shell"], .mb-panel', { timeout: 20000 });
      await page.waitForTimeout(500);
      for (const step of scene.steps ?? []) await step(page);
      await page.waitForTimeout(300);
      const long = await read(page);
      await page.evaluate(() => window.setClock(12));
      await page.waitForTimeout(250);
      const short = await read(page);
      if (long.length !== short.length) faults.push(`${scene.id}: ${long.length} times with 24 hours, ${short.length} with 12`);
      for (const item of long) if (!isTwentyFour(item)) faults.push(`${scene.id}: "${item.time}" with 24 hours in "${item.text}" (${item.where}, ${item.tag})`);
      for (const [i, item] of short.entries()) {
        if (!isTwelve(item)) faults.push(`${scene.id}: "${item.time}" with 12 hours in "${item.text}" (${item.where}, ${item.tag})`);
        const before = long[i];
        if (before && item.cut && !before.cut) faults.push(`${scene.id}: "${item.text}" is cut (${item.tag}, ${item.wide} wide)`);
        if (before && item.lines > before.lines) faults.push(`${scene.id}: "${item.text}" goes on in line ${item.lines} (${item.tag}, ${item.wide} wide)`);
      }
      all.push(...short.map((item, i) => ({ scene: scene.id, long: long[i]?.time, ...item })));
      if (dir && short.length > 0 && process.env.PICTURES) await page.screenshot({ path: `${dir}/${scene.id}-12.png` });
    } catch (error) { faults.push(`${scene.id}: ${String(error?.message ?? error).split('\n')[0].slice(0, 200)}`); }
    await context.close().catch(() => {});
  }
}
if (dir) mkdirSync(dir, { recursive: true });
await Promise.all(Array.from({ length: 6 }, work));
if (dir) writeFileSync(`${dir}/times.json`, JSON.stringify(all, null, 1));
await Promise.race([browser.close(), new Promise(done => setTimeout(done, 1500))]);
await server?.close?.();
for (const fault of [...new Set(faults)]) console.log(fault);
console.log(`${jobs.length} scenes, ${all.length} times in ${new Set(all.map(item => item.tag)).size} kinds of place, ${new Set(faults).size} faults (${width} wide, ${theme})`);
process.exit(faults.length ? 1 : 0);
