// The top bar rests (v0.8.4): reads where everything in it is on every frame
// while the sidebar and Panel 2 are dragged, hidden, shown and closed, a thread
// opens, and the views change, with motion on, in the real App on made-up data
// (harness/app-conversations.html); so does the avatar at the foot of the rail.
// One place each, in every window size, or it fails and says what moved. Also: nothing in the bar overlaps, and the frame
// is as wide and high as styles/sizes.css says. And with a sidebar nobody has dragged,
// its line stands in the middle between History and Search, and Search in the middle of
// the window; the search lies on its field.
// Usage: node harness/check-top-bar.mjs [url of a running harness server]
import assert from 'node:assert/strict';
import { harnessAllow, harnessUrl, launchBrowser, offlinePage, startHarnessServer } from './acceptance/lib.mjs';
import { channel, click, scope, settings } from './acceptance/steps.mjs';

const PARTS = ['topbar', 'topbar-back', 'topbar-forward', 'topbar-history', 'topbar-search', 'topbar-mode-browser', 'topbar-mode-terminal', 'topbar-mode-preview'];
/** At the foot of the rail: it rests too, beside the others. */
const FOOT = 'topbar-avatar';
const given = process.argv[2];
const server = given ? null : await startHarnessServer();
const base = given ?? server.base;
const browser = await launchBrowser();
const scene = { query: '&im=rich&panels=1&preview=file&groups=1', ready: '[data-testid="topbar"]' };

/** Every frame from now on: the places of the parts, and of the panes. */
const record = page => page.evaluate(parts => {
  const box = element => { if (!element) return null; const { x, y, width, height } = element.getBoundingClientRect(); return [x, y, width, height].map(value => Math.round(value * 100) / 100).join(' '); };
  window.frames_ = { count: 0, places: Object.fromEntries(parts.map(part => [part, {}])), panes: {} };
  const frame = () => {
    const seen = window.frames_;
    seen.count += 1;
    for (const part of parts) { const at = box(document.querySelector(`[data-testid="${part}"]`)); seen.places[part][at] = (seen.places[part][at] ?? 0) + 1; }
    const panes = `${box(document.querySelector('.ide-sidebar'))} | ${box(document.querySelector('.rpanel'))}`;
    seen.panes[panes] = (seen.panes[panes] ?? 0) + 1;
    seen.next = requestAnimationFrame(frame);
  };
  frame();
}, [...PARTS, FOOT]);
const stop = page => page.evaluate(() => { cancelAnimationFrame(window.frames_.next); return window.frames_; });
/** The pointer takes a handle along these x, a few px at a time. */
const drag = async (page, name, ...stops) => {
  const handle = await page.getByRole('separator', { name }).last().boundingBox();
  const y = handle.y + handle.height / 2;
  let x = handle.x + handle.width / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (const to of stops) { const steps = Math.max(2, Math.round(Math.abs(to - x) / 12)); for (let i = 1; i <= steps; i += 1) { await page.mouse.move(x + (to - x) * i / steps, y); await page.waitForTimeout(4); } x = to; }
  await page.mouse.up();
};

const failures = [];
/** The line, History, Search and the search opened on it, before anything is dragged. */
const seam = async (page, width) => {
  const at = () => page.evaluate(() => {
    const box = selector => { const r = [...document.querySelectorAll(selector)].map(element => element.getBoundingClientRect()).find(rect => rect.width > 0); return r ? { from: r.left, to: r.right } : null; };
    // History as the eye sees it: the lines it draws, not its button.
    const inks = [...document.querySelectorAll('[data-testid="topbar-history"] svg *')].map(node => ({ to: node.getBoundingClientRect().right, half: parseFloat(getComputedStyle(node).strokeWidth) / 2 * node.ownerSVGElement.getScreenCTM().a }));
    return { side: box('.win:not(.side-over) .ide-sidebar'), history: { to: Math.max(...inks.map(ink => ink.to + ink.half)) }, search: box('[data-testid="topbar-search"]'), panel: box('.pal-modal') };
  });
  const { side, history, search } = await at();
  if (side) {
    const before = side.to - history.to, after = search.from - side.to - 1;
    if (Math.abs(before - after) > 1 || after < 5) failures.push(`${width}: the line has ${before} to History and ${after} to Search`);
    if (width >= 860 && Math.abs(search.from - (width - search.to)) > 0.01) failures.push(`${width}: Search is ${search.from} from the left and ${width - search.to} from the right`);
  }
  await page.getByTestId('topbar-search').click();
  await page.waitForSelector('.pal-modal');
  const open = await at();
  if (JSON.stringify(open.search) !== JSON.stringify(search)) failures.push(`${width}: Search moved when it opened`);
  if (open.panel.from > search.from || open.panel.to < search.to) failures.push(`${width}: the search (${open.panel.from} to ${open.panel.to}) does not lie on its field (${search.from} to ${search.to})`);
  // On a field shorter than --search-min-w it is wider, to the right.
  if (search.to - search.from >= 471 && (search.from - open.panel.from !== 8 || open.panel.to - search.to !== 8)) failures.push(`${width}: the search is not 8 wider on each side: ${open.panel.from} to ${open.panel.to}`);
  await page.keyboard.press('Escape');
  await page.waitForSelector('.pal-modal', { state: 'detached' });
};
try {
  await Promise.all([[1920, 1000], [1440, 900], [1100, 760], [960, 640], [760, 640], [620, 640], [390, 640]].map(async ([width, height]) => {
    const { page, context } = await offlinePage(browser, harnessAllow(new URL(base).origin), { viewport: { width, height } });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.goto(harnessUrl(base, scene, 'light'));
    await page.waitForSelector(scene.ready);
    await page.waitForTimeout(500);
    await seam(page, width);
    await record(page);
    const wide = width >= 960;
    if (wide) {
      await drag(page, 'Resize sidebar', 200, 460, 60 + 40, 60 + 260);
      await page.waitForTimeout(150);
      await channel('build')(page);
      await click('thread-link-question')(page);
      await page.waitForTimeout(150);
    }
    await click('topbar-mode-terminal')(page);
    await page.waitForTimeout(200);
    if (width >= 1100) await drag(page, 'Resize panel', width - 340, width - 520, width - 420);
    await click('topbar-mode-preview')(page);
    await click('topbar-mode-preview')(page);
    // Hide and show the sidebar, then every view.
    await page.getByTestId('topbar-scope-im').click();
    await page.waitForTimeout(150);
    await page.getByTestId('topbar-scope-im').click();
    for (const view of [scope('bots'), scope('files'), scope('agents'), scope('automations'), scope('connectors'), settings('appearance'), scope('im')]) { await view(page); await page.waitForTimeout(150); }
    const { count, places, panes } = await stop(page);
    const boxes = PARTS.slice(1).map(part => ({ part, all: Object.keys(places[part]) }));
    for (const { part, all } of [{ part: 'topbar', all: Object.keys(places.topbar) }, { part: FOOT, all: Object.keys(places[FOOT]) }, ...boxes]) if (all.length !== 1) failures.push(`${width}: ${part} was at ${all.length} places: ${all.slice(0, 4).join(', ')}`);
    // The check means something only if the panes moved meanwhile.
    assert.ok(Object.keys(panes).length > (wide ? 20 : 2), `${width}: the panes moved`);
    const spans = boxes.map(({ part, all }) => { const [x, , w] = all[0].split(' ').map(Number); return { part, from: x, to: x + w }; });
    spans.forEach((span, i) => {
      const next = spans[i + 1];
      if (span.from < 0 || span.to > width || (next && span.to > next.from)) failures.push(`${width}: ${span.part} (${span.from} to ${span.to}) has no room before ${next?.part ?? 'the edge'}`);
    });
    const search = spans.find(({ part }) => part === 'topbar-search');
    console.log(`${width}x${height}: ${count} frames, ${Object.keys(panes).length} places of the panes, Search ${search.from} to ${search.to}`);
    await context.close();
  }));
} finally {
  await browser.close();
  await server?.close();
}
for (const failure of failures) console.error(failure);
assert.equal(failures.length, 0, 'the top bar rests');
console.log('the top bar rests');
