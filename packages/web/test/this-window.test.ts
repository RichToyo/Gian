// This page's window among Gian's others (v0.8.8), without the app.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GianWindowInfo } from '@gian/shared';
import { fakeWindows } from './gian-windows.js';

const small = (id: string, ...tabs: string[]) => ({ id, small: true, tabs });
const main = (...tabs: string[]) => ({ id: 'main', small: false, tabs });
/** The page is loaded in this window. */
async function page(isSmall: boolean, id: string, { waited = false, there = [] }: { waited?: boolean; there?: GianWindowInfo[] } = {}) {
  const gian = fakeWindows(isSmall, id, waited);
  gian.now(...there);
  return { gian, own: await import('../src/workbench/this-window.js') };
}
const keep = (id: string, ...keys: string[]) => localStorage.setItem(`gian.window:${id}`, JSON.stringify({ keys }));
beforeEach(() => localStorage.clear());
afterEach(() => { delete window.gianDesktop; vi.useRealTimers(); });

it('without the desktop app there is one window, and nobody to ask', async () => {
  vi.resetModules();
  const own = await import('../src/workbench/this-window.js');
  expect([own.SMALL, own.HAS_WINDOWS, own.ONE_PANE, own.smallLayoutKey, own.windowWith('chat:a')]).toEqual([false, false, false, null, null]);
  expect(await own.askWindow('main', 'open')).toBeNull();
  expect(await own.knowsWindows).toEqual({ asked: false, terminals: [] });
  own.reportTabs(['chat:a'], 'A', () => []);
  await own.closeSmall();
  expect(own.placeOfCommand('tool.browser')).toBe('here');
});

describe('which window has a tab', () => {
  it('another one, not itself; one that is on its way here is here', async () => {
    const { gian, own } = await page(true, 'w1');
    await own.knowsWindows;
    gian.now(main('chat:a'), small('w1', 'chat:b'), small('w2', 'chat:c'));
    expect(['chat:a', 'chat:b', 'chat:c', 'chat:d'].map(own.windowWith)).toEqual(['main', null, 'w2', null]);
    own.expectTab('chat:a');
    expect(own.windowWith('chat:a')).toBeNull();
    // The old window has let go of it. When it takes it again, it is there again.
    gian.now(main(), small('w1', 'chat:a'));
    gian.now(main('chat:a'), small('w1'));
    expect(own.windowWith('chat:a')).toBe('main');
  });

  it('nobody is told when it is only this window that has changed', async () => {
    const { gian, own } = await page(true, 'w1');
    await own.knowsWindows;
    const told = vi.fn();
    own.onOthers(told);
    gian.now(main('chat:a'), small('w1'));
    const others = own.otherWindows();
    expect(told).toHaveBeenCalledTimes(1);
    own.expectTab('chat:a');
    gian.now(small('w1', 'chat:b'), main('chat:a'));
    expect([told.mock.calls.length, own.otherWindows() === others, own.windowWith('chat:a')]).toEqual([1, true, null]);
    // The tab that was on its way has left the other window, and is no longer expected.
    gian.now(main(), small('w1', 'chat:b', 'chat:a'));
    gian.now(main('chat:a'), small('w1', 'chat:b'));
    expect([told.mock.calls.length, own.windowWith('chat:a')]).toEqual([3, 'main']);
  });

  it('one that is still to come back after a start keeps its tabs; those of a window that is gone are forgotten', async () => {
    keep('w2', 'chat:a');
    keep('w3', 'chat:b');
    for (const id of ['w2', 'w3']) localStorage.setItem(`gian.window:${id}:gian.files.tree.v1`, '{}');
    const { gian, own } = await page(false, 'main', { there: [main(), small('w2')] });
    await own.knowsWindows;
    expect([own.comesWith('chat:a'), own.comesWith('chat:b')]).toEqual([true, false]);
    expect(['w2', 'w3'].map(id => localStorage.getItem(`gian.window:${id}:gian.files.tree.v1`))).toEqual(['{}', null]);
    expect([localStorage.getItem('gian.window:w2'), localStorage.getItem('gian.window:w3')]).toEqual([JSON.stringify({ keys: ['chat:a'] }), null]);
    // It is back, and says itself what it has.
    gian.now(main(), small('w2', 'chat:c'));
    expect([own.comesWith('chat:a'), own.windowWith('chat:c')]).toEqual([false, 'w2']);
  });

  it('a small window forgets nobody', async () => {
    keep('w3', 'chat:b');
    const { own } = await page(true, 'w1');
    await own.knowsWindows;
    expect(localStorage.getItem('gian.window:w3')).not.toBeNull();
  });

  it('a kept layout that can\'t be read has none', async () => {
    localStorage.setItem('gian.window:w2', '{');
    const { own } = await page(false, 'main', { there: [main(), small('w2')] });
    await own.knowsWindows;
    expect(own.comesWith('chat:a')).toBe(false);
  });
});

it('what is asked before the page can answer waits, and an answer that fails is none', async () => {
  const { gian, own } = await page(true, 'w1', { waited: true });
  expect(await own.knowsWindows).toEqual({ asked: true, terminals: [] });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const early = gian.ask('take', { ref: 1 });
  own.answerWindows({ take: async () => true, open: () => { throw new Error('no'); } } as never);
  expect(await early).toBe(true);
  expect([await gian.ask('open'), await gian.ask('view')]).toEqual([null, null]);
  expect(log).toHaveBeenCalledTimes(1);
  log.mockRestore();
});

it('nobody answers: null, also when the desktop app fails', async () => {
  const { gian, own } = await page(false, 'main');
  gian.reply = () => { throw new Error('gone'); };
  expect(await own.askWindow('w2', 'open')).toBeNull();
  gian.reply = () => undefined;
  expect(await own.askWindow('w2', 'open')).toBeNull();
});

it('says what it has once more before it closes, and keeps things under a key of its own', async () => {
  const { gian, own } = await page(true, 'w1');
  let said = 5;
  own.reportTabs(['chat:a'], 'A', () => [{ id: 't1', name: 'zsh', session: null, drawing: { said, sizes: [] } }]);
  said = 9;
  const closing = vi.spyOn(gian.api, 'close').mockImplementation(() => { expect(gian.terminals).toMatchObject([{ drawing: { said: 9 } }]); });
  await own.closeSmall();
  expect([closing.mock.calls, gian.reported]).toEqual([[[true], [false]], { tabs: ['chat:a'], name: 'A' }]);
  expect(own.keyHere('files')).toBe('gian.window:w1:files');
  expect((await page(false, 'main')).own.keyHere('files')).toBe('files');
});

it('says how its terminals are drawn as the page goes, the main window’s too', async () => {
  const { gian, own } = await page(false, 'main');
  let said = 5;
  own.reportTabs(['chat:a'], 'A', () => [{ id: 't1', name: 'zsh', session: null, drawing: { said, sizes: [] } }]);
  said = 9;
  expect(gian.terminals).toMatchObject([{ drawing: { said: 5 } }]);
  window.dispatchEvent(new Event('pagehide'));
  expect(gian.terminals).toMatchObject([{ drawing: { said: 9 } }]);
});

it('a small window that closes works on, out of sight, until nothing is on its way', async () => {
  vi.useFakeTimers();
  const { gian, own } = await page(true, 'w1');
  let busy = true;
  void own.closeSmall(() => busy);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(gian.closes).toEqual([true]);
  busy = false;
  await vi.advanceTimersByTimeAsync(100);
  busy = true; // An answer makes the page ask once more.
  await vi.advanceTimersByTimeAsync(1_000);
  busy = false;
  expect(gian.closes).toEqual([true]);
  await vi.advanceTimersByTimeAsync(300);
  expect(gian.closes).toEqual([true, false]);
});

it('where a command belongs', async () => {
  const { own } = await page(true, 'w1');
  expect(['app.search', 'app.settings', 'session.new', 'layout.toggleSidebar', 'tool.browser', 'tool.files', 'tool.preview'].map(command => own.placeOfCommand(command as never)))
    .toEqual(['here', 'main', 'main', 'none', 'here', 'here', 'here']);
});
