import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { afterPress, FirstPress, placesIn, type Press } from '../src/first-press.js';
import { GianWindow } from '../src/gian-windows.js';

const move = (x: number, y: number, button = 'left') => ({ type: 'mouseMove', button, x, y }) as never;
const up = (x: number, y: number) => ({ type: 'mouseUp', button: 'left', x, y }) as never;

describe('the pointer after a press that brought the window to the front', () => {
  const press = (more: Partial<Press> = {}): Press => ({ x: 100, y: 20, tab: true, drags: false, ...more });

  it('is the page’s only from where it drags a tab', () => {
    assert.deepEqual(afterPress(press(), move(100, 20)), { kept: true, drags: false });
    assert.deepEqual(afterPress(press(), move(103, 23)), { kept: true, drags: false });
    assert.deepEqual(afterPress(press(), move(103, 24)), { kept: false, drags: true }, '5 px');
    assert.deepEqual(afterPress(press({ drags: true }), move(100, 20)), { kept: false, drags: true }, 'also back where it began');
    assert.deepEqual(afterPress(press({ drags: true }), up(400, 300)), { kept: false, over: true });
  });

  it('never is when the page hasn’t said that it is on a tab, however far it goes', () => {
    for (const at of [[101, 20], [400, 20], [-50, 900]] as const) assert.deepEqual(afterPress(press({ tab: false }), move(...at)), { kept: true, drags: false });
    assert.deepEqual(afterPress(press({ tab: false }), up(400, 20)), { kept: true, over: true });
  });

  it('is over with the release, or with a move that no button belongs to', () => {
    assert.deepEqual(afterPress(press(), up(100, 20)), { kept: true, over: true }, 'a click: the page hears nothing');
    for (const button of ['none', 'right', undefined]) assert.deepEqual(afterPress(press(), { type: 'mouseMove', button, x: 300, y: 20 } as never), { kept: false, over: true });
  });

  it('leaves alone what isn’t about that button', () => {
    for (const type of ['mouseDown', 'mouseUp', 'contextMenu', 'mouseWheel', 'mouseEnter', 'mouseLeave']) assert.deepEqual(afterPress(press(), { type, button: 'right', x: 300, y: 20 } as never), { kept: false }, type);
  });
});

describe('the places of a report', () => {
  const content = { width: 1000, height: 700 }, tab = { x: 100.4, y: 40.2, width: 120.3, height: 38.1 };
  const report = (more: object = {}) => ({ width: 1000, height: 700, tabs: [tab], ...more });

  it('are in the window’s px, rounded inwards', () => {
    assert.deepEqual(placesIn(report(), content, 1), [{ x: 101, y: 41, width: 119, height: 37 }]);
    assert.deepEqual(placesIn(report({ width: 667, height: 467 }), content, 1.5), [{ x: 151, y: 61, width: 180, height: 56 }]);
    assert.deepEqual(placesIn(report({ width: 1250, height: 875 }), content, 0.8), [{ x: 81, y: 33, width: 95, height: 29 }]);
  });

  it('don’t count for another size or another zoom', () => {
    for (const other of [{ width: 998 }, { height: 702 }, { width: 909, height: 636 }, { width: null }, { height: 'x' }]) assert.deepEqual(placesIn(report(other), content, 1), [], JSON.stringify(other));
    assert.deepEqual(placesIn(report(), content, 1.1), []);
  });

  it('never reach out of the window, and are never made up', () => {
    assert.deepEqual(placesIn(report({ tabs: [{ x: -20, y: -5, width: 60, height: 40 }, { x: 980, y: 690, width: 90, height: 90 }] }), content, 1),
      [{ x: 0, y: 0, width: 40, height: 35 }, { x: 980, y: 690, width: 20, height: 10 }]);
    for (const wrong of [null, 7, {}, { ...tab, x: NaN }, { ...tab, width: Infinity }, { ...tab, height: '9' }, { ...tab, width: 0 }, { ...tab, width: -5 }, { ...tab, x: 1200 }]) assert.deepEqual(placesIn(report({ tabs: [wrong] }), content, 1), [], JSON.stringify(wrong));
    for (const wrong of [undefined, null, 'x', [], report({ tabs: null }), report({ tabs: 'all' }), report({ tabs: Array.from({ length: 201 }, () => tab) })]) assert.deepEqual(placesIn(wrong, content, 1), []);
  });
});

const REPORT = { width: 1000, height: 700, tabs: [{ x: 100, y: 40, width: 120, height: 38 }] };
/** The process around it: windows, the addon and a page that answers when the test says so. */
function app({ platform = 'darwin' as NodeJS.Platform, load = undefined as (() => unknown) | undefined } = {}) {
  const places: unknown[][] = [], asked: Array<{ id: string; what: string; args: readonly unknown[]; answer: (value: unknown) => void }> = [], logged: string[] = [];
  const now = { taken: false, loads: 0, answers: 0 };
  const addon = { firstPress: { answer: () => { now.answers += 1; }, places: (...given: unknown[]) => { places.push(given); }, taken: () => { const was = now.taken; now.taken = false; return was; } } };
  const first = new FirstPress<string>({
    asks: { ask: (gian, what, args = []) => new Promise(answer => { asked.push({ id: gian.id, what, args, answer }); }) },
    addon: '/app/haptics.node', platform, log: message => { logged.push(message); },
    load: () => { now.loads += 1; return load ? load() : addon; },
  });
  const open = (id: string, zoom = 1) => {
    const passed: unknown[][] = [];
    const webContents = Object.assign(new EventEmitter(), {
      isDestroyed: () => false, getZoomFactor: () => zoom,
      sendInputEvent: (event: { type: string; x: number; y: number }) => { hand(event.type, event.x, event.y, 'left'); },
    });
    const window = Object.assign(new EventEmitter(), {
      webContents, focused: false, gone: false, isDestroyed() { return this.gone; }, isFocused() { return this.focused; },
      getContentBounds: () => ({ x: 30, y: 60, width: 1000, height: 700 }), getNativeWindowHandle: () => Buffer.from(id),
    });
    const gian = new GianWindow<string>(id, window as never);
    gian.listening = true;
    first.watch(gian);
    /** What Chromium would pass on: true if the page got it. */
    const hand = (type: string, x: number, y: number, button = 'left') => {
      let kept = false;
      webContents.emit('before-mouse-event', { preventDefault: () => { kept = true; } }, { type, button, x, y });
      if (!kept) passed.push([type, x, y]);
      return !kept;
    };
    return { gian, window, hand, passed };
  };
  const answer = async (value: unknown, n = asked.length - 1) => { asked[n]!.answer(value); await Promise.resolve(); await Promise.resolve(); };
  return { first, open, now, places, asked, logged, answer };
}
const says = (places: unknown[][]) => places.map(([handle, ...rest]) => [String(handle), ...rest]);

describe('what the pages say about their tabs', () => {
  it('reaches the addon for a window that is behind, and for no other', () => {
    const { first, open, places } = app(), a = open('a'), b = open('b', 1.25);
    first.prepare();
    first.report(a.gian, REPORT);
    first.report(b.gian, { ...REPORT, width: 800, height: 560 });
    a.window.focused = true;
    first.report(a.gian, REPORT);
    assert.deepEqual(says(places), [['a', 1000, 700, [100, 40, 120, 38]], ['b', 1000, 700, [125, 50, 150, 47]], ['a', 1000, 700, []]]);
  });

  it('is forgotten when the window goes behind again, and when somebody says so', () => {
    const { first, open, places } = app(), a = open('a');
    first.prepare();
    first.report(a.gian, REPORT);
    a.window.emit('blur');
    first.forget(a.gian);
    assert.deepEqual(says(places).slice(1), [['a', 0, 0, []], ['a', 0, 0, []]]);
    a.window.gone = true;
    first.forget(a.gian);
    assert.equal(places.length, 3, 'nothing is asked about a window that is gone');
  });

  it('waits for the addon: the last word of each window that is still there', () => {
    const { first, open, places, now } = app(), [a, b, c, d] = [open('a'), open('b'), open('c'), open('d')];
    first.report(a.gian, { ...REPORT, tabs: [] });
    for (const { gian } of [a, b, c, d]) first.report(gian, REPORT);
    b.window.emit('blur');
    c.window.emit('closed');
    d.window.gone = true;
    assert.deepEqual([places, now.loads], [[], 0], 'nobody loads it early');
    first.prepare();
    first.prepare();
    assert.deepEqual([says(places), now.loads, now.answers], [[['a', 1000, 700, [100, 40, 120, 38]]], 1, 1]);
  });
});

describe('a first press', () => {
  const pressed = (o?: Parameters<typeof app>[0]) => { const all = app(o), a = all.open('a'); all.first.prepare(); all.now.taken = true; return { ...all, ...a }; };

  it('is kept from the page, which is asked about the place; a click that follows is kept as well', async () => {
    const { hand, asked, answer, passed } = pressed();
    assert.equal(hand('mouseDown', 110, 50), false);
    assert.deepEqual(asked.map(({ what, args }) => [what, args]), [['press', [{ x: 110, y: 50 }]]]);
    await answer(true);
    hand('mouseMove', 112, 51);
    assert.equal(hand('mouseUp', 112, 51), false);
    assert.deepEqual([passed, asked.at(-1)!.args], [[], [null]], 'the page hears that it is over');
  });

  it('asks in the page’s px', () => {
    const all = app(), { hand } = all.open('a', 1.25);
    all.first.prepare();
    all.now.taken = true;
    hand('mouseDown', 110, 50);
    assert.deepEqual(all.asked[0]!.args, [{ x: 88, y: 40 }]);
  });

  it('gives the page the pointer once it drags: from where it was pressed, never the press', async () => {
    const { hand, answer, passed, asked } = pressed();
    hand('mouseDown', 110, 50);
    hand('mouseMove', 300, 50);
    assert.deepEqual(passed, [], 'not before the page has said that it is a tab');
    await answer(true);
    hand('mouseMove', -40, 90);
    hand('mouseMove', -60, 95);
    hand('mouseUp', -60, 95);
    assert.deepEqual(passed, [['mouseMove', 110, 50], ['mouseMove', -40, 90], ['mouseMove', -60, 95], ['mouseUp', -60, 95]]);
    assert.equal(asked.length, 1, 'the page heard itself that it is over');
    hand('mouseMove', 10, 10, 'none');
    assert.equal(hand('mouseDown', 110, 50), true, 'the next one is an ordinary one');
  });

  for (const [name, value] of [['no', false], ['nothing', null], ['something else', 'yes'], ['a word of another version', {}]] as const) {
    it(`does nothing if the page says ${name}`, async () => {
      const { hand, answer, passed } = pressed();
      hand('mouseDown', 110, 50);
      await answer(value);
      for (const x of [150, 300, 500]) hand('mouseMove', x, 50);
      hand('mouseUp', 500, 50);
      assert.deepEqual(passed, []);
    });
  }

  it('does nothing if the page answers too late, also not with the press after it', async () => {
    const { hand, answer, passed, now, asked } = pressed();
    hand('mouseDown', 110, 50);
    hand('mouseUp', 110, 50);
    now.taken = true;
    hand('mouseDown', 110, 50);
    await answer(true, 0);
    hand('mouseMove', 300, 50);
    hand('mouseUp', 300, 50);
    assert.deepEqual([passed, asked.map(({ args }) => args[0])], [[], [{ x: 110, y: 50 }, null, { x: 110, y: 50 }, null]]);
  });

  it('asks no page that doesn’t listen', () => {
    const { gian, hand, passed, asked } = pressed();
    gian.listening = false;
    hand('mouseDown', 110, 50);
    hand('mouseMove', 300, 50);
    hand('mouseUp', 300, 50);
    assert.deepEqual([passed, asked], [[], []]);
  });

  it('is over when the button was let go where nobody heard of it', async () => {
    const { hand, answer, passed } = pressed();
    hand('mouseDown', 110, 50);
    await answer(true);
    hand('mouseMove', 300, 50, 'none');
    hand('mouseMove', 400, 50);
    assert.deepEqual(passed, [['mouseMove', 300, 50], ['mouseMove', 400, 50]], 'an ordinary move, and no drag begins with it');
  });

  it('is only the left button’s: the others pass, before it and while it is held', async () => {
    const { hand, answer, now } = pressed();
    for (const button of ['right', 'middle']) assert.equal(hand('mouseDown', 110, 50, button), true);
    assert.equal(now.taken, true, 'nobody asked the addon about them');
    hand('mouseDown', 110, 50);
    await answer(true);
    assert.deepEqual([hand('mouseDown', 110, 50, 'right'), hand('mouseUp', 110, 50, 'right')], [true, true]);
  });

  it('is one window’s business', async () => {
    const all = app(), a = all.open('a'), b = all.open('b');
    all.first.prepare();
    all.now.taken = true;
    a.hand('mouseDown', 110, 50);
    assert.deepEqual([b.hand('mouseMove', 300, 50), b.hand('mouseDown', 110, 50), b.hand('mouseUp', 110, 50)], [true, true, true]);
  });
});

describe('every press is as it was', () => {
  for (const [name, load] of [
    ['is missing', () => { throw new Error('ENOENT'); }],
    ['is an older one', () => ({ align: () => {} })],
    ['lacks a part', () => ({ firstPress: { answer: () => {}, places: () => {} } })],
    ['doesn’t find Chromium’s view', () => ({ firstPress: { answer: () => { throw new Error('Chromium has no view of this name'); }, places: () => assert.fail(), taken: () => assert.fail() } })],
  ] as const) {
    it(`when the addon ${name}, and the log says so once`, () => {
      const { first, open, logged, asked, now } = app({ load }), a = open('a');
      first.report(a.gian, REPORT);
      first.prepare();
      first.prepare();
      first.report(a.gian, REPORT);
      first.forget(a.gian);
      assert.deepEqual([a.hand('mouseDown', 110, 50), a.hand('mouseMove', 300, 50), a.hand('mouseUp', 300, 50)], [true, true, true]);
      assert.deepEqual([logged.length, asked, now.loads], [1, [], 1]);
    });
  }

  it('on other systems, without a word', () => {
    const { first, open, logged, now } = app({ platform: 'linux' }), a = open('a');
    first.report(a.gian, REPORT);
    first.prepare();
    assert.equal(a.hand('mouseDown', 110, 50), true);
    assert.deepEqual([logged, now.loads], [[], 0]);
  });

  it('until the addon is there', () => {
    const { open } = app(), a = open('a');
    assert.equal(a.hand('mouseDown', 110, 50), true);
  });
});

describe('main.ts', () => {
  const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');

  it('has it for Gian’s own windows alone, and loads the addon after the start', () => {
    assert.equal(main.match(/firstPress\.watch\(/g)?.length, 1);
    assert.match(main, /function makeWindow\([^]+?\n  firstPress\.watch\(gian\);\n[^]+?\n\/\*\* The main window\. \*\//);
    assert.match(main, /setTimeout\(\(\) => \{ alignmentTap\.prepare\(\); firstPress\.prepare\(\); \}, 5_000\)/);
    assert.match(main, /case 'places': firstPress\.report\(gian, value\); return null;/);
  });

  it('forgets what a page has said when that page goes, and before another zoom', () => {
    assert.match(main, /firstPress\.forget\(gian\);\n    gian\.window\.webContents\.setZoomFactor/);
    assert.equal(main.match(/tabDrag\.gone\(gian\);\n +firstPress\.forget\(gian\);/g)?.length, 2, 'another page is loaded; the page’s process has ended');
  });

  it('leaves Electron’s own switch off', () => {
    assert.doesNotMatch(main, /acceptFirstMouse/);
  });
});

// Built with the compiler and the Node headers of this machine, as packaging does, and asked in a process of its own.
const headers = join(process.execPath, '..', '..', 'include', 'node');
const buildable = process.platform === 'darwin' && process.arch === 'arm64' && existsSync('/usr/bin/clang') && existsSync(join(headers, 'node_api.h'));
describe('what the addon answers to AppKit', { skip: buildable ? false : 'needs macOS arm64, clang and the Node headers' }, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gian-first-press-')));
  const addon = join(root, 'haptics.node'), views = join(root, 'views.node');
  before(async () => {
    const { buildHaptics } = await import(new URL('../../../scripts/build-desktop-haptics.mjs', import.meta.url).href) as { buildHaptics(out: string): string };
    buildHaptics(addon);
    execFileSync('/usr/bin/clang', ['-bundle', '-arch', 'arm64', '-mmacosx-version-min=12.0', '-fobjc-arc', '-Wall', '-Werror', '-I', headers, '-framework', 'AppKit', '-undefined', 'dynamic_lookup', '-o', views, new URL('./first-press-views.m', import.meta.url).pathname]);
  });
  after(() => rmSync(root, { recursive: true, force: true }));
  /** `code` gives an object. In it: `views`, `first`, the window's `handle`, and a tab at 100,40 of 120 x 38. */
  const run = (code: string, kind = 'right') => JSON.parse(execFileSync(process.execPath, ['-e', `
    const views = require(${JSON.stringify(views)}), first = require(${JSON.stringify(addon)}).firstPress, handle = views.open('${kind}', 1000, 700);
    const TAB = [100, 40, 120, 38], on = (more = {}) => views.ask({ x: 130, y: 50, ...more }), says = (...tabs) => first.places(handle, 1000, 700, tabs.flat());
    console.log(JSON.stringify((() => { ${code} })()));
  `], { encoding: 'utf8' })) as unknown;

  it('is yes on a tab, and no a px beside it', () => {
    assert.deepEqual(run(`first.answer(); says(TAB, [300, 40, 50, 38]);
      return [[100, 40], [219, 77], [99, 50], [220, 50], [130, 39], [130, 78], [300, 40], [500, 400]].map(([x, y]) => on({ x, y }));`),
    [true, true, false, false, false, false, true, false]);
  });

  it('is Chromium’s own without a report, and where that is yes it stays', () => {
    assert.deepEqual(run(`const before = on(); first.answer(); const none = on(); says(TAB);
      const own = [on({ chromium: 1, x: 500 }), on({ chromium: 1 }), first.taken(handle)]; says(); return [before, none, ...own, on()];`),
    [false, false, true, true, false, false], 'a yes of Chromium’s is an ordinary press');
  });

  it('is no for everything that isn’t a plain first press on it', () => {
    const cases = {
      'another page of the window, at the same place': { page: 1 }, 'that page, and it has the keys': { page: 1, keys: 1 }, 'the keys are in that page': { keys: 1 }, 'nothing has the keys': { keys: -1 },
      'the second of two clicks': { clicks: 2 }, 'the release': { type: 2 }, 'the right button': { type: 3 }, 'a move': { type: 5 }, 'the event of another window': { elsewhere: 1 },
      Shift: { flags: 1 << 17 }, Control: { flags: 1 << 18 }, Option: { flags: 1 << 19 }, Command: { flags: 1 << 20 },
      'a pen': { subtype: 1 }, 'a pen that comes near': { subtype: 2 }, 'a question of macOS on the window': { sheet: 1 }, 'an input method is at work': { marked: 1 },
    };
    const answers = run(`first.answer(); says(TAB); const cases = ${JSON.stringify(cases)}; return Object.fromEntries(Object.entries(cases).map(([name, more]) => [name, [on(more), first.taken(handle)]]));`);
    assert.deepEqual(answers, Object.fromEntries(Object.keys(cases).map(name => [name, [false, false]])));
    assert.deepEqual(run('first.answer(); says(TAB); return [{ flags: 1 << 16 }, { subtype: 3 }].map(on);'), [true, true], 'with Caps Lock, and on a trackpad, it is one');
  });

  it('is no in a window that was in front when somebody pressed', () => {
    assert.deepEqual(run(`first.answer(); says(TAB); views.key(true); const after = on(), before = on({ ago: 2 }); views.key(false); return [after, before, on()];`), [false, true, true]);
  });

  it('is no when the page isn’t as it was', () => {
    assert.deepEqual(run(`first.answer(); first.places(handle, 999, 700, TAB); const size = on(); says(TAB); views.change('grow'); return [size, on()];`), [false, false]);
    assert.deepEqual(run(`first.answer(); says(TAB); views.change('swap'); return on();`), true, 'a new view for the same page');
    assert.deepEqual(run(`first.answer(); views.change('fill'); says(TAB); return [on(), on({ page: 2, keys: 2 })];`), [false, false], 'nobody knows which page is Gian’s');
    assert.deepEqual(run(`first.answer(); says(TAB); views.change('fill'); return [on(), on({ page: 2, keys: 2 })];`), [true, false], 'the one that came after is none of its own');
  });

  it('tells once which press it was', () => {
    assert.deepEqual(run(`first.answer(); says(TAB); const all = [on(), first.taken(handle), first.taken(handle)]; on(); on({ x: 500 }); return [...all, first.taken(handle)];`), [true, true, false, false]);
  });

  it('bears what isn’t right', () => {
    assert.deepEqual(run(`first.answer(); first.answer(); says(TAB); const no = [];
      for (const wrong of [[handle, 1000, 700, [1, 2, 3]], [handle, 1000, 700, ['a', 1, 1, 1]], [handle, 1000, 700, null], [handle, 'x', 700, TAB]]) { says(TAB); first.places(...wrong); no.push(on()); }
      for (const wrong of [[], [1], [null, 1000, 700, TAB], [Buffer.alloc(3), 1000, 700, TAB], [handle]]) { first.places(...wrong); first.taken(...wrong); }
      says(TAB); return [...no, on()];`), [false, false, false, false, true]);
  });

  for (const [kind, problem] of [['none', 'Chromium has no view of this name'], ['bare', 'Chromium has no view of this name'], ['inherits', 'Chromium\'s view doesn\'t answer for itself'], ['object', 'Chromium\'s view answers in another way']] as const) {
    it(`isn’t given at all when ${problem} (${kind})`, () => {
      assert.deepEqual(run('let problem = null; try { first.answer(); } catch (error) { problem = error.message; } says(TAB); return [problem, first.taken(handle)];', kind), [problem, false]);
    });
  }
});
