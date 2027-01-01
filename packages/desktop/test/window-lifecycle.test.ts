import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import {
  hideWindow,
  isWindowUsable,
  loadLocalFileSafely,
  loadSurfaceUrlSafely,
  showBehind,
  showWindowIfAlive,
  type DestroyableWindow,
} from '../src/window-lifecycle.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const main = readFileSync(join(testDir, '../src/main.ts'), 'utf8');

function makeFakeWindow(initialDestroyed = false): DestroyableWindow & {
  destroyed: boolean;
  visible: boolean;
  shownCount: number;
  loadedFiles: string[];
  failLoadURL?: Error;
  destroyDuringLoadURL?: boolean;
} {
  const fake = {
    destroyed: initialDestroyed,
    visible: false,
    shownCount: 0,
    loadedFiles: [] as string[],
    failLoadURL: undefined as Error | undefined,
    destroyDuringLoadURL: false,
    isDestroyed() {
      return fake.destroyed;
    },
    isVisible() {
      if (fake.destroyed) throw new TypeError('Object has been destroyed');
      return fake.visible;
    },
    show() {
      if (fake.destroyed) throw new TypeError('Object has been destroyed');
      fake.visible = true;
      fake.shownCount += 1;
    },
    async loadURL(_url: string) {
      if (fake.destroyDuringLoadURL) {
        fake.destroyed = true;
        throw new Error('ERR_ABORTED (-3)');
      }
      if (fake.destroyed) throw new TypeError('Object has been destroyed');
      if (fake.failLoadURL) throw fake.failLoadURL;
    },
    async loadFile(filePath: string) {
      if (fake.destroyed) throw new TypeError('Object has been destroyed');
      fake.loadedFiles.push(filePath);
    },
  };
  return fake;
}

describe('Case #9: desktop version and destroyed-window lifecycle guards', () => {
  it('reports 0.8.8 in packages/desktop/package.json', () => {
    const pkg = JSON.parse(readFileSync(join(testDir, '..', 'package.json'), 'utf8')) as { version: string };
    assert.equal(pkg.version, '0.8.8');
  });

  it('skips showUnavailable without throwing when loadURL aborts after window destruction (early SIGTERM)', async () => {
    const win = makeFakeWindow();
    win.destroyDuringLoadURL = true;
    let unavailableCalled = false;

    const ok = await loadSurfaceUrlSafely(win, 'http://127.0.0.1:48080', {
      isQuitting: () => false,
      onUnavailable: async () => {
        unavailableCalled = true;
        await loadLocalFileSafely(win, 'unavailable.html', { isQuitting: () => false });
      },
    });

    assert.equal(ok, false);
    assert.equal(unavailableCalled, false);
    assert.equal(showWindowIfAlive(win, false), false);
    assert.equal(win.shownCount, 0);
  });

  it('skips showUnavailable and loadFile when app is quitting', async () => {
    const win = makeFakeWindow();
    win.failLoadURL = new Error('ERR_ABORTED (-3)');
    let unavailableCalled = false;

    const ok = await loadSurfaceUrlSafely(win, 'http://127.0.0.1:48080', {
      isQuitting: () => true,
      onUnavailable: async () => {
        unavailableCalled = true;
      },
    });

    assert.equal(ok, false);
    assert.equal(unavailableCalled, false);
    assert.equal(await loadLocalFileSafely(win, 'unavailable.html', { isQuitting: () => true }), false);
    assert.equal(win.loadedFiles.length, 0);
    assert.equal(isWindowUsable(win, true), false);
  });

  it('shows unavailable page and window cleanly when window is alive and not quitting', async () => {
    const win = makeFakeWindow();
    win.failLoadURL = new Error('ERR_CONNECTION_REFUSED');
    let unavailableCalled = false;

    const ok = await loadSurfaceUrlSafely(win, 'http://127.0.0.1:48080', {
      isQuitting: () => false,
      onUnavailable: async () => {
        unavailableCalled = true;
        await loadLocalFileSafely(win, 'unavailable.html', { isQuitting: () => false });
      },
    });

    assert.equal(ok, false);
    assert.equal(unavailableCalled, true);
    assert.deepEqual(win.loadedFiles, ['unavailable.html']);
    assert.equal(showWindowIfAlive(win, false), true);
    assert.equal(win.shownCount, 1);
  });

  it('gets a window ready once, right before it can be seen', () => {
    const win = makeFakeWindow();
    const did: string[] = [];
    const before = () => { did.push(win.visible ? 'too late' : 'ready'); };
    showWindowIfAlive(win, true, before);
    showWindowIfAlive(win, false, before);
    showWindowIfAlive(win, false, before);
    assert.deepEqual(did, ['ready']);
  });
});

describe('windows that come back behind the one in front', () => {
  /** Windows as they lie on each other, the top one first, and what anybody could see on top of them. */
  function pile(...names: string[]) {
    let stack = ['front'];
    const seen = new Set<string>();
    const make = (name: string) => {
      const window = {
        opacity: 1, up: name === 'front', small: false, gone: false,
        isDestroyed: () => window.gone,
        isVisible: () => window.up,
        isMinimized: () => window.small,
        setOpacity(opacity: number) { window.opacity = opacity; look(); },
        showInactive() { window.up = true; stack = [name, ...stack]; look(); },
        moveTop() { stack = [name, ...stack.filter(other => other !== name)]; look(); },
      };
      return window;
    };
    const all = new Map(['front', ...names].map(name => [name, make(name)]));
    const look = () => { seen.add(stack.find(name => all.get(name)!.opacity > 0) ?? '-'); };
    const [front, ...back] = [...all.values()];
    return { front: front!, back, stack: () => stack, seen };
  }

  it('lie in their old order, and never over it, not for a moment', () => {
    const at = pile('second', 'third');
    showBehind(at.front, at.back);
    assert.deepEqual(at.stack(), ['front', 'second', 'third']);
    assert.deepEqual([...at.seen], ['front']);
    assert.deepEqual(at.back.map(window => window.opacity), [1, 1]);
    showBehind(at.front, at.back);
    assert.deepEqual(at.stack(), ['front', 'second', 'third'], 'once');
  });

  it('fill the screen before anybody can see them', () => {
    const at = pile('second', 'third');
    const seen: Array<[number, boolean]> = [];
    showBehind(at.front, at.back, window => { seen.push([window.opacity, window.up]); });
    assert.deepEqual(seen, [[0, false], [0, false]]);
  });

  it('come without one that was closed, and don’t bring a small one up', () => {
    const at = pile('second', 'third');
    at.back[0]!.gone = true;
    at.front.small = true;
    showBehind(at.front, at.back);
    assert.deepEqual(at.stack(), ['third', 'front']);
    const alone = pile('second');
    showBehind(null, alone.back);
    assert.equal(alone.back[0]!.up, true);
  });
});

// Only the running app shows the whole of it; these are the places it hangs on.
describe('a window that is closed', () => {
  const body = (start: string) => { const from = main.slice(main.indexOf(start)); return from.slice(0, from.indexOf('\n}\n')); };
  const make = body('function makeWindow('), closed = make.slice(make.indexOf("window.on('closed'"));

  it('gives the Browser to one that is there, and ends it only with Gian', () => {
    assert.match(closed, /if \(browserHome\.has\(gian\)\) \{ if \(desktopQuitting \|\| desktopReplacementPending\(\)\) endBrowser\(\); else passBrowserOn\(\); \}/);
    assert.ok(closed.indexOf('windows.remove(gian)') < closed.indexOf('passBrowserOn()'), 'it is none of them any more');
    assert.match(body('function passBrowserOn('), /moveTo\(windows\.main\(\) \?\? windows\.front\(\)\)/);
    assert.ok(make.indexOf('browserController?.beforeClose()') > 0, 'a small window of a page is let go before macOS closes it, too');
    assert.ok(!make.includes('await'), 'it is heard before the first wait');
  });

  it('while the Browser starts: what is started then ends with Gian alone', () => {
    const start = body('async function makeBrowser(');
    assert.equal(start.match(/if \(browserController !== controller\)/g)?.length, 2);
    assert.doesNotMatch(start, /window\.on\('closed'/);
    assert.match(main, /app\.on\('will-quit', \(\) => \{\n.*\n  endBrowser\(\);/);
  });

  it('and one whose last tab went to another gives back both before it goes', () => {
    const leaves = body('function leave(');
    for (const gives of ['passBrowserOn()', 'passTerminalsOn(gian)']) assert.ok(leaves.indexOf(gives) > 0 && leaves.indexOf(gives) < leaves.indexOf('window.close()'), gives);
  });

  it('gives its terminals to the main window, whose page may still have to load', () => {
    assert.ok(closed.indexOf('passTerminalsOn(gian)') > closed.indexOf('windows.remove(gian)'));
    assert.match(body('function passTerminalsOn('), /if \(!desktopQuitting && !desktopReplacementPending\(\)\) windowTerminals\.passOn\(gian\);/);
  });

  it('a page that listens hears which terminals its window had, and that they ended with the Host', () => {
    assert.match(main.slice(main.indexOf("gianIpc.handle('desktop:windows:listen'")), /^.*\n  const asked = asks\.listening\(gian\);\n  const terminals = windowTerminals\.of\(gian\);\n  return \{ windows: windowList\(\), asked, terminals \};/);
    const gone = main.slice(main.indexOf('  const gone = (code: number | null'));
    assert.ok(gone.indexOf('windowTerminals.hostGone();') > 0 && gone.indexOf('windowTerminals.hostGone();') < gone.indexOf('\n  };'));
  });
});

describe('a window that goes out of sight', () => {
  const shown = (full: boolean) => {
    const did: string[] = [];
    let left = () => {};
    const window = {
      gone: false, isDestroyed: () => window.gone, isFullScreen: () => full, hide: () => { did.push('hide'); },
      setFullScreen: (value: boolean) => { did.push(`full screen ${value}`); },
      once: (event: string, listener: () => void) => { assert.equal(event, 'leave-full-screen'); left = listener; },
    };
    return { window, did, left: () => { left(); } };
  };

  it('goes at once', () => {
    const { window, did } = shown(false);
    hideWindow(window);
    assert.deepEqual(did, ['hide']);
  });

  it('leaves full screen first, or macOS keeps an empty space for it', () => {
    const { window, did, left } = shown(true);
    hideWindow(window);
    assert.deepEqual(did, ['full screen false']);
    left();
    assert.deepEqual(did, ['full screen false', 'hide']);
  });

  it('is left alone when it was closed on the way', () => {
    const { window, did, left } = shown(true);
    hideWindow(window);
    window.gone = true;
    left();
    assert.deepEqual(did, ['full screen false']);
  });

  it('a small window that still finishes something goes this way', () => {
    assert.match(main, /if \(!busy\) \{ gian\.window\.close\(\); return; \}\n  hideWindow\(gian\.window\);/);
  });
});

it('the main window opens where it was, fills the screen again before it can be seen, and its place is followed', () => {
  const body = (head: string) => { const from = main.slice(main.indexOf(head)); return from.slice(0, from.indexOf('\n}\n')); };
  assert.match(body('function makeWindow('), /stood = place \?\? windowPlaces\.mainPlace\(\)[\s\S]*\(stood \? onScreen\(stood\.bounds, freeAreas\(\)\) : \{ width: 1440, height: 960 \}\)/);
  const opens = body('async function createWindow('), at = (words: string) => { const index = opens.indexOf(words); assert.ok(index > 0, words); return index; };
  assert.ok(at('if (full) window.maximize()') < at('followPlace(gian, MAIN_PLACE)') && at('followPlace(gian, MAIN_PLACE)') < at('loadGianSurface('));
  assert.match(body('function followPlace('), /'move'[\s\S]*'resize'[\s\S]*'close', \(\) => \{ windowPlaces\.settle\(\); \}/);
});
