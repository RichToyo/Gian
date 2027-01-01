import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { MAIN_PLACE, WindowPlaces, besideWindow, onScreen, underPointer } from '../src/window-places.js';

const folder = mkdtempSync(join(tmpdir(), 'gian-windows-'));
after(() => rmSync(folder, { recursive: true, force: true }));
let files = 0;
const file = (content?: unknown) => {
  const path = join(folder, `windows-${++files}.json`);
  if (content !== undefined) writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  return path;
};
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [A, B, C] = [id(1), id(2), id(3)];
const box = (x: number, y: number, width = 1200, height = 800) => ({ x, y, width, height });

const of = (places: WindowPlaces, which: string) => places.all().find(({ id: known }) => known === which);
/** A laptop, and a display that stands to the left of it. */
const LAPTOP = box(0, 25, 1512, 919);
const LEFT = box(-2560, 0, 2560, 1415);

describe('where a window comes back', () => {
  it('is where it was, also when a part of it lies outside', () => {
    for (const bounds of [box(100, 60), box(-2000, 200), box(1300, 500), box(-1000, 25)]) {
      assert.deepEqual(onScreen(bounds, [LAPTOP, LEFT]), bounds);
    }
  });

  it('is a display that is there when its own is gone', () => {
    assert.deepEqual(onScreen(box(-2000, 200), [LAPTOP]), box(0, 144), 'as near as it can be, wholly on it');
    assert.deepEqual(onScreen(box(3000, 3000), [LAPTOP, LEFT]), box(312, 144));
    assert.deepEqual(onScreen(box(-2500, 100, 2400, 1300), [LAPTOP]), LAPTOP, 'no larger than the display');
  });

  it('is never one where nobody can take hold of its top edge', () => {
    assert.equal(onScreen(box(200, -700), [LAPTOP]).y, 25, 'its lower part would be on the display');
    assert.equal(onScreen(box(1500, 100), [LAPTOP]).x, 312, 'a strip of 12 pixels is not enough');
    assert.equal(onScreen(box(200, 940), [LAPTOP]).y, 144);
  });

  it('stays what it was when no display is known', () => {
    assert.deepEqual(onScreen(box(5, 5), []), box(5, 5));
  });
});

describe('where a window goes whose tab was dropped', () => {
  const size = { width: 800, height: 600 }, tab = { x: 90, y: 0, width: 160 };

  it('has the pointer over its tab, where it was held', () => {
    assert.deepEqual(underPointer({ x: 500, y: 300 }, { x: 40, y: 16 }, tab, size, LAPTOP), box(370, 284, 800, 600));
    assert.deepEqual(underPointer({ x: -1500, y: 300 }, { x: 40, y: 16 }, tab, size, LEFT), box(-1630, 284, 800, 600));
    assert.deepEqual(underPointer({ x: 500, y: 300 }, { x: 175, y: 16 }, { ...tab, width: 112 }, size, LAPTOP), box(298, 284, 800, 600), 'at the end of a narrower tab');
    assert.deepEqual(underPointer({ x: 500, y: 300 }, { x: 40, y: 16 }, { ...tab, y: 30 }, size, LAPTOP), box(370, 254, 800, 600), 'a row that isn’t at the top edge');
  });

  it('is wholly on that display, and never too small', () => {
    assert.deepEqual(underPointer({ x: 1500, y: 930 }, { x: 40, y: 16 }, tab, size, LAPTOP), box(712, 344, 800, 600));
    assert.deepEqual(underPointer({ x: -2550, y: 5 }, { x: 40, y: 16 }, tab, { width: 100, height: 100 }, LEFT), box(-2560, 0, 480, 400));
    assert.deepEqual(underPointer({ x: 500, y: 300 }, { x: 40, y: 16 }, tab, { width: 5000, height: 5000 }, LAPTOP), LAPTOP);
  });
});

describe('where a new window goes', () => {
  const size = { width: 800, height: 600 };

  it('is a little beside the corner of the one it comes from, on the same display', () => {
    assert.deepEqual(besideWindow(box(100, 60), size, [LAPTOP, LEFT]), box(124, 84, 800, 600));
    assert.deepEqual(besideWindow(box(-2000, 60), size, [LAPTOP, LEFT]), box(-1976, 84, 800, 600));
    assert.deepEqual(besideWindow(box(5000, 60), size, [LAPTOP, LEFT]), box(712, 84, 800, 600), 'the first one, if it is nowhere');
  });

  it('is not exactly on one that is there', () => {
    const others = [box(100, 60), box(124, 84, 500, 400), box(148, 108)];
    assert.deepEqual(besideWindow(box(100, 60), size, [LAPTOP], others), box(172, 132, 800, 600));
    const corner = box(712, 344, 800, 600);
    assert.deepEqual(besideWindow(corner, size, [LAPTOP], [corner]), corner, 'there is no room for another place');
  });

  it('is wholly on the display, and never too small to use', () => {
    assert.deepEqual(besideWindow(box(0, 25), { width: 5000, height: 5000 }, [LAPTOP]), LAPTOP);
    assert.deepEqual(besideWindow(box(1400, 900), { width: 10.2, height: 10 }, [LAPTOP]), box(1032, 544, 480, 400));
  });
});

describe('which windows come back', () => {
  const HOME = box(10, 30);

  it('are all that were open, the one used last first', () => {
    const path = file();
    const places = new WindowPlaces(path);
    assert.deepEqual(places.all(), []);
    for (const each of [A, B, C]) places.open({ id: each, bounds: HOME });
    places.used(A);
    places.flush();
    assert.deepEqual(new WindowPlaces(path).all().map(place => place.id), [A, C, B]);
  });

  it('are known the moment they open or close: what one shows may be nowhere else', () => {
    const path = file();
    const places = new WindowPlaces(path);
    places.open({ id: A, bounds: HOME });
    places.open({ id: B, bounds: HOME });
    assert.deepEqual(new WindowPlaces(path).all().map(place => place.id), [B, A]);
    places.close(B);
    places.close(B);
    assert.deepEqual(new WindowPlaces(path).all().map(place => place.id), [A]);
    places.close(A);
    assert.deepEqual(new WindowPlaces(path).all(), []);
    assert.deepEqual(readdirSync(folder).filter(name => name.endsWith('.tmp')), []);
  });

  it('are none when the file is damaged, and only the good ones of a strange file', () => {
    for (const content of ['', '{', 'null', '[]', '{"windows":3}']) assert.deepEqual(new WindowPlaces(file(content)).all(), []);
    const windows = [
      { id: A, bounds: { x: 1.4, y: 2.6, width: 100, height: 100 } }, { id: '../../etc', bounds: HOME }, null, { id: A, bounds: HOME },
      { id: B, bounds: { x: 'left', y: 0, width: 1, height: 1 } }, { id: C, bounds: { x: 1e12, y: 0, width: 1000, height: 700 } }, { id: B },
    ];
    assert.deepEqual(new WindowPlaces(file({ version: 1, windows })).all(), [{ id: A, bounds: box(1, 3, 480, 400) }]);
    for (const id of [7, '', 'a', `${A} `, `${A}\n--no-sandbox`]) assert.deepEqual(new WindowPlaces(file({ windows: [{ id, bounds: HOME }] })).all(), [], 'it becomes a part of a command line and of a key');
  });

  it('know which of them has the Browser', () => {
    const path = file();
    const places = new WindowPlaces(path);
    assert.equal(places.browserWindow(), null, 'the main one, at the first start');
    for (const each of [A, B]) places.open({ id: each, bounds: HOME });
    places.putBrowser(A);
    places.flush();
    const next = new WindowPlaces(path);
    assert.equal(next.browserWindow(), A);
    next.close(A);
    assert.equal(next.browserWindow(), null, 'its window doesn’t come back');
    places.putBrowser(null);
    places.flush();
    assert.equal(new WindowPlaces(path).browserWindow(), null);
    for (const browser of ['../../etc', 3, null, C, undefined]) {
      const strange = new WindowPlaces(file({ version: 1, windows: [{ id: A, bounds: HOME }], browser }));
      assert.deepEqual([strange.all().length, strange.browserWindow()], [1, null]);
    }
  });

  /** A window on a display whose free area is `area`, as macOS sees it: it fills the screen when it is as large as that. */
  function moving(places: WindowPlaces, which: string, area = LAPTOP) {
    const window = {
      bounds: box(1, 2), full: false, small: false, gone: false,
      isDestroyed: () => window.gone,
      isMinimized: () => window.small,
      isFullScreen: () => window.full,
      isMaximized: () => !window.full && !window.small && JSON.stringify(window.bounds) === JSON.stringify(area),
      getBounds: () => window.bounds,
      to(bounds: typeof window.bounds) { window.bounds = bounds; places.moved(which, window); },
    };
    return window;
  }

  it('fills the screen again, and knows the size it goes back to', async () => {
    const path = file();
    const places = new WindowPlaces(path, 400, 10);
    places.open({ id: A, bounds: HOME });
    const window = moving(places, A);
    window.to(box(100, 60));
    await new Promise(resolve => setTimeout(resolve, 40));
    // The animation of a double click on the title bar.
    for (const bounds of [box(60, 40, 1300, 850), box(20, 30, 1450, 900), LAPTOP]) window.to(bounds);
    places.flush();
    const [back] = new WindowPlaces(path).all();
    assert.deepEqual(back, { id: A, bounds: box(100, 60), maximized: true });
    window.to(box(120, 80));
    places.settle();
    assert.deepEqual(of(places, A), { id: A, bounds: box(120, 80) }, 'and is an ordinary one again after it');
  });

  it('goes back to a size on the display that it fills', () => {
    const places = new WindowPlaces(file());
    places.open({ id: A, bounds: box(100, 60) });
    moving(places, A, LEFT).to(LEFT);
    places.settle();
    assert.deepEqual(of(places, A), { id: A, bounds: box(-1200, 60), maximized: true });
  });

  it('keeps its place while it is small or in full screen, and when it is gone', () => {
    const places = new WindowPlaces(file());
    places.open({ id: A, bounds: box(100, 60), maximized: true });
    const window = moving(places, A);
    for (const state of ['small', 'full', 'gone'] as const) {
      window[state] = true;
      window.to(box(0, 0, 1512, 982));
      places.settle();
      assert.deepEqual(of(places, A), { id: A, bounds: box(100, 60), maximized: true }, state);
      window[state] = false;
    }
  });

  it('are looked at one by one when two of them move', () => {
    const places = new WindowPlaces(file());
    for (const each of [A, B]) places.open({ id: each, bounds: HOME });
    moving(places, A).to(box(11, 31));
    moving(places, B).to(box(20, 40));
    places.settle();
    assert.deepEqual([of(places, A)!.bounds, of(places, B)!.bounds], [box(11, 31), box(20, 40)]);
  });

  it('is written only when something has changed', () => {
    const path = file('{"windows":[]}');
    const places = new WindowPlaces(path);
    places.used(A);
    places.flush();
    assert.equal(readFileSync(path, 'utf8'), '{"windows":[]}');
    places.open({ id: A, bounds: HOME });
    places.flush();
    rmSync(path);
    places.used(A);
    places.flush();
    assert.equal(existsSync(path), false, 'it was the one used last already');
  });

  describe('the main window', () => {
    it('has no place until somebody moves it', () => {
      const path = file();
      const places = new WindowPlaces(path);
      places.mainOpens({ getBounds: () => box(36, 20, 1440, 960) });
      places.open({ id: A, bounds: HOME });
      assert.deepEqual([places.mainPlace(), new WindowPlaces(path).mainPlace()], [null, null]);
    });

    it('has none either when macOS makes it fit a smaller display as it comes up', () => {
      const places = new WindowPlaces(file()), window = moving(places, MAIN_PLACE);
      window.bounds = box(36, 11, 1440, 960);
      places.mainOpens(window);
      window.to(box(36, 33, 1440, 875));
      places.mainOpens(window);
      places.settle();
      assert.equal(places.mainPlace(), null);
      window.to(box(36, 33, 1440, 875));
      places.settle();
      assert.equal(places.mainPlace(), null, 'a move to where it is');
      window.to(box(40, 33, 1440, 875));
      places.settle();
      assert.deepEqual(places.mainPlace()?.bounds, box(40, 33, 1440, 875));
    });

    it('comes back where it was, and is none of the windows that come back by themselves', () => {
      const path = file();
      const places = new WindowPlaces(path);
      const window = moving(places, MAIN_PLACE);
      places.mainOpens(window);
      window.to(box(200, 90, 1100, 700));
      places.flush();
      assert.deepEqual(new WindowPlaces(path).mainPlace(), { id: MAIN_PLACE, bounds: box(200, 90, 1100, 700) });
      assert.deepEqual(new WindowPlaces(path).all(), []);
      places.close(MAIN_PLACE);
      places.used(MAIN_PLACE);
      assert.deepEqual([places.mainPlace()?.bounds, places.all()], [box(200, 90, 1100, 700), []], 'also once it is closed');
    });

    it('fills the screen again, also when it was never moved before, and knows the size it goes back to', () => {
      const path = file();
      const places = new WindowPlaces(path);
      const window = moving(places, MAIN_PLACE);
      window.bounds = box(36, 30, 1440, 900);
      places.mainOpens(window);
      window.to(LAPTOP);
      places.flush();
      assert.deepEqual(new WindowPlaces(path).mainPlace(), { id: MAIN_PLACE, bounds: box(36, 30, 1440, 900), maximized: true });
    });

    it('keeps its place while it is small or in full screen', () => {
      const places = new WindowPlaces(file({ main: { bounds: box(200, 90, 1100, 700) } }));
      const window = moving(places, MAIN_PLACE);
      for (const state of ['small', 'full', 'gone'] as const) {
        window[state] = true;
        window.to(box(0, 0, 1512, 982));
        places.settle();
        assert.deepEqual(places.mainPlace()?.bounds, box(200, 90, 1100, 700), state);
        window[state] = false;
      }
    });

    it('opens as it always did with an older file or a damaged one, and is never too small for its panes', () => {
      for (const content of ['', '{', 'null', { version: 1, windows: [] }, { main: null }, { main: 3 }, { main: {} }, { main: { bounds: { x: 1, y: 'top', width: 1, height: 1 } } }, { main: { bounds: { x: 1e12, y: 0, width: 1000, height: 700 } } }])
        assert.equal(new WindowPlaces(file(content)).mainPlace(), null, JSON.stringify(content));
      const places = new WindowPlaces(file({ windows: 3, main: { bounds: box(5, 6, 100, 100), maximized: 'yes' } }));
      assert.deepEqual([places.mainPlace(), places.all()], [{ id: MAIN_PLACE, bounds: box(5, 6, 960, 640) }, []]);
    });
  });
});
