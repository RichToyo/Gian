import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { GianWindow, GianWindows, gianWindowIpc, isLocalPage, onlyFor } from '../src/gian-windows.js';
import { WindowAsks } from '../src/window-asks.js';

const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const APP = 'http://127.0.0.1:8990/';

/** Web contents as far as anybody here looks at them. */
function contents(url: string) {
  const sent: unknown[][] = [];
  const mainFrame = { url };
  return { mainFrame, sent, destroyed: false, isDestroyed() { return this.destroyed; }, send: (...args: unknown[]) => { sent.push(args); } };
}

function gianWindow(id: string, url = APP, small = false) {
  const webContents = contents(url);
  const window = { webContents, destroyed: false, isDestroyed() { return this.destroyed; } };
  const gian = new GianWindow<string>(id, window as never, small);
  return { gian, window, webContents, event: { sender: webContents, senderFrame: webContents.mainFrame } as never };
}

const ours = () => new GianWindows<string>(url => url.startsWith(APP));

describe('Gian’s windows', () => {
  it('has the window used last in front', () => {
    const windows = ours();
    assert.equal(windows.front(), null);
    const [a, b, c] = [gianWindow('a'), gianWindow('b'), gianWindow('c')];
    for (const { gian } of [a, b, c]) windows.add(gian);
    assert.deepEqual(windows.all().map(gian => gian.id), ['c', 'b', 'a'], 'a new window is in front');
    windows.used(a.gian);
    assert.deepEqual(windows.all().map(gian => gian.id), ['a', 'c', 'b']);
    windows.used(a.gian);
    assert.deepEqual(windows.all().map(gian => gian.id), ['a', 'c', 'b']);
    windows.remove(a.gian);
    assert.equal(windows.front(), c.gian);
    windows.used(a.gian);
    assert.equal(windows.front(), c.gian, 'a closed window doesn’t come back');
  });

  it('leaves out a window that is destroyed, also before it was taken off the list', () => {
    const windows = ours(), a = gianWindow('a'), b = gianWindow('b');
    windows.add(a.gian);
    windows.add(b.gian);
    b.window.destroyed = true;
    assert.deepEqual(windows.all(), [a.gian]);
    assert.equal(b.gian.send('x'), false);
    a.webContents.destroyed = true;
    assert.equal(windows.front(), null);
    assert.equal(a.gian.send('x'), false);
    assert.deepEqual([a.webContents.sent, b.webContents.sent], [[], []]);
  });

  it('tells the windows whose page is listening', () => {
    const windows = ours(), a = gianWindow('a'), b = gianWindow('b');
    windows.add(a.gian);
    windows.add(b.gian);
    a.gian.ready = true;
    windows.tell('news', 1);
    b.gian.ready = true;
    windows.tell('news', 2);
    a.gian.pageGone();
    windows.tell('news', 3);
    assert.deepEqual([a.webContents.sent, b.webContents.sent], [[['news', 1], ['news', 2]], [['news', 2], ['news', 3]]]);
  });

  it('shows what the main window had no time to show in the next main one, once', () => {
    const windows = ours(), a = gianWindow('a'), small = gianWindow('small', APP, true), b = gianWindow('b'), c = gianWindow('c');
    windows.add(a.gian);
    a.gian.pendingTarget = 'the session';
    windows.remove(a.gian);
    windows.add(small.gian);
    assert.equal(small.gian.pendingTarget, null, 'a small one has other things to show');
    small.gian.pendingTarget = 'a tab of its own';
    windows.remove(small.gian);
    windows.add(b.gian);
    assert.equal(b.gian.pendingTarget, 'the session');
    windows.remove(b.gian);
    b.gian.pendingTarget = null;
    windows.add(c.gian);
    assert.equal(c.gian.pendingTarget, 'the session', 'it had not said that it went there');
  });

  it('knows the main window among the small ones, and which is which', () => {
    const windows = ours(), main = gianWindow('main'), one = gianWindow('one', APP, true), two = gianWindow('two', APP, true);
    windows.add(main.gian);
    windows.add(one.gian, true);
    windows.add(two.gian, true);
    assert.deepEqual(windows.all().map(({ id }) => id), ['main', 'one', 'two'], 'those that come back are behind it');
    windows.used(two.gian);
    assert.equal(windows.front(), two.gian);
    assert.equal(windows.main(), main.gian);
    assert.equal(windows.find('one'), one.gian);
    for (const nobody of ['three', null, undefined, 1]) assert.equal(windows.find(nobody), null);
    windows.remove(main.gian);
    assert.equal(windows.main(), null, 'a small one never takes its place');
  });

  it('doesn’t count one that is only finishing something, but still knows it', () => {
    const windows = ours(), main = gianWindow('main'), small = gianWindow('small', APP, true);
    windows.add(main.gian);
    windows.add(small.gian);
    small.gian.leaving = true;
    assert.deepEqual([windows.front(), windows.find('small'), windows.open()], [main.gian, null, [main.gian]]);
    assert.equal(windows.senderOf(small.event), small.gian, 'its page can still say something');
  });
});

describe('what a page asks another window’s page', () => {
  const asked = ({ webContents }: ReturnType<typeof gianWindow>) => webContents.sent.filter(([channel]) => channel === 'desktop:windows:asked').map(([, ...rest]) => rest);

  it('reaches it, and only that window can answer', async () => {
    const asks = new WindowAsks<string>(), a = gianWindow('a'), b = gianWindow('b');
    asks.listening(a.gian);
    asks.listening(b.gian);
    const answer = asks.ask(a.gian, 'open', [{ kind: 'chat' }, 2]);
    assert.deepEqual([asked(a), asked(b)], [[[1, 'open', [{ kind: 'chat' }, 2]]], []]);
    for (const id of [2, '1', null]) asks.answer(a.gian, id, 'another');
    asks.answer(b.gian, 1, 'not mine to say');
    asks.answer(a.gian, 1, true);
    asks.answer(a.gian, 1, false);
    assert.equal(await answer, true);
  });

  it('waits for a page that is still loading, whatever loads before it', async () => {
    const asks = new WindowAsks<string>(), { gian, ...a } = gianWindow('a');
    const answer = asks.ask(gian, 'take', ['a tab']);
    gian.pageGone();
    asks.gone(gian);
    assert.deepEqual(asked({ gian, ...a }), []);
    const other = gianWindow('other');
    assert.equal(asks.listening(other.gian), false, 'nobody asked this one');
    assert.deepEqual([asked({ gian, ...a }), asked(other)], [[], []]);
    assert.equal(asks.listening(gian), true, 'and this one somebody waits for');
    asks.listening(gian);
    assert.equal(asked({ gian, ...a }).length, 1, 'once');
    asks.answer(gian, 1, 'taken');
    assert.equal(await answer, 'taken');
  });

  it('has no answer when the page or the window is gone, or it takes too long', async () => {
    const asks = new WindowAsks<string>(), a = gianWindow('a'), b = gianWindow('b'), c = gianWindow('c');
    asks.listening(a.gian);
    asks.listening(c.gian);
    const heard = asks.ask(a.gian, 'open'), waiting = asks.ask(b.gian, 'open'), slow = asks.ask(c.gian, 'open', [], 5);
    let others = 0;
    for (const answer of [waiting, slow]) void answer.then(() => { others += 1; });
    asks.gone(a.gian);
    assert.deepEqual([await heard, others], [null, 0], 'what others were asked is theirs');
    asks.gone(b.gian, true);
    assert.deepEqual(await Promise.all([waiting, slow]), [null, null]);
    const nothing = asks.ask(a.gian, 'open');
    asks.answer(a.gian, 4, undefined);
    assert.equal(await nothing, null, 'an answer without a word is none');
    // The page is loaded again: the new one is asked once it listens.
    a.gian.pageGone();
    const again = asks.ask(a.gian, 'open');
    assert.equal(asked(a).length, 2);
    asks.listening(a.gian);
    asks.answer(a.gian, 5, 'the new page');
    assert.equal(await again, 'the new page');
    c.window.destroyed = true;
    assert.equal(await asks.ask(c.gian, 'open'), null);
  });
});

/** Everybody who can send something, but isn't one of Gian's pages. */
function strangers() {
  const mine = gianWindow('mine'), gone = gianWindow('gone'), closed = gianWindow('closed');
  const left = gianWindow('left', 'https://example.com/'), looksLike = gianWindow('looks like', 'http://127.0.0.1:89901/');
  const frame = { url: APP };
  const other = (url: string) => { const sender = contents(url); return { sender, senderFrame: sender.mainFrame }; };
  const windows = ours();
  for (const { gian } of [mine, gone, closed, left, looksLike]) windows.add(gian);
  windows.remove(gone.gian);
  closed.window.destroyed = true;
  return {
    windows,
    mine,
    all: {
      'a page in the Browser': other('https://example.com/'),
      'a page in the Browser that shows our address': other(APP),
      'a small window that Gian’s page opened': other(`${APP}api/file`),
      'the screenshot overlay': other('file:///Applications/Gian.app/renderer/screenshot.html'),
      'the menu bar panel': other(`${APP}menubar.html`),
      'our window when its page left our address': left.event,
      'our window at an address that only looks like ours': looksLike.event,
      'our window with no page': { sender: gianWindow('blank', 'about:blank').webContents, senderFrame: { url: 'about:blank' } },
      'a frame within our page': { sender: mine.webContents, senderFrame: frame },
      'our page of a moment ago': { sender: mine.webContents, senderFrame: null },
      'a window that is off the list': gone.event,
      'a window that is being closed': closed.event,
    } as Record<string, { sender: unknown; senderFrame: unknown }>,
  };
}

describe('the line of trust', () => {
  it('knows which of the windows sent something', () => {
    const windows = ours(), a = gianWindow('a'), b = gianWindow('b');
    windows.add(a.gian);
    windows.add(b.gian);
    assert.equal(windows.senderOf(a.event), a.gian);
    assert.equal(windows.senderOf(b.event), b.gian);
  });

  for (const name of Object.keys(strangers().all)) {
    it(`refuses ${name}`, () => {
      const { windows, all } = strangers();
      assert.equal(windows.senderOf(all[name] as never), null);
    });
  }

  function opened() {
    const { windows, mine, all } = strangers();
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const put = (channel: string, handler: never) => { handlers.set(channel, handler); };
    return { windows, mine, all, handlers, ipc: gianWindowIpc({ handle: put, on: put } as never, windows) };
  }

  it('answers its own page and starts nothing for anybody else', async () => {
    const { mine, all, handlers, ipc } = opened();
    const asked: unknown[] = [];
    ipc.handle('ask', 'no', ({ gian, window }, ...args) => { asked.push(gian.id, window === gian.window, ...args); return 'yes'; });
    ipc.handle('throws', () => { throw new Error('denied'); }, () => { asked.push('throws'); });
    ipc.on('tell', (_caller, ...args) => { asked.push('tell', ...args); });
    for (const [name, event] of Object.entries(all)) {
      assert.equal(await handlers.get('ask')!(event, 1), 'no', name);
      assert.throws(() => handlers.get('throws')!(event), /denied/, name);
      handlers.get('tell')!(event, 1);
    }
    assert.deepEqual(asked, []);
    assert.equal(await handlers.get('ask')!(mine.event, 1, 2), 'yes');
    handlers.get('tell')!(mine.event, 3);
    assert.deepEqual(asked, ['mine', true, 1, 2, 'tell', 3]);
  });

  it('refuses a small window what only the main one has, as if it were a stranger', () => {
    const { windows, mine, handlers, ipc } = opened();
    const small = gianWindow('small', APP, true), main = onlyFor(ipc, gian => !gian.small);
    windows.add(small.gian);
    const heard: unknown[] = [];
    main.handle('browser', 'no', (_caller, ...args) => args);
    main.handle('throws', () => { throw new Error('denied'); }, () => 'yes');
    main.on('tell', ({ gian }, ...args) => { heard.push(gian.id, ...args); });
    assert.deepEqual(handlers.get('browser')!(mine.event, 1), [1]);
    assert.equal(handlers.get('throws')!(mine.event), 'yes');
    assert.equal(handlers.get('browser')!(small.event, 1), 'no');
    assert.throws(() => handlers.get('throws')!(small.event), /denied/);
    for (const { event } of [small, mine]) handlers.get('tell')!(event, 2);
    assert.deepEqual(heard, ['mine', 2]);
  });

  it('answers a page that stands still until then, a stranger’s, too', () => {
    const { mine, all, handlers, ipc } = opened();
    ipc.sync('here', false, ({ gian }) => gian.id);
    const answer = (event: object) => { const asks = { ...event, returnValue: undefined as unknown }; handlers.get('here')!(asks as never); return asks.returnValue; };
    for (const [name, event] of Object.entries(all)) assert.equal(answer(event), false, name);
    assert.equal(answer(mine.event), 'mine');
  });

  it('can say later that the page which asked is gone', () => {
    const { windows, mine, handlers, ipc } = opened();
    const answers: boolean[] = [];
    let still = () => false;
    ipc.handle('ask', null, ({ stillThere }) => { still = stillThere; });
    handlers.get('ask')!(mine.event);
    answers.push(still());
    mine.webContents.mainFrame.url = 'https://example.com/';
    answers.push(still());
    mine.webContents.mainFrame.url = APP;
    answers.push(still());
    windows.remove(mine.gian);
    answers.push(still());
    assert.deepEqual(answers, [true, false, true, false]);
  });

  it('knows the app’s own local pages, wherever the app is', () => {
    for (const folder of ['/Applications/Gian.app/Contents/Resources/app.asar/renderer', '/Users/me/My Apps (new)/Gian #2 50%.app/renderer']) {
      const pages = [`${folder}/starting.html`, `${folder}/unavailable.html`];
      const url = pathToFileURL(pages[1]!).href;
      assert.equal(isLocalPage(url, pages), true);
      assert.equal(isLocalPage(`${url}?reason=host&host=http%3A%2F%2F127.0.0.1#x`, pages), true);
      assert.equal(isLocalPage(pathToFileURL(`${folder}/screenshot.html`).href, pages), false);
      assert.equal(isLocalPage(`${pathToFileURL(folder).href}/%2e%2e/unavailable.html`, pages), false);
    }
    const pages = ['/app/unavailable.html'];
    for (const url of ['', 'about:blank', 'http://127.0.0.1/app/unavailable.html', 'file:///tmp/unavailable.html', 'file://host/app/unavailable.html', 'file:///app/%zz/unavailable.html', '/app/unavailable.html']) {
      assert.equal(isLocalPage(url, pages), false, url);
    }
  });
});

// The check can't be forgotten if there is only one way in. These read the source for a second one.
describe('every channel of Gian’s windows', () => {
  const main = source('../src/main.ts');
  const channelsOf = (text: string, call: RegExp) => [...text.matchAll(call)].map(match => match[1]!).sort();
  const opened = channelsOf(main, /\b(?:gian|browser|main)Ipc\.(?:handle|on|sync)\(\s*'([^']+)'/g);

  it('is opened through the one entry that asks who is calling', () => {
    const others = channelsOf(main, /\bipcMain\.\w+\(\s*'?([^',\s]+)/g);
    // The overlay and the pins are told apart by the screenshot controller; every page may ask for the clock.
    assert.deepEqual(others, [
      'CLOCK_CHANNEL',
      'desktop:screenshot-overlay:cancel', 'desktop:screenshot-overlay:claim',
      'desktop:screenshot-overlay:complete', 'desktop:screenshot-overlay:painted',
      'desktop:screenshot-pin:close', 'desktop:screenshot-pin:drag',
      'desktop:screenshot-pin:get-image', 'desktop:screenshot-pin:ready',
    ]);
    assert.equal(main.match(/\bipcMain\b/g)?.length, others.length + 2, 'the import, and gianWindowIpc');
    assert.equal(new Set(opened).size, opened.length);
    assert.doesNotMatch(main, /ipcMain\s*as|= ipcMain|\(ipcMain(?!, windows\))/);
  });

  it('acts on the Browser for the window that has it, and has what only Settings offers for the main window alone', () => {
    const [every, one, settings] = ['gianIpc', 'browserIpc', 'mainIpc'].map(ipc =>
      channelsOf(main, new RegExp(`\\b${ipc}\\.(?:handle|on|sync)\\(\\s*'desktop:([^']+)'`, 'g')));
    const [bring, here, left] = ['bring', 'here', 'left'].map(channel => `browser:${channel}`);
    assert.deepEqual(every!.filter(channel => /^(browser|updater:install|screenshot:(get|set)-preferences|notifications:open-settings)/.test(channel)), [bring, here, left]);
    assert.deepEqual(settings!.filter(channel => channel.startsWith('browser:')), ['browser:clear-data', 'browser:configure']);
    assert.ok(one!.length >= 28 && one!.every(channel => channel.startsWith('browser:')), `${one!.length} channels`);
    // Who that is, is asked anew at each call.
    assert.match(main, /const browserIpc = onlyFor\(gianIpc, browserHome\.serves\);/);
    assert.match(main, /'desktop:browser:bring', false, \(\{ gian \}\) =>\s+!gian\.leaving && !desktopQuitting && !desktopReplacementPending\(\) && browserHome\.moveTo\(gian\)/);
    assert.match(main, /'desktop:browser:left', \(\{ gian \}\) => \{ browserHome\.drew\(gian\); \}/);
  });

  it('is one that the page’s bridge has, and the other way round', () => {
    const bridge = channelsOf(source('../src/preload.cts'), /ipcRenderer\.(?:invoke|send|sendSync)\(\s*'([^']+)'/g);
    const haptics = /ALIGN_CHANNEL = '([^']+)'/.exec(source('../src/haptics.ts'))![1]!;
    const clock = /CLOCK_CHANNEL = '([^']+)'/.exec(source('../src/clock.ts'))![1]!;
    assert.match(main, /gianIpc\.on\(ALIGN_CHANNEL, /);
    assert.deepEqual([...opened, haptics, clock].sort(), [...new Set(bridge)].sort());
    assert.ok(opened.length >= 65, `${opened.length} channels`);
  });

  it('takes nobody at their word: no handler looks at the sender itself', () => {
    const [overlay, pins] = ['screenshot-overlay', 'screenshot-pin'].map(name => main.match(new RegExp(`desktop:${name}:`, 'g'))!.length);
    assert.equal(main.match(/event\.sender\b/g)?.length, overlay! + pins!);
    assert.doesNotMatch(main, /BrowserWindow\.fromWebContents|getFocusedWindow/);
  });
});
