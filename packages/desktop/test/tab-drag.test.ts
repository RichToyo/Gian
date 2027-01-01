import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { GianWindow, GianWindows } from '../src/gian-windows.js';
import { TabDrag, type TabPicture } from '../src/tab-drag.js';
import { WindowAsks } from '../src/window-asks.js';

type Area = { x: number; y: number; width: number; height: number };
const REF = { kind: 'chat', sessionId: 'a' };
/** A laptop, and a display that stands above it to the left. */
const LAPTOP = { x: 0, y: 25, width: 1440, height: 875 }, ABOVE = { x: -1920, y: -875, width: 1920, height: 1055 };

/** A window with one row of tabs along its top edge, 40 px high. */
function gianWindow(id: string, bounds: Area, small = true, zoom = 1) {
  const url = 'http://127.0.0.1:1/', mainFrame = { url }, sent: unknown[][] = [];
  const state = { bounds, opacity: 1, visible: true, minimized: false, full: false, destroyed: false, moves: 0 };
  const window = {
    webContents: { mainFrame, isDestroyed: () => false, getZoomFactor: () => zoom, send: (...args: unknown[]) => { sent.push(args); } },
    isDestroyed: () => state.destroyed, isVisible: () => state.visible, isMinimized: () => state.minimized, isFullScreen: () => state.full,
    getBounds: () => ({ ...state.bounds }), getContentBounds: () => ({ ...state.bounds }),
    setPosition: (x: number, y: number) => { state.bounds = { ...state.bounds, x, y }; state.moves += 1; },
    setOpacity: (opacity: number) => { state.opacity = opacity; },
  };
  const gian = new GianWindow<string>(id, window as never, small);
  gian.listening = true;
  return { gian, state, sent };
}
type Fake = ReturnType<typeof gianWindow>;

function setting(...fakes: Fake[]) {
  const windows = new GianWindows<string>(() => true), asks = new WindowAsks<string>();
  for (const { gian } of [...fakes].reverse()) windows.add(gian);
  const at = { x: 0, y: 0 }, stood: string[] = [], pictures: Array<{ log: string[]; at: number[]; part: Area & { radius: number } }> = [];
  let photo: () => Promise<boolean> = async () => true, reads = 0, clock = 0;
  const drag = new TabDrag<string>({
    windows, asks, now: () => clock,
    pointer: () => { reads += 1; return { ...at }; },
    areaAt: ({ x, y }) => (x < 0 || y < 0 ? ABOVE : LAPTOP),
    openPicture: async (_gian, part) => {
      if (!await photo()) return null;
      const picture = { log: [] as string[], at: [] as number[], part };
      pictures.push(picture);
      return {
        place: (x, y) => { picture.at = [x, y]; }, show: () => { picture.log.push('show'); }, hide: () => { picture.log.push('hide'); }, destroy: () => { picture.log.push('gone'); },
      } satisfies TabPicture;
    },
    stands: ({ id }) => { stood.push(id); },
  });
  const settle = async () => { for (let i = 0; i < 12; i += 1) await Promise.resolve(); };
  /** The pages answer: a place while the pointer is in the row. */
  const answer = async () => {
    for (const { gian, sent } of fakes) {
      for (const [channel, id, what, args] of sent.splice(0) as Array<[string, number, string, unknown[]]>) {
        if (channel !== 'desktop:windows:asked') continue;
        const guest = args[0] as { x: number; y: number } | null;
        heard.push([gian.id, what, guest]);
        asks.answer(gian, id, what === 'visit' && guest && guest.y >= 0 && guest.y < 40 ? { paneId: 'pane-1', index: Math.floor(guest.x / 100) } : what === 'visit' ? null : true);
      }
    }
    await settle();
  };
  const heard: Array<[string, string, unknown]> = [];
  return {
    drag, windows, asks, pictures, stood, heard, settle, answer,
    reads: () => reads,
    set photo(next: () => Promise<boolean>) { photo = next; },
    /** The pointer goes there; `said`: its page hears of it. */
    async to(x: number, y: number, said: Fake | null = fakes[0]!, ms = 8) {
      Object.assign(at, { x, y });
      if (said) drag.sign(said.gian);
      clock += ms;
      mock.timers.tick(ms);
      await settle();
      await answer();
    },
    async wait(ms: number) { for (let left = ms; left > 0; left -= 8) { clock += 8; mock.timers.tick(8); } await settle(); await answer(); },
    put(x: number, y: number) { Object.assign(at, { x, y }); },
  };
}
const held = (more: object = {}) => ({ whole: false, hold: { x: 30, y: 10 }, grip: { x: 30, y: 10 }, width: 160, ref: REF, ...more });
const PART = { x: 100, y: 0, width: 160, height: 32, radius: 8 };

beforeEach(() => { mock.timers.enable({ apis: ['setInterval', 'setTimeout'] }); });
afterEach(() => { mock.timers.reset(); });

describe('a tab that leaves its window with the pointer', () => {
  const two = () => { const main = gianWindow('main', { x: 100, y: 200, width: 800, height: 600 }, false), small = gianWindow('small', { x: 1000, y: 100, width: 400, height: 400 }); return { main, small, ...setting(main, small) }; };

  it('has its picture under it, at the place where it was held', async () => {
    const s = two();
    s.put(300, 190);
    assert.equal(s.drag.start(s.main.gian, held()), true);
    assert.equal(await s.drag.picture(s.main.gian, PART), true);
    assert.deepEqual([s.pictures[0]!.part, s.pictures[0]!.at, s.pictures[0]!.log], [PART, [270, 180], ['show']]);
    await s.to(400, 80);
    assert.deepEqual(s.pictures[0]!.at, [370, 70]);
    assert.equal(await s.drag.picture(s.main.gian, PART), true, 'one is enough');
    assert.equal(s.pictures.length, 1);
    assert.equal(s.main.state.moves, 0, 'the window stays');
  });

  it('goes where it is dropped, and nothing stays when the page is done', async () => {
    const s = two();
    s.put(300, 190);
    s.drag.start(s.main.gian, held());
    await s.drag.picture(s.main.gian, PART);
    assert.equal(s.drag.dropped(s.main.gian), null, 'not dropped yet');
    s.put(-500, -300);
    assert.deepEqual(await s.drag.drop(s.main.gian), { to: 'new' });
    assert.deepEqual(s.drag.dropped(s.main.gian), { at: { x: -500, y: -300 }, grip: { x: 30, y: 10 }, area: ABOVE });
    assert.equal(s.drag.dropped(s.small.gian), null);
    s.drag.back(s.main.gian);
    assert.deepEqual([s.pictures[0]!.at, s.pictures[0]!.log], [[-530, -310], ['show']], 'the picture waits there for the window');
    s.drag.end(s.main.gian, true);
    assert.deepEqual(s.pictures[0]!.log, ['show', 'gone']);
    const reads = s.reads();
    await s.wait(100);
    assert.equal(s.reads(), reads, 'and nobody looks for the pointer any more');
    assert.equal(s.drag.dropped(s.main.gian), null);
    assert.deepEqual([s.main.state.moves, s.main.state.opacity, s.stood], [0, 1, []], 'its old window has nothing to do with it');
  });

  it('asks the row under it for a place, and tells it when it has left', async () => {
    const s = two();
    s.put(950, 150);
    s.drag.start(s.main.gian, held());
    await s.answer();
    assert.deepEqual(s.heard, [], 'nothing under it');
    await s.to(1210, 120);
    assert.deepEqual(s.heard, [['small', 'visit', { x: 210, y: 20, width: 160, ref: REF }]]);
    await s.to(1310, 120);
    assert.deepEqual(s.heard.splice(0).at(-1), ['small', 'visit', { x: 310, y: 20, width: 160, ref: REF }]);
    await s.to(1310, 90);
    assert.deepEqual(s.heard.splice(0), [['small', 'visit', null]], 'the gap closes');
    await s.to(1210, 120);
    s.heard.length = 0;
    const drop = s.drag.drop(s.main.gian);
    await s.answer();
    assert.deepEqual(await drop, { to: 'small', at: { paneId: 'pane-1', index: 2 } });
    assert.equal(s.heard.length, 1, 'once more, for the place where it was let go');
    s.drag.end(s.main.gian, true);
    await s.answer();
    assert.deepEqual(s.heard.at(-1), ['small', 'visit', null]);
  });

  it('closes the gap when it is let go somewhere else before anybody looked', async () => {
    const s = two();
    s.put(1210, 120);
    s.drag.start(s.main.gian, held());
    await s.answer();
    s.heard.length = 0;
    s.put(950, 150);
    assert.deepEqual(await s.drag.drop(s.main.gian), { to: 'new' });
    await s.answer();
    assert.deepEqual(s.heard, [['small', 'visit', null]]);
  });

  it('asks nobody any more once it is inside, though a row answers late', async () => {
    const s = two();
    s.put(1210, 120);
    s.drag.start(s.main.gian, held());
    s.put(1230, 120);
    mock.timers.tick(8);
    s.drag.back(s.main.gian);
    await s.answer();
    await s.answer();
    assert.deepEqual(s.heard.map(([, , guest]) => guest === null), [false, true]);
  });

  it('can be taken again, though the drop before hasn’t come to its end', async () => {
    const s = two();
    s.put(950, 150);
    s.drag.start(s.main.gian, held());
    await s.drag.drop(s.main.gian);
    assert.equal(s.drag.start(s.main.gian, held()), true);
    assert.equal(s.drag.dropped(s.main.gian), null);
    assert.deepEqual(await s.drag.drop(s.main.gian), { to: 'new' });
  });

  it('asks the row that it is over from the start, though the pointer stands still', async () => {
    const s = two();
    s.put(1210, 120);
    s.drag.start(s.main.gian, held());
    await s.answer();
    assert.equal(s.heard.length, 1);
  });

  it('asks one question at a time, and the last one is about where the pointer is', async () => {
    const s = two();
    s.put(1210, 120);
    s.drag.start(s.main.gian, held());
    for (const x of [1220, 1230, 1240]) { s.put(x, 120); mock.timers.tick(8); }
    await s.settle();
    assert.equal(s.small.sent.length, 1);
    await s.answer();
    await s.answer();
    assert.deepEqual(s.heard.map(([, , guest]) => (guest as { x: number }).x), [210, 240]);
  });

  it('dropped on a window beside its row gets one of its own', async () => {
    const s = two();
    s.put(1210, 300);
    s.drag.start(s.main.gian, held());
    await s.answer();
    const drop = s.drag.drop(s.main.gian);
    await s.answer();
    assert.deepEqual(await drop, { to: 'new' });
  });

  it('is its page’s business again inside, and the picture is there for the next time', async () => {
    const s = two();
    s.put(1210, 120);
    s.drag.start(s.main.gian, held());
    await s.answer();
    await s.drag.picture(s.main.gian, PART);
    s.heard.length = 0;
    s.drag.back(s.main.gian);
    await s.answer();
    assert.deepEqual([s.heard, s.pictures[0]!.log], [[['small', 'visit', null]], ['show', 'hide']]);
    const reads = s.reads();
    await s.wait(100);
    assert.equal(s.reads(), reads, 'nobody looks for the pointer');
    assert.equal(await s.drag.drop(s.main.gian), null, 'a drop inside is not for here');
    s.put(1250, 130);
    assert.equal(s.drag.start(s.main.gian, held()), true);
    await s.answer();
    assert.deepEqual([s.pictures.length, s.pictures[0]!.at, s.pictures[0]!.log.at(-1), s.heard.length], [1, [1220, 120], 'show', 2]);
  });

  it('counts in the page’s px at another zoom', async () => {
    const main = gianWindow('main', { x: 100, y: 200, width: 800, height: 600 }, false, 1.5), small = gianWindow('small', { x: 1000, y: 100, width: 400, height: 400 }, true, 1.5), s = setting(main, small);
    s.put(1150, 130);
    s.drag.start(main.gian, held());
    await s.answer();
    await s.drag.picture(main.gian, PART);
    assert.deepEqual(s.heard[0]![2], { x: 100, y: 20, width: 160, ref: REF });
    assert.deepEqual([s.pictures[0]!.part, s.pictures[0]!.at], [{ x: 150, y: 0, width: 240, height: 48, radius: 12 }, [1105, 115]]);
  });

  it('goes to the topmost window under the pointer that can be seen', async () => {
    const at = { x: 1000, y: 100, width: 400, height: 400 };
    const from = gianWindow('from', { x: 0, y: 500, width: 400, height: 300 }), top = gianWindow('top', at), low = gianWindow('low', at), s = setting(from, top, low);
    const over = async () => { s.heard.length = 0; s.drag.start(from.gian, held()); await s.answer(); s.drag.end(from.gian); const first = s.heard[0]?.[0] ?? null; await s.answer(); return first; };
    s.put(1210, 120);
    assert.equal(await over(), 'top');
    top.state.minimized = true;
    assert.equal(await over(), 'low');
    low.state.visible = false;
    assert.equal(await over(), null);
    Object.assign(top.state, { minimized: false });
    top.gian.leaving = true;
    assert.equal(await over(), null, 'one that is only finishing something is none');
    // In full screen a window has a space of its own, unless it is on another display.
    Object.assign(low.state, { visible: true, full: true, bounds: { x: 0, y: 0, width: 1440, height: 900 } });
    s.put(1210, 20);
    assert.equal(await over(), null, 'on this display');
    from.state.bounds = { x: -900, y: -500, width: 400, height: 300 };
    assert.equal(await over(), 'low', 'on another one');
  });

  it('doesn’t ask a page that is still loading', async () => {
    const s = two();
    s.small.gian.listening = false;
    s.put(1210, 120);
    s.drag.start(s.main.gian, held());
    await s.answer();
    assert.deepEqual(await s.drag.drop(s.main.gian), { to: 'new' });
    assert.equal(s.small.sent.length, 0);
  });

  it('refuses what is no drag', () => {
    const s = two();
    for (const wrong of [null, {}, { ...held(), grip: { x: 'a', y: 1 } }, { ...held(), hold: null }, { ...held(), width: NaN }, { ...held(), whole: true }]) assert.equal(s.drag.start(s.main.gian, wrong), false);
    s.drag.start(s.main.gian, held());
    for (const other of [s.small.gian]) { s.drag.sign(other); s.drag.back(other); s.drag.end(other); }
    assert.equal(s.drag.start(s.main.gian, held()), true);
    assert.equal(s.main.state.moves, 0);
  });
});

describe('the only tab of a small window', () => {
  const one = () => { const small = gianWindow('small', { x: 700, y: 60, width: 400, height: 400 }), main = gianWindow('main', { x: 100, y: 500, width: 800, height: 300 }, false); return { small, main, ...setting(small, main) }; };
  const whole = held({ whole: true });

  it('takes the window along, without a picture, and it stands where it is let go', async () => {
    const s = one();
    s.put(730, 70);
    assert.equal(s.drag.start(s.small.gian, whole), true);
    assert.equal(s.drag.moves(s.small.gian), true);
    await s.drag.picture(s.small.gian, PART);
    await s.to(830, 170);
    assert.deepEqual([s.small.state.bounds.x, s.small.state.bounds.y, s.small.state.opacity, s.pictures[0]!.log], [800, 160, 1, []]);
    await s.to(-600, -900);
    assert.deepEqual([s.small.state.bounds.x, s.small.state.bounds.y], [-630, -875], 'below the menu bar of that display');
    s.put(-600, -500);
    assert.equal(await s.drag.drop(s.small.gian), null);
    assert.deepEqual([s.small.state.bounds.x, s.small.state.bounds.y, s.stood, s.drag.moves(s.small.gian), s.pictures[0]!.log], [-630, -510, ['small'], false, ['gone']]);
    s.drag.end(s.small.gian);
    assert.equal(s.small.state.bounds.x, -630, 'the page’s last word changes nothing');
  });

  it('has its tab under the pointer where it was taken, though the drag was heard of later', async () => {
    const small = gianWindow('small', { x: 700, y: 60, width: 400, height: 400 }, true, 1.5), s = setting(small);
    s.put(900, 100);
    s.drag.start(small.gian, held({ whole: true, hold: { x: 120, y: 20 } }));
    await s.to(1000, 200);
    assert.deepEqual([small.state.bounds.x, small.state.bounds.y], [1000 - 180, 200 - 30]);
  });

  it('fades over another row, where its picture is then', async () => {
    const s = one();
    s.put(730, 70);
    s.drag.start(s.small.gian, whole);
    await s.drag.picture(s.small.gian, PART);
    await s.to(310, 520);
    assert.deepEqual([s.small.state.opacity, s.pictures[0]!.log], [0.2, ['show']]);
    await s.to(310, 400);
    assert.deepEqual([s.small.state.opacity, s.pictures[0]!.log], [1, ['show', 'hide']]);
    await s.to(310, 520);
    const drop = s.drag.drop(s.small.gian);
    await s.answer();
    assert.deepEqual(await drop, { to: 'main', at: { paneId: 'pane-1', index: 2 } });
    // The tab couldn't go: nothing has happened.
    s.drag.end(s.small.gian, false);
    assert.deepEqual([s.small.state.bounds.x, s.small.state.bounds.y, s.small.state.opacity], [700, 60, 1]);
  });

  it('is seen again at once when the window under it is gone', async () => {
    const s = one();
    s.put(730, 70);
    s.drag.start(s.small.gian, whole);
    await s.to(310, 520);
    assert.equal(s.small.state.opacity, 0.2);
    s.drag.gone(s.main.gian);
    assert.equal(s.small.state.opacity, 1);
  });

  it('isn’t faded by an answer that comes late', async () => {
    const s = one();
    s.put(730, 70);
    s.drag.start(s.small.gian, whole);
    s.put(310, 520);
    mock.timers.tick(8);
    s.put(310, 300);
    mock.timers.tick(8);
    await s.answer();
    assert.equal(s.small.state.opacity, 1, 'it has left');
    s.put(310, 520);
    mock.timers.tick(8);
    s.drag.end(s.small.gian);
    await s.answer();
    assert.equal(s.small.state.opacity, 1, 'it is over');
  });

  it('is out of sight at once when its tab is gone, and back if it doesn’t close', async () => {
    const s = one();
    s.put(730, 70);
    s.drag.start(s.small.gian, whole);
    await s.to(310, 520);
    const drop = s.drag.drop(s.small.gian);
    await s.answer();
    await drop;
    s.drag.end(s.small.gian, true);
    assert.equal(s.small.state.opacity, 0);
    mock.timers.tick(1_000);
    assert.equal(s.small.state.opacity, 1);
  });

  it('stays closed when it closes', async () => {
    const s = one();
    s.put(730, 70);
    s.drag.start(s.small.gian, whole);
    s.drag.end(s.small.gian, true);
    s.small.gian.leaving = true;
    mock.timers.tick(1_000);
    assert.deepEqual([s.small.state.opacity, s.stood], [0, []]);
  });

  it('goes back when somebody thinks better of it', async () => {
    const s = one();
    s.put(730, 70);
    s.drag.start(s.small.gian, whole);
    await s.to(310, 520);
    s.drag.end(s.small.gian);
    assert.deepEqual([s.small.state.bounds.x, s.small.state.bounds.y, s.small.state.opacity, s.stood], [700, 60, 1, ['small']]);
  });

  it('can’t in full screen', () => {
    const s = one();
    s.small.state.full = true;
    assert.equal(s.drag.start(s.small.gian, whole), false);
    assert.equal(s.drag.start(s.small.gian, held()), true, 'but its tab can go');
  });
});

describe('a drag that loses its page', () => {
  async function over() {
    const main = gianWindow('main', { x: 100, y: 200, width: 800, height: 600 }, false), small = gianWindow('small', { x: 1000, y: 100, width: 400, height: 400 }), s = setting(main, small);
    s.put(1210, 120);
    s.drag.start(main.gian, held());
    await s.answer();
    await s.drag.picture(main.gian, PART);
    s.heard.length = 0;
    return Object.assign(s, { main, small, nothing: async (told: boolean) => {
      await s.answer();
      assert.equal(s.pictures.at(-1)!.log.at(-1), 'gone', 'the picture');
      assert.deepEqual(s.heard.filter(([, what]) => what === 'visit'), [['small', 'visit', null]], 'the gap');
      assert.equal(s.heard.some(([id, what]) => id === 'main' && what === 'dragLost'), told, 'the page');
      const reads = s.reads();
      await s.wait(100);
      assert.equal(s.reads(), reads, 'the pointer');
    } });
  }

  it('is over when its page is loaded again, crashes or closes', async () => {
    const s = await over();
    s.drag.gone(s.main.gian);
    await s.nothing(false);
  });

  it('is over when the Mac is locked, sleeps, or Gian quits', async () => {
    const s = await over();
    s.drag.lose();
    await s.nothing(true);
    s.drag.lose();
  });

  it('is over when the pointer goes on for two seconds without a word of the page', async () => {
    const s = await over();
    for (let i = 0; i < 600; i += 1) await s.to(1210 + (i % 50), 120, i % 20 === 0 ? s.main : null);
    assert.equal(s.pictures[0]!.log.at(-1), 'show', 'the page has heard of it');
    s.heard.length = 0;
    for (let i = 0; i < 252; i += 1) await s.to(1210 + (i % 50), 300, null);
    s.heard.splice(0, s.heard.length, ...s.heard.filter(([, what, guest]) => what === 'dragLost' || guest === null));
    await s.nothing(true);
  });

  it('is over after a minute without a move, not before', async () => {
    const s = await over();
    await s.wait(40_000);
    await s.to(1211, 120);
    s.heard.length = 0;
    await s.wait(59_000);
    assert.equal(s.pictures[0]!.log.at(-1), 'show');
    await s.wait(1_100);
    await s.nothing(true);
  });

  it('is over when the tab never arrives; the picture goes much earlier', async () => {
    const s = await over();
    const drop = s.drag.drop(s.main.gian);
    await s.answer();
    await drop;
    s.heard.length = 0;
    mock.timers.tick(1_900);
    assert.equal(s.pictures[0]!.log.at(-1), 'show');
    mock.timers.tick(200);
    assert.equal(s.pictures[0]!.log.at(-1), 'hide');
    mock.timers.tick(18_000);
    await s.nothing(true);
  });

  it('is over while the row is asked at the drop: then it goes nowhere', async () => {
    const s = await over(), drop = s.drag.drop(s.main.gian);
    s.drag.lose();
    await s.answer();
    assert.equal(await drop, null);
  });

  it('has nothing to do with the limits of the one before', async () => {
    const s = await over(), drop = s.drag.drop(s.main.gian);
    await s.answer();
    await drop;
    s.drag.end(s.main.gian, true);
    s.drag.start(s.main.gian, held());
    await s.drag.picture(s.main.gian, PART);
    mock.timers.tick(21_000);
    assert.deepEqual(s.pictures[1]!.log, ['show']);
  });

  it('goes on when the window under the pointer is gone', async () => {
    const s = await over();
    s.small.state.destroyed = true;
    s.drag.gone(s.small.gian);
    assert.equal(s.pictures[0]!.log.at(-1), 'show');
    await s.to(1300, 120);
    assert.deepEqual(s.heard, []);
    assert.deepEqual(await s.drag.drop(s.main.gian), { to: 'new' });
  });

  it('has no picture left when it ended before the picture was there, or was let go', async () => {
    const s = await over(), main = s.main.gian;
    s.drag.end(main);
    for (const ends of [() => s.drag.end(main), () => { void s.drag.drop(main); }]) {
      let come!: (there: boolean) => void;
      s.photo = () => new Promise(resolve => { come = resolve; });
      s.drag.start(main, held());
      const picture = s.drag.picture(main, PART);
      ends();
      come(true);
      assert.equal(await picture, false);
      assert.deepEqual(s.pictures.at(-1)!.log, ['gone']);
      s.drag.end(main);
    }
  });

  it('does without a picture when none can be made', async () => {
    const s = await over(), main = s.main.gian;
    s.drag.end(main);
    s.photo = () => Promise.reject(new Error('no'));
    s.put(500, 100);
    s.drag.start(main, held());
    assert.equal(await s.drag.picture(main, PART), false);
    assert.deepEqual(await s.drag.drop(main), { to: 'new' });
  });

  it('ends for the one before when another window begins', async () => {
    const s = await over();
    assert.equal(s.drag.start(s.small.gian, held()), true);
    await s.nothing(true).catch(() => {});
    assert.equal(s.pictures[0]!.log.at(-1), 'gone');
    assert.ok(s.heard.some(([id, what]) => id === 'main' && what === 'dragLost'));
  });
});
