// The column of Bots and Sessions (v0.8.5, styles/chat-column.css) in a real browser: at every
// width the answers, the date line, the "New" line, code, a request and the message box begin and
// end together in the middle of the pane, and what the agent was told is a bubble that ends with
// them; a wide table takes the free space; the time and the bar cover no words; the pills and the
// outline are where they belong; and IM has no column.
// node harness/check-chat-column.mjs [url of a running harness server]
import { harnessAllow, harnessUrl, launchBrowser, offlinePage, startHarnessServer } from './acceptance/lib.mjs';
import { botPage, cartSession, channel, click } from './acceptance/steps.mjs';

const server = process.argv[2] ? null : await startHarnessServer();
const base = process.argv[2] ?? server.base, browser = await launchBrowser();
const COL = 760, SIDE = 20, NARROW = 8, NEAR = 1;
let faults = 0, seen = 0;
const say = (ok, what, more = '') => { seen += 1; if (!ok) { faults += 1; console.log(`FAULT ${what}${more ? `: ${more}` : ''}`); } };

/** Every part of the page in front, left and right, from the left edge of its pane. */
const measure = root => {
  const page = [...document.querySelectorAll(root)].find(node => node.getClientRects().length > 0);
  if (!page) return null;
  const pane = page.getBoundingClientRect(), part = {};
  const put = (name, node, one = {}) => { if (!node) return; const { left, right, width } = node.getBoundingClientRect(); if (width) (part[name] ??= []).push({ left: left - pane.left, right: right - pane.left, ...one }); };
  const all = (name, selector) => page.querySelectorAll(selector).forEach(node => put(name, node));
  const over = (a, b) => Boolean(a && b && a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top);
  all('row', '.cv-rows .cv-msg, .transcript .cv-msg');
  all('answer', '.transcript [data-author="agent"] > .cv-main');
  all('code', '[data-author="agent"] > .cv-main > .msg-text > .code-block');
  all('day', '.cv-day-line');
  all('box', '.composer');
  all('banner', '.session-banner, .queue-drawer');
  all('skeleton', '.b8-skel-composer, .b8-skel-turn');
  page.querySelectorAll('.cv-new').forEach(node => {
    const line = getComputedStyle(node, '::before'), { left, right } = node.getBoundingClientRect();
    (part.new ??= []).push({ left: left - pane.left + parseFloat(line.left), right: right - pane.left - parseFloat(line.right) });
  });
  page.querySelectorAll('.transcript [data-author="user"]').forEach(row => {
    const bubble = row.querySelector('.user-text'), time = row.querySelector('.cv-when time')?.getBoundingClientRect(), mine = bubble?.getBoundingClientRect();
    if (!mine) return row.querySelectorAll('.msg-attachments > *').forEach(node => put('told', node));
    // A line of words is as wide as it is: nothing of it is out of the bubble, and only code and tables scroll.
    put('bubble', bubble, { wide: bubble.querySelector('.md-table-scroll') !== null, out: bubble.scrollWidth > bubble.clientWidth + 1, over: over(time, mine), time: time ? time.left - pane.left : null });
  });
  page.querySelectorAll('[data-author="agent"] .md-table-scroll').forEach(node => put('table', node, { cut: node.scrollWidth > node.clientWidth + 1, whole: node.firstElementChild.scrollWidth }));
  const scroll = page.querySelector('.cv-scroll');
  return { pane: pane.width, main: !page.closest('.right-pane'), part, inner: scroll ? scroll.clientWidth - parseFloat(getComputedStyle(scroll).paddingRight) : pane.width, sideways: scroll ? scroll.scrollWidth - scroll.clientWidth : 0 };
};

async function column(where, page, root) {
  const { pane, main, part, inner, sideways } = await page.evaluate(measure, root);
  const free = (pane - COL) / 2, near = (a, b) => Math.abs(a - b) <= NEAR, side = main && pane < 360 ? NARROW : SIDE;
  const left = Math.max(side, free), end = pane - left, right = Math.min(end, inner - side), wide = right - left;
  const each = (name, ok, want) => part[name]?.forEach(one => say(ok(one), `${where}: ${name}`, `${one.left.toFixed(1)} to ${one.right.toFixed(1)}, wanted ${want}`));
  for (const name of ['answer', 'day', 'new']) each(name, one => near(one.left, left) && near(one.right, right), `${left} to ${right}`);
  for (const name of ['box', 'banner']) each(name, one => near(one.left, left) && near(one.right, end), `${left} to ${end}`);
  each('code', one => near(one.left, left) && one.right <= right + NEAR, `${left} to ${right} at most`);
  each('skeleton', one => one.left >= left - NEAR && one.right <= end + NEAR, `in ${left} to ${end}`);
  each('told', one => one.left >= left - NEAR && one.right <= right + NEAR, `in ${left} to ${right}`);
  each('bubble', one => near(one.right, right) && one.right - one.left <= wide * (one.wide ? 1 : .88) + NEAR, `to ${right}, at most ${one88(wide)} wide`);
  part.bubble?.forEach(one => {
    say(!one.out, `${where}: all of a bubble's words are in it`);
    say(!one.over && (one.time === null || one.time >= left - NEAR), `${where}: the time is beside the bubble`, `${one.time}`);
  });
  part.table?.forEach(one => {
    const what = `${one.left.toFixed(1)} to ${one.right.toFixed(1)} of ${one.whole}`;
    say(one.left >= 0 && one.right <= inner, `${where}: a table in its pane`, what);
    say(!one.cut || (one.left <= left + NEAR && one.right >= right - NEAR), `${where}: a cut table has taken the free space`, what);
    say(near(one.left - left, right - one.right), `${where}: a table is over both edges by the same`, what);
  });
  say(sideways <= 0, `${where}: nothing scrolls sideways`, `${sideways}`);
  return Object.fromEntries(Object.entries(part).map(([name, list]) => [name, list.length]));
}
const one88 = wide => (wide * .88).toFixed(0);

const opened = async (query, steps, width, mode, scale = '') => {
  const made = await offlinePage(browser, harnessAllow(new URL(base).origin), { colorScheme: mode, viewport: { width: 1440, height: 1000 } });
  await made.page.goto(harnessUrl(base, { query: `${query}&mode=${mode}${scale}` }, mode));
  await made.page.waitForSelector('[data-testid="topbar"]');
  await made.page.waitForTimeout(500);
  for (const step of steps) await step(made.page);
  await made.page.setViewportSize({ width, height: 1000 });
  await made.page.waitForTimeout(500);
  return made;
};
const WIDTHS = [760, 900, 1100, 1150, 1440, 1920], PANES = [320, 359, 360, 480];
const PAGES = {
  'a session': { query: '&panels=1&talk=all', steps: [cartSession], root: '.cv-chat', need: ['answer', 'bubble', 'code', 'day', 'new', 'table', 'box'] },
  'all that can be in a bubble': { query: '&panels=1&talk=bubbles', steps: [cartSession], root: '.cv-chat', need: ['answer', 'bubble', 'told', 'box'] },
  'a session behind a scroll bar': { query: '&panels=1&talk=all', steps: [cartSession, page => page.addStyleTag({ content: '.main-scroll { padding-right: 15px !important; }' })], root: '.cv-chat', need: ['answer', 'bubble', 'new'] },
  'a bot': { query: '&bots6=work', steps: [botPage, click('bot-side-tab-messages')], root: '.cv-chat', need: ['answer', 'bubble', 'day', 'box'] },
  'a bot beside its tasks': { query: '&bots6=work', steps: [botPage], root: '.cv-chat', need: ['answer', 'bubble', 'box'] },
  'a Worker beside its bot': { query: '&bots6=work', steps: [botPage, click('[data-testid="botpane-worker-w-checkout"] > .ui-open')], root: '.right-pane .cv-chat', need: ['answer', 'box'] },
  'a side chat': { query: '&panels=1&preview=file&talk=side', steps: [cartSession, click('topbar-mode-preview'), click('[data-testid="preview-tab-sidechat:sc-panels"]')], root: '.sidechat-panel', need: ['answer', 'bubble', 'box'] },
  'an archived Worker': { query: '&bots6=sessions', steps: [botPage, click('bot-side-tab-sessions'), click('[data-testid="bot-sessions-archived"] .ui-open')], root: '.right-pane .cv-chat', need: ['banner', 'box'] },
  'a bot while it loads': { query: '', steps: [botPage, click('bot-side-tab-messages')], root: '.b8-skel', need: ['skeleton'] },
};
// Each page once, for all its widths: what is laid out follows the pane, not how one came there.
const parts = Object.entries(PAGES).map(([name, { query, steps, root, need }], at) => async () => {
  const { page, context, pageErrors } = await opened(query, steps, 1440, at % 2 ? 'light' : 'dark');
  const looked = async where => {
    await page.waitForTimeout(300);
    const had = await column(where, page, root);
    for (const part of need) say(had[part] > 0, `${where}: no ${part} on the page`);
  };
  for (const width of WIDTHS) { await page.setViewportSize({ width, height: 1000 }); await looked(`${name}, ${width}`); }
  await page.setViewportSize({ width: 1440, height: 1000 });
  if (root === '.cv-chat') for (const pane of PANES) {
    await page.addStyleTag({ content: `.cv-col { flex: none !important; width: ${pane}px !important; }` });
    await looked(`${name}, a pane of ${pane}`);
  }
  say(pageErrors.length === 0, `${name}: the page`, pageErrors.join(' | '));
  await context.close();
});

// Under the pointer, and over the messages.
parts.unshift(async () => {
  const { page, context } = await opened('&panels=1&talk=long', [page => page.evaluate(() => localStorage.setItem('gian.transcript.minimap', '1')), cartSession], 1440, 'light');
  const box = await page.locator('.cv-chat .composer').boundingBox();
  await page.locator('.main-scroll').evaluate(node => { node.scrollTop = node.scrollHeight / 2; });
  await page.waitForTimeout(400);
  const [from, to] = await page.locator('.cv-pills > *').evaluateAll(pills => [Math.min(...pills.map(pill => pill.getBoundingClientRect().left)), Math.max(...pills.map(pill => pill.getBoundingClientRect().right))]);
  say(Math.abs((from + to) / 2 - box.x - box.width / 2) <= NEAR, 'the pills are over the middle of the box', `${(from + to) / 2} and ${box.x + box.width / 2}`);
  const row = page.locator('.transcript .cv-msg:has(.md-table-scroll)').filter({ visible: true }).first();
  await row.locator('.msg-text > :first-child').hover();
  await page.waitForTimeout(200);
  const whole = await row.boundingBox();
  say(Math.abs(whole.x - box.x + SIDE) <= NEAR && whole.width === COL + 2 * SIDE, 'the light under the pointer is around the column', `${whole.x}, ${whole.width}`);
  const outline = await page.locator('.tm-stack').boundingBox(), pane = await page.locator('.cv-chat').boundingBox();
  say(outline.x > box.x + box.width && Math.abs(outline.x + outline.width - pane.x - pane.width) <= 3, 'the outline is at the edge of the pane, beside the column', JSON.stringify(outline));
  await context.close();
});
// The bar of every message: in the column, over none of its words, and never over its time.
for (const pane of [0, 320, 480]) parts.push(async () => {
  const { page, context } = await opened('&panels=1&talk=bubbles', [cartSession], 1440, 'light');
  if (pane) { await page.addStyleTag({ content: `.cv-col { flex: none !important; width: ${pane}px !important; }` }); await page.waitForTimeout(300); }
  const where = pane ? `a pane of ${pane}` : 'a wide pane', rows = page.locator('.cv-chat .transcript .cv-msg[data-row-id]');
  let bars = 0;
  await page.keyboard.press('Shift'); // the keyboard is in use: the focus is shown
  for (let at = 0; at < await rows.count(); at += 1) {
    const row = rows.nth(at);
    await row.focus();
    await page.waitForTimeout(130);
    const one = await row.evaluate(node => {
      const box = found => { if (!found) return null; const { left, right, top, bottom } = found.getBoundingClientRect(); return { left, right, top, bottom }; };
      const main = box(node.querySelector('.cv-main')), words = box(node.querySelector('.user-text') ?? node.querySelector('.msg-text > :first-child'));
      if (words) words.top += node.dataset.author === 'user' ? parseFloat(getComputedStyle(node.querySelector('.user-text') ?? node).paddingTop) : 4; // over the letters is nothing yet
      return { said: node.dataset.author, bar: box(node.querySelector('.cv-acts')), light: getComputedStyle(node.querySelector('.cv-acts') ?? node).opacity, main, words, time: node.dataset.author === 'user' ? box(node.querySelector('.cv-when > time')) : null };
    });
    if (!one.bar) continue;
    bars += 1;
    const over = (a, b) => Boolean(a && b && a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1), what = `${where}: the bar of row ${at} (${one.said})`;
    say(one.light === '1', `${what} is there with the keyboard`);
    say(one.bar.left >= one.main.left - NEAR && one.bar.right <= one.main.right + NEAR, `${what} is in the column`, JSON.stringify(one));
    say(!over(one.bar, one.words), `${what} covers none of its words`, JSON.stringify(one));
    say(!over(one.bar, one.time), `${what} does not cover its time`, JSON.stringify(one));
  }
  say(bars > 12, `${where}: every message has a bar`, `${bars}`);
  await context.close();
});
// Words picked across messages: no name, no time and nothing of the bar.
parts.push(async () => {
  const { page, context } = await opened('&panels=1&talk=bubbles', [cartSession], 1440, 'light');
  await page.locator('.cv-chat .transcript [data-author="agent"]').first().hover();
  const said = await page.evaluate(() => {
    const list = document.querySelector('.cv-chat .transcript'), all = document.createRange();
    all.selectNodeContents(list);
    getSelection().removeAllRanges(); getSelection().addRange(all);
    return { words: getSelection().toString(), first: list.querySelector('.user-text').textContent.trim().slice(0, 20), times: [...list.querySelectorAll('time')].map(node => node.textContent) };
  });
  say(said.words.includes(said.first), 'the words can be picked', said.words.slice(0, 80));
  say(!/^(You|Codex|Claude( Code)?|Agent)$/m.test(said.words), 'picked words are without names', said.words.slice(0, 200));
  say(said.times.length > 5 && !/^\d\d:\d\d( [AP]M)?$/m.test(said.words), 'picked words are without times');
  await context.close();
});
// Dropped files: the whole pane, not the column.
parts.push(async () => {
  const { page, context } = await opened('&panels=1&talk=all', [cartSession], 1920, 'light');
  const [drop, pane] = await page.evaluate(() => {
    const at = document.querySelector('.cv-chat'), data = new DataTransfer();
    data.items.add(new File(['x'], 'a.txt'));
    at.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: data }));
    return new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done([document.querySelector('.composer-drop')?.getBoundingClientRect().width, at.getBoundingClientRect().width]))));
  });
  say(drop === pane, 'files can be dropped on the whole pane', `${drop} of ${pane}`);
  await context.close();
});
// IM: as wide as its pane, whatever the window.
for (const width of [1100, 1920]) parts.push(async () => {
  const { page, context } = await opened('&im=rich&draft=0&grouped=1', [channel('build')], width, 'light');
  const { pane, part, inner } = await page.evaluate(measure, '.cv-col');
  part.row.forEach(one => say(one.left === 0 && one.right === inner, `#build, ${width}: a row`, `${one.left} to ${one.right} of ${inner}`));
  part.box.forEach(one => say(one.left === SIDE && one.right === pane - SIDE, `#build, ${width}: the box`, `${one.left} to ${one.right} of ${pane}`));
  part.day.forEach(one => say(one.left === 0 && one.right === inner, `#build, ${width}: the date line`, `${one.left} to ${one.right}`));
  say(await page.evaluate(() => getComputedStyle(document.querySelector('.cv-msg')).getPropertyValue('--col-free')) === '0px', `#build, ${width}: no column`);
  await context.close();
});
let next = 0;
await Promise.all(Array.from({ length: 8 }, async () => {
  while (next < parts.length) await parts[next++]().catch(error => say(false, 'a part of this check stopped', String(error).split('\n')[0]));
}));
console.log(`${seen} values, ${faults} faults`);
await browser.close();
await server?.close();
process.exit(faults ? 1 : 0);
