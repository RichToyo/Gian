import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import {
  isWindowUsable,
  loadLocalFileSafely,
  loadSurfaceUrlSafely,
  showWindowIfAlive,
  type DestroyableWindow,
} from '../src/window-lifecycle.js';

const testDir = dirname(fileURLToPath(import.meta.url));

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
  it('reports 0.8.4 in packages/desktop/package.json', () => {
    const pkg = JSON.parse(readFileSync(join(testDir, '..', 'package.json'), 'utf8')) as { version: string };
    assert.equal(pkg.version, '0.8.4');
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
});
