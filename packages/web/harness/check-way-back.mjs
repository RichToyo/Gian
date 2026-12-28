// "Open in Bot" and "Back to …" (v0.8.5) in a real browser: the conversation comes back as it
// was left (place, thread or members, words and caret), Forward leads to the bot again, and the
// button is whole, or cut off with all of it in the tooltip, at every width.
// node harness/check-way-back.mjs [url of a running harness server]; ONLY=0,3 for some of its walks
import { harnessAllow, harnessUrl, launchBrowser, offlinePage, startHarnessServer } from './acceptance/lib.mjs';
import { channel, click, openThread } from './acceptance/steps.mjs';

const server = process.argv[2] ? null : await startHarnessServer();
const base = process.argv[2] ?? server.base, browser = await launchBrowser();
let faults = 0;
const say = (ok, what, more = '') => { if (!ok) faults += 1; console.log(`${ok ? 'ok   ' : 'FAULT'} ${what}${more ? `: ${more}` : ''}`); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const settle = page => page.waitForTimeout(350);

/** What somebody sees and has in hand in IM. */
const seen = () => {
  const view = document.querySelector('.pane.focused .pane-body:not([hidden])');
  const list = view?.querySelector('.cv-scroll'), pane = view?.querySelector('.right-pane-body');
  const caret = document.getSelection(), box = document.activeElement?.closest('[contenteditable="true"]');
  let at = null;
  if (box && caret?.anchorNode && box.contains(caret.anchorNode)) { const range = document.createRange(); range.setStart(box, 0); range.setEnd(caret.anchorNode, caret.anchorOffset); at = range.toString().length; }
  return {
    conversation: document.querySelector('.pane.focused .pane-body:not([hidden])')?.dataset.tabPage ?? null,
    place: list ? Math.round(list.scrollTop) : null, thread: view?.querySelector('[data-testid="thread-scroll"]') ? Math.round(view.querySelector('[data-testid="thread-scroll"]').scrollTop) : null,
    pane: pane?.closest('[data-testid]')?.dataset.testid ?? null,
    words: [...(view?.querySelectorAll('[contenteditable="true"]') ?? [])].map(item => item.textContent), box: box ? box.getAttribute('aria-label') : null, caret: at,
  };
};
const button = page => page.evaluate(() => {
  const node = document.querySelector('[data-testid="bot-back"]');
  if (!node) return null;
  const box = node.getBoundingClientRect(), head = node.closest('.content-head').getBoundingClientRect(), text = node.querySelector('span:last-child');
  const next = node.closest('.content-head').querySelector('h2')?.getBoundingClientRect(), hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
  return { name: node.getAttribute('aria-label'), width: Math.round(box.width), inHead: box.left >= head.left && box.right <= head.right && box.top >= head.top && box.bottom <= head.bottom,
    words: getComputedStyle(text).display !== 'none', cut: text.scrollWidth > text.clientWidth, free: !next || next.left >= box.right, title: next ? Math.round(next.width) : 0, hit: node.contains(hit) };
});
/** The bot's page without what is open at its right, which lies over it in a narrow window. */
const alone = async page => { const pane = page.locator('[data-testid="bot-side"]').filter({ visible: true }); if (await pane.count()) { await pane.locator('button').first().click(); await settle(page); } };
const viaFace = async page => { await page.locator('.cv-author').filter({ visible: true, hasText: 'Inbox' }).last().click(); await page.getByTestId('bot-profile-open-in-bot').click(); await page.waitForSelector('[data-testid="bot-page"]'); await settle(page); };
const open = async (query, mode, width) => {
  const { page, context, pageErrors } = await offlinePage(browser, harnessAllow(new URL(base).origin), { colorScheme: mode, viewport: { width, height: 900 } });
  await page.goto(harnessUrl(base, { query: `&draft=0&bots6=work&grouped=1&mode=${mode}${query}` }, mode));
  await page.waitForSelector('[data-testid="topbar"]'); await page.waitForTimeout(500);
  return { page, end: async where => { if (pageErrors.length) say(false, `${where}: no error`, pageErrors[0]); await context.close(); } };
};
const write = async (page, left) => { await page.locator('.cv-composer [contenteditable="true"]').filter({ visible: true }).first().click(); await page.keyboard.type('Ask Inbox about the release'); for (let i = 0; i < left; i += 1) await page.keyboard.press('ArrowLeft'); };

/** From #Build, scrolled up, with something beside it and half a sentence; to the bot and back. */
async function round({ mode, width, beside, keys }) {
  const where = `${mode} ${width}, ${beside ?? 'nothing beside'}${keys ? ', keyboard' : ''}`;
  const { page, end } = await open('&longhistory=80', mode, width);
  await channel('build')(page);
  if (beside === 'thread') await openThread(page);
  if (beside === 'members') await page.locator('.cv-members-stack').first().click();
  await settle(page);
  if (width > 1000 || !beside) {
    await page.locator('.cv-scroll').filter({ visible: true }).first().evaluate(list => { list.scrollTop = Math.round(list.scrollHeight / 2); });
    await settle(page);
    await write(page, 8);
  }
  await settle(page);
  const before = await page.evaluate(seen);
  await viaFace(page);
  if (width < 900) await alone(page);
  const there = await button(page);
  say(there?.name === 'Back to #Build' && there.inHead && there.free && there.hit, `${where}: the bot's page says where back is`, JSON.stringify(there));
  if (keys) { await page.locator('[data-testid="bot-back"]').focus(); await page.keyboard.press('Enter'); } else await page.click('[data-testid="bot-back"]');
  await settle(page);
  const after = await page.evaluate(seen);
  // By the keyboard the focus goes to the box, where there was none.
  if (keys && !before.box) say(!!after.box, `${where}: the focus is in the box`); if (keys && !before.box) Object.assign(before, { box: after.box, caret: after.caret });
  // The face clicked was scrolled into view: the list stands where the click left it.
  say(same({ ...after, place: 0 }, { ...before, place: 0 }), `${where}: it comes back as it was left`, same({ ...after, place: 0 }, { ...before, place: 0 }) ? `${after.box ?? 'no caret'} at ${after.caret}, "${after.words[0]}"` : `${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
  await page.keyboard.press('Meta+BracketRight');
  await settle(page);
  say((await button(page))?.name === 'Back to #Build', `${where}: Forward leads to the bot again`);
  await end(where);
}

/** The place in the list alone: opened by the head's button, so that nothing scrolls it. */
async function place({ mode, width, share }) {
  const where = `${mode} ${width}, scrolled to ${share}`;
  const { page, end } = await open('&longhistory=80', mode, width);
  await channel('inbox-dm')(page);
  await page.locator('.cv-scroll').filter({ visible: true }).first().evaluate((list, share) => { list.scrollTop = Math.round((list.scrollHeight - list.clientHeight) * share); }, share);
  await settle(page);
  const before = await page.evaluate(seen);
  await click('head-open-in-bot')(page); await page.waitForSelector('[data-testid="bot-back"]'); await settle(page);
  for (const tab of ['settings', 'task']) { await alone(page); await page.click(`[data-testid="bot-side-tab-${tab}"]`); await page.waitForTimeout(150); }
  await alone(page);
  say((await button(page))?.name === 'Back to Inbox', `${where}: the page's tabs leave the button`);
  await page.click('[data-testid="bot-back"]');
  await settle(page);
  const after = await page.evaluate(seen);
  say(same(before, after), `${where}: the list stands where it stood`, same(before, after) ? `${after.place}` : `${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
  await end(where);
}

/** A long name, at every width of the page. */
async function name({ mode }) {
  const { page, end } = await open('&im=rich&longtitle=1', mode, 1440);
  await channel('build')(page); await viaFace(page);
  const whole = (await button(page)).name;
  await alone(page);
  for (const width of [1920, 1440, 1100, 900, 780, 620, 400]) {
    await page.setViewportSize({ width, height: 900 }); await settle(page);
    const now = await button(page), where = `${mode} ${width}, a long name`;
    say(now && now.name === whole && now.inHead && now.free && now.hit && now.title > 30, `${where}: button and title have their place`, JSON.stringify({ ...now, name: undefined }));
    if (!now?.cut && now?.words) { say(false, `${where}: cut off`); continue; }
    await page.mouse.move(5, 5); await page.hover('[data-testid="bot-back"]'); await page.waitForTimeout(700);
    const tip = await page.evaluate(() => [...document.querySelectorAll('[role="tooltip"], .ui-tip')].map(item => item.textContent).join('|'));
    say(tip.includes(whole), `${where}: the tooltip has all of it`, tip);
  }
  // A new start of the window: never to a wrong place.
  await page.reload(); await page.waitForSelector('[data-testid="topbar"]'); await page.waitForTimeout(900);
  const again = await button(page);
  say(again === null || again.name === whole, `${mode}: after a restart there is none, or the right one`, again?.name ?? 'none');
  await end(`${mode}, a long name`);
}

const jobs = [
  () => name({ mode: 'light' }), () => name({ mode: 'dark' }),
  ...[['light', 1440], ['dark', 1920], ['light', 1100], ['dark', 900]].flatMap(([mode, width]) => [undefined, 'thread', ...(width > 1000 ? ['members'] : [])].map((beside, i) => () => round({ mode, width, beside, keys: i === 1 }))),
  () => round({ mode: 'light', width: 620 }), () => round({ mode: 'dark', width: 400 }),
  ...[0, 0.4, 1].map(share => () => place({ mode: 'light', width: 1440, share })), () => place({ mode: 'dark', width: 620, share: 0.4 }),
];
if (process.env.ONLY) jobs.splice(0, jobs.length, ...process.env.ONLY.split(',').map(at => jobs[Number(at)]));
let next = 0;
await Promise.all(Array.from({ length: 5 }, async () => { while (next < jobs.length) { const at = next++; await jobs[at]().catch(error => say(false, `job ${at}`, String(error.message ?? error).split('\n').slice(0, 3).join(' '))); } }));
console.log(faults ? `${faults} faults` : 'there and back again');
await Promise.race([browser.close(), new Promise(done => setTimeout(done, 2000))]);
server?.close?.();
process.exit(faults ? 1 : 0);
