import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PAGE_CRASH_WINDOW_MS, PageRecovery } from '../src/page-recovery.js';
import { loadSurfaceUrlSafely } from '../src/window-lifecycle.js';

type Page = 'gian' | 'unavailable';

/** The main window: which page it shows, and whether that page lives. */
function window_() {
  const w = {
    page: 'gian' as Page, alive: true, allowed: true, time: 0, did: [] as string[],
    loading: null as Promise<unknown> | null,
    /** What a load does. */
    load: () => { w.page = 'gian'; w.alive = true; },
    recovery: null as unknown as PageRecovery,
    async crash(after = 0) { w.time += after; w.alive = false; await w.recovery.crashed(); },
  };
  w.recovery = new PageRecovery({
    allowed: () => w.allowed,
    gone: () => !w.alive,
    showsUnavailable: () => w.page === 'unavailable',
    loading: () => w.loading,
    load: async () => { w.did.push('load'); w.load(); },
    showUnavailable: async () => { w.did.push('unavailable'); w.page = 'unavailable'; w.alive = true; },
    now: () => w.time,
  });
  return w;
}

test('a page that crashed is loaded again by itself, once', async () => {
  const w = window_();
  await w.crash();
  assert.deepEqual(w.did, ['load']);
  assert.equal(w.alive, true);
});

test('a second crash within a minute leaves it to the person', async () => {
  const w = window_();
  await w.crash();
  await w.crash(PAGE_CRASH_WINDOW_MS - 1);
  assert.deepEqual(w.did, ['load', 'unavailable']);
});

test('a crash after a quiet minute is a first one again', async () => {
  const w = window_();
  await w.crash();
  await w.crash(PAGE_CRASH_WINDOW_MS);
  assert.deepEqual(w.did, ['load', 'load']);
});

test('the minute begins when the page is there, not when its Host starts', async () => {
  const w = window_();
  w.load = () => { w.time += 5 * PAGE_CRASH_WINDOW_MS; w.alive = true; };
  await w.crash();
  await w.crash(1_000);
  assert.deepEqual(w.did, ['load', 'unavailable']);
});

test('never a loop, whatever crashes', async () => {
  const w = window_();
  for (let i = 0; i < 20; i++) await w.crash(500);
  assert.deepEqual(w.did, ['load', 'unavailable']);
});

test('the button works after that, and a crash soon after is still one too many', async () => {
  const w = window_();
  await w.crash();
  await w.crash(1_000);
  w.page = 'gian';
  await w.crash(5_000);
  assert.deepEqual(w.did, ['load', 'unavailable', 'unavailable']);
});

test('a load that is under way comes first: it brings the page or the local one itself', async () => {
  const w = window_();
  const starting = Promise.withResolvers<void>();
  w.loading = starting.promise;
  const crashed = w.crash();
  await Promise.resolve();
  assert.deepEqual(w.did, []);
  w.alive = true;
  starting.resolve();
  await crashed;
  assert.deepEqual(w.did, [], 'the page is there');

  w.loading = Promise.reject(new Error('the page ended'));
  w.page = 'unavailable';
  w.alive = true;
  await w.recovery.crashed();
  assert.deepEqual(w.did, [], 'the second time the person decides');
});

test('a first crash while loading gets its one more try', async () => {
  const w = window_();
  w.loading = Promise.resolve().then(() => { w.page = 'unavailable'; w.alive = true; });
  await w.crash();
  assert.deepEqual(w.did, ['load']);
});

test('nothing is loaded while the app quits, and a cancelled quit makes up for it', async () => {
  const w = window_();
  w.allowed = false;
  await w.crash();
  assert.deepEqual(w.did, []);
  w.allowed = true;
  await w.recovery.resume();
  assert.deepEqual(w.did, ['load']);
  await w.recovery.resume();
  assert.deepEqual(w.did, ['load'], 'once');
});

test('nothing is loaded when the app began to quit while the page was loading', async () => {
  const w = window_();
  w.loading = Promise.resolve().then(() => { w.allowed = false; });
  await w.crash();
  assert.deepEqual(w.did, []);
});

test('the local page isn’t loaded in the moment a load fails: the app would go down with the page', async () => {
  const did: string[] = [];
  const loaded = loadSurfaceUrlSafely({ isDestroyed: () => false, loadURL: async () => { throw new Error('ERR_FAILED (-2)'); } }, 'http://example.test/', {
    isQuitting: () => false,
    onUnavailable: async () => { did.push('unavailable'); },
  });
  for (let i = 0; i < 20; i++) await Promise.resolve();
  did.push('the event is over');
  assert.equal(await loaded, false);
  assert.deepEqual(did, ['the event is over', 'unavailable']);
});

test('the app asks for it when a page ends, but not within that event', () => {
  const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
  const gone = main.slice(main.indexOf("window.webContents.on('render-process-gone'"), main.indexOf("window.on('unresponsive'"));
  assert.match(gone, /setImmediate\(\(\) => \{ recoverPage\(gian\.recovery\?\.crashed\(\)\); \}\);/);
  assert.equal(main.match(/^ +resumePages\(\);/gm)?.length, 2, 'after a cancelled restart and a cancelled quit');
  assert.match(main, /for \(const gian of windows\.all\(\)\) recoverPage\(gian\.recovery\?\.resume\(\)\);/, 'in every window');
  assert.match(main, /browserController\?\.hideViews\(\);\n  const loaded = await loadLocalFileSafely\(gian\.window, unavailablePage/, 'the browser panel would lie over the button');
  const page = readFileSync(new URL('../renderer/unavailable.js', import.meta.url), 'utf8');
  assert.match(page, /reason === 'crashed'/);
});
