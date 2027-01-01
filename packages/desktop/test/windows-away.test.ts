import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GianWindow, GianWindows } from '../src/gian-windows.js';
import { hideWindows, showWindowsAgain } from '../src/windows-away.js';

/** A screen with windows of one app, as macOS keeps them: one has the focus, and a hidden one gives it to the next. */
function screen(...states: Array<'up' | 'small' | 'hidden'>) {
  const windows = new GianWindows<string>(() => true);
  const did: string[] = [];
  let stack: string[] = [], focus: string | null = null;
  const reveal = (window: unknown) => { const { name } = window as { name: string }; did.push(`reveal ${name}`); shown.set(name, 'up'); up(name); turnTo(name); };
  const shown = new Map<string, string>();
  const up = (name: string) => { stack = [name, ...stack.filter(other => other !== name)]; };
  const gians = states.map((state, index) => {
    const name = 'abc'[index]!;
    shown.set(name, state);
    const window = {
      name,
      webContents: { isDestroyed: () => false },
      isDestroyed: () => shown.get(name) === 'closed',
      isVisible: () => shown.get(name) !== 'hidden',
      isMinimized: () => shown.get(name) === 'small',
      isFocused: () => focus === name,
      hide() { did.push(`hide ${name}`); shown.set(name, 'hidden'); stack = stack.filter(other => other !== name); if (focus === name) turnTo(stack[0] ?? null); },
      showInactive() { did.push(`show ${name}`); shown.set(name, 'up'); up(name); },
      minimize() { did.push(`minimize ${name}`); shown.set(name, 'small'); },
    };
    return new GianWindow<string>(name, window as never);
  });
  const turnTo = (name: string | null) => { focus = name; const gian = gians.find(({ id }) => id === name); if (gian) windows.used(gian); };
  for (const gian of [...gians].reverse()) { windows.add(gian); if (shown.get(gian.id) === 'up') up(gian.id); }
  return {
    windows, gians, did, reveal, turnTo, shown,
    order: () => windows.all().map(({ id }) => id),
    now: () => ({ stack, focus, states: gians.map(({ id }) => shown.get(id)) }),
  };
}

describe('for a picture of the screen', () => {
  it('all windows go and come back as they were: same order, same focus', () => {
    const at = screen('up', 'up', 'up');
    at.turnTo('a');
    const before = at.now();
    const away = hideWindows(at.windows, at.gians[0]!);
    assert.deepEqual(at.now(), { stack: [], focus: null, states: ['hidden', 'hidden', 'hidden'] });
    assert.deepEqual(at.did, ['hide c', 'hide b', 'hide a'], 'the one with the focus last, so that it doesn’t go round');
    assert.deepEqual(at.order(), ['a', 'b', 'c']);
    showWindowsAgain(at.windows, away, false, at.reveal);
    assert.deepEqual(at.now(), before);
    assert.deepEqual(at.order(), ['a', 'b', 'c'], 'coming back isn’t using them');
  });

  it('a window that wasn’t there stays away, and a small one stays small', () => {
    const at = screen('up', 'hidden', 'small');
    at.turnTo('a');
    const away = hideWindows(at.windows, at.gians[0]!);
    showWindowsAgain(at.windows, away, false, at.reveal);
    assert.deepEqual(at.now().states, ['up', 'hidden', 'small']);
  });

  it('nobody gets the focus who hadn’t it: another app was in front', () => {
    const at = screen('up', 'up');
    const away = hideWindows(at.windows, at.gians[0]!);
    showWindowsAgain(at.windows, away, false, at.reveal);
    assert.deepEqual(at.now(), { stack: ['a', 'b'], focus: null, states: ['up', 'up'] });
    assert.ok(!at.did.some(step => step.startsWith('reveal')));
  });

  it('with the picture its window comes to the front, wherever it was', () => {
    const at = screen('up', 'up', 'hidden');
    at.turnTo('a');
    const away = hideWindows(at.windows, at.gians[2]!);
    showWindowsAgain(at.windows, away, true, at.reveal);
    assert.deepEqual(at.now(), { stack: ['c', 'a', 'b'], focus: 'c', states: ['up', 'up', 'up'] });
    assert.deepEqual(at.order(), ['c', 'a', 'b']);
  });

  it('a window that was closed meanwhile is left alone', () => {
    const at = screen('up', 'up');
    at.turnTo('a');
    const away = hideWindows(at.windows, at.gians[0]!);
    at.shown.set('a', 'closed');
    showWindowsAgain(at.windows, away, true, at.reveal);
    assert.deepEqual(at.did.slice(2), ['show b']);
    const other = screen('up', 'up');
    other.turnTo('a');
    const gone = hideWindows(other.windows, other.gians[0]!);
    other.shown.set('b', 'closed');
    showWindowsAgain(other.windows, gone, false, other.reveal);
    assert.deepEqual(other.did.slice(2), ['reveal a']);
  });

  it('keeps the order when macOS gives another one the focus in between', () => {
    const at = screen('up', 'up', 'up');
    at.turnTo('a');
    const away = hideWindows(at.windows, at.gians[0]!);
    at.turnTo('c');
    showWindowsAgain(at.windows, away, false, at.reveal);
    assert.deepEqual(at.order(), ['a', 'b', 'c']);
  });
});
