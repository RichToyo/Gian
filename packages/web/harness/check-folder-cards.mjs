// A dropped or pasted folder (v0.8.5) in a real browser with the desktop's answer played: its card at
// once, a card without a kind while the answer takes time, and the words, the caret and the focus
// stay where they are; in IM, on a bot's page, in a session and in New Session.
// node harness/check-folder-cards.mjs [url of a running harness server]
import { harnessAllow, harnessUrl, launchBrowser, offlinePage, startHarnessServer } from './acceptance/lib.mjs';
import { botPage, channel } from './acceptance/steps.mjs';

const server = process.argv[2] ? null : await startHarnessServer();
const base = process.argv[2] ?? server.base, browser = await launchBrowser();
let faults = 0;
const say = (ok, what, more = '') => { if (!ok) faults += 1; console.log(`${ok ? 'ok   ' : 'FAULT'} ${what}${more ? `: ${more}` : ''}`); };

const boxOf = page => page.locator('.composer [contenteditable="true"]').filter({ visible: true }).first();
/** What Finder gives: files without a type of their own, and no word whether they are folders. */
const put = (page, how, names) => boxOf(page).evaluate((node, [how, names]) => {
  const things = new DataTransfer();
  for (const name of names) things.items.add(new File(['x'], name, { type: name.endsWith('.md') ? 'text/markdown' : '' }));
  node.dispatchEvent(how === 'drop' ? new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: things }) : new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: things }));
}, [how, names]);
const read = page => boxOf(page).evaluate(node => {
  const at = getSelection(), form = node.closest('form');
  let caret = null;
  if (at.anchorNode && node.contains(at.anchorNode)) { const range = document.createRange(); range.setStart(node, 0); range.setEnd(at.anchorNode, at.anchorOffset); caret = node.textContent.slice(0, range.toString().length); }
  return { words: node.textContent, before: caret, cards: [...form.querySelectorAll('.imc-card')].map(card => `${card.querySelector('.imc-card-name').textContent}: ${card.querySelector('.imc-spin, [class*="spin"]') ? 'waits' : card.querySelector('.imc-card-meta')?.textContent.split(' · ')[0]}`), boxHeight: Math.round(form.getBoundingClientRect().height) };
});

const PLACES = {
  'a channel': channel('build'), 'a DM': channel('inbox-dm'), 'a bot’s page': botPage,
  'New Session': async page => { await page.click('[data-testid="topbar-scope-bots"]'); await page.locator('[data-testid="bots8-add-session-row"]').click(); await page.waitForSelector('[data-testid="ns-message-input"]'); },
};
async function run(place, mode, slow) {
  const where = `${place}, ${mode}${slow ? ', slow answer' : ''}`;
  const { page, context, pageErrors } = await offlinePage(browser, harnessAllow(new URL(base).origin), { colorScheme: mode, viewport: { width: mode === 'dark' ? 1100 : 1440, height: 900 } });
  await page.goto(harnessUrl(base, { query: `&im=rich&draft=0&bots6=work&grouped=1&desktop=${slow ? 'slow' : '1'}&mode=${mode}` }, mode));
  await page.waitForSelector('[data-testid="topbar"]'); await page.waitForTimeout(500);
  await PLACES[place](page); await page.waitForTimeout(400);
  const im = place === 'a channel' || place === 'a DM';
  await boxOf(page).click(); await page.keyboard.press('Meta+a'); await page.keyboard.press('Backspace'); await page.keyboard.type('See ');
  await put(page, 'paste', ['assets', 'Tool.app', 'was-here']);
  await page.keyboard.type('and tell me');
  for (let i = 0; i < 3; i += 1) await page.keyboard.press('ArrowLeft');
  if (slow) {
    await page.waitForTimeout(250);
    const waits = await read(page);
    say(waits.cards.join() === 'assets: waits,Tool.app: waits,was-here: waits', `${where}: cards without a kind`, waits.cards.join(', '));
    await page.keyboard.press('Enter');
    say((await read(page)).words.endsWith('and tell me'), `${where}: Enter sends nothing yet`);
    await page.waitForTimeout(1_200);
  } else await page.waitForTimeout(250);
  const known = await read(page);
  say(known.cards.join() === 'assets: Folder,Tool.app: Folder', `${where}: folders, and what is gone is not there`, known.cards.join(', '));
  say(known.words === (im ? 'See and tell me' : 'See assets Tool.app  and tell me') && known.before?.endsWith('and tell'), `${where}: the words and the caret stay`, `“${known.before}|${known.words.slice(known.before?.length ?? 0)}”`);
  say(await page.getByText('Couldn’t add was-here.').isVisible(), `${where}: it says what is gone`);
  // Somewhere else meanwhile: the focus stays there.
  await put(page, 'drop', ['v1.app']); await page.waitForTimeout(60);
  await page.locator('[data-testid="topbar-search"]').click(); await page.waitForTimeout(400); await page.keyboard.type('ab'); await page.waitForTimeout(1_200); await page.keyboard.type('c');
  say(await page.evaluate(() => document.activeElement.value?.endsWith('c') && !document.activeElement.closest('.composer')), `${where}: the focus stays in another field`, await page.evaluate(() => document.activeElement.value ?? document.activeElement.className));
  say((await read(page)).cards.at(-1) === 'v1.app: Folder', `${where}: and the folder came`);
  if (pageErrors.length) say(false, `${where}: no error`, pageErrors[0]);
  await context.close();
}
const jobs = Object.keys(PLACES).flatMap(place => [[place, 'light', false], [place, 'dark', true]]);
let next = 0;
await Promise.all(Array.from({ length: 4 }, async () => { while (next < jobs.length) { const job = jobs[next++]; await run(...job).catch(error => say(false, job.join(), String(error.message ?? error).split('\n').slice(0, 3).join(' '))); } }));
console.log(faults ? `${faults} faults` : 'a folder is a folder');
await Promise.race([browser.close(), new Promise(done => setTimeout(done, 2000))]);
server?.close?.();
process.exit(faults ? 1 : 0);
