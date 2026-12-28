// A conversation shorter than its window rests on the message box (v0.8.5),
// and nothing in it jumps: measured in every frame, in a headless browser on
// made-up data, while it opens, while messages come until it is longer than
// the window, while the last answer grows, and while a pane, the message box
// or the window changes its size. A thread still starts at the top.
// Usage: node harness/check-short-conversation.mjs [url of a running harness server]
import { harnessAllow, harnessUrl, launchBrowser, offlinePage, startHarnessServer } from './acceptance/lib.mjs';
import { botPage, cartSession, channel, click, openThread } from './acceptance/steps.mjs';

const server = process.argv[2] ? null : await startHarnessServer();
const base = process.argv[2] ?? server.base;
const browser = await launchBrowser();
const IM = '&im=rich&draft=0', TALK = '&bots6=full', EMPTY = '&panels=1&agents=seed';

/** Where the first and the last row are, in every frame, from the first one on. Read as the frame is
 *  drawn: after the page's own observers have put things right, which a second box deeper down says. */
const watch = page => page.evaluate(() => {
  window.__frames = [];
  const probe = document.createElement('div');
  probe.style.cssText = 'position:fixed;top:-9px;left:0;width:1px;height:1px;visibility:hidden';
  const deeper = probe.appendChild(document.createElement('div')).appendChild(document.createElement('div'));
  deeper.style.cssText = 'width:1px;height:1px';
  document.body.append(probe);
  const flip = element => { element.style.width = element.style.width === '1px' ? '2px' : '1px'; };
  const read = () => {
    const list = [...document.querySelectorAll('.cv-chat .cv-scroll, .cv-col .cv-scroll')].find(item => item.offsetParent && item.clientHeight);
    const rows = list ? [...list.querySelectorAll('.cv-msg, .cv-beginning, .transcript-empty')] : [];
    if (!list || !rows.length) return;
    const box = list.getBoundingClientRect(), end = list.querySelector('.cv-end').getBoundingClientRect();
    window.__frames.push({ first: rows[0].getBoundingClientRect().top - box.top, last: box.bottom - end.bottom, long: list.scrollHeight > list.clientHeight });
  };
  new ResizeObserver(() => flip(deeper)).observe(probe);
  new ResizeObserver(read).observe(deeper);
  const look = () => { flip(probe); requestAnimationFrame(look); };
  look();
});
const frames = async page => { await page.waitForTimeout(350); return page.evaluate(() => window.__frames.splice(0)); };
/** Makes the last row longer by hand, as an answer does while it is written. */
const grow = (page, by, times) => page.evaluate(async ([by, times]) => {
  const list = [...document.querySelectorAll('.cv-chat .cv-scroll, .cv-col .cv-scroll')].find(item => item.offsetParent && item.clientHeight);
  const more = document.createElement('div');
  [...list.querySelectorAll('.cv-msg, .transcript-empty')].at(-1).append(more);
  for (let n = 1; n <= times; n += 1) { more.style.height = `${n * by}px`; await new Promise(done => requestAnimationFrame(done)); }
}, [by, times]);

const faults = [], out = [];
const REST = 12; // the free line under the last message
/** The end stays where it is, and the rows only go up. */
function judge(where, what, seen, { wander = 1, up = false } = {}) {
  const away = Math.max(...seen.map(frame => Math.abs(frame.last - REST)));
  let down = 0;
  for (let n = 1; n < seen.length; n += 1) down = Math.max(down, seen[n].first - seen[n - 1].first);
  const ok = seen.length > 3 && away <= wander && (!up || down <= 1);
  out.push(`${ok ? 'ok  ' : 'NOT '} ${where.padEnd(17)} ${what.padEnd(34)} ${String(seen.length).padStart(3)} frames, the end off by ${away.toFixed(1)} at most${up ? `, a row down by ${down.toFixed(1)} at most` : ''}, ${seen.at(-1)?.long ? 'longer than the window' : 'short'}`);
  if (!ok) faults.push(`${where}: ${what}`);
}
async function open(query, steps, viewport = { width: 1440, height: 1200 }) {
  const { page, context } = await offlinePage(browser, harnessAllow(new URL(base).origin), { colorScheme: 'light', viewport });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  // The made-up Host's clock stands at 1970; with the same one here, what is sent joins the message before it.
  await page.clock.setFixedTime(60_000);
  await page.goto(harnessUrl(base, { query }, 'light'));
  await page.waitForSelector('[data-testid="topbar"]');
  await watch(page);
  let failed = null;
  for (const step of steps) await step(page).catch(error => { failed ??= error; });
  return { page, context, failed };
}

const box = page => page.locator('.cv-main-composer [contenteditable="true"]').filter({ visible: true }).first();
const PLACES = {
  'a DM': { query: IM, steps: [channel('inbox-dm')], pane: click('thread-link-update'), send: true },
  'a channel': { query: IM, steps: [channel('build')], pane: click('head-search'), send: true },
  'a session': { query: TALK, steps: [cartSession], pane: async page => { await page.keyboard.press('Meta+6'); } },
  'a bot’s page': { query: `${IM}&turns=1`, steps: [botPage, click('bot-side-tab-messages')], pane: click('bot-side-tab-task') },
  'an empty session': { query: EMPTY, steps: [cartSession], pane: async page => { await page.keyboard.press('Meta+6'); }, empty: true },
  'an empty bot': { query: `${IM}&botsession=1`, steps: [botPage, click('bot-side-tab-messages')], pane: click('bot-side-tab-task'), empty: true },
};
await Promise.all(Object.entries(PLACES).map(async ([where, { query, steps, pane, send, empty }]) => {
  const { page, context, failed } = await open(query, steps);
  try {
    if (failed) throw failed;
    const opened = await frames(page);
    judge(where, 'while it opens', opened, { up: true });
    await pane(page);
    judge(where, 'a pane opens', await frames(page));
    await pane(page);
    await frames(page);
    if (send) {
      await box(page).click();
      for (let line = 0; line < 6; line += 1) { await page.keyboard.type('One more line'); await page.keyboard.press('Shift+Enter'); }
      judge(where, 'the message box grows', await frames(page));
      await page.keyboard.press('Meta+a'); await page.keyboard.press('Backspace'); await frames(page);
      for (let n = 0; n < 30; n += 1) { await page.keyboard.type(`Message ${n}`); await page.keyboard.press('Enter'); await page.waitForTimeout(40); }
      judge(where, 'messages come until it is long', await frames(page), { up: true });
    }
    if (!empty) {
      await grow(page, 14, 90);
      judge(where, 'the last answer grows', await frames(page), { up: true });
    }
    await page.setViewportSize({ width: 1100, height: 640 });
    judge(where, 'the window gets smaller', await frames(page));
  } catch (error) { faults.push(`${where}: ${String(error).split('\n')[0]}`); }
  await context.close();
}));

// A thread starts at the top, under its first message.
{
  const { page, context } = await open(IM, [channel('inbox-dm'), openThread]);
  const top = await page.evaluate(() => { const body = document.querySelector('[data-testid="thread-scroll"]'); return body.querySelector('.cv-msg').getBoundingClientRect().top - body.getBoundingClientRect().top; });
  out.push(`${top < 60 ? 'ok  ' : 'NOT '} a thread         starts at the top                  its first message is ${Math.round(top)} under it`);
  if (top >= 60) faults.push('a thread hangs down');
  await context.close();
}
console.log(out.join('\n'));
console.log(faults.length ? `${faults.length} faults\n${faults.join('\n')}` : 'no conversation jumps');
await browser.close();
await server?.close();
process.exit(faults.length ? 1 : 0);
