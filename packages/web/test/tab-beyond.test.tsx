// A tab beyond the window's edge (v0.8.8), as its page sees it: what is said to the
// desktop app, what the row shows meanwhile, and a tab of another window over this row.
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import type { Beyond } from '../src/components/shell/useTabDrag.js';
import { Workbench } from '../src/components/shell/Workbench.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { MenuProvider } from '../src/ui/index.js';
import { guestAt } from '../src/workbench/guest-tab.js';
import { closeTabs, initialWorkbench, openTab, splitTab, type WorkbenchState } from '../src/workbench/model.js';
import type { ViewId } from '../src/workbench/views.js';

const chat = (sessionId: string) => ({ kind: 'chat' as const, sessionId });
const ofThree = () => ['a', 'b', 'c'].reduce((state, id) => openTab(state, chat(id)), initialWorkbench());

let said: string[] = [], held: unknown[] = [], lost = () => {}, can: boolean | Promise<boolean> = true, shown: boolean | Promise<boolean> = true;
let dropped: { resolve(): void } | null = null;
const desktop = (whole = false): Beyond => ({
  whole,
  start: async (given, onLost) => { said.push('start'); held.push(given); lost = onLost; return can; },
  picture: async ghost => { said.push('picture'); held.push([ghost.className, ghost.style.getPropertyValue('--drag-position')]); return shown; },
  sign: () => { if (said.at(-1) !== 'sign') said.push('sign'); },
  back: () => { said.push('back'); },
  drop: () => { said.push('drop'); return new Promise(resolve => { dropped = { resolve }; }); },
  end: () => { said.push('end'); },
});

function Row({ initial, beyond, ...more }: { initial: WorkbenchState; beyond?: (() => Beyond) | undefined; view?: ViewId; onScreen?: boolean; alone?: boolean }) {
  const [state, setState] = useState(initial);
  return (
    <LocaleProvider locale="en"><MenuProvider>
      <Workbench state={state} update={change => setState(change)} beyond={beyond} {...more}
        describe={tab => ({ title: tab.id, icon: null })} renderTab={() => null} renderEmpty={() => null} tabMenu={() => []} stripMenu={() => []} onClose={() => {}} />
    </MenuProvider></LocaleProvider>
  );
}
/** Tabs of 100 px, 4 px apart, in rows of 40 px at `top`; the window is 1024 x 768. */
let top = 0;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('PointerEvent', MouseEvent);
  said = []; held = []; can = true; shown = true; dropped = null; top = 0;
  const box = (x: number, y: number, width: number, height: number) => new DOMRect(x, y, width, height);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const panes = [...document.querySelectorAll<HTMLElement>('[data-pane-id]')], width = 1024 / Math.max(1, panes.length), left = Math.max(0, panes.indexOf(this.closest('[data-pane-id]')!)) * width;
    if (this.classList.contains('wtab')) return box(left + this.offsetLeft, top, 100, 40);
    if (this.matches('.wtabs, .wtabs-list')) return box(left, top, width, 40);
    return this.matches('[data-pane-id]') ? box(left, top, width, 768 - top) : box(0, 0, 1024, 768);
  });
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(100);
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1024);
  vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(function (this: HTMLElement) {
    return [...this.parentElement!.querySelectorAll('.wtab:not(.drag-src)')].indexOf(this) * 104;
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const settle = async () => { for (let i = 0; i < 4; i += 1) await act(async () => { vi.advanceTimersToNextFrame(); await Promise.resolve(); }); };
const tab = (id: string) => screen.getByTestId(`tab-chat:${id}`);
const down = (id: string, clientX = 20) => fireEvent.pointerDown(tab(id), { button: 0, buttons: 1, clientX, clientY: top + 10 });
const move = async (clientX: number, clientY: number, buttons = 1) => { fireEvent.pointerMove(window, { clientX, clientY, buttons }); await settle(); };
const up = async (clientX: number, clientY: number) => { fireEvent.pointerUp(window, { clientX, clientY }); await settle(); };
const order = () => screen.queryAllByRole('tab').map(one => one.dataset.tabId!.slice(5)).join('');
const ghost = () => { const one = document.querySelector<HTMLElement>('.tab-ghost'); return one && [one.classList.contains('still'), one.style.visibility, one.style.getPropertyValue('--drag-position').replace('translate3d', '')]; };
const clean = () => expect([ghost(), document.querySelector('.drag-src'), document.body.classList.contains('tab-dragging')]).toEqual([null, null, false]);
const twoFrames = async () => { await settle(); };

describe('a tab that leaves its window', () => {
  const start = () => render(<Row initial={ofThree()} beyond={() => desktop()} />);

  it('says nothing while the pointer is inside', async () => {
    start();
    down('a'); await move(100, 10); await move(500, 400); await up(100, 10);
    expect([said, order()]).toEqual([[], 'bac']);
    clean();
  });

  it('waits at the edge until its picture is there, and goes when it is dropped', async () => {
    start();
    down('a'); await move(500, 400);
    fireEvent.pointerMove(window, { clientX: 1100, clientY: 300, buttons: 1 });
    await act(async () => { await Promise.resolve(); });
    expect([said, held, ghost()]).toEqual([['start', 'sign'], [{ whole: false, hold: { x: 20, y: 10 }, grip: { x: 20, y: 10 }, width: 100 }], [true, '', '(924px, 290px, 0)']]);
    await twoFrames();
    expect([said, held[1], ghost()?.[1]]).toEqual([['start', 'sign', 'picture'], ['tab-ghost still', 'translate3d(924px, 290px, 0)'], 'hidden']);
    await move(1300, 200);
    expect([said.at(-1), order(), tab('a').classList.contains('drag-src')]).toEqual(['sign', 'abc', true]);
    await up(1300, 200);
    // It isn't in the row again before it is known where it is.
    expect([said.at(-1), tab('a').classList.contains('drag-src'), document.body.classList.contains('tab-dragging')]).toEqual(['drop', true, false]);
    down('b', 130); await move(300, 10);
    expect(tab('b').classList.contains('drag-src')).toBe(false);
    await up(300, 10);
    dropped!.resolve(); await settle();
    expect([order(), said.filter(one => one !== 'sign')]).toEqual(['abc', ['start', 'picture', 'drop']]);
    clean();
  });

  it('is under the pointer again inside, and has one picture for all of the drag', async () => {
    start();
    down('a'); await move(500, 400); await move(500, -20); await twoFrames(); await move(160, 10);
    expect([said, ghost()]).toEqual([['start', 'sign', 'picture', 'back'], [false, '', '(140px, 0px, 0)']]);
    await move(500, -20);
    expect([said.slice(4), ghost()?.[1]]).toEqual([['start', 'sign'], 'hidden']);
    await move(100, 10); await up(100, 10);
    expect([order(), said.at(-1)]).toEqual(['bac', 'end']);
    clean();
  });

  it('comes back over a place where it can’t go, too', async () => {
    top = 100;
    start();
    down('a'); await move(500, 400); await move(1200, 300); await twoFrames(); await move(500, 50);
    expect(ghost()).toEqual([false, '', '(480px, 40px, 0)']);
    fireEvent.keyDown(window, { key: 'Escape' });
    clean();
  });

  it('is back before there was a picture: it stays under the pointer', async () => {
    start();
    down('a'); await move(500, 400);
    for (const clientX of [1200, 500]) fireEvent.pointerMove(window, { clientX, clientY: 400, buttons: 1 });
    await twoFrames();
    expect([said, ghost()?.[1]]).toEqual([['start', 'sign', 'back'], '']);
    fireEvent.pointerMove(window, { clientX: 1200, clientY: 400, buttons: 1 });
    await act(async () => { await Promise.resolve(); });
    await move(500, 400); await twoFrames();
    expect(said.splice(0, 3).concat(said)).toEqual(['start', 'sign', 'back', 'start', 'sign', 'back']);
    let come!: (there: boolean) => void;
    shown = new Promise(resolve => { come = resolve; });
    await move(1200, 300); await twoFrames(); await move(400, 400);
    expect(said.slice(3)).toEqual(['start', 'sign', 'picture', 'back']);
    come(true); await settle();
    expect(ghost()).toEqual([false, '', '(380px, 390px, 0)']);
    fireEvent.keyDown(window, { key: 'Escape' });
    clean();
  });

  it('waits at the edge when nobody follows it', async () => {
    can = false;
    start();
    down('a'); await move(500, 400); await move(1200, 300); await twoFrames();
    expect([said, ghost()]).toEqual([['start', 'sign'], [true, '', '(924px, 290px, 0)']]);
    fireEvent.keyDown(window, { key: 'Escape' });
    clean();
  });

  it('waits at the edge when there is no picture', async () => {
    shown = false;
    start();
    down('a'); await move(500, 400); await move(-30, 900); await twoFrames(); await move(-60, 900);
    expect(ghost()).toEqual([true, '', '(0px, 736px, 0)']);
    await up(-60, 900);
    expect([said.at(-1), ghost()?.[1]]).toEqual(['drop', 'hidden']);
  });

  it('may be flung out: let go before anybody could follow', async () => {
    start();
    down('a'); fireEvent.pointerMove(window, { clientX: 500, clientY: 300, buttons: 1 }); fireEvent.pointerUp(window, { clientX: 1200, clientY: 300 });
    await settle();
    expect(said).toEqual(['start', 'drop']);
    dropped!.resolve(); await settle();
    clean();
  });

  it('is on its row a few px over the edge, as in the main window', async () => {
    start();
    down('a'); await move(300, 10); await up(300, -7);
    expect([said, order()]).toEqual([[], 'bca']);
  });

  it.each([
    ['Escape', () => fireEvent.keyDown(window, { key: 'Escape' })],
    ['another window in front', () => fireEvent.blur(window)],
    ['macOS takes the pointer', () => fireEvent(window, new Event('pointercancel'))],
    ['a second button', () => fireEvent.pointerMove(window, { clientX: 1200, clientY: 300, buttons: 3 })],
    ['the button is up, and nobody heard of it', () => fireEvent.pointerMove(window, { clientX: 500, clientY: 300, buttons: 0 })],
  ])('nothing has happened after: %s', async (_name, stop) => {
    start();
    down('a'); await move(500, 400); await move(1200, 300); await twoFrames();
    stop(); await settle();
    expect(said.at(-1)).toBe('end');
    clean();
    await up(1200, 300);
    expect([order(), said.includes('drop')]).toEqual(['abc', false]);
  });

  it('is over when the desktop app says so, also after the drop', async () => {
    start();
    down('a'); await move(500, 400); await move(1200, 300); act(() => lost());
    expect(said.includes('end')).toBe(false);
    clean();
    await up(1200, 300);
    down('b', 130); await move(500, 400); await move(1200, 300); await up(1200, 300); act(() => lost());
    clean();
    // What was dropped comes to its end later, and doesn't end the next one.
    const { resolve } = dropped!;
    down('c', 230); await move(500, 400); resolve(); await settle();
    expect(tab('c').classList.contains('drag-src')).toBe(true);
  });

  it('is over when it is closed on the way', async () => {
    let close = () => {};
    const One = () => {
      const [state, setState] = useState(ofThree);
      close = () => setState(now => closeTabs(now, ['chat:a']));
      return <Workbench state={state} update={change => setState(change)} beyond={() => desktop()} describe={one => ({ title: one.id, icon: null })} renderTab={() => null} renderEmpty={() => null} tabMenu={() => []} stripMenu={() => []} onClose={() => {}} />;
    };
    render(<LocaleProvider locale="en"><MenuProvider><One /></MenuProvider></LocaleProvider>);
    down('a'); await move(500, 400); await move(1200, 300);
    act(() => close());
    expect([said.at(-1), order()]).toEqual(['end', 'bc']);
    clean();
    await up(1200, 300);
    expect(said.includes('drop')).toBe(false);
  });

  it('isn’t over yet when it leaves its row after the drop', async () => {
    let close = () => {};
    const One = () => {
      const [state, setState] = useState(ofThree);
      close = () => setState(now => closeTabs(now, ['chat:a']));
      return <Workbench state={state} update={change => setState(change)} beyond={() => desktop()} describe={one => ({ title: one.id, icon: null })} renderTab={() => null} renderEmpty={() => null} tabMenu={() => []} stripMenu={() => []} onClose={() => {}} />;
    };
    render(<LocaleProvider locale="en"><MenuProvider><One /></MenuProvider></LocaleProvider>);
    down('a'); await move(500, 400); await move(1200, 300); await up(1200, 300);
    act(() => close());
    expect(said.at(-1)).toBe('drop');
    dropped!.resolve(); await settle();
    expect([said.at(-1), order()]).toEqual(['drop', 'bc']);
    clean();
  });

  it('is over when its row goes', async () => {
    const { unmount } = start();
    down('a'); await move(500, 400); await move(1200, 300);
    unmount();
    expect(said.at(-1)).toBe('end');
  });

  it('holds the pointer from the start of the drag, and lets go of it at the end', async () => {
    const log: string[] = [];
    Object.assign(HTMLElement.prototype, { setPointerCapture: () => { log.push('held'); }, releasePointerCapture: () => { log.push('free'); throw new Error('gone'); } });
    try {
      start();
      down('a'); await move(22, 10);
      expect(log).toEqual([]);
      await move(160, 10); await move(300, 10);
      expect(log).toEqual(['held']);
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(log).toEqual(['held', 'free']);
    } finally { for (const name of ['setPointerCapture', 'releasePointerCapture']) delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name]; }
  });

  it('stays in a window that has nothing beyond its edge', async () => {
    render(<Row initial={ofThree()} />);
    down('a'); await move(500, 400); await move(1200, 300);
    expect(ghost()).toEqual([false, '', '(1180px, 290px, 0)']);
    await up(1200, 300);
    expect(order()).toBe('abc');
  });
});

describe('the only tab of a small window', () => {
  const start = () => render(<Row initial={openTab(initialWorkbench(), chat('a'))} beyond={() => desktop(true)} />);

  it('takes the window along: here it stays at its place, lifted', async () => {
    start();
    down('a'); await move(23, 10);
    expect(said).toEqual([]);
    await move(60, 30); await twoFrames(); await move(20, 12);
    expect([said, held[0], ghost()]).toEqual([['start', 'sign', 'picture', 'sign'], { whole: true, hold: { x: 20, y: 10 }, grip: { x: 20, y: 10 }, width: 100 }, [true, '', '(0px, 4px, 0)']]);
    await up(20, 12);
    expect(said.at(-1)).toBe('drop');
    dropped!.resolve(); await settle();
    expect(order()).toBe('a');
    clean();
  });

  it('stays where it is, also when the window changes its size', async () => {
    start();
    down('a'); await move(60, 30); await twoFrames();
    fireEvent(window, new Event('resize')); await twoFrames();
    expect(ghost()).toEqual([true, '', '(0px, 4px, 0)']);
    fireEvent.keyDown(window, { key: 'Escape' });
    clean();
  });

  it('is let go before the window has said that it can’t move', async () => {
    let answer!: (yes: boolean) => void;
    can = new Promise(resolve => { answer = resolve; });
    start();
    down('a'); await move(60, 30); await up(60, 30);
    dropped!.resolve(); await settle();
    answer(false); await settle(); await twoFrames();
    expect(said).toEqual(['start', 'sign', 'drop']);
    clean();
  });

  it('goes alone when the window can’t move', async () => {
    can = false;
    start();
    down('a'); await move(60, 30); await settle();
    expect([said, ghost()]).toEqual([['start', 'sign', 'back'], [false, '', '(40px, 20px, 0)']]);
    can = true;
    await move(1200, 300); await twoFrames();
    expect([(held.at(-2) as { whole: boolean }).whole, said.slice(3), ghost()?.[1]]).toEqual([false, ['start', 'sign', 'picture'], 'hidden']);
    await up(1200, 300);
    expect(said.at(-1)).toBe('drop');
  });
});

describe('a tab of another window over the row', () => {
  const over = (x: number, y = 20, ref: object = chat('x')) => { let place: unknown; act(() => { place = guestAt({ x, y, width: 80, ref: ref as never }); }); return place; };
  const gap = () => { const slot = screen.queryByTestId('tab-slot'); return slot && [/[\d.]+px/.exec(slot.style.transform)![0], slot.style.width, screen.getAllByRole('tab').map(one => one.style.transform).join('|')]; };
  const leave = () => act(() => { guestAt(null); });

  it('has a place, and a gap for it', () => {
    render(<Row initial={ofThree()} />);
    expect([over(60), gap()]).toEqual([{ paneId: 'pane-1', index: 1 }, ['104px', '80px', '|translateX(84px)|translateX(84px)']]);
    expect([over(10), gap()?.[0]]).toEqual([{ paneId: 'pane-1', index: 0 }, '0px']);
    expect([over(900), gap()]).toEqual([{ paneId: 'pane-1', index: 3 }, ['312px', '80px', '||']]);
    const list = () => document.querySelector<HTMLElement>('.wtabs-list')!.style.paddingRight;
    expect(list()).toBe('84px');
    expect([over(900, 60), gap(), list()]).toEqual([null, null, '']);
    over(60); leave();
    expect(gap()).toBeNull();
  });

  it('goes into the first place of an empty row', () => {
    render(<Row initial={initialWorkbench()} />);
    let place: unknown;
    act(() => { place = guestAt({ x: 60, y: 20, width: 80, ref: chat('x') }); });
    expect([place, screen.getByTestId('tab-slot').style.transform]).toEqual([{ paneId: 'pane-1', index: 0 }, 'translateX(0px)']);
  });

  it('goes into the pane it is over', () => {
    render(<Row initial={splitTab(ofThree(), 'chat:c')} />);
    expect([over(700), over(60)]).toEqual([{ paneId: 'pane-2', index: 1 }, { paneId: 'pane-1', index: 1 }]);
    expect(screen.getAllByTestId('tab-slot')).toHaveLength(1);
  });

  it('goes into the one that is there while the other is behind it', () => {
    render(<Row initial={splitTab(ofThree(), 'chat:c')} alone />);
    expect(document.querySelectorAll('[data-pane-id][hidden]')).toHaveLength(1);
    expect(over(700)).toMatchObject({ paneId: document.querySelector<HTMLElement>('[data-pane-id]:not([hidden])')!.dataset.paneId });
  });

  it('goes to the end when it belongs into another view', () => {
    render(<Row initial={ofThree()} view="bots" />);
    expect([over(10, 20, { kind: 'conversation', channelId: 'x' }), over(10)]).toEqual([{ paneId: 'pane-1', index: 3 }, { paneId: 'pane-1', index: 0 }]);
  });

  it('is over no row where a page or another view is on the screen', () => {
    const { rerender, unmount } = render(<Row initial={ofThree()} onScreen={false} />);
    expect(over(60)).toBeNull();
    rerender(<Row initial={ofThree()} onScreen />);
    expect(over(60)).not.toBeNull();
    rerender(<Row initial={ofThree()} onScreen={false} />);
    expect([over(60), gap()]).toEqual([null, null]);
    rerender(<Row initial={ofThree()} onScreen />);
    expect(gap()).toBeNull();
    unmount();
    expect(over(60)).toBeNull();
  });
});
